/*
 * audit.js — Fullbay "Ready to Invoice" auto-auditor.
 *
 * Usage (run from the folder this file lives in):
 *   node audit.js probe     → calibration run: logs in, opens the list, clicks the
 *                             first order, and reports what it found. Use this first.
 *   node audit.js           → full run: audits every order and writes the report + CSV.
 *
 * Login: a real Chrome window opens. The FIRST time, log into Fullbay by hand.
 * The session is saved in the .fb-profile folder and reused on later runs.
 */

const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const ExcelJS = require('exceljs');
const gsheets = require('./gsheets');
const mapocr = require('./mapocr');
const partsLib = require('./parts');
const inspections = require('./inspections');
const techfilter = require('./techfilter');
const vorto = require('./vorto');
const { runAudit, runOpenAudit, isServiceCall, classify } = require('./checks');
const { DATA_DIR, dataPath } = require('./paths');

const CONFIG = require('./settings').readConfig();

/*
 * WHICH CUSTOMERS' POs MUST BE AN MT. 5F's POs are Vorto MTs; every other
 * customer (Artur Express, Amazon, Advantage Trailer, Flex Fleet...) uses its own
 * PO numbers, so Check E only holds 5F orders to the MT format. See settings.js.
 */
const mtPoCustomerRe = (() => {
  const src = String(CONFIG.mtPoCustomerMatch || '\\b5\\s*F\\b').trim();
  try {
    return new RegExp(src, 'i');
  } catch (e) {
    console.error('[config] mtPoCustomerMatch is not a valid regular expression ('
      + e.message + ') — using the default (5F).');
    return /\b5\s*F\b/i;
  }
})();
/* True when the order's PO must be an MT. A blank customer (the read failed)
 * counts as 5F, so a missed read never waves a bad PO through. */
function needsMtPo(...names) {
  const known = names.map((n) => String(n || '').trim()).filter(Boolean);
  return !known.length || known.some((n) => mtPoCustomerRe.test(n));
}

// Which techs' orders this run is for (null = all). See techfilter.js.
const TECHS = techfilter.scope(CONFIG);

/*
 * Narrow a Fullbay list to the selected techs, before any order is opened.
 * Every name on the list is remembered first, so the picker learns new techs
 * from any run, filtered or not.
 *   people(row)  -> the names on that row
 *   keepUnknown  -> keep rows with nobody named on them (the audit then checks
 *                   the techs on the order itself); false drops them, which is
 *                   right for Fix Addresses, where "not sure whose" means hands off.
 */
function scopeRows(rows, people, what, keepUnknown) {
  techfilter.remember(rows.flatMap(people));
  if (!TECHS) return rows;
  const kept = rows.filter((r) => {
    const named = people(r).filter(techfilter.isPerson);
    return named.length ? techfilter.matches(TECHS, named) : keepUnknown;
  });
  log(`Techs: ${techfilter.label(TECHS)} — ${kept.length} of ${rows.length} ${what} order(s) are theirs.`);
  return kept;
}
const PROFILE_DIR = dataPath('.fb-profile');
const MODE = (process.argv[2] || 'full').toLowerCase();

const log = (...a) => console.log(...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Run fn over items with at most `limit` running at once (speeds up the many
// independent note/photo fetches per order without hammering Fullbay).
async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let idx = 0;
  const worker = async () => { while (idx < items.length) { const i = idx++; out[i] = await fn(items[i], i); } };
  await Promise.all(Array.from({ length: Math.min(limit, items.length || 1) }, worker));
  return out;
}
// page.$ can throw "Execution context was destroyed" if the page navigates
// mid-check (e.g. a session-timeout redirect). Treat that as "not found".
const safe$ = async (page, sel) => { try { return await page.$(sel); } catch { return null; } };
/* ----------------------------------------------------------------------------
 * In-page extraction. This runs INSIDE the live SO page (page.evaluate) and
 * pulls the same elements the drag-and-drop tool reads from saved HTML.
 * -------------------------------------------------------------------------- */
function extractServiceOrderInPage() {
  const textOf = (el) => (el && el.textContent ? el.textContent.trim() : '');

  // SO number — from the page header/title area.
  let soNumber = '';
  const titleM = (document.title || '').match(/SO-?\s*(\d+)/i);
  if (titleM) soNumber = 'SO-' + titleM[1];
  if (!soNumber) soNumber = textOf(document.querySelector('.navbar-span'));
  if (!soNumber) soNumber = textOf(document.querySelector('.so-header-container h3'));

  const customerName = textOf(document.querySelector('a[href*="viewCustomer.html?customerId="]'));
  const unitLink = document.querySelector('a.unit-link, a[href*="viewCustomerUnit.html"]');
  const unitNumber = textOf(unitLink).replace(/^Unit\s+/i, '');
  // The unit's own id, straight off that link — it is what the service-history
  // page is keyed on, so the last-inspection lookup needs no search.
  const customerUnitId = ((unitLink && unitLink.getAttribute('href')) || '')
    .match(/customerUnitId=(\d+)/)?.[1] || '';

  // Whole-SO attachment count (Check C depends on this).
  const attBadge = textOf(document.querySelector('#roImageButtonBadge'));
  const soAttachmentCount = /^\d+$/.test(attBadge) ? parseInt(attBadge, 10) : 0;

  const actionItems = [];
  document.querySelectorAll('.soai-container').forEach((c) => {
    const idM = (c.id || '').match(/repairOrderActionItemContainer(\d+)/);
    if (!idM) return;
    const id = idM[1];

    const nEl = c.querySelector('[data-soai-action-item-number]');
    const number = nEl ? nEl.getAttribute('data-soai-action-item-number') : '';

    let status = '';
    const sel = c.querySelector('select[id^="status"]');
    if (sel && sel.options[sel.selectedIndex]) status = textOf(sel.options[sel.selectedIndex]);

    let tech = '';
    c.querySelectorAll('.soai-technician-container span').forEach((sp) => {
      // The markup is <span><span class="bold">Assigned: </span>NAME</span>, so the
      // inner label span also starts with "Assigned:" but has no name — only take a
      // match that actually has a name after it, so the label span can't blank it out.
      const m = textOf(sp).match(/^Assigned:\s*(.+)$/i);
      if (m && m[1].trim()) tech = m[1].trim();
    });

    const originalNote = textOf(c.querySelector('.soai-original-note-container p'));

    /*
     * The write-up: Complaint, Cause, Correction.
     *
     * Needed because the service NAME often cannot settle a question on its own.
     * "REPAIR OR REPLACE" covers both outcomes, and which one happened is only in
     * the correction — SO-13326's said the wiring was fixed, so there was nothing
     * to charge for, while the same service name on the next order may have had a
     * component swapped, where a missing part is the real finding.
     *
     * Read by LABEL, and by field name on any editable control, rather than by a
     * per-item id: the ids differ per action item and the markup differs between
     * an open and a closed order, while the labels are what a person reads off
     * the page. Every lookup is wrapped — an unsupported selector would otherwise
     * throw inside page.evaluate and take the whole order extraction with it.
     *
     * A field that cannot be found comes back EMPTY, and every caller treats
     * empty as "not known" rather than as "nothing was written". Nothing is
     * cleared on the strength of a field we failed to read.
     */
    const fieldText = (names) => {
      const q = (sel) => { try { return c.querySelector(sel); } catch (e) { return null; } };
      for (const n of names) {
        for (const sel of [
          'textarea[name*="' + n + '" i]', 'textarea[id*="' + n + '" i]',
          'input[name*="' + n + '" i]', '[id^="' + n + '"]',
          '.soai-' + n + '-container p', '.soai-' + n + '-container',
        ]) {
          const el = q(sel);
          if (!el) continue;
          const v = (el.value != null && el.value !== '') ? String(el.value) : textOf(el);
          if (v && v.trim()) return v.trim();
        }
      }
      // A leaf element whose WHOLE text is the field name; the value sits in the
      // next element, or is the remainder of the label's parent.
      const re = new RegExp('^\\s*(' + names.join('|') + ')\\s*:?\\s*$', 'i');
      let els = [];
      try { els = [...c.querySelectorAll('b, strong, label, span, div, th, td, h4, h5, h6, p')]; } catch (e) { els = []; }
      for (const el of els) {
        if (!re.test(textOf(el))) continue;
        const sib = el.nextElementSibling;
        if (sib && textOf(sib)) return textOf(sib);
        const parent = el.parentElement;
        if (parent) {
          const rest = textOf(parent).replace(/^\s*[A-Za-z ]{3,24}\s*:?\s*/, '').trim();
          if (rest && rest.toLowerCase() !== textOf(el).toLowerCase()) return rest;
        }
      }
      return '';
    };
    const complaint = fieldText(['complaint']);
    const cause = fieldText(['cause']);
    const correction = fieldText(['correction', 'corrective action']);
    const invoicedHours = parseFloat(textOf(c.querySelector('#invoicedHours' + id))) || 0;
    const actualHours = parseFloat(textOf(c.querySelector('#actualHours' + id))) || 0;

    // The status <select> is frequently EMPTY on an order that is still open —
    // the real state is the first progress step ("Diagnose", "Open",
    // "Repair In Progress", "Done"). Capture both and prefer whichever is set.
    const steps = [];
    let noParts = false;
    c.querySelectorAll('.progress-step label').forEach((l) => {
      const t = textOf(l);
      if (t) steps.push(t);
      if (/^No Parts$/i.test(t)) noParts = true;
    });
    const stepStatus = steps.find((t) => !/^No Parts$/i.test(t)) || '';
    // Parts started but never priced. Scan the item's text with <select> and
    // <option> stripped out — the status dropdown lists EVERY status, including
    // "Waiting On Parts Pricing", so reading raw textContent matches on every
    // single item.
    const clone = c.cloneNode(true);
    clone.querySelectorAll('select, option, datalist, script, template').forEach((n) => n.remove());
    const bodyText = textOf(clone);
    const QUOTE = /needs?\s*quote|quote\s*needed|awaiting\s*quote|waiting\s*on\s*parts\s*pricing/i;
    const needsQuote = QUOTE.test(bodyText) || QUOTE.test(stepStatus) || QUOTE.test(status);

    let photoCount = null;
    const pb = c.querySelector('[id^="actionItemImageCount"]');
    if (pb) {
      const pt = textOf(pb);
      photoCount = pt === '' ? 0 : (parseInt(pt, 10) || 0);
    }

    // Notes/comments count badge (roaiCommentsButtonBadge<id>).
    let noteCount = 0;
    const nb = c.querySelector('[id^="roaiCommentsButtonBadge"]');
    if (nb) { const nt = textOf(nb); noteCount = nt === '' ? 0 : (parseInt(nt, 10) || 0); }

    actionItems.push({
      id, number, status, stepStatus, needsQuote, technician: tech, originalNote,
      complaint, cause, correction,
      invoicedHours, actualHours, noParts, photoCount, noteCount,
    });
  });

  return { soNumber, customerName, unitNumber, customerUnitId, soAttachmentCount, actionItems };
}

/* ----------------------------------------------------------------------------
 * Login handling: navigate to the list; if the Ready-to-Invoice table isn't
 * there, the user isn't logged in — wait for them to log in manually.
 * -------------------------------------------------------------------------- */
// Poll until the Ready-to-Invoice table actually has order rows (it loads
// its data a moment after the page appears). Returns the row count.
async function waitForRows(page, ms = 30000) {
  const deadline = Date.now() + ms;
  let n = 0;
  while (Date.now() < deadline) {
    let rows = [];
    try { rows = await readListRows(page); } catch { rows = []; }
    n = rows.length;
    if (n > 0) return n;
    // A "No data available" placeholder means the table loaded but is empty.
    if (await safe$(page, '#readyToInvoice td.dataTables_empty')) return 0;
    await sleep(1500);
  }
  return n;
}

// Read stored Fullbay credentials (local file, never leaves the PC). Returns null if absent/placeholder.
function readFullbayCreds() {
  const p = dataPath('fullbay-credentials.json');
  if (!fs.existsSync(p)) return null;
  try {
    const c = JSON.parse(fs.readFileSync(p, 'utf8'));
    if (c && c.username && c.password && !/PUT-YOUR/i.test(c.username) && !/PUT-YOUR/i.test(c.password)) return c;
  } catch (e) { /* ignore */ }
  return null;
}

// Try to sign into Fullbay automatically by filling the login form. Returns true if it lands logged in.
const USER_SELECTOR = 'input[type="email"], input[name*="user" i], input[name*="email" i], '
  + 'input[id*="user" i], input[id*="email" i], input[autocomplete="username"], input[type="text"]';

/*
 * Fill Fullbay's login form and submit it.
 *
 * Deliberately plain, because the clever version kept failing:
 *  - page.fill(selector) rather than element handles. A handle grabbed a moment
 *    earlier goes stale when the page re-renders, and .fill() then throws — the
 *    old code caught that and returned "login failed" WITHOUT EVER SUBMITTING.
 *  - a flat wait after submit rather than waitForFunction. Submitting bounces
 *    through several redirects, and evaluating anything mid-flight throws
 *    "Execution context was destroyed".
 * Each step is individually guarded, so one hiccup cannot abandon the sign-in.
 */
async function autoLoginFullbay(page) {
  const cred = readFullbayCreds();
  if (!cred) return false;
  if (!(await safe$(page, 'input[type="password"]'))) return false; // not a login page

  const tryStep = async (fn) => { try { await fn(); return true; } catch (e) { return false; } };

  await tryStep(() => page.fill(USER_SELECTOR, cred.username, { timeout: 10000 }));
  const typed = await tryStep(() => page.fill('input[type="password"]', cred.password, { timeout: 10000 }));
  if (!typed) return false;

  const clicked = await tryStep(() => page.click('button[type="submit"], input[type="submit"]', { timeout: 8000 }));
  if (!clicked) await tryStep(() => page.keyboard.press('Enter'));

  // Let the redirect chain finish. Ten seconds is what a real sign-in takes here.
  await sleep(10000);
  return true;
}

/*
 * opts.autoLogin  — false when a HUMAN is signing in on purpose. Filling the
 *   password form is worse than useless for a single-sign-on account: Fullbay
 *   offers "Continue with Microsoft", the submitted form gets nowhere, and the
 *   page is left spinning so the person cannot use the login screen either.
 * opts.waitMinutes — how long to wait for that human.
 */
/*
 * Kill any Chromium still holding OUR browser profile. Playwright will otherwise
 * "open in existing browser session" and hand back a blank window that never
 * navigates. Matching is on the exact --user-data-dir, so only browsers this app
 * started are ever touched.
 */
async function releaseProfileLock(profileDir) {
  if (process.platform !== 'win32') return;
  const { execSync } = require('child_process');
  try {
    const esc = profileDir.replace(/\\/g, '\\\\').replace(/'/g, "''");
    const ps = `Get-CimInstance Win32_Process -Filter "Name='chrome.exe'" | `
      + `Where-Object { $_.CommandLine -like '*--user-data-dir=${esc}*' } | `
      + `ForEach-Object { $_.ProcessId }`;
    const out = execSync(`powershell -NoProfile -Command "${ps.replace(/"/g, '\\"')}"`,
      { encoding: 'utf8', timeout: 20000, stdio: ['ignore', 'pipe', 'ignore'] });
    const pids = out.split(/\r?\n/).map((s) => s.trim()).filter((s) => /^\d+$/.test(s));
    if (!pids.length) return;
    log(`  Clearing ${pids.length} leftover browser process(es) holding the sign-in profile…`);
    pids.forEach((pid) => {
      try { execSync(`taskkill /PID ${pid} /T /F`, { stdio: 'ignore', timeout: 10000 }); } catch (e) { /* already gone */ }
    });
    // Chromium also leaves a lockfile behind after a hard kill.
    try { fs.rmSync(path.join(profileDir, 'lockfile'), { force: true }); } catch (e) { /* ignore */ }
  } catch (e) {
    // Best effort only — never block a run because cleanup failed.
  }
}

/** Wait for the Ready-to-Invoice table to actually render. */
async function waitForList(page, ms) {
  try { await page.waitForSelector('#readyToInvoice', { timeout: ms }); return true; }
  catch (e) { return false; }
}

async function ensureListLoaded(page, opts = {}) {
  const autoLogin = opts.autoLogin !== false;
  const waitMinutes = opts.waitMinutes || 5;

  await page.goto(CONFIG.listUrl, { waitUntil: 'domcontentloaded' }).catch(() => {});
  // Fullbay serves the LOGIN page at this same URL when the session is gone, so
  // a password box means "signed out" — don't sit waiting for a table that is
  // never going to appear. Only wait for the table when we look signed in.
  if (!(await safe$(page, 'input[type="password"]'))
      && await waitForList(page, 20000)) { await waitForRows(page); return true; }

  // Try automatic sign-in with stored credentials before asking for a human,
  // but never against a single-sign-on screen — see above.
  if (autoLogin && readFullbayCreds()) {
    const ssoOnly = await page.evaluate(() => {
      const t = (document.body && document.body.innerText) || '';
      const hasSso = /continue with microsoft|sign in with microsoft|use microsoft/i.test(t)
        || !!document.querySelector('a[href*="microsoftonline"], a[href*="/sso"], button[data-provider="microsoft"]');
      const hasPw = !!document.querySelector('input[type="password"]');
      return hasSso && !hasPw;
    }).catch(() => false);

    if (ssoOnly) {
      log('  Fullbay is asking for a Microsoft sign-in — that has to be done by hand.');
    } else {
      log('  Attempting automatic Fullbay sign-in…');
      await autoLoginFullbay(page);
      await page.goto(CONFIG.listUrl, { waitUntil: 'domcontentloaded' }).catch(() => {});
      if (await waitForList(page, 30000)) { log('  Signed in automatically.\n'); await waitForRows(page); return true; }
      log('  Automatic sign-in did not complete — waiting for a manual sign-in.');
    }
  }

  // Headless: there is no window for anyone to type into, so waiting 15 minutes
  // for a manual sign-in just hangs the run — and a scheduled run overnight
  // would sit there invisibly until its time limit. Say what is wrong and stop.
  if (CONFIG.headless && MODE !== 'login') {
    log('\n  ──────────────────────────────────────────────');
    log('  Fullbay would not accept the saved sign-in, and this run is headless');
    log('  (no browser window), so nobody can sign in by hand.');
    log('  Open FreeAudit and press "Sign in to Fullbay" once, then run again.');
    log('  ──────────────────────────────────────────────\n');
    return false;
  }

  log('\n  ──────────────────────────────────────────────');
  log('  Please log into Fullbay in the browser window.');
  log('  Use "Continue with Microsoft" if that is how you normally sign in.');
  log('  I will continue automatically once the list loads.');
  log('  ──────────────────────────────────────────────\n');

  const deadline = Date.now() + waitMinutes * 60 * 1000;
  while (Date.now() < deadline) {
    // Waiting for the selector (rather than checking once and reloading) is what
    // gives the AJAX table time to render. Reloading every couple of seconds
    // restarts the load and the table never appears — the page just spins.
    if (await waitForList(page, 8000)) {
      log('  Logged in — list found.\n');
      await waitForRows(page);
      return true;
    }
    // Still on a login screen? DO NOT touch the page — let the person type.
    // Otherwise RELOAD: after a sign-in completes, re-requesting the list URL is
    // what actually picks up the new session. (Checking the URL is useless here —
    // Fullbay serves the login page at the list URL too.)
    const onLogin = await safe$(page, 'input[type="password"]');
    if (!onLogin) {
      await page.goto(CONFIG.listUrl, { waitUntil: 'domcontentloaded' }).catch(() => {});
    }
    await sleep(1500);
  }
  throw new Error('Timed out waiting for login / the Ready-to-Invoice list.');
}

// Try to show all rows on one page (avoids pagination).
async function showAllRows(page) {
  try {
    const sel = await page.$('select[name="readyToInvoice_length"]');
    if (sel) {
      const values = await sel.$$eval('option', (opts) => opts.map((o) => o.value));
      // Pick the largest numeric option (or -1 = "All" if present).
      let best = values.includes('-1') ? '-1' : values.map(Number).filter((n) => !isNaN(n))
        .sort((a, b) => b - a)[0];
      if (best !== undefined) {
        await sel.selectOption(String(best));
        await sleep(CONFIG.slowDownMs + 600);
        await waitForRows(page); // changing length reloads the table
      }
    }
  } catch (e) { /* non-fatal */ }
}

// Read every order from the DataTable's in-memory data. Each row object carries
// a `windowOpen` URL containing the repairOrderId — that's how we get the ID for
// all rows (the visible HTML doesn't show it).
async function readListRows(page) {
  return page.evaluate(() => {
    const jq = window.jQuery || window.$;
    if (!jq || !jq.fn || !jq.fn.dataTable || !jq.fn.dataTable.isDataTable('#readyToInvoice')) return [];
    const data = jq('#readyToInvoice').DataTable().rows().data().toArray();
    return data.map((d, idx) => {
      const m = (d.windowOpen || '').match(/repairOrderId=(\d+)/);
      return {
        idx,
        soNumber: (d.soNumber || '').trim(),
        repairOrderId: m ? m[1] : null,
        customer: d.customer || '',
        unit: d.unit || '',
        serviceWriter: d.serviceWriter || '',
        poNumber: d.poNumber || '',
        poRequired: d.poNumberRequired || '',
        completedDate: d.completedDate || null, // epoch seconds, for weekly billed-hours buckets
      };
    }).filter((r) => /^SO-?\d+/i.test(r.soNumber));
  });
}

/* ----------------------------------------------------------------------------
 * Open one order by navigating directly to its view page (the proven path).
 * Returns true if action-item containers rendered.
 * -------------------------------------------------------------------------- */
async function openOrderById(page, repairOrderId) {
  const url = `${CONFIG.baseUrl}/office/workorder/viewRepairOrder.html?repairOrderId=${repairOrderId}`;
  await page.goto(url, { waitUntil: 'domcontentloaded' }).catch(() => {});
  await page.waitForSelector('.soai-container', { timeout: 20000 }).catch(() => {});
  await sleep(CONFIG.slowDownMs);
  return (await page.$('.soai-container')) !== null;
}

// Fetch the photo file URLs for one action item from Fullbay's editImages endpoint.
async function fetchActionItemPhotoUrls(context, aiId) {
  const limit = CONFIG.imageLimit || 50;
  const url = `${CONFIG.baseUrl}/office/global/editImages.html?classDirectory=workorder&showForCustomer=1` +
    `&tableName=RepairOrderActionItem&primaryKeyId=${aiId}&imageLimit=${limit}&ajax=1`;
  const resp = await context.request.get(url).catch(() => null);
  if (!resp || !resp.ok()) return [];
  const body = await resp.text();
  return photoRefsFrom(body);
}

/*
 * Pull the photo files out of an editImages fragment, each with the moment it
 * was uploaded.
 *
 * Stored files look like /files/<n>/RepairOrderActionItem/<token>.jpg?<ts>, and
 * that `?<ts>` is a unix-seconds UPLOAD time — verified against the files'
 * Last-Modified headers, which it tracks to within 2-3 seconds. It is the only
 * time available: Fullbay strips EXIF on upload, so the downloaded photo itself
 * carries no timestamp at all. Check I reads these to work out how long a drive
 * actually took.
 *
 * Each file appears more than once in the fragment (thumbnail and full size, and
 * sometimes with a trailing escape character), so keep the EARLIEST stamp seen
 * for a given path.
 */
function photoRefsFrom(body) {
  const seen = new Map();
  for (const m of body.matchAll(/["'](\/files\/[^"']+?\.(?:jpe?g|png|webp|gif))(\?\d+)?[^"']*["']/gi)) {
    const url = m[1];
    const ts = m[2] ? parseInt(m[2].slice(1), 10) : 0;
    const prev = seen.get(url);
    if (!prev) seen.set(url, { url, uploadedAt: ts || null });
    else if (ts && (!prev.uploadedAt || ts < prev.uploadedAt)) prev.uploadedAt = ts;
  }
  return [...seen.values()];
}

/*
 * Photos attached to the SERVICE ORDER rather than to an action item. Same
 * endpoint as the action-item photos, with tableName=RepairOrder and the
 * repairOrderId — verified against a live order whose attachment badge said 10
 * and which returned exactly 10 files.
 */
const SO_LEVEL_PHOTO = 'SO';

async function fetchSoPhotoUrls(context, repairOrderId) {
  if (!repairOrderId) return [];
  const limit = CONFIG.imageLimit || 50;
  const url = `${CONFIG.baseUrl}/office/global/editImages.html?classDirectory=workorder&showForCustomer=1`
    + `&tableName=RepairOrder&primaryKeyId=${repairOrderId}&imageLimit=${limit}&ajax=1`;
  const resp = await context.request.get(url).catch(() => null);
  if (!resp || !resp.ok()) return [];
  const body = await resp.text();
  return photoRefsFrom(body);
}

// Fetch the notes/comments on one action item (author, time, text).
async function fetchActionItemNotes(context, aiId) {
  const url = `${CONFIG.baseUrl}/office/workorder/handleRepairOrderActionItem.html`;
  const resp = await context.request.post(url, {
    form: { cmd: 'getListRepairOrderActionItemNote', repairOrderActionItemId: aiId },
  }).catch(() => null);
  if (!resp || !resp.ok()) return [];
  let data; try { data = JSON.parse(await resp.text()); } catch (e) { return []; }
  return ((data && data.list) || []).map((n) => ({
    text: (n.note || '').trim(), author: n.authorName || '', when: n.correctedCreated || n.created || '',
  })).filter((n) => n.text);
}

// Download an image, save it locally (named by its content hash so identical
// photos share one file), and return its SHA-256 + local filename.
async function fetchAndStorePhoto(context, fileUrl, photosDir) {
  const full = fileUrl.startsWith('http') ? fileUrl : CONFIG.baseUrl + fileUrl;
  const r = await context.request.get(full).catch(() => null);
  if (!r || !r.ok()) return null;
  const buf = await r.body().catch(() => null);
  if (!buf || buf.length === 0) return null;
  const hash = crypto.createHash('sha256').update(buf).digest('hex');
  const extM = fileUrl.match(/\.(jpe?g|png|webp|gif)(?:\?|$)/i);
  const ext = extM ? '.' + extM[1].toLowerCase() : '.jpg';
  const localFile = hash + ext;
  const dest = path.join(photosDir, localFile);
  if (!fs.existsSync(dest)) fs.writeFileSync(dest, buf);
  return { hash, localFile };
}

/* ----------------------------------------------------------------------------
 * PROBE MODE — calibration. Log in, open the list, click the first order,
 * and report exactly what was found so we can confirm selectors together.
 * -------------------------------------------------------------------------- */
async function runProbe(page, context) {
  await ensureListLoaded(page);
  await showAllRows(page);
  const rows = await readListRows(page);

  log('═══════════════════════════════════════════════');
  log(' PROBE RESULTS');
  log('═══════════════════════════════════════════════');
  log(` List URL: ${page.url()}`);
  log(` Rows found in Ready-to-Invoice table: ${rows.length}`);
  log(` First few: ${rows.slice(0, 8).map((r) => r.soNumber).join(', ')}`);
  log(` Rows that expose a repair-order-id: ${rows.filter((r) => r.repairOrderId).length} of ${rows.length}`);
  if (!rows.length) { log('\n No rows found — selector/URL needs adjusting.'); return; }

  // --- Diagnostic 0: can we read all repair-order-ids from the DataTable's
  //     internal data (the library keeps full row data in memory)? ---
  const dtProbe = await page.evaluate(() => {
    const jq = window.jQuery || window.$;
    const out = { hasJq: !!jq, isDataTable: false, sample: null, count: 0, keysWithId: [] };
    if (!jq || !jq.fn || !jq.fn.dataTable) return out;
    if (!jq.fn.dataTable.isDataTable('#readyToInvoice')) return out;
    out.isDataTable = true;
    const dt = jq('#readyToInvoice').DataTable();
    const data = dt.rows().data().toArray();
    out.count = data.length;
    out.sample = data[0];
    // Find which fields in a row object look like an id.
    if (data[0] && typeof data[0] === 'object' && !Array.isArray(data[0])) {
      out.keysWithId = Object.keys(data[0]).filter((k) => /id/i.test(k));
    }
    return out;
  });
  log('\n DIAGNOSTIC 0 — DataTable internal data:');
  log('   jQuery present: ' + dtProbe.hasJq + '   is DataTable: ' + dtProbe.isDataTable);
  log('   row count: ' + dtProbe.count);
  log('   id-like keys: ' + JSON.stringify(dtProbe.keysWithId));
  log('   first row raw: ' + JSON.stringify(dtProbe.sample).slice(0, 600));

  // --- Diagnostic 1: what's actually inside the first row? ---
  const rowInfo = await page.$eval('#readyToInvoice tbody tr', (tr) => {
    const attrs = {};
    [...tr.attributes].forEach((a) => { attrs[a.name] = a.value; });
    const a = tr.querySelector('a[href]');
    const firstCell = tr.querySelector('td');
    return {
      rowAttrs: attrs,
      rowOnclick: tr.getAttribute('onclick'),
      anchorHref: a ? a.getAttribute('href') : null,
      firstCellHtml: firstCell ? firstCell.outerHTML.slice(0, 300) : null,
      firstCellOnclick: firstCell ? firstCell.getAttribute('onclick') : null,
    };
  });
  log('\n DIAGNOSTIC 1 — first row internals:');
  log('   row attributes: ' + JSON.stringify(rowInfo.rowAttrs));
  log('   row onclick:    ' + (rowInfo.rowOnclick || '(none)'));
  log('   anchor href:    ' + (rowInfo.anchorHref || '(no <a> in row)'));
  log('   first cell:     ' + (rowInfo.firstCellHtml || '(none)'));

  // --- Diagnostic 2: does clicking open a NEW TAB? ---
  log('\n DIAGNOSTIC 2 — clicking the first row, watching for a new tab...');
  let popup = null;
  const onPage = (p) => { popup = p; };
  context.on('page', onPage);
  const before = page.url();
  await page.locator('#readyToInvoice tbody tr').first().locator('td').first().click({ timeout: 5000 }).catch(() => {});
  await sleep(4000);
  context.off('page', onPage);
  log('   tabs open now: ' + context.pages().length);
  log('   main tab URL:  ' + page.url() + (page.url() === before ? '  (unchanged)' : '  (changed)'));
  if (popup) {
    await popup.waitForLoadState('domcontentloaded').catch(() => {});
    await sleep(2000);
    const cnt = await popup.$$eval('.soai-container', (e) => e.length).catch(() => 0);
    log('   NEW TAB opened: ' + popup.url());
    log('   action-item containers in new tab: ' + cnt);
  } else {
    log('   no new tab opened.');
  }

  // --- Diagnostic 3: does the direct-URL pattern work? ---
  const withId = rows.find((r) => r.repairOrderId);
  if (withId) {
    const testUrl = `https://app.fullbay.com/office/workorder/viewRepairOrder.html?repairOrderId=${withId.repairOrderId}`;
    log(`\n DIAGNOSTIC 3 — trying direct URL for ${withId.soNumber}:`);
    log('   ' + testUrl);
    await page.goto(testUrl, { waitUntil: 'domcontentloaded' }).catch(() => {});
    await page.waitForSelector('.soai-container', { timeout: 12000 }).catch(() => {});
    const cnt = await page.$$eval('.soai-container', (e) => e.length).catch(() => 0);
    log('   landed at: ' + page.url());
    log('   action-item containers found: ' + cnt);
    if (cnt > 0) {
      const so = await page.evaluate(extractServiceOrderInPage);
      log(`   extracted ${so.soNumber} — ${so.actionItems.length} items, ` +
        `${runAudit(so).length} issue(s). Direct-URL approach WORKS.`);
    }
  } else {
    log('\n DIAGNOSTIC 3 — skipped (no repair-order-id available to test).');
  }

  log('\n Probe done. Browser stays open 45s.');
  await sleep(45000);
}

/* ----------------------------------------------------------------------------
 * FULL MODE — audit every order, write HTML report + CSV.
 * -------------------------------------------------------------------------- */
async function runFull(page, context) {
  const t0 = Date.now();
  // Timing on every startup phase. Without it, a slow run is indistinguishable
  // from a stuck one — you just watch a browser sit there.
  const phase = (label, since) => log(`  [${((Date.now() - t0) / 1000).toFixed(1)}s] ${label} took ${((Date.now() - since) / 1000).toFixed(1)}s`);

  let mark = Date.now();
  await ensureListLoaded(page);
  phase('sign-in / list', mark);

  mark = Date.now();
  const allRows = await readListRows(page);
  phase(`reading the list (${allRows.length} orders)`, mark);
  const rows = scopeRows(allRows, (r) => [r.serviceWriter], 'Ready-to-Invoice', true);

  let limit = rows.length;
  if (CONFIG.maxOrders && CONFIG.maxOrders > 0) limit = Math.min(limit, CONFIG.maxOrders);

  const doPhotos = CONFIG.checkDuplicatePhotos !== false;

  // Load the Google Sheet "complete" tracker — live from Google when configured,
  // otherwise from a local .xlsx export (which may be stale).
  let sheet = null;
  if (CONFIG.checkSheetCompletion !== false) {
    mark = Date.now();
    sheet = await loadSheetCompletionMap();
    phase('loading the sheet trackers', mark);
    if (sheet) {
      const src = sheet.live ? 'LIVE Google Sheets' : 'local .xlsx export (may be stale)';
      log(`Sheet tracker [${src}]: ${sheet.map.size} units from ${sheet.tabsUsed.length} tab(s) across ${sheet.files.length} source(s): ${sheet.files.join(', ')}.`);
    } else {
      log('Sheet tracker: no live sheet configured and no .xlsx export found — skipping the "complete in sheet" check.');
    }
  }

  log(`Found ${rows.length} orders in Ready to Invoice. Auditing ${limit}.` +
    (doPhotos ? ' (fingerprinting photos for duplicates)' : '') + '\n');

  const results = [];
  const allPhotos = []; // {soNumber, aiNumber, technician, url, hash, localFile}
  const photosDir = dataPath('photos');
  if (doPhotos) {
    fs.rmSync(photosDir, { recursive: true, force: true }); // fresh each run
    fs.mkdirSync(photosDir, { recursive: true });
  }
  /* One OCR worker for the whole run (Check I reads the trip time off the travel
   * photos). Starting tesseract takes seconds, so a worker per photo would cost
   * more than the audit. */
  /* A second tab for the parts pages, so the order page this loop is reading is
   * never navigated away from underneath it. */
  const partsPage = CONFIG.checkPartQuantities !== false ? await context.newPage().catch(() => null) : null;
  /* A third tab for unit service history, for the same reason as the parts tab.
   * Looked up once per UNIT, not once per order: several orders in a run share a
   * unit, and the answer cannot change mid-run. */
  const historyPage = CONFIG.showLastInspection !== false ? await context.newPage().catch(() => null) : null;
  const lastInspCache = new Map();
  let partsChecked = 0;   // orders whose parts page was read and lined up
  let partsRuled = 0;     // services on those orders that HAVE a quantity rule
  let partsUnread = 0;    // orders whose parts page gave nothing usable
  const ocr = doPhotos ? await mapocr.createReader(log) : null;
  if (ocr && ocr.ok) log('  Reading trip times off travel photos.\n');
  else if (doPhotos) log('  Drive-time check is off on this copy — reinstall FreeAudit to switch it on.\n');
  for (let i = 0; i < limit; i++) {
    const r = rows[i];
    process.stdout.write(`  [${i + 1}/${limit}] ${r.soNumber} ... `);
    if (!r.repairOrderId) {
      log('no order id — skipped');
      results.push({ soNumber: r.soNumber, url: '', error: 'No order id found in list', findings: [] });
      continue;
    }
    try {
      const ok = await openOrderById(page, r.repairOrderId);
      if (!ok) {
        log('no action items on page — skipped');
        results.push({ soNumber: r.soNumber, url: page.url(), error: 'Order page had no action items', findings: [] });
      } else {
        const so = await page.evaluate(extractServiceOrderInPage);
        if (!so.soNumber) so.soNumber = r.soNumber;
        so.poNumber = r.poNumber; // PO comes from the list data
        // No writer on the list row: decide on the techs assigned on the order.
        if (TECHS && !techfilter.isPerson(r.serviceWriter)
          && !techfilter.matches(TECHS, so.actionItems.map((a) => a.technician))) {
          log('not one of the selected techs — skipped');
          continue;
        }

        // Fetch notes/comments FIRST and attach to each action item, so the checks
        // (especially "No Parts") can read what the note actually says.
        const notes = [];
        if (CONFIG.includeNotes !== false) {
          so.actionItems.forEach((ai) => { if (!ai.noteCount || ai.noteCount <= 0) ai.notes = []; });
          const withNotes = so.actionItems.filter((ai) => ai.noteCount > 0);
          await mapLimit(withNotes, 6, async (ai) => {
            const list = await fetchActionItemNotes(context, ai.id);
            ai.notes = list;
            list.forEach((n) => notes.push({ aiNumber: ai.number || ai.id, ...n }));
          });
        }

        const findings = runAudit(so, {
          inspectionSoPhotoMin: CONFIG.inspectionSoPhotoMin,
          mtPo: needsMtPo(so.customerName, r.customer),
        });
        const technicians = [...new Set(so.actionItems.map((a) => a.technician).filter(Boolean))];

        // Service-call identifier: real "Service Call (In/Out Hours)", NOT "Drive to unit (Service Call)".
        const serviceCall = so.actionItems.some((a) => isServiceCall(a.originalNote));
        // The Google-sheet tracker is for INSPECTION completion only, so Check G applies
        // ONLY to inspection orders (BIT, DOT/PM, PM Only). Service calls and pure repairs
        // aren't on the tracker and must NOT be flagged. (Vorto Check H applies to every 5F order.)
        const hasInspection = so.actionItems.some((a) => classify(a.originalNote).isInspection);
        /* The inspection wording on THIS order, which is what says whether the
         * unit is on California's 90-day BIT cycle or an annual DOT/FHWA one. */
        const inspectionText = so.actionItems
          .filter((a) => classify(a.originalNote).isInspection)
          .map((a) => a.originalNote || '').join(' | ');

        // Check G — is this unit marked complete in the current-year tracker tabs?
        const unitNum = so.unitNumber || r.unit;
        let sheetComplete; let sheetStatus;
        /* Kept beyond Check G: the row also carries this unit's annual DOT
         * expiry, which the inspection section below reads. */
        let sheetEntry = null;
        if (sheet) {
          const entry = lookupUnit(sheet, unitNum);
          sheetEntry = entry;
          sheetComplete = !!(entry && entry.complete);
          /* "Not found" is only an answer when we actually read every tracker.
           * When one was skipped (an API quota trip drops a whole tracker), the
           * unit may well be sitting in the one we could not open — so say
           * UNVERIFIED and do not hold the order back for it. Reporting that as
           * "not found" produced 24 bogus findings against a correct sheet. */
          const unverified = !entry && !!(sheet.failed && sheet.failed.length);
          sheetStatus = entry ? entry.status : (unverified ? 'Unverified' : 'Not found');
          if (!sheetComplete && hasInspection) {
            const unread = unverified ? sheet.failed.map((f) => f.name).join(', ') : '';
            findings.push({
              check: 'G',
              severity: unverified ? 'info' : 'warning',
              title: unverified ? 'Tracker could not be read — completion unverified' : 'Unit not marked complete in tracker',
              detail: entry
                ? `Unit ${unitNum} shows "${entry.status}" in tab "${entry.tab}" — Fullbay has it at Ready to Invoice.`
                : unverified
                  ? `Unit ${unitNum} is not in the trackers that were read, but ${sheet.failed.length} could not be opened this run (${unread}). This is NOT evidence the unit is missing — re-run to confirm.`
                  : `Unit ${unitNum} was not found in any ${sheet.year} tab of the tracker.`,
            });
          }
        }

        /* When was this unit last inspected, not counting this order?
         *
         * Only for orders that actually bill an inspection — that is where
         * billing a second one by mistake is possible, and it keeps the run from
         * loading a history page for every repair order.
         *
         * A failure here is reported as unknown and never as "no inspections":
         * a blank that reads as "never inspected" is exactly how the Albany
         * report went out wrong. */
        let lastInsp = null;
        if (historyPage && hasInspection && CONFIG.showLastInspection !== false) {
          const key = so.customerUnitId || ('unit:' + unitNum);
          if (lastInspCache.has(key)) {
            lastInsp = lastInspCache.get(key);
          } else {
            try {
              lastInsp = await inspections.lastInspection(historyPage, CONFIG.baseUrl, so.customerUnitId, {
                excludeSo: so.soNumber || r.soNumber,
                excludeRepairOrderId: r.repairOrderId,
              });
            } catch (e) {
              lastInsp = { known: false, why: e.message };
            }
            lastInspCache.set(key, lastInsp);
          }
        }

        /* Each programme this unit is on, judged against its own clock. A
         * California unit is on two — a 90-day BIT and the annual DOT — so one
         * line cannot answer for both: it would either hide an overdue annual
         * or call a BIT a double bill for being due. */
        const inspectionPrograms = inspections.programStatus(lastInsp, inspectionText, CONFIG, sheetEntry);
        /* Only for an order whose inspection names no programme and whose unit
         * has none in its history either, where there is no cadence to judge
         * against at all. */
        let inspectionDue = null;
        if (!inspectionPrograms.length && lastInsp && lastInsp.known && lastInsp.last) {
          inspectionDue = inspections.dueState(
            inspectionText + ' ' + (lastInsp.last.service || ''),
            lastInsp.last.daysAgo, CONFIG,
          );
        }

        results.push({
          soNumber: so.soNumber, url: page.url(), repairOrderId: r.repairOrderId,
          customerName: so.customerName || r.customer, unitNumber: unitNum,
          customerUnitId: so.customerUnitId || '',
          serviceWriter: r.serviceWriter || '', technicians, poNumber: r.poNumber,
          sheetComplete, sheetStatus, notes, serviceCall, lastInspection: lastInsp,
          inspectionPrograms, inspectionDue,
          actionItemCount: so.actionItems.length, findings,
          // What each action item was FOR, keyed by its number. The photo viewer
          // shows this beside the image — "AI 3" alone doesn't say whether you
          // are looking at a brake job or a marker light.
          // Strip the "Add Address" link text the scraper picks up from the cell
          // next to the service ("Drive to unitAdd Address"). Display only —
          // originalNote itself is left alone, because every check matches on it.
          aiServices: Object.fromEntries(
            so.actionItems.map((ai) => [
              String(ai.number || ai.id),
              String(ai.originalNote || '').replace(/\s*Add\s+Address\s*$/i, '').trim(),
            ])
          ),
        });

        // What OCR read off each travel item's photos, keyed by action-item number.
        const driveReadings = {};

        // Download photos: save each locally (for the report) and fingerprint it.
        // Photo-URL lookups and the downloads themselves run concurrently (capped),
        // which is the biggest per-order speedup for orders with many photos.
        let photoCt = 0;
        if (doPhotos) {
          const withPhotos = so.actionItems.filter((ai) => ai.photoCount > 0);
          const urlLists = await mapLimit(withPhotos, 6, (ai) => fetchActionItemPhotoUrls(context, ai.id));
          const tasks = [];
          withPhotos.forEach((ai, k) => (urlLists[k] || []).forEach((u) => tasks.push({ ai, u })));
          const saved = await mapLimit(tasks, 6, async (t) => {
            const s = await fetchAndStorePhoto(context, t.u.url, photosDir);
            return s ? { ai: t.ai, url: t.u.url, uploadedAt: t.u.uploadedAt, hash: s.hash, localFile: s.localFile } : null;
          });
          for (const s of saved) {
            if (!s) continue;
            allPhotos.push({ soNumber: so.soNumber, aiNumber: s.ai.number || s.ai.id, technician: s.ai.technician || '', url: s.url, uploadedAt: s.uploadedAt, hash: s.hash, localFile: s.localFile });
            photoCt++;
          }

          /* Read the trip time off the travel items' photos (Check I). Only those
           * items are OCR'd — running tesseract over every repair photo would add
           * minutes to the audit for nothing. */
          if (ocr && ocr.ok) {
            const driveSaved = saved.filter((s) => s && DRIVE_ITEM_RE.test(s.ai.originalNote || ''));
            for (const s of driveSaved) {
              const key = String(s.ai.number || s.ai.id);
              const r = await ocr.read(path.join(photosDir, s.localFile));
              const prev = driveReadings[key];
              const count = (prev ? prev.photoCount : 0) + 1;
              // Several photos on one item: keep the shortest trip time read, and
              // remember we looked even when nothing could be read.
              const better = r && r.minutes != null
                && (!prev || prev.minutes == null || r.minutes < prev.minutes);
              driveReadings[key] = better
                ? { minutes: r.minutes, all: r.all, file: s.localFile, photoCount: count }
                : { ...(prev || { minutes: null, all: [] }), photoCount: count };
            }
          }

          /* Photos attached to the ORDER as a whole, not to any action item —
           * the inspection set (front, back, sides, grease points, landing gear,
           * mudflaps, tyres) normally lives here. These were previously only
           * COUNTED, never fetched, so they never appeared in the report and the
           * duplicate-photo check could not see one reused across orders. */
          const soUrls = await fetchSoPhotoUrls(context, r.repairOrderId);
          const soSaved = await mapLimit(soUrls, 6, async (u) => {
            const s = await fetchAndStorePhoto(context, u.url, photosDir);
            return s ? { url: u.url, uploadedAt: u.uploadedAt, hash: s.hash, localFile: s.localFile } : null;
          });
          for (const s of soSaved) {
            if (!s) continue;
            allPhotos.push({
              soNumber: so.soNumber,
              aiNumber: SO_LEVEL_PHOTO,       // marks it as belonging to the order
              technician: '',                  // order-level photos have no tech
              url: s.url, uploadedAt: s.uploadedAt, hash: s.hash, localFile: s.localFile,
            });
            photoCt++;
          }
        }

        /* Check J — do the parts billed match the quantity the service names?
         *
         * Read from the parts page, which is the only place parts appear at all.
         * Skipped unless the service names and the parts blocks line up: the
         * blocks are matched to services BY ORDER, so a disagreement means parts
         * could be credited to the wrong service, and a blocker raised off that
         * would hold up a correct order. Staying quiet is the safe failure. */
        if (partsPage && CONFIG.checkPartQuantities !== false) {
          try {
            const pdata = await partsLib.readOrderParts(partsPage, CONFIG.baseUrl, r.repairOrderId);
            if (pdata.blocks.length && pdata.blocks.length === pdata.names.length) {
              partsChecked++;
              partsRuled += pdata.names.filter((n) => partsLib.expectationFor(n)).length;
              partsLib.partQuantityProblems(pdata).forEach((p) => {
                findings.push({
                  check: 'J', severity: 'blocker',
                  title: `Parts do not match "${p.service}"`,
                  detail: `${p.service} calls for ${p.want} ${p.want === 1 ? p.label : p.plural}, `
                    + `but ${p.got === 0 ? 'none are' : p.got + ' ' + (p.got === 1 ? 'is' : 'are')} on the order.`,
                });
              });
            } else {
              // Counted, not printed: a per-order line here would bury the run log.
              partsUnread++;
            }
          } catch (e) { partsUnread++; }
        }

        // Check I — hours billed for travel against the trip time on the photo.
        // Outside the photo block on purpose: an item with NO photo still needs
        // reporting, and that is exactly the case doPhotos=false would hide.
        // Only when OCR actually ran. An install that picked up this code by
        // auto-update has no tesseract (a new dependency needs a fresh
        // installer), and without it every travel item would be reported as
        // having no photo when it plainly has one.
        if (ocr && ocr.ok) driveTimeFindings(so, driveReadings).forEach((f) => findings.push(f));
        log(`${so.actionItems.length} items, ${findings.length} issue(s)` + (doPhotos ? `, ${photoCt} photos` : ''));
      }
    } catch (e) {
      log(`ERROR: ${e.message}`);
      results.push({ soNumber: r.soNumber, url: page.url(), error: e.message, findings: [] });
    }
    await sleep(CONFIG.slowDownMs);
  }

  // --- Cross-order pass: flag duplicate PO numbers (same PO on >1 order) ---
  const poMap = {};
  results.forEach((r) => {
    const po = (r.poNumber || '').trim();
    if (!po) return;
    (poMap[po] = poMap[po] || []).push(r.soNumber);
  });
  results.forEach((r) => {
    const po = (r.poNumber || '').trim();
    if (po && poMap[po].length > 1) {
      const others = poMap[po].filter((s) => s !== r.soNumber);
      r.findings.push({
        check: 'E', severity: 'blocker',
        title: 'Duplicate PO number',
        detail: 'PO "' + po + '" is also used on: ' + others.join(', ') + '. Each order should have its own PO.',
      });
    }
  });

  // --- Cross-order pass: flag the SAME photo reused on DIFFERENT service orders ---
  // (Reuse within a single order is intentionally ignored.)
  /* Travel photos are left out of this entirely. A drive or parts run carries a
   * maps screenshot of the route, and the same trips recur constantly — the same
   * facilities, the same parts stores, the same tire shops — so an identical
   * screenshot across two orders is normal rather than a reused photo. Including
   * them guaranteed a blocker on honest work. */
  const serviceOf = (p) => {
    const r = results.find((rr) => rr.soNumber === p.soNumber);
    return (r && r.aiServices && r.aiServices[String(p.aiNumber)]) || '';
  };
  const hashMap = {};
  allPhotos
    .filter((p) => !DRIVE_ITEM_RE.test(serviceOf(p)))
    .forEach((p) => { (hashMap[p.hash] = hashMap[p.hash] || []).push(p); });
  const dupInfo = {}; // hash -> [distinct SOs] for photos reused across orders
  Object.entries(hashMap).forEach(([h, group]) => {
    const sos = [...new Set(group.map((p) => p.soNumber))];
    if (sos.length > 1) dupInfo[h] = sos;
  });
  // One finding per affected order, listing the OTHER orders sharing its photo.
  Object.keys(dupInfo).forEach((h) => {
    const sos = dupInfo[h];
    sos.forEach((soNum) => {
      const mine = hashMap[h].filter((p) => p.soNumber === soNum);
      const aiNums = [...new Set(mine.map((p) => p.aiNumber))];
      const others = sos.filter((s) => s !== soNum);
      const r = results.find((rr) => rr.soNumber === soNum);
      if (!r) return;
      // Don't add the same other-order list twice for one order.
      const dupKey = 'F|' + others.join(',') + '|' + aiNums.join(',');
      r._dupKeys = r._dupKeys || new Set();
      if (r._dupKeys.has(dupKey)) return;
      r._dupKeys.add(dupKey);
      r.findings.push({
        check: 'F', severity: 'blocker', technician: mine[0].technician,
        title: 'Reused photo on ' + (aiNums.length > 1 ? 'Action Items ' + aiNums.join(', ') : 'Action Item ' + aiNums[0]),
        detail: 'A photo on this order is the exact same image used on: ' + others.join(', ') +
          '. Same photo across different service orders.',
      });
    });
  });
  results.forEach((r) => { delete r._dupKeys; r.photos = allPhotos.filter((p) => p.soNumber === r.soNumber); });
  log(`Photo fingerprints: ${allPhotos.length} photos, ${Object.keys(dupInfo).length} reused across orders.`);
  if (ocr) await ocr.close(); // tesseract holds worker processes open
  if (partsPage) await partsPage.close().catch(() => {});
  if (historyPage) await historyPage.close().catch(() => {});
  /* Say what the parts check actually did. "Nothing was wrong" and "it never ran"
   * look identical in a report, and the difference matters when this is the thing
   * holding invoices back. */
  if (CONFIG.checkPartQuantities !== false) {
    log(`Part quantities: read ${partsChecked} order(s), ${partsRuled} service(s) with a quantity rule`
      + (partsUnread ? `, ${partsUnread} order(s) could not be read` : '') + '.');
  }

  // --- Check H — is each order's MT (PO) resolved in the Vorto portal? ---
  // LIVE read: drives the real portal each run (no cached copy to go stale).
  // One batched browser session checks every MT. If the Vorto sign-in has
  // expired we log it loudly and mark nothing, rather than guess.
  //
  // Vorto tickets are 5F's (their MTs come from Vorto), so only 5F orders — and
  // orders whose customer could not be read — are checked; see needsMtPo. Every
  // one of them gets a Vorto answer on the report, including "not checked" with
  // the reason, so a 5F order never silently goes without one.
  if (CONFIG.checkVortoResolved !== false) {
    const unitOf = (r) => (r.unitNumber || '').trim();
    const mtOf = (r) => (r.poNumber || '').trim();
    const fiveF = results.filter((r) => !r.error && needsMtPo(r.customerName));
    // Check any 5F order that has a unit number or a valid-looking MT (PO).
    const checkable = fiveF.filter((r) => unitOf(r) || /^MT-[A-Za-z0-9]{6,}$/i.test(mtOf(r)));
    fiveF.filter((r) => !checkable.includes(r)).forEach((r) => {
      r.vorto = { where: 'unchecked', why: 'no unit number or MT on the order' };
    });
    if (checkable.length) {
      log(`Vorto portal: checking ${checkable.length} 5F order(s) live (by unit / MT)…`);
      /* One failed read used to cost every 5F order its answer for the whole run
       * (a scheduled run at night came back "not checked" on all 44 while the
       * portal read fine minutes later). A portal hiccup is usually brief, so
       * try twice more before giving up. A sign-in problem is not retried —
       * waiting does not fix it. */
      const items = checkable.map((r) => ({ unit: unitOf(r), mt: mtOf(r) }));
      const attempt = async () => {
        try { return await vorto.lookupOrders(items); } catch (e) { return { available: false, error: e.message }; }
      };
      let v = await attempt();
      for (let i = 1; i <= 2 && !v.available && !v.authNeeded; i++) {
        log(`Vorto portal: read failed (${v.error}) — retrying in 20 s (${i} of 2)…`);
        await sleep(20000);
        v = await attempt();
      }
      if (!v.available) {
        log(`Vorto portal: COULD NOT CHECK — ${v.authNeeded ? 'not signed in (use "Sign in to Vorto")' : v.error}. No orders were marked unresolved.`);
        const why = v.authNeeded ? 'not signed in to Vorto'
          : 'the Vorto portal could not be read (' + String(v.error || 'unknown error').split('\n')[0].slice(0, 200) + ')';
        checkable.forEach((r) => { r.vorto = { where: 'unchecked', why }; r.vortoResolved = null; });
      } else {
        let flagged = 0;
        for (const r of checkable) {
          const info = v.results[vorto.orderKey(unitOf(r), mtOf(r))];
          r.vorto = info || null;
          // Flat aliases for the FLSS portal, which reads `vortoResolved` /
          // `vortoStatus` if they are present. Without these, check H shows up in
          // the portal as findings with no supporting portal state.
          r.vortoResolved = info ? !!info.resolved : null;
          r.vortoStatus = info ? (info.status || info.where || '') : '';
          if (info && !info.resolved) {
            flagged++;
            const isOpen = info.where === 'open';
            r.findings.push({
              check: 'H', severity: isOpen ? 'blocker' : 'warning',
              title: isOpen ? 'Ticket not resolved in Vorto' : 'Unit/MT not found in Vorto',
              detail: isOpen
                ? `Unit ${unitOf(r)} is still OPEN in Vorto (ticket ${info.portalMt}, status "${info.status}") — resolve it before invoicing.`
                : `Neither unit ${unitOf(r)} nor PO ${mtOf(r) || '(none)'} matched a resolved ticket in the Vorto portal (searched Resolved + Open, deferrable included).`,
            });
          }
          // The MT matched, but Vorto has it on a different unit: the unit on the
          // Fullbay order is most likely mistyped (or the MT belongs to another
          // truck). Flagged whether or not the ticket is resolved.
          if (info && info.unitMismatch) {
            if (info.resolved) flagged++;
            r.findings.push({
              check: 'H', severity: 'blocker',
              title: 'Unit number mismatch with Vorto',
              detail: `The MT number (${info.portalMt || mtOf(r)}) is correct, but it is assigned to unit ${info.portalUnit} in Vorto. This service order has unit ${unitOf(r)} selected in Fullbay. Please update the unit on the service order before invoicing.`,
            });
          }
        }
        log(`Vorto portal: ${flagged} order(s) not resolved (of ${checkable.length} checked).`);
      }
    }
  }

  // --- Open service orders: the second section of the audit ---
  let openOrders = [];
  if (CONFIG.auditOpenSos !== false) {
    const mk = Date.now();
    try {
      openOrders = await auditOpenSos(page);
      fs.writeFileSync(dataPath('open-sos.json'),
        JSON.stringify({ generatedAt: new Date().toISOString(), orders: openOrders }, null, 2), 'utf8');
    } catch (e) {
      log('Open SOs: section failed — ' + e.message);
    }
    phase('auditing open orders', mk);
  }

  // Record this run for the week-by-week scorecard. Never let a scorecard
  // problem cost us the report, so it is best-effort and comes first only in the
  // sense that it reads `results` before the writers touch anything.
  try {
    if (require('./scorecard').recordRun(results, new Date(), 'audit')) log('Scorecard: run recorded.');
  } catch (e) { log('Scorecard: could not record this run — ' + e.message); }

  writeCsv(results);
  writeJson(results, dupInfo, allPhotos);
  writeHtml(results, dupInfo, openOrders);
  const totalFindings = results.reduce((n, r) => n + r.findings.length, 0);
  const flaggedOrders = results.filter(holdsBack).length;

  // --- Impact summary for the FreeAudit dashboard ---
  const byCheck = {};
  results.forEach((r) => r.findings.forEach((f) => { byCheck[f.check] = (byCheck[f.check] || 0) + 1; }));
  const minsPerOrder = CONFIG.manualMinutesPerOrder || 8;

  const summary = {
    timestamp: new Date().toISOString(),
    ordersChecked: results.length,
    flaggedOrders,
    cleanOrders: results.length - flaggedOrders,
    totalFindings,
    blockers: results.reduce((n, r) => n + r.findings.filter((f) => f.severity === 'blocker').length, 0),
    byCheck,
    photos: allPhotos.length,
    duplicatePhotos: Object.keys(dupInfo).length,
    estMinutesSaved: results.length * minsPerOrder,
    manualMinutesPerOrder: minsPerOrder,
    runSeconds: Math.round((Date.now() - t0) / 1000),
    techs: TECHS ? TECHS.names : 'all',
  };
  fs.writeFileSync(dataPath('audit-summary.json'), JSON.stringify(summary, null, 2), 'utf8');

  const advisoryCount = results.reduce((n, r) => n + r.findings.filter(isAdvisory).length, 0);
  log(`\nDone. ${flaggedOrders} of ${results.length} orders have issues (${totalFindings - advisoryCount} findings`
    + (advisoryCount ? `, plus ${advisoryCount} drive-time note${advisoryCount === 1 ? '' : 's'} that do not hold an order back` : '')
    + ').');
  log('Reports written: audit-report.html  and  audit-results.csv');
}

/* ----------------------------------------------------------------------------
 * PHOTOS MODE — investigation. Open a few orders and dump everything about
 * their photos/attachments so we can see how Fullbay labels before/after/paperwork.
 * Writes the dump to photo-investigation.json for review.
 * -------------------------------------------------------------------------- */
async function runPhotoProbe(page, context) {
  await ensureListLoaded(page);
  const rows = await readListRows(page);
  // Look at a spread of orders, preferring inspection-titled ones (likely to have checklists).
  const sample = rows.slice(0, 6);
  log(`Investigating photos on ${sample.length} orders...\n`);

  const dump = [];
  for (const r of sample) {
    if (!r.repairOrderId) continue;
    const ok = await openOrderById(page, r.repairOrderId);
    if (!ok) { log(`  ${r.soNumber}: no action items`); continue; }

    // Try to reveal photos: click any attachment/image buttons so thumbnails render.
    const buttons = await page.$$('[id*="ImageButton" i], [class*="attach" i] button, [class*="image" i] a, .soai-container [class*="camera" i]');
    for (const b of buttons.slice(0, 4)) { await b.click({ timeout: 1500 }).catch(() => {}); await sleep(300); }
    await sleep(800);

    const info = await page.evaluate(() => {
      const trim = (s) => (s || '').toString().trim().slice(0, 120);
      const isReal = (src) => src && src.indexOf('data:') !== 0 &&
        !/loading|spinner|placeholder|icon|logo|favicon|user-placeholder/i.test(src) &&
        (/\.(png|jpe?g|gif|webp)/i.test(src) || /image|attachment|photo|document/i.test(src));
      const out = { soAttachmentBadge: trim((document.querySelector('#roImageButtonBadge') || {}).textContent), actionItems: [], pageKeywords: [] };

      document.querySelectorAll('.soai-container').forEach((c) => {
        const idM = (c.id || '').match(/repairOrderActionItemContainer(\d+)/);
        if (!idM) return;
        const countEl = c.querySelector('[id^="actionItemImageCount"]');
        const imgs = [...c.querySelectorAll('img')].filter((im) => isReal(im.getAttribute('src')))
          .map((im) => ({ src: trim(im.getAttribute('src')), alt: trim(im.getAttribute('alt')), title: trim(im.getAttribute('title')) }));
        // Containers that might carry a caption/category label near a photo.
        const labels = [...c.querySelectorAll('[class*="attach" i],[class*="image" i],[class*="photo" i],[class*="caption" i],[class*="document" i],figcaption')]
          .map((e) => ({ tag: e.tagName, cls: trim(e.className), id: trim(e.id), txt: trim(e.textContent) }))
          .filter((e) => e.txt).slice(0, 12);
        out.actionItems.push({ id: idM[1], count: countEl ? trim(countEl.textContent) : null, imgCount: imgs.length, imgs: imgs.slice(0, 12), labels });
      });

      // Scan the whole page text for the words we care about.
      const body = (document.body.innerText || '').toLowerCase();
      ['before', 'after', 'paperwork', 'checklist', 'inspection', 'signature', 'document', 'category'].forEach((k) => {
        if (body.indexOf(k) > -1) out.pageKeywords.push(k);
      });
      return out;
    });
    info.soNumber = r.soNumber;
    dump.push(info);
    const totalImgs = info.actionItems.reduce((n, a) => n + a.imgCount, 0);
    log(`  ${r.soNumber}: badge=${info.soAttachmentBadge || '0'}, ${info.actionItems.length} items, ${totalImgs} photos in DOM, keywords: [${info.pageKeywords.join(', ')}]`);
    await sleep(CONFIG.slowDownMs);
  }

  fs.writeFileSync(dataPath('photo-investigation.json'), JSON.stringify(dump, null, 2), 'utf8');
  log('\nFull detail written to photo-investigation.json');
  log('Browser stays open 20s.');
  await sleep(20000);
}

/* ----------------------------------------------------------------------------
 * VIEWER MODE — open Fullbay's attachment viewer on one order that has photos,
 * and capture the real photo URLs (over the network) plus any caption/category
 * text. This tells us how before/after/paperwork are identified and gives us the
 * URLs we'd hash for duplicate detection.
 * -------------------------------------------------------------------------- */
async function runViewerProbe(page, context) {
  await ensureListLoaded(page);
  const rows = await readListRows(page);

  // Capture every image the page loads over the network.
  const netImages = [];
  page.on('response', (resp) => {
    const ct = resp.headers()['content-type'] || '';
    const u = resp.url();
    if (/^image\//i.test(ct) && !/svg/i.test(ct) &&
        !/icon|logo|sprite|placeholder|favicon|user-placeholder/i.test(u)) {
      netImages.push({ url: u.slice(0, 220), ct });
    }
  });

  // Find an order that actually has photos.
  let target = null;
  for (const r of rows.slice(0, 10)) {
    if (!r.repairOrderId) continue;
    if (!(await openOrderById(page, r.repairOrderId))) continue;
    const badge = await page.$eval('#roImageButtonBadge', (e) => e.textContent.trim()).catch(() => '0');
    const counts = await page.$$eval('[id^="actionItemImageCount"]', (els) => els.map((e) => e.textContent.trim()));
    if ((parseInt(badge, 10) || 0) > 0 || counts.some((c) => (parseInt(c, 10) || 0) > 0)) { target = r; break; }
  }
  if (!target) { log('No order with photos found in the first 10.'); return; }
  log(`Opening photos on ${target.soNumber}...`);

  netImages.length = 0; // only keep images loaded from here on

  // Try to open the SO-level attachments viewer, then the first action item's photos.
  const triggers = ['#roImageButton', '[id*="roImageButton"]', '[id^="actionItemImageCount"]',
    '[class*="camera" i]', '[class*="attachment" i] a', '[class*="image" i] a'];
  for (const sel of triggers) {
    const el = await page.$(sel);
    if (el) { await el.click({ timeout: 2000 }).catch(() => {}); await sleep(2500); }
  }
  await sleep(2000);

  const domDump = await page.evaluate(() => {
    const trim = (s) => (s || '').toString().trim().slice(0, 160);
    const imgs = [];
    document.querySelectorAll('img').forEach((im) => {
      const s = im.getAttribute('src') || '';
      if (s && s.indexOf('data:') !== 0 &&
          /(amazonaws|fullbay|attachment|repairorder|\.jpe?g|\.png|\.webp)/i.test(s) &&
          !/icon|logo|placeholder|user-placeholder|favicon/i.test(s)) {
        imgs.push({ src: trim(s), alt: trim(im.getAttribute('alt')), title: trim(im.getAttribute('title')) });
      }
    });
    const cats = [...document.querySelectorAll('[class*="categ" i],[class*="caption" i],[class*="tab" i],figcaption,select option,label')]
      .map((e) => trim(e.textContent)).filter(Boolean).slice(0, 50);
    return { domImages: imgs.slice(0, 50), captionsAndCategories: [...new Set(cats)] };
  });

  const dump = { soNumber: target.soNumber, ...domDump, networkImages: netImages.slice(0, 80) };
  fs.writeFileSync(dataPath('viewer-investigation.json'), JSON.stringify(dump, null, 2), 'utf8');
  log(`Captured ${dump.networkImages.length} image responses, ${dump.domImages.length} photo <img> in DOM.`);
  log('Detail in viewer-investigation.json. Browser stays open 30s so you can open a photo to compare.');
  await sleep(30000);
}

/* ----------------------------------------------------------------------------
 * AIHTML MODE — dump one action item's HTML and capture the network calls fired
 * when its photos open, so we can find how to reach the photo files for hashing.
 * -------------------------------------------------------------------------- */
async function runAiHtmlProbe(page, context) {
  await ensureListLoaded(page);
  const rows = await readListRows(page);

  const netCalls = [];
  page.on('request', (req) => {
    const u = req.url();
    if (/attachment|image|photo|document|gallery|getImages|listImages|repairOrderImage|file|s3|amazonaws/i.test(u) &&
        !/\.css|\.js$|pendo|intercom|googleapis|gstatic/i.test(u)) {
      netCalls.push({ method: req.method(), url: u.slice(0, 240) });
    }
  });

  // Find an order with an action item that has photos.
  let found = null;
  for (const r of rows.slice(0, 12)) {
    if (!r.repairOrderId) continue;
    if (!(await openOrderById(page, r.repairOrderId))) continue;
    const counts = await page.$$eval('[id^="actionItemImageCount"]', (els) =>
      els.map((e) => ({ id: e.id, n: parseInt(e.textContent.trim(), 10) || 0 })));
    const withPhoto = counts.find((c) => c.n > 0);
    if (withPhoto) { found = { r, countId: withPhoto.id }; break; }
  }
  if (!found) { log('No action item with photos found in first 12 orders.'); return; }
  log(`Found photos on ${found.r.soNumber} (${found.countId}). Dumping structure...`);

  netCalls.length = 0;
  // Click the photo-count element and its clickable ancestors to open the gallery.
  const countEl = await page.$('#' + found.countId);
  if (countEl) {
    await countEl.click({ timeout: 2000 }).catch(() => {});
    await sleep(1500);
    const anc = await page.evaluateHandle((id) => {
      const el = document.getElementById(id);
      return el ? (el.closest('a,button,[onclick],[data-toggle],.clickable') || el.parentElement) : null;
    }, found.countId);
    if (anc) { await anc.asElement()?.click({ timeout: 2000 }).catch(() => {}); await sleep(1500); }
  }
  await sleep(2000);

  // Dump the action item's HTML (trimmed) + what images are now in the DOM.
  const dump = await page.evaluate((countId) => {
    const el = document.getElementById(countId);
    const container = el ? el.closest('.soai-container') : null;
    let html = container ? container.outerHTML : '(container not found)';
    // Strip long data: URIs and scripts to keep it readable.
    html = html.replace(/data:[^"')\s]{60,}/g, 'data:[...]').replace(/<script[\s\S]*?<\/script>/gi, '');
    const imgs = [...document.querySelectorAll('img')]
      .map((im) => im.getAttribute('src') || '')
      .filter((s) => s && s.indexOf('data:') !== 0 && /(amazonaws|attachment|repairorder|fullbay.*\/image|\.jpe?g|\.png|\.webp)/i.test(s) && !/icon|logo|placeholder|dashboard|MOTOR/i.test(s));
    return { html: html.slice(0, 8000), photoImgs: imgs.slice(0, 30) };
  }, found.countId);

  fs.writeFileSync(dataPath('ai-html-dump.html'), dump.html, 'utf8');
  fs.writeFileSync(dataPath('ai-network-dump.json'),
    JSON.stringify({ soNumber: found.r.soNumber, photoImgs: dump.photoImgs, networkCalls: netCalls.slice(0, 60) }, null, 2), 'utf8');
  log(`Wrote ai-html-dump.html and ai-network-dump.json. Photo <img> found: ${dump.photoImgs.length}, network calls: ${netCalls.length}.`);
  log('Browser stays open 30s.');
  await sleep(30000);
}

/* ----------------------------------------------------------------------------
 * IMGAPI MODE — fetch the editImages.html data endpoint for an action item that
 * has photos and dump what it returns, so we can see the real image URLs.
 * -------------------------------------------------------------------------- */
async function runImgApiProbe(page, context) {
  await ensureListLoaded(page);
  const rows = await readListRows(page);

  // Find an action item id that has photos.
  let aiId = null; let soNum = null;
  for (const r of rows.slice(0, 12)) {
    if (!r.repairOrderId) continue;
    if (!(await openOrderById(page, r.repairOrderId))) continue;
    aiId = await page.evaluate(() => {
      for (const c of document.querySelectorAll('.soai-container')) {
        const badge = c.querySelector('[id^="actionItemImageCount"]');
        const n = badge ? (parseInt(badge.textContent.trim(), 10) || 0) : 0;
        const idM = (c.id || '').match(/repairOrderActionItemContainer(\d+)/);
        if (n > 0 && idM) return idM[1];
      }
      return null;
    });
    if (aiId) { soNum = r.soNumber; break; }
  }
  if (!aiId) { log('No action item with photos found.'); return; }
  log(`Fetching photo endpoint for ${soNum}, action item ${aiId}...`);

  const url = `${CONFIG.baseUrl}/office/global/editImages.html?classDirectory=workorder&showForCustomer=1` +
    `&tableName=RepairOrderActionItem&primaryKeyId=${aiId}&imageLimit=50&ajax=1`;
  const resp = await context.request.get(url);
  const body = await resp.text();
  fs.writeFileSync(dataPath('img-api-dump.html'), body, 'utf8');

  // Pull out any image-ish URLs from the returned HTML.
  const urls = [...body.matchAll(/(?:src|href|data-[\w-]*)\s*=\s*["']([^"']+)["']/gi)]
    .map((m) => m[1])
    .filter((u) => /amazonaws|attachment|getImage|downloadImage|\.jpe?g|\.png|\.webp|\.pdf|\.gif/i.test(u) &&
      !/loading|icon|logo|placeholder/i.test(u));
  fs.writeFileSync(dataPath('img-api-urls.json'),
    JSON.stringify({ soNumber: soNum, actionItemId: aiId, status: resp.status(), bodyLength: body.length, urls: [...new Set(urls)].slice(0, 40) }, null, 2), 'utf8');
  log(`Endpoint status ${resp.status()}, body ${body.length} bytes. Found ${[...new Set(urls)].length} image-ish URLs.`);
  log('See img-api-dump.html and img-api-urls.json.');
}

// Extract a spreadsheet ID from a Google Sheets URL.
function sheetIdFromUrl(u) {
  const m = (u || '').match(/\/spreadsheets\/d\/([a-zA-Z0-9_-]+)/);
  return m ? m[1] : null;
}

/* ----------------------------------------------------------------------------
 * Google Sheet "complete" tracker (read from a locally-exported .xlsx).
 * -------------------------------------------------------------------------- */
function cellText(cell) {
  const v = cell && cell.value;
  if (v == null) return '';
  if (typeof v === 'object') {
    if (Array.isArray(v.richText)) return v.richText.map((t) => t.text).join('');
    if (v.text != null) return String(v.text);
    if (v.result != null) return String(v.result);
    if (v instanceof Date) return v.toISOString();
    return '';
  }
  return String(v);
}
const normUnit = (s) => String(s == null ? '' : s).trim().toUpperCase();

/*
 * The same trailer is written differently on different trackers: Fullbay has
 * "ALMZ1234DV" while a sheet may carry "1234DV", "almz-1234-dv" or
 * "ALMZ 1234 DV". Exact string matching missed all of those and reported the
 * unit as "not found in the tracker".
 *
 * Variants, most specific first:
 *   ALMZ1234DV  ->  ALMZ1234DV   (punctuation and spacing removed)
 *                   1234DV       (leading fleet prefix dropped)
 *
 * The bare number ("1234") is deliberately NOT a variant: it collides across
 * fleets, and a wrong match would mark the wrong unit complete.
 */
function unitVariants(u) {
  const base = normUnit(u).replace(/[^A-Z0-9]/g, '');
  if (!base) return [];
  const out = [base];
  const m = base.match(/^[A-Z]+(\d[A-Z0-9]*)$/); // prefix + digits(+suffix)
  if (m && m[1] !== base) out.push(m[1]);
  return out;
}

/*
 * Find a unit in the tracker, allowing for those variants. Exact match wins.
 * A variant is only accepted when it points at exactly ONE tracker unit — if
 * "1234DV" could be two different units, that is not a match worth trusting.
 */
function lookupUnit(sheet, unitNum) {
  if (!sheet || !sheet.map) return null;
  const exact = sheet.map.get(normUnit(unitNum));
  if (exact) return exact;
  if (!sheet.alt) return null;
  for (const v of unitVariants(unitNum)) {
    const keys = sheet.alt.get(v);
    if (keys && keys.size === 1) {
      const hit = sheet.map.get([...keys][0]);
      if (hit) return hit;
    }
  }
  return null;
}

// Newest .xlsx in the project folder (the user's exported tracker).
function findNewestXlsx() {
  const files = fs.readdirSync(DATA_DIR)
    .filter((f) => /\.xlsx$/i.test(f) && !f.startsWith('~$'))
    .map((f) => ({ f, m: fs.statSync(dataPath(f)).mtimeMs }))
    .sort((a, b) => b.m - a.m);
  return files.length ? dataPath(files[0].f) : null;
}

// What a unit id looks like (ALMZ8277DV, ALMZ1177FB, OLMZ011442, ...).
const UNIT_RE = /^[A-Z]{2,4}\d/;
// Cell values that count as a status/completion entry (used to locate the column).
const STATUS_VOCAB = /^(complete|completed|done|in ?progress|in-progress|queued|queue|yes|no|y|n|pending|scheduled|n\/a|not ?performed|not ?done|incomplete)$/i;
// Cell values that mean the unit IS done.
const COMPLETE_RE = /^(complete|completed|done|yes|y|✓|x)$/i;

// Which tabs to read: current-year location tabs (e.g. "...26"), a "Full Data"
// tab, or a named live work list.
function currentYearTabFilter(year) {
  const short = year.slice(2);
  const yearRe = new RegExp(`\\b(${short}|${year})\\b`); // tab must mention e.g. "26" or "2026"
  // The BIT trackers keep their rows on a year-stamped or "Full Data" tab. The
  // newer project sheets (the Dallas PepsiCo DOT/FHWA tracker) keep the live work
  // list on an undated "Priority List" tab instead, so it has to be named here or
  // that sheet contributes nothing at all. Named explicitly rather than admitting
  // every undated tab: that would read 10+ tabs per sheet and blow the Sheets API
  // per-minute read quota, and would pull in history tabs whose reverted rows
  // would wrongly read as complete (a "complete" in ANY tab wins).
  // Each project sheet names its work list differently, so they are listed by
  // exact name. The PTI Albany tracker also carries a "Priority Order" tab and a
  // "_loc" lookup — deliberately NOT admitted: "Priority Order" is a derived view
  // holding only the units still open, so it adds a second read per run and no
  // completion the target list doesn't already have.
  const workListRe = /^\s*(priority list|albany target units)\s*$/i;
  // "Copy of Full Data ..." is a stale snapshot left beside the real tab. It ranks
  // equal to its own sheet, so complete-wins applies and its old completions mask
  // rows the live tab still has at Queued — 4 units on the Q4 SoCal tracker.
  const staleCopyRe = /^\s*copy of\b/i;
  return (name) => !staleCopyRe.test(name || '')
    && (yearRe.test(name || '') || /full\s*data/i.test(name || '') || workListRe.test(name || ''));
}

/*
 * A shipped tracker can name its own tabs (settings.js, `tabs`), for a sheet whose
 * unit lists don't fit the shared year / "Full Data" rule — one tab per market,
 * say. Scoped to that sheet, so its tab names can never pull in a same-named tab
 * from another tracker. Every other sheet keeps the shared rule.
 */
function tabFilterFor(url, fallback) {
  const { SHIPPED_SHEETS, sheetId } = require('./settings');
  const own = SHIPPED_SHEETS.find((s) => sheetId(s.url) === gsheets.idFromUrl(url));
  if (!own || !own.tabs || !Array.isArray(own.tabs.allExcept)) return fallback;
  const skip = new Set(own.tabs.allExcept.map((t) => String(t).trim().toLowerCase()));
  return (name) => !skip.has(String(name || '').trim().toLowerCase()) && !/^\s*copy of\b/i.test(name || '');
}

// Live sheet URLs/IDs to read. Supports an array (CONFIG.sheets) for multiple
// trackers, or the single CONFIG.sheetUrl as a fallback.
function sheetUrls() {
  if (Array.isArray(CONFIG.sheets) && CONFIG.sheets.length) return CONFIG.sheets.filter(Boolean);
  if (CONFIG.sheetUrl) return [CONFIG.sheetUrl];
  return [];
}

// Detect the unit + completion columns on ONE tab and return [{unit,status,complete}].
// Columns are found by CONTENT (the tabs are inconsistent — some have a "Status"
// column, some "DOT/PM PERFORMED Y/N", some no header at all), so this works the
// same whether the rows came from the live Google Sheet or a local .xlsx.
// `rows` is a 0-indexed 2D array of cell strings.
function extractTabCompletion(rows) {
  const R = rows.length;
  if (!R) return [];
  const maxC = Math.min(rows.reduce((m, r) => Math.max(m, r.length), 0), 40);
  if (!maxC) return [];
  const uval = (r, c) => normUnit(rows[r] && rows[r][c] != null ? rows[r][c] : '');
  const sval = (r, c) => String(rows[r] && rows[r][c] != null ? rows[r][c] : '').trim();

  // 1) Unit column = the column holding the most unit-style IDs.
  const unitScore = new Array(maxC).fill(0);
  for (let r = 0; r < R; r++) for (let c = 0; c < maxC; c++) if (UNIT_RE.test(uval(r, c))) unitScore[c]++;
  let unitCol = -1; let ubest = 1;
  for (let c = 0; c < maxC; c++) if (unitScore[c] > ubest) { ubest = unitScore[c]; unitCol = c; }
  if (unitCol < 0) return []; // no unit column on this tab

  // Header row(s) = leading rows where the unit column isn't yet a unit id.
  let headerRow = -1;
  for (let r = 0; r < Math.min(8, R); r++) {
    if (UNIT_RE.test(uval(r, unitCol))) break;
    headerRow = r;
  }
  const headerOf = (c) => (headerRow >= 0 ? sval(headerRow, c).toUpperCase() : '');

  // 2) Status/completion column = best mix of header hint + status-like values.
  const statusScore = new Array(maxC).fill(0);
  for (let r = headerRow + 1; r < R; r++) {
    if (!UNIT_RE.test(uval(r, unitCol))) continue;
    for (let c = 0; c < maxC; c++) {
      if (c === unitCol) continue;
      if (STATUS_VOCAB.test(sval(r, c))) statusScore[c]++;
    }
  }
  /* A header naming the column wins — but only a column that actually holds
   * inspection statuses. "XTRA Customer Reported Cargo Status" on the 2026
   * Mechanicsburg/Baltimore/Barrington tracker says STATUS yet holds
   * loaded/empty, while the real Complete/Queued/Pending sits in column A with
   * no header at all; the header bonus picked the cargo column and every unit
   * read "empty". So cargo/load columns never get the bonus, and a headed
   * column with no status words loses to one full of them. */
  const vocabBest = Math.max(0, ...statusScore);
  for (let c = 0; c < maxC; c++) {
    const h = headerOf(c);
    const holdsStatuses = statusScore[c] > 0 || vocabBest === 0;
    if (/STATUS/.test(h) && !/LOAD|CARGO/.test(h) && holdsStatuses) statusScore[c] += 100000; // an explicit Status column wins
    else if (/PERFORMED/.test(h) && holdsStatuses) statusScore[c] += 50000;                  // else a "DOT/PM PERFORMED Y/N" column
  }
  let statusCol = -1; let sbest = 0;
  for (let c = 0; c < maxC; c++) if (c !== unitCol && statusScore[c] > sbest) { sbest = statusScore[c]; statusCol = c; }
  if (statusCol < 0) return []; // can't tell completion on this tab

  /*
   * 3) The annual DOT expiry, on the tabs that carry it.
   *
   * California's units are on two programmes at once — a BIT every 90 days and
   * the annual DOT once a year — and the SoCal tracker already holds the real
   * answer for the annual in "DOT Annual Exp". Reading it here means the report
   * can say when the annual is actually due instead of counting a year off the
   * last one in service history, which drifts and cannot see a date the office
   * has corrected on the list.
   *
   * The label is searched for across the LEADING ROWS rather than taken from
   * headerRow: on the SoCal tracker the label row also carries a unit id in the
   * unit column, so that row reads as data and headerRow lands on the blank
   * title row above it. Tabs without these columns simply contribute nothing.
   */
  const labelCol = (re) => {
    for (let r = 0; r < Math.min(8, R); r++) {
      for (let c = 0; c < maxC; c++) if (re.test(sval(r, c))) return c;
    }
    return -1;
  };
  const expCol = labelCol(/^\s*(dot\s*)?annual\s*(dot\s*)?exp(iry|ires|iration)?\b/i);
  const dotStatusCol = labelCol(/^\s*dot\s*status\s*$/i);

  /*
   * A label row can itself hold a unit id in the unit column, so headerRow lands
   * on the blank title row above it and the labels are read as data. The SoCal
   * tracker is like this — ALMZ3134DV sits in the header of "Full Data 2015 (+)"
   * — and it came back as a unit whose status is the word "Status" and whose
   * annual expiry is the words "DOT Annual Exp". Rows in the leading block that
   * are plainly labels are skipped instead. Three or more label words is the
   * bar, so a real row cannot trip it.
   */
  const HEADER_WORDS = /^(status|mt\s*#|unit|unit\s*#|last\s*inspected|current\s*region|current\s*facility|facility\s*address|date\s*completed|empty\s*flag|notes|urgent|(dot\s*)?annual\s*(dot\s*)?exp(iry|ires|iration)?|dot\s*status|dot\s*\/\s*pm\s*performed)$/i;
  const isLabelRow = (r) => {
    let hits = 0;
    for (let c = 0; c < maxC; c++) if (HEADER_WORDS.test(sval(r, c))) hits += 1;
    return hits >= 3;
  };
  const leading = Math.min(8, R);

  const out = [];
  for (let r = headerRow + 1; r < R; r++) {
    const unit = uval(r, unitCol);
    if (!UNIT_RE.test(unit)) continue;
    if (r < leading && isLabelRow(r)) continue;
    const status = sval(r, statusCol);
    const rec = { unit, status, complete: COMPLETE_RE.test(status) };
    if (expCol >= 0 && sval(r, expCol)) rec.annualExp = sval(r, expCol);
    if (dotStatusCol >= 0 && sval(r, dotStatusCol)) rec.annualStatus = sval(r, dotStatusCol);
    out.push(rec);
  }
  return out;
}

/*
 * How recent a tracker is, read from its TITLE, so the current period's answer
 * beats a finished one's.
 *
 * The SoCal BIT fleet is re-inspected every quarter and gets a fresh sheet each
 * time ("Q4 SoCal BITs", then "Q1 2027 SoCal BITs"), so the same unit legitimately
 * appears on several trackers. Merging them with "complete in any tab wins" let a
 * finished prior period answer for this one: 485 of the Q4 units still sitting at
 * Queued were being reported complete off the older Freedom SoCal tracker, so the
 * check passed orders nobody had actually done this quarter.
 *
 * Higher rank wins. A title with no period at all (an old open-ended tracker)
 * ranks below every dated one, which is what retires it automatically. Sheets
 * covering DIFFERENT units never compete, so ranking cannot hide anything.
 */
function sheetPeriodRank(title, modifiedTime) {
  const t = String(title || '');
  const qm = t.match(/\bQ([1-4])\b/i);
  const ym = t.match(/\b(20\d{2})\b/);
  let period = null;
  let fromTitle = false;
  const modified = modifiedTime ? new Date(modifiedTime) : null;
  const modOk = modified && !isNaN(modified);
  const modQuarter = modOk ? Math.floor(modified.getMonth() / 3) + 1 : 0;
  if (qm || ym) {
    // "Q4 SoCal BITs" carries no year — a quarter with no year means the one
    // we're auditing, which is how the sheets are actually named.
    const year = ym ? +ym[1] : new Date().getFullYear();
    /* A title giving only a year ("Tolleson AZ 2026 PMs") says nothing about
     * which quarter, and treating it as that year's quarter zero pushed it below
     * undated trackers — the retired Freedom SoCal sheet was masking 6 units
     * Tolleson still had Queued. While it is still being edited inside its own
     * year, take the quarter from the last edit. */
    const quarter = qm ? +qm[1]
      : (modOk && modified.getFullYear() === year ? modQuarter : 0);
    period = year * 10 + quarter;
    fromTitle = true;
  } else if (modOk) {
    /* No period in the name at all — the VORTO and Dallas trackers are like this,
     * and both are in daily use. Ranking those below every dated sheet would let
     * a finished quarter answer for them, so fall back to WHEN THE SHEET WAS LAST
     * EDITED and treat it as belonging to that quarter. This is also what makes a
     * brand-new tracker win no matter what it is called: it is being edited now,
     * while the quarter it replaces has gone quiet. */
    period = modified.getFullYear() * 10 + modQuarter;
  }
  if (period === null) return -Infinity;
  /* Doubling leaves a bit for where the period came from: when a dated title and
   * a last-edited guess land on the same quarter, the title is the firmer claim,
   * so an old tracker someone merely opened cannot draw level with it. */
  return period * 2 + (fromTitle ? 1 : 0);
}

/* ---------------- Check I: drive time billed vs drive time shown ---------------- */

// The items that are pure travel: "Drive to unit", "Drive to unit (Service Call)",
// "Return from unit", "Parts run". Matching the wording rather than a category
// because Fullbay has no travel flag — the service text is all there is.
const DRIVE_ITEM_RE = /drive to unit|return from unit|parts\s*run/i;

const asHrs = (min) => (min / 60).toFixed(2);
const asMin = (min) => `${Math.round(min)} min`;

/*
 * Compare what was billed for travel against the trip time printed on the photo.
 *
 * Each travel item carries a maps screenshot showing how long the trip takes
 * ("31 min Fastest", "25 min"). That printed figure is the only estimate there
 * is — Fullbay holds no travel time of its own — so the variance is simply the
 * invoiced hours minus those minutes.
 *
 * `readings` maps an action-item key to what OCR got off its photos
 * ({ minutes, file }), best (shortest) reading per item.
 *
 * Every overage is reported with no tolerance, as asked: the point is to see how
 * much more was billed than the trip takes and judge each one. Billing at or
 * under the printed time is not flagged.
 */
function driveTimeFindings(so, readings) {
  const out = [];
  for (const ai of so.actionItems) {
    if (!DRIVE_ITEM_RE.test(ai.originalNote || '')) continue;
    const key = String(ai.number || ai.id);
    const service = String(ai.originalNote || '').replace(/\s*Add\s+Address\s*$/i, '').trim();
    const invoicedMin = (ai.invoicedHours || 0) * 60;
    const seen = readings[key];

    // No photo, or one nothing could be read from. Say which, and still show the
    // hours — a 1.00 hr drive with no evidence is worth a look by eye.
    if (!seen || seen.minutes == null) {
      out.push({
        check: 'I', severity: 'info', technician: ai.technician || '',
        title: seen ? 'Drive time billed, no trip time on the photo' : 'Drive time billed with no photo',
        detail: `"${service}" billed ${asHrs(invoicedMin)} hr (${asMin(invoicedMin)}), but `
          + (seen
            ? `no trip time could be read from the ${seen.photoCount === 1 ? 'photo' : seen.photoCount + ' photos'} attached.`
            : 'no photo is attached to compare it against.'),
      });
      continue;
    }

    const varianceMin = invoicedMin - seen.minutes;
    if (varianceMin <= 0) continue; // billed no more than the trip takes

    out.push({
      check: 'I', severity: 'info', technician: ai.technician || '',
      title: 'Drive time billed over the trip time on the photo',
      detail: `"${service}" billed ${asHrs(invoicedMin)} hr (${asMin(invoicedMin)}), but the photo `
        + `shows the trip at ${asMin(seen.minutes)}`
        + (seen.all && seen.all.length > 1 ? ` (routes shown: ${seen.all.map((m) => asMin(m)).join(', ')})` : '')
        + ` — ${asMin(varianceMin)} more than the trip takes.`,
    });
  }
  return out;
}

// Merge many tabs into unit -> {status, complete, tab}. The newest tracker holding
// a unit decides it; within one tracker, a "complete" in ANY tab wins.
function buildMapFromTabs(tabs) {
  const map = new Map();
  const alt = new Map();   // variant -> Set of canonical unit keys
  const tabsUsed = [];
  for (const { name, rows, rank = -Infinity, sheetTitle } of tabs) {
    const entries = extractTabCompletion(rows);
    if (!entries.length) continue;
    tabsUsed.push(name);
    for (const e of entries) {
      const prev = map.get(e.unit);
      const newer = !prev || rank > prev.rank;
      const sameRunAndBetter = prev && rank === prev.rank && !prev.complete && e.complete;
      /* The annual expiry is a fact about the UNIT, not about this quarter's
       * work, and only some tabs carry those columns. Keep one already found
       * rather than letting a higher-ranked tab without them erase it — and let
       * a lower-ranked tab fill it in if it is the only one that has it. */
      const annualOf = (src) => (src && (src.annualExp || src.annualStatus)
        ? { annualExp: src.annualExp || '', annualStatus: src.annualStatus || '', annualTab: src.annualTab || name }
        : null);
      if (newer || sameRunAndBetter) {
        map.set(e.unit, {
          status: e.status || '(blank)', complete: e.complete, tab: name, rank, sheetTitle,
          ...(annualOf(e) || annualOf(prev) || {}),
        });
      } else if (prev && !prev.annualExp && !prev.annualStatus && annualOf(e)) {
        Object.assign(prev, annualOf(e));
      }
      // Index every way this unit could be written, so a differently-formatted
      // number on the service order still finds it.
      for (const v of unitVariants(e.unit)) {
        if (!alt.has(v)) alt.set(v, new Set());
        alt.get(v).add(e.unit);
      }
    }
  }
  return { map, alt, tabsUsed };
}

// Build unit -> {status, complete, tab}. Prefers the LIVE Google Sheets (always
// current) when an API key + sheet link(s) are configured; otherwise falls back
// to the newest local .xlsx export (which can be stale).
async function loadSheetCompletionMap() {
  const year = CONFIG.sheetYear || String(new Date().getFullYear()); // auto-advances each year
  const filterFn = currentYearTabFilter(year);

  // --- Preferred: live Google Sheets ---
  // Start from the configured links, then (if enabled) add every spreadsheet
  // shared with the service account. Auto-discovery is what makes a NEW market's
  // tracker start counting without anyone editing settings — share it with
  // gsheets.serviceAccountEmail() and it is picked up on the next run.
  let urls = sheetUrls();
  // Sheet id -> when Drive last saw it edited. Ranking falls back to this for a
  // tracker whose NAME carries no quarter or year, which is how a newly started
  // sheet outranks the one it replaces whatever it ends up being called.
  const modifiedById = {};
  const nameById = {};
  if (CONFIG.autoDiscoverSheets !== false && gsheets.serviceAccount()) {
    try {
      const found = await gsheets.listSpreadsheets();
      found.forEach((f) => { if (f.modifiedTime) modifiedById[f.id] = f.modifiedTime; });
      found.forEach((f) => { nameById[f.id] = f.name; });
      const seen = new Set(urls.map((u) => gsheets.idFromUrl(u)));
      let added = 0;
      for (const f of found) {
        if (seen.has(f.id)) continue;
        seen.add(f.id);
        urls.push('https://docs.google.com/spreadsheets/d/' + f.id + '/edit');
        added++;
      }
      log(`Sheet tracker: auto-discovery found ${found.length} shared spreadsheet(s); added ${added} beyond the configured links.`);
    } catch (e) {
      log(`Sheet tracker: auto-discovery unavailable (${e.message}). Using the configured sheet links only.`);
    }
  }
  if (gsheets.isConfigured() && urls.length) {
    try {
      // Read the trackers CONCURRENTLY. Sequentially this grew with every sheet
      // added, and it happens before the first order opens — so it reads as the
      // app "sitting on the Office page doing nothing".
      /* A FEW at a time, not all at once. Firing every tracker together put
       * ~46 reads on the wire in a couple of seconds and blew the Sheets API's
       * "read requests per minute per user" quota (a service account is ONE
       * user, however many people are auditing). The losing trackers were
       * dropped, and every unit in them then reported "not found" — 24 bogus
       * findings on a run where the sheet was perfectly correct. */
      const settled = await mapLimit(urls, 4, async (url) => {
        try { return { ok: true, url, sheet: await gsheets.readSpreadsheet(url, tabFilterFor(url, filterFn)) }; }
        catch (e) {
          // One unreadable spreadsheet (permissions, deleted, not a tracker)
          // must not sink the whole completion check.
          return { ok: false, url, err: e.message };
        }
      });
      const tabs = [];
      const titles = [];
      const failed = [];
      settled.forEach((r) => {
        if (!r.ok) {
          const name = nameById[gsheets.idFromUrl(r.url)] || r.url;
          failed.push({ name, err: r.err });
          log(`Sheet tracker: could not read "${name}" — ${r.err}`);
          return;
        }
        titles.push(r.sheet.title);
        // Carry the tracker's period onto each of its tabs, so the merge can tell
        // this quarter's answer from a finished quarter's.
        const rank = sheetPeriodRank(r.sheet.title, modifiedById[gsheets.idFromUrl(r.url)]);
        for (const t of r.sheet.tabs) tabs.push({ ...t, rank, sheetTitle: r.sheet.title });
      });
      const { map, alt, tabsUsed } = buildMapFromTabs(tabs);
      /* An unread tracker is NOT an empty tracker. Check G must know the
       * difference, or "we could not look" gets reported as "it is not there". */
      if (failed.length) {
        log(`Sheet tracker: ${failed.length} of ${urls.length} tracker(s) could not be read `
          + `(${failed.map((f) => f.name).join(', ')}). Units missing from the rest are reported as `
          + `UNVERIFIED, not as missing.`);
      }
      return { map, alt, files: titles, year, tabsUsed, live: true, failed };
    } catch (e) {
      log(`Sheet tracker: LIVE Google Sheets read failed (${e.message}). Falling back to the local .xlsx export.`);
    }
  }

  // --- Fallback: local .xlsx export(s) ---
  let files;
  if (CONFIG.sheetFile) {
    const p = dataPath(CONFIG.sheetFile);
    files = fs.existsSync(p) ? [p] : [];
  } else {
    files = fs.readdirSync(DATA_DIR)
      .filter((f) => /\.xlsx$/i.test(f) && !f.startsWith('~$'))
      .map((f) => dataPath(f));
  }
  if (!files.length) return null;

  const tabs = [];
  for (const file of files) {
    let wb;
    try { wb = new ExcelJS.Workbook(); await wb.xlsx.readFile(file); } catch (e) { continue; }
    for (const ws of wb.worksheets) {
      if (!filterFn(ws.name)) continue;
      const maxC = Math.min(ws.columnCount, 40);
      const maxR = ws.rowCount;
      if (!maxC || !maxR) continue;
      const rows = [];
      for (let r = 1; r <= maxR; r++) {
        const row = ws.getRow(r);
        const arr = [];
        for (let c = 1; c <= maxC; c++) arr.push(cellText(row.getCell(c)));
        rows.push(arr);
      }
      tabs.push({ name: ws.name, rows, file: path.basename(file) });
    }
  }
  const { map, alt, tabsUsed } = buildMapFromTabs(tabs);
  const usedSet = new Set(tabsUsed);
  const filesUsed = [...new Set(tabs.filter((t) => usedSet.has(t.name)).map((t) => t.file))];
  return { map, alt, files: filesUsed, year, tabsUsed, live: false, failed: [] };
}

/* ----------------------------------------------------------------------------
 * SHEET MODE — sign into Google in the same window, then read the tracking
 * spreadsheet: list its tabs and dump the current tab's columns so we can see
 * where the unit number and the "complete" status live.
 * -------------------------------------------------------------------------- */
async function runSheetProbe(page, context) {
  const sheetId = sheetIdFromUrl(CONFIG.sheetUrl);
  if (!sheetId) { log('No valid sheetUrl in config.'); return; }
  const gid = (CONFIG.sheetUrl.match(/gid=(\d+)/) || [])[1] || '0';
  const csvUrl = `https://docs.google.com/spreadsheets/d/${sheetId}/export?format=csv&gid=${gid}`;

  await page.goto(CONFIG.sheetUrl, { waitUntil: 'domcontentloaded' }).catch(() => {});
  log('\n  ──────────────────────────────────────────────');
  log('  If prompted, sign into Google in the browser window.');
  log('  I will continue once I can read the sheet.');
  log('  ──────────────────────────────────────────────\n');

  // Poll the authenticated CSV export until it returns real data (not a login page).
  let csv = null;
  const deadline = Date.now() + 10 * 60 * 1000;
  while (Date.now() < deadline) {
    const r = await context.request.get(csvUrl).catch(() => null);
    if (r && r.ok()) {
      const t = await r.text();
      if (t && !t.trimStart().startsWith('<')) { csv = t; break; }
    }
    await sleep(3000);
  }
  if (csv == null) { log('Could not read the sheet (login not completed?).'); return; }

  // Tab names from the page DOM (the strip at the bottom).
  const tabs = await page.$$eval('.docs-sheet-tab-name', (els) => els.map((e) => e.textContent.trim())).catch(() => []);

  const rows = csv.split(/\r?\n/).slice(0, 15);
  fs.writeFileSync(dataPath('sheet-sample.csv'), csv.split(/\r?\n/).slice(0, 25).join('\n'), 'utf8');
  fs.writeFileSync(dataPath('sheet-tabs.json'), JSON.stringify({ sheetId, currentGid: gid, tabs }, null, 2), 'utf8');
  log(`Tabs found (${tabs.length}): ${tabs.join(' | ')}`);
  log(`\nFirst rows of the current tab (gid ${gid}):`);
  rows.forEach((r, i) => log(`  ${i}: ${r.slice(0, 200)}`));
  log('\nWrote sheet-sample.csv and sheet-tabs.json. Browser stays open 20s.');
  await sleep(20000);
}

/* ----------------------------------------------------------------------------
 * NOTES MODE — find how action-item notes/comments load, so we can show them.
 * -------------------------------------------------------------------------- */
async function runNotesProbe(page, context) {
  await ensureListLoaded(page);
  const rows = await readListRows(page);
  const reqs = [];
  page.on('request', (req) => {
    if (/handleRepairOrderActionItem\.html/i.test(req.url()) && req.method() === 'POST') {
      reqs.push({ url: req.url(), postData: (req.postData() || '').slice(0, 300) });
    }
  });
  const calls = [];
  page.on('response', async (resp) => {
    const u = resp.url();
    const ct = resp.headers()['content-type'] || '';
    // Capture any dynamic html/json (not static assets / 3rd-party).
    if (/json|html/i.test(ct) && !/\.css|\.js(\?|$)|pendo|intercom|googleapis|gstatic|stripe|fonts/i.test(u)
        && u.indexOf('viewRepairOrder.html') < 0 && u.indexOf('indexNew.html') < 0) {
      let body = '';
      try { body = (await resp.text()).slice(0, 400); } catch (e) { /* ignore */ }
      calls.push({ url: u.slice(0, 220), ct, body });
    }
  });

  let found = null;
  for (const r of rows.slice(0, 14)) {
    if (!r.repairOrderId) continue;
    if (!(await openOrderById(page, r.repairOrderId))) continue;
    // Look for a comment-count badge with a number, and grab its action-item id + the Notes button.
    found = await page.evaluate(() => {
      for (const c of document.querySelectorAll('.soai-container')) {
        const badge = c.querySelector('[id^="roaiCommentsButtonBadge"]');
        const n = badge ? (parseInt(badge.textContent.trim(), 10) || 0) : 0;
        const idM = (c.id || '').match(/repairOrderActionItemContainer(\d+)/);
        if (n > 0 && idM) return { aiId: idM[1], count: n };
      }
      return null;
    });
    if (found) { found.so = r.soNumber; break; }
  }
  if (!found) { log('No action item with notes found in first 14 orders.'); return; }
  log(`Found ${found.count} note(s) on ${found.so}, action item ${found.aiId}. Opening notes...`);

  calls.length = 0;
  const hadFn = await page.evaluate((id) => {
    if (window.toggleROAICommentModal) { window.toggleROAICommentModal(Number(id)); return true; }
    return false;
  }, found.aiId).catch(() => false);
  await sleep(3500);

  // Dump any visible modal / comment container text + the notes button markup.
  const dom = await page.evaluate((aiId) => {
    const trim = (s) => (s || '').toString().replace(/\s+/g, ' ').trim().slice(0, 300);
    const out = { fnExists: !!window.toggleROAICommentModal, modals: [], buttonHtml: '' };
    const btn = document.querySelector('[id="roaiCommentsButtonBadge' + aiId + '"]');
    if (btn && btn.closest('button')) out.buttonHtml = btn.closest('button').outerHTML.slice(0, 400);
    document.querySelectorAll('.modal, [role="dialog"], [id*="omment" i], [id*="oaiComment" i], [class*="comment" i]').forEach((m) => {
      const visible = m.offsetParent !== null || /show|in|open/.test(m.className);
      const txt = trim(m.textContent);
      if (txt) out.modals.push({ id: m.id, cls: trim(m.className), visible, txt });
    });
    return out;
  }, found.aiId);

  fs.writeFileSync(dataPath('notes-network.json'), JSON.stringify({ ...found, hadFn, reqs, calls, dom }, null, 2), 'utf8');
  log(`Captured ${reqs.length} POST(s) to handleRepairOrderActionItem.html:`);
  reqs.forEach((r) => log('  POST body: ' + r.postData));
  log('See notes-network.json. Browser stays open 10s.');
  await sleep(10000);
}

/* ----------------------------------------------------------------------------
 * Output writers.
 * -------------------------------------------------------------------------- */
/* The customer box: who the order is for, as Fullbay names the customer on the
 * SO ("5F Leasing, LLC", "Amazon"...). A blank read says so rather than vanishing. */
/* Amazon orders carry no MT: their PO comes from FleetNet and is typed in by
 * hand. A clean Amazon order is shown yellow with a reminder to check it. */
const isAmazon = (name) => /\bamazon\b/i.test(String(name || ''));
const AMAZON_PO_NOTE = 'Make sure the PO from FleetNet was entered.';
const amazonReminder = (r) => !r.error && !(r.findings || []).length && isAmazon(r.customerName);

function custBadgeHtml(name) {
  const n = String(name || '').trim();
  if (!n) return '<span class="cust unknown" title="The customer could not be read from this order">Customer: unknown</span>';
  return `<span class="cust" title="Customer on this order">${esc(n)}</span>`;
}

function esc(s) {
  return (s == null ? '' : String(s)).replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function csvCell(s) {
  const v = s == null ? '' : String(s);
  return /[",\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v;
}

function writeCsv(results) {
  const lines = ['SO,Technician,ServiceWriter,Customer,Unit,CompleteInSheet,SheetStatus,LastInspection,DaysSinceInspection,Check,Severity,Title,Detail,URL'];
  results.forEach((r) => {
    const allTechs = (r.technicians || []).join('; ');
    const inSheet = r.sheetComplete === undefined ? '' : (r.sheetComplete ? 'Complete' : 'Not Complete');
    const sStatus = r.sheetStatus || '';
    /* Blank only when the lookup did not run (no inspection on the order).
     * "unknown" is written out when it ran and could not answer, so the column
     * never passes a failed read off as "never inspected". */
    const li = r.lastInspection;
    const liDate = !li ? '' : (!li.known ? 'unknown' : (li.last ? li.last.date : 'none on record'));
    const liDays = (li && li.known && li.last) ? String(li.last.daysAgo) : '';
    const base = (extra) => [csvCell(r.soNumber), csvCell(extra.tech), csvCell(r.serviceWriter),
      csvCell(r.customerName), csvCell(r.unitNumber), csvCell(inSheet), csvCell(sStatus),
      csvCell(liDate), csvCell(liDays),
      extra.check, extra.sev,
      csvCell(extra.title), csvCell(extra.detail), csvCell(r.url)].join(',');
    if (!r.findings.length) {
      lines.push(base({ tech: allTechs, check: '', sev: '', title: r.error ? 'ERROR' : 'OK', detail: r.error || (amazonReminder(r) ? AMAZON_PO_NOTE : 'No issues found') }));
    } else {
      r.findings.forEach((f) => {
        lines.push(base({ tech: f.technician || allTechs, check: f.check, sev: f.severity, title: f.title, detail: f.detail }));
      });
    }
  });
  // Prepend a UTF-8 BOM so Excel renders dashes/accents correctly.
  fs.writeFileSync(dataPath('audit-results.csv'), '﻿' + lines.join('\r\n'), 'utf8');
}

/*
 * Advisory findings are shown but never hold an order back.
 *
 * Check I (drive time) is information for the shop, not a defect in the paperwork:
 * an order whose only remark is a travel variance is still correctly built and
 * must stay in "Ready to invoice". So advisories are excluded from the flagged /
 * blocker / warning counts and from the review list, while still printing on the
 * order card, in the CSV and in the JSON.
 */
const ADVISORY_CHECKS = new Set(['I']);
const isAdvisory = (f) => ADVISORY_CHECKS.has(f.check) || f.severity === 'info';
/** The findings that actually hold an order back. */
const blocking = (r) => (r.findings || []).filter((f) => !isAdvisory(f));
const holdsBack = (r) => blocking(r).length > 0;

const CHECK_NAMES = {
  A: 'Photos', B: 'Parts', C: 'Inspections', D: 'Hours', E: 'PO', F: 'Dup photo', G: 'Sheet',
  H: 'Vorto', I: 'Drive time', J: 'Part qty',
  // No entry for address fixes on purpose — they are housekeeping, not findings,
  // so they never appear as a check against an order.
};

/*
 * writeJson — the full run as structured data. audit-report.html is for people;
 * this is the same information for another application (a hosted dashboard
 * rendering its own UI), so nothing has to parse our HTML.
 */
function writeJson(results, dupInfo = {}, allPhotos = []) {
  const out = {
    schema: 1,
    generatedAt: new Date().toISOString(),
    checkNames: CHECK_NAMES,
    counts: {
      orders: results.length,
      flaggedOrders: results.filter(holdsBack).length,
      findings: results.reduce((n, r) => n + r.findings.length, 0),
      blockers: results.reduce((n, r) => n + r.findings.filter((f) => f.severity === 'blocker').length, 0),
      duplicatePhotoGroups: Object.keys(dupInfo).length,
    },
    orders: results.map((r) => ({
      soNumber: r.soNumber,
      url: r.url,
      customerName: r.customerName || null,
      unitNumber: r.unitNumber || null,
      serviceWriter: r.serviceWriter || null,
      technicians: r.technicians || [],
      poNumber: r.poNumber || null,
      actionItemCount: r.actionItemCount ?? null,
      serviceCall: !!r.serviceCall,
      // Last inspection read off the unit's service history, excluding this
      // order. null when the lookup did not run; known:false when it ran and
      // could not answer. Never conflate either with "never inspected".
      lastInspection: r.lastInspection || null,
      // One entry per programme the unit is on — a California unit has both a
      // BIT and an annual DOT — each with { label, cycleDays, dueInDays, last,
      // billing, state }, state being too-soon | overdue | current | none.
      inspectionPrograms: r.inspectionPrograms || [],
      // Only set when no programme could be named at all: { program, cycleDays,
      // dueInDays, tooSoon }.
      inspectionDue: r.inspectionDue || null,
      sheetComplete: r.sheetComplete ?? null,
      sheetStatus: r.sheetStatus || null,
      vorto: r.vorto || null,
      // What the address pass did. Deliberately NOT a finding — housekeeping.
      addressFix: r.addressFix || null,
      error: r.error || null,
      findings: (r.findings || []).map((f) => ({
        check: f.check,
        checkName: CHECK_NAMES[f.check] || null,
        severity: f.severity,
        title: f.title,
        detail: f.detail,
        technician: f.technician || null,
      })),
      // "reusedOn" mirrors the report's REUSED badge: other orders carrying this
      // exact photo. Derived from the hash map, same as writeHtml does.
      photos: (r.photos || []).map((p) => {
        const others = (dupInfo[p.hash] || []).filter((so) => so !== r.soNumber);
        return {
          file: p.localFile,
          aiNumber: p.aiNumber,
          technician: p.technician || null,
          reusedOn: others,
          duplicate: others.length > 0,
        };
      }),
    })),
  };

  /*
   * The FLSS portal agent reads `results` / `photos` / `dupInfo` — the raw
   * scrape — while everything else here reads the tidied `orders` view above.
   * Both live in this one file as a SUPERSET rather than two writers fighting
   * over the same filename, which is what an earlier patch attempt would have
   * done (its write ran last and silently replaced the structured output).
   */
  out.results = results;
  out.photos = allPhotos;
  out.dupInfo = dupInfo;

  fs.writeFileSync(dataPath('audit-results.json'), JSON.stringify(out, null, 2), 'utf8');
}

const ageInDaysSafe = (t) => { try { return require('./checks').ageInDays(t) || 0; } catch (e) { return 0; } };

/*
 * The MT on the order, shown where the service writer used to be — at this shop
 * the writer and the technician are the same person, so listing both said
 * nothing twice, and the MT is what you need when cross-checking Vorto.
 *
 * Shows the tidy MT when the PO parses as one. When it does not, the raw PO is
 * shown instead rather than a blank, so a malformed value stays visible (Check E
 * flags it separately).
 */
function mtLabel(r) {
  const raw = String(r.poNumber || '').trim();
  if (!raw) return ' · <span class="nomt">no MT</span>';
  const m = raw.toUpperCase().match(/MT-?[A-Z0-9]{4,}/);
  return ' · MT: ' + esc(m ? m[0] : raw);
}

function writeHtml(results, dupInfo = {}, openOrders = []) {
  const flagged = results.filter(holdsBack);
  const totalFindings = results.reduce((n, r) => n + r.findings.length, 0);

  // Render the photo gallery for one order, grouped by action item.
  const galleryHtml = (r) => {
    if (!r.photos || !r.photos.length) return '';
    const byAi = {};
    r.photos.forEach((p) => { (byAi[p.aiNumber] = byAi[p.aiNumber] || []).push(p); });
    const groups = Object.keys(byAi).map((ai) => {
      const thumbs = byAi[ai].map((p) => {
        const others = (dupInfo[p.hash] || []).filter((s) => s !== r.soNumber);
        const isDup = others.length > 0;
        const cap = isDup ? ('REUSED — also on ' + others.join(', ')) : '';
        return `<div class="thumb ${isDup ? 'dup' : ''}">
            <img src="photos/${esc(p.localFile)}" loading="lazy" onclick="lb(this)" title="${esc(cap)}" data-dup="${isDup ? esc(others.join(', ')) : ''}">
            ${isDup ? '<span class="dupbadge">REUSED</span>' : ''}</div>`;
      }).join('');
      // Order-level photos aren't an action item, so they get their own label.
      const lbl = ai === SO_LEVEL_PHOTO ? 'Order photos' : ('AI ' + esc(ai));
      const svc = ai === SO_LEVEL_PHOTO ? '' : String((r.aiServices || {})[ai] || '');
      const svcSpan = svc ? `<span class="aisvc" title="${esc(svc)}">${esc(svc)}</span>` : '';
      return `<div class="aiphotos" data-svc="${esc(svc)}"><span class="ailbl">${lbl}</span>${svcSpan}${thumbs}</div>`;
    }).join('');
    return `<details class="gallery"><summary>Photos (${r.photos.length})</summary>${groups}</details>`;
  };

  // Clickable notes panel for one order.
  const notesHtml = (r) => {
    const notes = r.notes || [];
    if (!notes.length) return '<div class="nonotes">No notes attached</div>';
    const items = notes.map((n) => `<div class="note">
        <div class="note-meta">AI ${esc(n.aiNumber)}${n.author ? ' · ' + esc(n.author) : ''}${n.when ? ' · ' + esc(n.when) : ''}</div>
        <div class="note-text">${esc(n.text)}</div></div>`).join('');
    return `<details class="notes"><summary>📝 Notes (${notes.length})</summary>${items}</details>`;
  };

  // Anchor id for one order, so the digest lists can jump straight to its card.
  const anchorFor = (r) => 'so-' + String(r.soNumber || '').replace(/[^A-Za-z0-9]+/g, '-');

  /*
   * Two plain lists at the top: what can be invoiced, and what still needs a
   * look. Just the SO numbers, so neither has to be hunted for by scrolling the
   * cards. Each is a link to its card further down.
   */
  // Plain, selectable numbers — no links. Clicking copies the bare number so it
  // can go straight into Fullbay's search box; selecting it by hand copies the
  // same thing, because that IS the text.
  const soList = (list) => (list.length
    ? list.map((r) => {
      const n = String(r.soNumber || '').replace(/^SO-?/i, '');
      return `<span class="so-num" data-n="${esc(n)}" title="Click to copy">${esc(n)}</span>`;
    }).join('')
    : '<span class="none">None</span>');

  // An order carrying only advisories stays READY: a travel variance is worth
  // seeing, but it is not a reason to hold the invoice.
  const readyList = results.filter((r) => !r.error && !holdsBack(r));
  const reviewList = results.filter((r) => r.error || holdsBack(r));

  const cards = results.map((r) => {
    const sev = blocking(r).some((f) => f.severity === 'blocker') ? 'blocker'
      : holdsBack(r) ? 'warning' : (r.error ? 'error' : amazonReminder(r) ? 'warning' : 'ok');
    const findingHtml = r.error
      ? `<div class="f err">Could not audit: ${esc(r.error)}</div>`
      : (r.findings.length
        ? r.findings.map((f) => `<div class="f ${f.severity}">
            <span class="tag">${f.check} · ${CHECK_NAMES[f.check] || ''}</span>
            <strong>${esc(f.title)}</strong>${f.technician ? ' <span class="tech">' + esc(f.technician) + '</span>' : ''}
            <div class="det">${esc(f.detail)}</div></div>`).join('')
        : amazonReminder(r)
          ? `<div class="f po-note">${esc(AMAZON_PO_NOTE)}</div>`
          : '<div class="f ok">No issues found.</div>');
    const techList = (r.technicians || []).join(', ');
    let sheetBadge = '';
    if (r.sheetComplete !== undefined) {
      /* Two answers only, as the office reads it: Complete or Not Complete. What
       * the tracker actually said (Queued, Pending, not found...) is on hover. */
      const said = 'Tracker says: ' + (r.sheetStatus || 'not found');
      sheetBadge = r.sheetComplete
        ? `<span class="sheet yes" title="${esc(said)}">Sheet (Complete)</span>`
        : `<span class="sheet no" title="${esc(said)}">Sheet (Not Complete)</span>`;
    }
    // Vorto box, worded like the Sheet box: Complete when this order's MT is
    // resolved in the portal, Not Complete when it is open or not there at all
    // (the detail is on hover). Not Checked is kept apart: the portal could not
    // be read, which says nothing either way about the MT.
    let vortoBadge = '';
    if (r.vorto) {
      const v = r.vorto;
      if (v.where === 'unchecked') {
        vortoBadge = `<span class="sheet warn" title="${esc('Not checked: ' + (v.why || ''))}">Vorto (Not Checked)</span>`;
      } else if (v.unitMismatch) {
        const how = `The MT number (${v.portalMt || ''}) is correct, but it is assigned to unit ${v.portalUnit} in Vorto. This service order has unit ${r.unitNumber || ''} selected in Fullbay`
          + ` (ticket is ${v.resolved ? 'resolved' : 'still ' + (v.status || 'open')})`;
        vortoBadge = `<span class="sheet no" title="${esc(how)}">Vorto (Unit Mismatch)</span>`;
      } else if (v.resolved) {
        const how = 'Resolved in Vorto' + (v.portalMt ? ': ' + v.portalMt : '')
          + (v.matchedBy === 'unit' ? ' (matched by unit — the PO on the order is not an MT)' : '');
        vortoBadge = `<span class="sheet yes" title="${esc(how)}">Vorto (Complete)</span>`;
      } else {
        const how = v.where === 'missing' ? 'This MT is not in Vorto (searched Resolved and Open)'
          : 'Still ' + (v.status || 'open') + ' in Vorto' + (v.portalMt ? ': ' + v.portalMt : '');
        vortoBadge = `<span class="sheet no" title="${esc(how)}">Vorto (Not Complete)</span>`;
      }
    }
    const scBadge = r.serviceCall ? '<span class="sc-badge">🛎 Service Call</span>' : '';
    /* Last inspection on this unit, so a second one is not billed on a unit that
     * was done days ago. Shown only on orders that bill an inspection, which is
     * the only place it can go wrong. "Unknown" is said out loud rather than
     * left blank — a blank reads as "never inspected". */
    let inspBadge = '';
    if (r.lastInspection) {
      const li = r.lastInspection;
      const progs = r.inspectionPrograms || [];
      if (!li.known) {
        inspBadge = `<span class="sheet warn" title="${esc(li.why || '')}">Last inspection: unknown</span>`;
      } else if (progs.length) {
        /* One badge PER PROGRAMME, because a California unit is on two clocks:
         * a 90-day BIT and the annual DOT. Red is reserved for the double-bill
         * case — this order billing a programme whose last one is still well
         * inside its cycle. An overdue cycle is amber instead: it means the work
         * is owed, not that this order is wrong. The cycle each judgement was
         * made against is in the tooltip, so a wrong cadence shows on the report
         * instead of hiding in a colour. */
        inspBadge = progs.map((p) => {
          /* The annual read off the tracker's own "DOT Annual Exp" column. It
           * states an expiry date rather than a gap since the last one, so it
           * prints as a date and the colour follows the date: amber once it is
           * due or past, red only if this order is billing an annual that is
           * nowhere near due. */
          if (p.source === 'tracker') {
            if (p.state === 'unreadable') {
              return `<span class="sheet" title="${esc('The tracker has "' + p.expRaw
                + '" in its annual DOT expiry column for this unit, which could not be read as a date')}">`
                + `${esc(p.label)}: expiry "${esc(p.expRaw)}" unreadable</span>`;
            }
            const n = p.dueInDays;
            const cls = p.state === 'too-soon' ? 'sheet no'
              : (p.state === 'overdue' || p.state === 'due-soon') ? 'sheet warn' : 'sheet yes';
            const text = n < 0
              ? `${esc(p.label)}: EXPIRED ${esc(p.exp)} (${-n}d ago)`
              : `${esc(p.label)}: expires ${esc(p.exp)} (in ${n}d)`;
            let why = `From the tracker's annual DOT expiry column`
              + `${p.trackerStatus ? ' (DOT status: ' + p.trackerStatus + ')' : ''}.`;
            if (p.state === 'too-soon') {
              why += ` This order bills an annual, but the one on record does not expire for ${n} days`
                + ` — inside ${p.window} days of expiry it would be the scheduled work.`;
            } else if (p.state === 'overdue') {
              why += ' The annual has run out — this unit needs one.';
            } else if (p.state === 'due-soon') {
              why += ` Due within ${p.window} days, so now is the time.`;
            }
            return `<span class="${cls}" title="${esc(why)}">${text}</span>`;
          }
          if (p.state === 'none') {
            return `<span class="sheet" title="${esc('Nothing on this unit\u2019s service history for the '
              + p.label + ' programme (every ' + p.cycleDays + ' days)')}">`
              + `${esc(p.label)}: none on record</span>`;
          }
          const cls = p.state === 'too-soon' ? 'sheet no'
            : p.state === 'overdue' ? 'sheet warn' : 'sheet yes';
          const d = p.last.daysAgo;
          const when = p.dueInDays >= 0
            ? `due in ${p.dueInDays}d`
            : `OVERDUE by ${-p.dueInDays}d`;
          const where = `${p.last.service || ''} on ${p.last.so || ''}`;
          let why = `${p.label}: every ${p.cycleDays} days — ${where}`;
          if (p.state === 'too-soon') {
            why = p.basis === 'billing'
              ? `This order bills ${p.label}, but the last one was only ${d} days ago `
                + `on a ${p.cycleDays}-day cycle — ${where}`
              : `This order names no inspection programme, and this unit's last `
                + `${p.label} was only ${d} days ago — ${where}`;
          }
          return `<span class="${cls}" title="${esc(why)}">`
            + `${esc(p.label)}: ${esc(p.last.date)} (${d}d ago) · ${esc(when)}</span>`;
        }).join('');
      } else if (!li.last) {
        inspBadge = '<span class="sheet">Last inspection: none on record</span>';
      } else {
        /* No programme named on the order and none in the unit's history, so
         * there is no cadence to judge against — only a gap that no cycle could
         * justify is called out. See inspections.dueState. */
        const d = li.last.daysAgo;
        const due = r.inspectionDue;
        const cls = (due && due.tooSoon) ? 'sheet no' : 'sheet yes';
        inspBadge = `<span class="${cls}" title="${esc((li.last.service || '') + ' on ' + (li.last.so || '')
          + ' \u00b7 no inspection programme named, so no cycle to judge against')}">`
          + `Last inspection: ${esc(li.last.date)} (${d} day${d === 1 ? '' : 's'} ago`
          + `${li.last.type ? ', ' + esc(li.last.type) : ''})</span>`;
      }
    }
    return `<div class="so ${sev}" id="${anchorFor(r)}">
      <div class="so-head"><strong>${esc(r.soNumber)}</strong>${scBadge}
        <span class="meta">${r.unitNumber ? 'Unit ' + esc(r.unitNumber) : ''}
          ${techList ? '· Tech: ' + esc(techList) : ''}${mtLabel(r)}</span>
        ${custBadgeHtml(r.customerName)}${sheetBadge}${vortoBadge}${inspBadge}
        <a href="${esc(r.url)}" target="_blank">open</a></div>
      ${findingHtml}${notesHtml(r)}${galleryHtml(r)}</div>`;
  }).join('');

  /*
   * Open service orders — a separate section, because these are not billing
   * decisions. The question here is what is holding each order up.
   */
  const OPEN_NAMES = {
    O1: 'Open too long', O2: 'Still in progress', O3: 'Not started',
    O4: 'Awaiting parts quote', O5: 'No parts on repair',
    O6: 'No photos', O7: 'Missing before/after',
  };
  const openSection = !openOrders.length ? '' : `
  <div class="wrap">
    <h2 class="oh">Open service orders <span>${openOrders.length}</span></h2>
    <p class="osub">Still being worked. Sorted oldest first — age is how long the order has been open.</p>
    ${openOrders.slice().sort((a, b) => (ageInDaysSafe(b.ageText) - ageInDaysSafe(a.ageText))).map((o) => {
    const worst = o.findings.some((f) => f.severity === 'blocker') ? 'blocker'
      : (o.findings.length ? 'warning' : 'ok');
    const items = o.findings.length
      ? o.findings.map((f) => `<div class="f ${f.severity}">
          <span class="tag">${f.check} · ${OPEN_NAMES[f.check] || ''}</span>
          <strong>${esc(f.title)}</strong>${f.technician ? ' <span class="tech">' + esc(f.technician) + '</span>' : ''}
          <div class="det">${esc(f.detail)}</div></div>`).join('')
      : '<div class="f ok">Nothing outstanding.</div>';
    return `<div class="so ${worst}">
        <div class="so-head"><strong>${esc(o.soNumber)}</strong>
          <span class="age">${esc(o.ageText || '')}</span>
          <span class="meta">${o.unit ? 'Unit ' + esc(o.unit) : ''}
            ${o.assignedTech ? '· Tech: ' + esc(o.assignedTech) : ''}</span>
          ${custBadgeHtml(o.customer)}
          <span class="sheet ${/done/i.test(o.partsStatus || '') ? 'yes' : 'warn'}">Parts: ${esc(o.partsStatus || 'not set')}</span>
          <span class="sheet warn">${esc(o.serviceStatus || '')}</span>
        </div>${items}</div>`;
  }).join('')}
  </div>`;

  const blockers = results.reduce((n, r) => n + blocking(r).filter((f) => f.severity === 'blocker').length, 0);
  // Advisories (drive time) are counted on their own so they are visible without
  // inflating "Warnings", which is what decides whether an order looks held up.
  const advisories = results.reduce((n, r) => n + r.findings.filter(isAdvisory).length, 0);
  const warnings = totalFindings - blockers - advisories;
  const photoCount = results.reduce((n, r) => n + ((r.photos && r.photos.length) || 0), 0);
  const clean = results.length - flagged.length;
  const tile = (v, l, cls) => `<div class="tile ${cls || ''}"><div class="tv">${v}</div><div class="tl">${l}</div></div>`;

  const html = `<!doctype html><html><head><meta charset="utf-8">
<title>FreeAudit — Audit Report</title>
<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700;800&display=swap" rel="stylesheet">
<style>
  :root{--navy:#0b2341;--red:#c8102e;--dim:#566380;--faint:#8a94a6;--line:#e6eaf1}
  *{box-sizing:border-box}
  body{font-family:'Inter','Segoe UI',Arial,sans-serif;background:#eef1f6;color:var(--navy);margin:0;padding:0 0 40px;-webkit-font-smoothing:antialiased;letter-spacing:-.01em}
  .wrap{max-width:1000px;margin:0 auto;padding:0 20px}
  .banner{background:radial-gradient(800px 320px at 88% -50%,#1f4488 0%,var(--navy) 60%);color:#fff;
    padding:30px 34px 70px;border-radius:0 0 26px 26px;box-shadow:0 14px 40px rgba(11,35,65,.25)}
  .banner h1{font-size:26px;font-weight:800;margin:0;letter-spacing:-.02em}
  .banner .sub{color:#bcd0ee;font-size:13.5px;margin-top:4px}
  /* auto-fit, not a fixed 5: the Drive time tile only appears when there are
     drive-time notes, and a hard column count left it stranded on its own row. */
  .tiles{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:14px;margin:-46px auto 26px;max-width:1100px;padding:0 20px}
  .tile{background:#fff;border-radius:16px;padding:16px 14px;text-align:center;box-shadow:0 10px 26px rgba(11,35,65,.10);border:1px solid var(--line)}
  .tile .tv{font-size:28px;font-weight:800;color:var(--navy);line-height:1}
  .tile .tl{font-size:11.5px;font-weight:600;color:var(--dim);margin-top:6px;letter-spacing:.02em}
  .tile.red .tv{color:var(--red)}.tile.amber .tv{color:#b45309}.tile.green .tv{color:#15803d}
  .tile.blue .tv{color:#1d4ed8}
  .so{background:#fff;border:1px solid var(--line);border-radius:16px;padding:18px 20px;margin-bottom:14px;
    box-shadow:0 6px 18px rgba(11,35,65,.06);border-left:6px solid #cbd5e1;transition:transform .15s,box-shadow .15s}
  .so:hover{transform:translateY(-2px);box-shadow:0 16px 36px rgba(11,35,65,.12)}
  .so.blocker{border-left-color:var(--red)}.so.warning{border-left-color:#f59e0b}
  .so.ok{border-left-color:#16a34a}.so.error{border-left-color:#94a3b8}
  .so-head{display:flex;align-items:center;gap:12px;margin-bottom:10px;flex-wrap:wrap}
  .so-head strong{font-size:17px;font-weight:800}
  .so-head .meta{color:var(--dim);font-size:12.5px;flex:1;min-width:160px}
  .so-head a{font-size:12px;font-weight:600;color:#fff;background:var(--navy);padding:5px 12px;border-radius:8px;text-decoration:none}
  .so-head a:hover{background:#07182c}
  .sc-badge{font-size:11px;font-weight:800;border-radius:20px;padding:4px 11px;background:#dbeafe;color:#1e40af;white-space:nowrap}
  .sheet{font-size:11px;font-weight:700;border-radius:20px;padding:4px 11px;white-space:nowrap}
  .sheet.yes{background:#dcfce7;color:#15803d}.sheet.no{background:#fee2e2;color:#b91c1c}
  .sheet.warn{background:#fef3c7;color:#a16207}
  /* The customer box. Not green/red: whose order it is, is a fact rather than
     a pass or a fail. */
  .cust{font-size:11px;font-weight:700;border-radius:20px;padding:4px 11px;white-space:nowrap;background:#ede9fe;color:#5b21b6}
  .cust.unknown{background:#f1f5f9;color:#64748b}
  .oh{font-size:19px;font-weight:800;color:#0b2341;margin:34px 0 4px;display:flex;align-items:center;gap:10px}
  .oh span{font-size:15px;color:#a16207;background:#fef3c7;border-radius:20px;padding:3px 12px}
  .osub{font-size:12.5px;color:#7b8aa3;margin:0 0 14px}
  .age{font-size:11px;font-weight:700;background:#eef3fa;color:#15356b;border-radius:20px;padding:4px 11px;white-space:nowrap}
  .nomt{color:#b91c1c;font-weight:700}
  .f{font-size:13px;padding:9px 0;border-top:1px solid #f0f3f8;display:flex;flex-wrap:wrap;align-items:center;gap:6px}
  .f:first-of-type{border-top:none}
  .f .tag{font-size:10.5px;font-weight:800;border-radius:20px;padding:3px 10px;letter-spacing:.03em;text-transform:uppercase;background:#eef2f7;color:#334155}
  .f .ttl{font-weight:600}
  .f .tech{font-size:11px;color:var(--dim);background:#f1f5f9;border-radius:20px;padding:3px 10px}
  .f.blocker .tag{background:#fee2e2;color:#b91c1c}.f.warning .tag{background:#fef3c7;color:#b45309}
  /* Advisory (drive time): shown in blue, deliberately NOT red or amber — the
     order is still fine to invoice, this is information about the travel billed. */
  .f.info .tag{background:#dbeafe;color:#1d4ed8}
  .f.po-note{color:#a16207;font-weight:600;background:#fef3c7;border-radius:8px;padding:9px 12px}
  .f.ok{color:#15803d;font-weight:600}.f.err{color:#b91c1c;font-weight:600}
  .det{color:var(--dim);margin-top:2px;flex-basis:100%;font-weight:400}
  .gallery,.notes{margin-top:12px;border-top:1px solid #f0f3f8;padding-top:10px}
  .gallery summary,.notes summary{cursor:pointer;font-size:12.5px;font-weight:700;color:var(--navy);outline:none;list-style:none;
    display:inline-flex;align-items:center;gap:6px;background:var(--navy-soft,#eef2f8);padding:6px 12px;border-radius:8px}
  .gallery summary{background:#eef2f8}
  .notes summary{background:#fff5e6;color:#9a6700}
  .gallery summary::before{content:'▸ ';color:var(--faint)}
  .gallery[open] summary::before{content:'▾ '}
  .nonotes{margin-top:12px;border-top:1px solid #f0f3f8;padding-top:10px;font-size:12px;color:var(--faint);font-style:italic}
  .note{margin:10px 0 0;padding:10px 12px;background:#fffaf0;border:1px solid #fde8c4;border-radius:10px}
  .note-meta{font-size:11px;font-weight:700;color:#9a6700;margin-bottom:3px}
  .note-text{font-size:13px;color:var(--navy);white-space:pre-wrap}
  .aiphotos{display:flex;align-items:center;flex-wrap:wrap;gap:9px;margin:10px 0}
  .ailbl{font-size:11px;font-weight:700;color:var(--dim);min-width:50px}
  /* What the action item was for, so a row of photos is identifiable without
     opening one. Its own full-width line, so it never squeezes the thumbnails. */
  .aisvc{flex-basis:100%;font-size:11.5px;color:var(--dim);margin:-3px 0 1px 0;
    overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .thumb{position:relative;width:90px;height:90px;border-radius:10px;overflow:hidden;border:2px solid var(--line);box-shadow:0 3px 10px rgba(11,35,65,.10);transition:transform .15s}
  .thumb:hover{transform:scale(1.05)}
  .thumb img{width:100%;height:100%;object-fit:cover;cursor:zoom-in;display:block}
  .thumb.dup{border-color:var(--red)}
  .dupbadge{position:absolute;bottom:0;left:0;right:0;background:var(--red);color:#fff;font-size:9px;font-weight:800;text-align:center;padding:2px 0;letter-spacing:.04em}
  #lbov{display:none;position:fixed;inset:0;background:rgba(7,24,44,.92);z-index:999;align-items:center;justify-content:center;gap:14px;padding:24px}
  #lbfig{margin:0;display:flex;align-items:center;justify-content:center;max-width:70vw;max-height:92vh}
  #lbov img{max-width:70vw;max-height:88vh;border-radius:8px;box-shadow:0 20px 60px rgba(0,0,0,.6)}
  /* Which action item you are looking at, beside the photo rather than over it. */
  #lbinfo{width:210px;flex:none;color:#e8eef7;font-size:13px;line-height:1.5;align-self:center}
  #lbinfo .lbso{font-size:17px;font-weight:800;letter-spacing:-.01em;margin-bottom:2px}
  #lbinfo .lbunit{color:#93a4bd;font-size:12px;margin-bottom:8px}
  #lbinfo .lbai{font-weight:700;color:#9ec1f5;margin-bottom:2px}
  #lbinfo .lbsvc{color:#c8d6ea;font-size:12.5px;line-height:1.45;margin-bottom:10px}
  #lbinfo .lbcount{color:#93a4bd;font-variant-numeric:tabular-nums}
  #lbinfo .lbdup{margin-top:10px;color:#ffb4b4;font-weight:700;font-size:12px;line-height:1.45}
  #lbinfo .lbhint{margin-top:16px;color:#6f8098;font-size:11px}
  .lbnav{flex:none;width:46px;height:46px;border-radius:50%;border:0;cursor:pointer;font-size:20px;
    background:rgba(255,255,255,.12);color:#fff;transition:background .15s}
  .lbnav:hover{background:rgba(255,255,255,.26)}
  .lbnav:disabled{opacity:.22;cursor:default}
  #lbclose,#lbfull{position:absolute;top:16px;width:38px;height:38px;border-radius:50%;border:0;cursor:pointer;
    font-size:20px;line-height:1;background:rgba(255,255,255,.12);color:#fff}
  #lbclose{right:20px;font-size:22px}
  #lbfull{right:66px}
  #lbclose:hover,#lbfull:hover{background:rgba(255,255,255,.26)}
  #lbimg{cursor:zoom-in}
  /* Full screen: give the photo the room, keep the descriptor panel and the
     arrows exactly where they were so stepping through still works. */
  #lbov:fullscreen{padding:16px;background:#06121f}
  #lbov:fullscreen #lbfig{max-width:80vw;max-height:96vh}
  #lbov:fullscreen #lbimg{max-width:80vw;max-height:94vh;border-radius:4px;cursor:zoom-out}
  #lbov:fullscreen #lbinfo{width:230px}
  #lbov:-webkit-full-screen{padding:16px;background:#06121f}
  #lbov:-webkit-full-screen #lbimg{max-width:80vw;max-height:94vh;cursor:zoom-out}
  @media (max-width:760px){
    #lbov{flex-wrap:wrap}
    #lbinfo{width:100%;text-align:center;order:3}
    #lbov img{max-width:88vw;max-height:64vh}
  }
  /* Two plain lists so the actionable SOs are readable at a glance. */
  .lists{display:grid;grid-template-columns:1fr 1fr;gap:16px;margin-bottom:18px}
  .list{background:#fff;border:1px solid #e3e9f2;border-radius:12px;padding:14px 18px 16px}
  .list h2{margin:0 0 10px;font-size:14px;font-weight:800;color:#0b2341;display:flex;align-items:center;gap:8px}
  .list h2 span{margin-left:auto;font-variant-numeric:tabular-nums}
  .list.ready h2::before{content:'';width:9px;height:9px;border-radius:50%;background:#16a34a}
  .list.review h2::before{content:'';width:9px;height:9px;border-radius:50%;background:#dc2626}
  .list.ready h2 span{color:#16a34a}
  .list.review h2 span{color:#dc2626}
  .sos{display:flex;flex-direction:column}
  .so-num{font-size:13.5px;font-weight:600;color:#0b2341;padding:6px 2px;border-bottom:1px solid #f0f3f8;
    cursor:pointer;font-variant-numeric:tabular-nums;letter-spacing:.02em;position:relative;
    -webkit-user-select:all;user-select:all}
  .so-num:last-child{border-bottom:0}
  .so-num:hover{color:#dc2626}
  .so-num.copied::after{content:'copied';position:absolute;right:2px;font-size:10.5px;font-weight:700;
    color:#16a34a;letter-spacing:.04em;user-select:none}
  .sos .none{font-size:12.5px;color:#7b8aa3;padding:5px 0}
  .so{scroll-margin-top:18px}
  @media(max-width:680px){.lists{grid-template-columns:1fr}}
  @media(max-width:680px){.tiles{grid-template-columns:repeat(2,1fr)}}
</style></head><body>
  <div class="banner"><div class="wrap"><h1>Ready-to-Invoice Audit</h1>
    <div class="sub">${results.length} orders checked${TECHS ? ' · Techs: ' + esc(techfilter.label(TECHS)) : ''} · ${new Date().toLocaleString()}</div></div></div>
  <div class="tiles">
    ${tile(results.length, 'Orders checked')}
    ${tile(flagged.length, 'Orders flagged', 'red')}
    ${tile(blockers, 'Blockers', 'red')}
    ${tile(warnings, 'Warnings', 'amber')}
    ${tile(clean, 'Clean', 'green')}
    ${advisories ? tile(advisories, 'Drive time', 'blue') : ''}
  </div>
  <div class="wrap lists">
    <div class="list ready"><h2>Ready to invoice <span>${readyList.length}</span></h2>
      <div class="sos">${soList(readyList)}</div></div>
    <div class="list review"><h2>Needs review <span>${reviewList.length}</span></h2>
      <div class="sos">${soList(reviewList)}</div></div>
  </div>
  <div class="wrap">
  ${cards}
  </div>
  ${openSection}
  <div id="lbov">
    <button id="lbprev" class="lbnav" title="Previous (left arrow)">&#10094;</button>
    <figure id="lbfig"><img id="lbimg" src=""></figure>
    <aside id="lbinfo">
      <div class="lbso"   id="lbso"></div>
      <div class="lbunit" id="lbunit"></div>
      <div class="lbai"   id="lbai"></div>
      <div class="lbsvc"  id="lbsvc"></div>
      <div class="lbcount" id="lbcount"></div>
      <div class="lbdup"  id="lbdup"></div>
      <div class="lbhint">&#8592; &#8594; to move &nbsp;·&nbsp; F for full screen &nbsp;·&nbsp; Esc to close</div>
    </aside>
    <button id="lbnext" class="lbnav" title="Next (right arrow)">&#10095;</button>
    <button id="lbfull" title="Full screen (F, or double-click the photo)">&#9974;</button>
    <button id="lbclose" title="Close (Esc)">&times;</button>
  </div>
  <script>
    /* Photo viewer. Arrow keys step through the photos of the SAME service order
       — the set you are actually reviewing — rather than every photo in the
       report, and the panel beside the image says which action item each one
       belongs to. Clicking out to reopen each photo was the whole complaint. */
    var LB = { list: [], i: 0 };

    function lb(img){
      // Scope to this order's gallery; fall back to the whole page if the
      // markup ever changes shape.
      var scope = img.closest ? (img.closest('details.gallery') || document) : document;
      LB.list = Array.prototype.slice.call(scope.querySelectorAll('.thumb img'));
      LB.i = LB.list.indexOf(img);
      if (LB.i < 0) { LB.list = [img]; LB.i = 0; }
      document.getElementById('lbov').style.display = 'flex';
      lbShow();
    }

    function lbShow(){
      var img = LB.list[LB.i];
      if (!img) return;
      document.getElementById('lbimg').src = img.getAttribute('src');

      // Which action item: read the label this thumbnail is grouped under.
      var grp = img.closest ? img.closest('.aiphotos') : null;
      var lbl = grp && grp.querySelector('.ailbl') ? grp.querySelector('.ailbl').textContent.trim() : '';
      // No regex here on purpose: this script is emitted inside a template
      // literal, so a backslash escape like \s is eaten before it reaches the
      // report and the pattern silently stops matching.
      if (lbl.slice(0, 3).toUpperCase() === 'AI ') lbl = 'Action Item ' + lbl.slice(3).trim();

      // Which order: each order card is <div class="so">, with the number in
      // its .so-head. (There is no .card in this report — that selector found
      // nothing and left the panel blank.)
      var card = img.closest ? img.closest('.so') : null;
      var soEl = card ? card.querySelector('.so-head strong') : null;
      var unitEl = card ? card.querySelector('.so-head .meta') : null;
      var unit = '';
      if (unitEl) {
        // Same reason as above — plain string work, no escapes to lose.
        var t = unitEl.textContent;
        var at = t.indexOf('Unit ');
        if (at > -1) unit = t.slice(at + 5).split(/[^A-Za-z0-9-]/)[0];
      }
      document.getElementById('lbso').textContent = soEl ? soEl.textContent.trim() : '';
      document.getElementById('lbunit').textContent = unit ? ('Unit ' + unit) : '';
      document.getElementById('lbai').textContent = lbl;
      document.getElementById('lbsvc').textContent = grp ? (grp.getAttribute('data-svc') || '') : '';
      document.getElementById('lbcount').textContent = (LB.i + 1) + ' of ' + LB.list.length;

      var dup = img.getAttribute('data-dup') || '';
      document.getElementById('lbdup').textContent = dup ? ('REUSED — also on ' + dup) : '';

      document.getElementById('lbprev').disabled = (LB.i === 0);
      document.getElementById('lbnext').disabled = (LB.i === LB.list.length - 1);
    }

    function lbStep(d){
      if (!LB.list.length) return;
      var n = LB.i + d;
      if (n < 0 || n >= LB.list.length) return;  // stop at the ends, don't wrap
      LB.i = n;
      lbShow();
    }
    function lbClose(){
      // Leave full screen first, or the page is left in it with nothing shown.
      if (document.fullscreenElement || document.webkitFullscreenElement) lbExitFull();
      document.getElementById('lbov').style.display = 'none';
    }

    /* Full screen. The whole overlay goes full screen — not just the image — so
       the arrows and the "which action item" panel come with it and stepping
       through works exactly as it does in the window. */
    function lbIsFull(){ return !!(document.fullscreenElement || document.webkitFullscreenElement); }
    function lbExitFull(){
      if (document.exitFullscreen) document.exitFullscreen();
      else if (document.webkitExitFullscreen) document.webkitExitFullscreen();
    }
    function lbToggleFull(){
      var o = document.getElementById('lbov');
      if (lbIsFull()) { lbExitFull(); return; }
      if (o.requestFullscreen) o.requestFullscreen();
      else if (o.webkitRequestFullscreen) o.webkitRequestFullscreen();
    }
    function lbSyncFullBtn(){
      var b = document.getElementById('lbfull');
      var full = lbIsFull();
      b.innerHTML = full ? '&#10005;' : '&#9974;';
      b.title = full ? 'Leave full screen (F or Esc)' : 'Full screen (F, or double-click the photo)';
    }
    document.addEventListener('fullscreenchange', lbSyncFullBtn);
    document.addEventListener('webkitfullscreenchange', lbSyncFullBtn);

    document.getElementById('lbprev').onclick  = function(e){ e.stopPropagation(); lbStep(-1); };
    document.getElementById('lbnext').onclick  = function(e){ e.stopPropagation(); lbStep(1); };
    document.getElementById('lbfull').onclick   = function(e){ e.stopPropagation(); lbToggleFull(); };
    document.getElementById('lbclose').onclick = function(e){ e.stopPropagation(); lbClose(); };
    document.getElementById('lbimg').ondblclick = function(e){ e.stopPropagation(); lbToggleFull(); };
    // Clicking the backdrop closes; clicking the photo or the panel does not.
    document.getElementById('lbov').onclick = function(e){ if (e.target === this) lbClose(); };

    document.addEventListener('keydown', function(e){
      if (document.getElementById('lbov').style.display !== 'flex') return;
      if (e.key === 'ArrowLeft')  { e.preventDefault(); lbStep(-1); }
      else if (e.key === 'ArrowRight') { e.preventDefault(); lbStep(1); }
      else if (e.key === 'f' || e.key === 'F') { e.preventDefault(); lbToggleFull(); }
      else if (e.key === 'Escape') {
        // The browser handles Esc out of full screen itself; only close the
        // viewer when we are already back in the window.
        if (!lbIsFull()) { e.preventDefault(); lbClose(); }
      }
    });
    // Copy just the number. execCommand is kept as the fallback because the
    // clipboard API is often blocked when this report is shown in an iframe.
    function copySo(el){
      var n = el.getAttribute('data-n') || '';
      var done = function(){ el.classList.add('copied'); setTimeout(function(){ el.classList.remove('copied'); }, 1200); };
      try {
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(n).then(done, function(){ fallback(n, done); });
          return;
        }
      } catch (e) { /* fall through */ }
      fallback(n, done);
    }
    function fallback(n, done){
      var ta = document.createElement('textarea');
      ta.value = n; ta.setAttribute('readonly',''); ta.style.position='fixed'; ta.style.top='-1000px';
      document.body.appendChild(ta); ta.select();
      try { document.execCommand('copy'); done(); } catch (e) { /* nothing else to try */ }
      document.body.removeChild(ta);
    }
    document.addEventListener('click', function(e){
      var el = e.target.closest ? e.target.closest('.so-num') : null;
      if (el) copySo(el);
    });
    document.addEventListener('keydown',function(e){ if(e.key==='Escape') document.getElementById('lbov').style.display='none'; });
  </script>
</body></html>`;
  fs.writeFileSync(dataPath('audit-report.html'), html, 'utf8');
}


/* ----------------------------------------------------------------------------
 * ESTIMATE MODE (READ-ONLY) — node audit.js estimate [repairOrderId]
 *
 * Opens a service order, clicks the "Estimate" box at the top, and dumps the
 * Bill To / Ship To section plus the tax-location control. Runs through
 * ensureListLoaded() so it inherits the working auto-login.
 *
 * Reads only: no fills, no selectOption, no submits. It must never modify a
 * record, never touch the 5F labor rate, and never create a vendor address.
 * -------------------------------------------------------------------------- */
async function runEstimateProbe(page, context) {
  const out = [];
  const say = (s = '') => { log(s); out.push(s); };
  const finish = () => fs.writeFileSync(dataPath('estimate-dump.txt'), out.join('\n'), 'utf8');

  if (!(await ensureListLoaded(page))) { say('Not signed into Fullbay — aborting.'); finish(); return; }
  say('Signed in.');

  let id = (process.argv[3] || '').trim();
  // Accept "SO-11602", "11602", or a raw repairOrderId. Repair-order ids are long
  // (8 digits); SO numbers are short, so look those up in the Ready-to-Invoice list.
  const looksLikeSo = /^so-?\d+$/i.test(id) || /^\d{1,6}$/.test(id);
  if (!id || looksLikeSo) {
    await showAllRows(page);
    const rows = await readListRows(page);
    if (!id) {
      const first = rows.find((r) => r.repairOrderId);
      if (!first) { say('No repair-order-id available from the list.'); finish(); return; }
      id = first.repairOrderId;
      say(`Using the first Ready-to-Invoice order: ${first.soNumber} (id ${id})`);
    } else {
      const want = id.replace(/^so-?/i, '');
      const hit = rows.find((r) => String(r.soNumber || '').replace(/^so-?/i, '') === want && r.repairOrderId);
      if (!hit) {
        say(`SO ${id} was not found in the Ready-to-Invoice list (${rows.length} rows).`);
        say('Rows available: ' + rows.slice(0, 40).map((r) => r.soNumber).join(', '));
        finish(); return;
      }
      id = hit.repairOrderId;
      say(`SO ${hit.soNumber} -> repairOrderId ${id}`);
    }
  }

  await openOrderById(page, id);
  await sleep(3000);
  say('SO url: ' + page.url());

  // The boxes across the top: Action Items | Parts List | Estimate | Edit
  const boxes = await page.evaluate(() => {
    const ZW = /[​-‍﻿­]/g;
    const clean = (s) => (s || '').replace(ZW, '').replace(/\s+/g, ' ').trim();
    return Array.from(document.querySelectorAll('a,button,li,div'))
      .filter((el) => { const r = el.getBoundingClientRect(); return r.top < 500 && r.height > 16 && r.height < 160 && r.width > 50; })
      .map((el) => ({ t: clean(el.textContent).slice(0, 40), tag: el.tagName.toLowerCase(),
        href: el.getAttribute('href') || '', modal: el.getAttribute('data-modal') || '',
        onclick: (el.getAttribute('onclick') || '').slice(0, 140),
        left: Math.round(el.getBoundingClientRect().left) }))
      .filter((b) => /^(action items?|parts list|estimate|edit)$/i.test(b.t))
      .sort((a, b) => a.left - b.left);
  });
  say('');
  say('=== TOP BOXES ===');
  if (!boxes.length) say('  (none matched Action Items / Parts List / Estimate / Edit)');
  boxes.forEach((b) => say(`  [x=${b.left}] "${b.t}" <${b.tag}> href=${b.href} modal=${b.modal} onclick=${b.onclick}`));

  const clicked = await page.evaluate(() => {
    const ZW = /[​-‍﻿­]/g;
    const clean = (s) => (s || '').replace(ZW, '').replace(/\s+/g, ' ').trim();
    const el = Array.from(document.querySelectorAll('a,button,li,div'))
      .filter((e) => { const r = e.getBoundingClientRect(); return r.top < 500 && r.height > 16 && r.height < 160; })
      .find((e) => /^estimate$/i.test(clean(e.textContent)));
    if (!el) return false;
    el.click();
    return true;
  });
  say('clicked the Estimate box: ' + clicked);
  await sleep(5000);
  say('url now: ' + page.url());
  await page.screenshot({ path: dataPath('estimate-view.png'), clip: { x: 0, y: 0, width: 1600, height: 1000 } }).catch(() => {});

  const res = await page.evaluate(() => {
    const ZW = /[​-‍﻿­]/g;
    const clean = (s) => (s || '').replace(ZW, '').replace(/\s+/g, ' ').trim();
    const RE = /bill\s*to|ship\s*to|remit\s*to/i;
    const hits = [];
    document.querySelectorAll('*').forEach((el) => {
      if (el.children.length > 6) return;
      const t = clean(el.textContent);
      if (t && t.length < 400 && RE.test(t)) {
        const box = el.closest('.panel,.card,.well,div,td,section') || el;
        hits.push({ label: t.slice(0, 180), html: clean(box.outerHTML).slice(0, 1600) });
      }
    });
    const seen = new Set();
    const uniq = hits.filter((h) => { if (seen.has(h.html)) return false; seen.add(h.html); return true; }).slice(0, 8);

    const ctrls = [];
    document.querySelectorAll('input,select,textarea').forEach((el) => {
      const labEl = el.id ? document.querySelector('label[for="' + CSS.escape(el.id) + '"]') : null;
      const key = clean((el.id || '') + ' ' + (el.getAttribute('name') || '') + ' ' + (labEl ? labEl.textContent : ''));
      if (/address|billto|shipto|remitto|taxlocation|customerAddress/i.test(key)) {
        const o = { tag: el.tagName.toLowerCase(), id: el.id || '', name: el.getAttribute('name') || '',
          label: clean(labEl ? labEl.textContent : ''), value: (el.value || '').slice(0, 90),
          visible: !!(el.offsetParent || el.getClientRects().length) };
        if (el.tagName === 'SELECT') {
          o.options = Array.from(el.options).slice(0, 40).map((x) => ({ v: x.value, t: clean(x.textContent), s: x.selected }));
        }
        ctrls.push(o);
      }
    });
    return { uniq, ctrls };
  });

  say('');
  say('=== BILL TO / SHIP TO ===');
  if (!res.uniq.length) say('  (none found)');
  res.uniq.forEach((h, i) => { say(`--- hit ${i + 1}: ${h.label}`); say('    ' + h.html); });

  say('');
  say('=== LABOR ITEMS ON THIS ESTIMATE (READ ONLY — never modified) ===');
  // Everything needed is on the estimate tab. The location comes from the tax
  // location attached to each LABOR ITEM — not the order-level tax location,
  // which is often California and would wrongly send every order to Fontana.
  // Each assigned line reads e.g. "1.1: Assigned  CA Labor  Michael Godinez (100%)".
  // The two-letter prefix on "<XX> Labor" is the labor tax location for that item.
  const laborItems = await page.evaluate(() => {
    const ZW = /[​-‍﻿­]/g;
    const clean = (s) => (s || '').replace(ZW, '').replace(/\s+/g, ' ').trim();
    const RE = /^([A-Za-z]{2})\s+Labor$/;
    const out = [];

    // It is a <select> listing every state ("AL Labor", "AR Labor", …), so only
    // the SELECTED option is this item's location. Reading all options would
    // make the first state in the list look like the answer.
    document.querySelectorAll('select').forEach((el) => {
      const opt = el.options && el.selectedIndex >= 0 ? el.options[el.selectedIndex] : null;
      if (!opt) return;
      const m = clean(opt.textContent).match(RE);
      if (!m) return;
      const row = el.closest('tr, .row');
      // The technician name sits beside the dropdown, e.g. "Michael Godinez (100%)".
      let tech = '';
      if (row) {
        const rt = clean(row.textContent);
        const tm = rt.match(/([A-Z][a-z]+(?:\s+[A-Z][a-z']+)+)\s*\(\d+%\)/);
        if (tm) tech = tm[1];
      }
      out.push({ abbr: m[1].toUpperCase(), tech, id: el.id || '', source: 'select' });
    });

    // Fallback: a custom (non-native) dropdown rendering the same label.
    if (!out.length) {
      document.querySelectorAll('*').forEach((el) => {
        if (el.children.length > 2) return;
        if (el.closest('select, option, .dropdown-menu, ul')) return;
        const m = clean(el.textContent).match(RE);
        if (m) out.push({ abbr: m[1].toUpperCase(), tech: '', id: el.id || '', source: 'text' });
      });
    }
    const seen = new Set();
    return out.filter((o) => { const k = o.abbr + '|' + o.tech + '|' + o.id; if (seen.has(k)) return false; seen.add(k); return true; });
  });
  if (!laborItems.length) say('  (no "<XX> Labor" items found)');
  laborItems.forEach((o) => say(`  [${o.abbr}] ${o.tech || '(tech not read)'}  (${o.source}${o.id ? ' #' + o.id : ''})`));

  // Any per-item tax-location control (as opposed to the single order-level one).
  const perItemTax = await page.evaluate(() => {
    const ZW = /[​-‍﻿­]/g;
    const clean = (s) => (s || '').replace(ZW, '').replace(/\s+/g, ' ').trim();
    return Array.from(document.querySelectorAll('select, input'))
      .filter((el) => /tax|rate/i.test((el.id || '') + ' ' + (el.getAttribute('name') || '')))
      .map((el) => {
        const opt = el.tagName === 'SELECT' && el.options && el.selectedIndex >= 0
          ? el.options[el.selectedIndex] : null;
        return { id: el.id || '', name: el.getAttribute('name') || '',
          selected: opt ? clean(opt.textContent) : clean(el.value) };
      });
  });
  say('');
  say('  per-item tax/rate controls:');
  if (!perItemTax.length) say('    (none)');
  perItemTax.forEach((c) => say(`    id="${c.id}" name="${c.name}" -> ${JSON.stringify(c.selected)}`));

  const states = [...new Set(laborItems.map((o) => o.abbr))];
  say('  labor location(s) on this estimate: ' + (states.length ? states.join(', ') : '(none)'));
  if (states.length > 1) {
    say('  NOTE: this order carries more than one labor location — a human must decide.');
  }

  say('');
  say('=== ADDRESS / TAX-LOCATION CONTROLS ===');
  if (!res.ctrls.length) say('  (none)');
  res.ctrls.forEach((c) => {
    say(`  <${c.tag}> id="${c.id}" name="${c.name}" label="${c.label}" visible=${c.visible} value=${JSON.stringify(c.value)}`);
    if (c.options) c.options.forEach((o) => say(`      ${o.s ? '*' : ' '} ${JSON.stringify(o.t)} value=${o.v}`));
  });

  say('');
  say('=== MARKUP AROUND THE ADDRESS FIELDS (to find the edit control) ===');
  const addrMarkup = await page.evaluate(() => {
    const ZW = /[​-‍﻿­]/g;
    const clean = (s) => (s || '').replace(ZW, '').replace(/\s+/g, ' ').trim();
    const out = [];
    ['billingDisplayAddress', 'shipToDisplayAddress'].forEach((fid) => {
      const el = document.getElementById(fid);
      if (!el) { out.push({ field: fid, html: '(field not present)' }); return; }
      const row = el.closest('tr') || el.closest('div');
      out.push({ field: fid, html: row ? clean(row.outerHTML).slice(0, 1200) : '(no row)' });
    });
    return out;
  });
  addrMarkup.forEach((a) => { say(`  --- ${a.field}:`); say('      ' + a.html); });

  // --- Verdict: what SHOULD this estimate carry? Report only; writes nothing. ---
  say('');
  say('=== VERDICT (report only — nothing was changed) ===');
  try {
    const taxmap = require('./taxmap');
    const get = (cid) => { const c = res.ctrls.find((x) => x.id === cid); return c ? c.value : ''; };
    const current = {
      billToDisplay: get('billingDisplayAddress'),
      shipToDisplay: get('shipToDisplayAddress'),
      taxLocationId: get('entityTaxLocationId'),
    };
    // The location comes from the LABOR ITEM's tax location. The order-level
    // entityTaxLocationId is NOT used as the signal — it reads California on most
    // orders and would wrongly resolve everything to Fontana.
    const taxCtrl = res.ctrls.find((x) => x.id === 'entityTaxLocationId');
    const taxName = taxCtrl && taxCtrl.options
      ? (taxCtrl.options.find((o) => o.s) || {}).t : '';
    say(`  bill to now : ${current.billToDisplay || '(unset)'}`);
    say(`  ship to now : ${current.shipToDisplay || '(unset)'}`);
    say(`  order-level tax location (context only): ${taxName || '(unset)'}`);
    const hint = states[0] || '';
    if (!hint) {
      say('  Cannot judge: no labor-item location found on this estimate.');
    } else {
      say(`  labor-item location: ${hint}`);
      const verdict = taxmap.checkEstimate(current, hint);
      if (!verdict.ok) say('  Cannot resolve: ' + verdict.reason);
      else {
        say(`  Expected facility: ${verdict.expected.name}${verdict.viaDefault ? ' [via default]' : ''}`);
        if (!verdict.problems.length) say('  Addresses already correct — nothing to change.');
        verdict.problems.forEach((p) => {
          say(`   - ${p.field}: is ${JSON.stringify(p.is)}`);
          say(`     should be ${JSON.stringify(p.shouldBe)}`);
        });
        // Context only — the tax location is never changed.
        say(`  (tax location ${verdict.taxLocation.agrees ? 'agrees' : 'differs'}: `
          + `${verdict.taxLocation.current} vs ${verdict.taxLocation.expected} — not changed)`);
      }
    }
  } catch (e) { say('  verdict failed: ' + e.message); }

  finish();
  log('\nWrote estimate-dump.txt and estimate-view.png');
}


/* ----------------------------------------------------------------------------
 * SO-PHOTO PROBE (READ-ONLY) — node audit.js sophotos [SO or repairOrderId]
 *
 * Action-item photos come from editImages.html with
 * tableName=RepairOrderActionItem. Photos attached to the ORDER as a whole are
 * only counted today (the #roImageButtonBadge number), never fetched — so they
 * are missing from the gallery and invisible to the duplicate-photo check.
 * This finds which tableName returns them.
 * -------------------------------------------------------------------------- */
async function runSoPhotosProbe(page, context) {
  if (!(await ensureListLoaded(page))) { log('Not signed into Fullbay — aborting.'); return; }
  let id = (process.argv[3] || '').trim();
  await showAllRows(page);
  const rows = await readListRows(page);
  if (!id) {
    const first = rows.find((r) => r.repairOrderId);
    id = first && first.repairOrderId;
    log(`Using ${first && first.soNumber} (id ${id})`);
  } else if (/^so-?\d+$/i.test(id) || /^\d{1,6}$/.test(id)) {
    const want = id.replace(/^so-?/i, '');
    const hit = rows.find((r) => String(r.soNumber || '').replace(/^so-?/i, '') === want && r.repairOrderId);
    if (!hit) { log('SO not found in the list.'); return; }
    id = hit.repairOrderId;
  }
  await openOrderById(page, id);
  await sleep(2000);
  const badge = await page.$eval('#roImageButtonBadge', (e) => e.textContent.trim()).catch(() => '0');
  log(`\nSO-level attachment badge says: ${badge}`);

  const limit = CONFIG.imageLimit || 50;
  const candidates = ['RepairOrder', 'RepairOrderImage', 'WorkOrder', 'RepairOrderAttachment'];
  log('\nTrying tableName values against editImages.html:');
  for (const t of candidates) {
    const url = `${CONFIG.baseUrl}/office/global/editImages.html?classDirectory=workorder&showForCustomer=1`
      + `&tableName=${t}&primaryKeyId=${id}&imageLimit=${limit}&ajax=1`;
    const resp = await context.request.get(url).catch(() => null);
    if (!resp || !resp.ok()) { log(`  ${t.padEnd(24)} HTTP ${resp ? resp.status() : 'no response'}`); continue; }
    const body = await resp.text();
    const files = [...new Set([...body.matchAll(/["'](\/files\/[^"']+?\.(?:jpe?g|png|webp|gif))(?:\?[^"']*)?["']/gi)]
      .map((m) => m[1]))];
    log(`  ${t.padEnd(24)} HTTP ${resp.status()}  ${body.length} bytes  ${files.length} photo file(s)`);
    files.slice(0, 3).forEach((f) => log(`      ${f}`));
  }
}

/* ----------------------------------------------------------------------------
 * OPEN SERVICE ORDERS — the second half of the audit.
 *
 * Ready-to-Invoice asks "is this billable yet"; this asks "what is holding this
 * order up". Reads Tech Home's Open SOs list, then opens each order and runs the
 * O-checks over its action items.
 * -------------------------------------------------------------------------- */
const OPEN_SOS_PATH = '/office/indexOpenSOs.html';

/** The Open SOs list: one row per order, with the repairOrderId dug out of the table data. */
async function readOpenSoRows(page) {
  await page.goto(CONFIG.baseUrl + OPEN_SOS_PATH, { waitUntil: 'domcontentloaded' }).catch(() => {});
  await page.waitForSelector('#openSOTable', { timeout: 30000 }).catch(() => {});
  await sleep(2500);
  return page.evaluate(() => {
    const ZW = /[​-‍﻿­]/g;
    const clean = (s) => (s || '').replace(ZW, '').replace(/\s+/g, ' ').trim();
    const jq = window.jQuery || window.$;
    const tbl = document.getElementById('openSOTable');
    if (!tbl) return [];
    let data = [];
    try { if (jq && jq.fn.dataTable) data = jq('#openSOTable').DataTable().rows().data().toArray(); } catch (e) { /* ignore */ }
    return Array.from(tbl.querySelectorAll('tbody tr')).map((tr, i) => {
      const td = Array.from(tr.querySelectorAll('td')).map((c) => clean(c.textContent));
      const blob = JSON.stringify(data[i] || '');
      const m = blob.match(/repairOrderId[^0-9]{0,8}(\d+)/i) || blob.match(/windowOpen[^0-9]{0,20}(\d+)/i);
      return {
        soNumber: td[1] || '', serviceWriter: td[2] || '', leadTech: td[3] || '',
        assignedTech: td[4] || '', unit: td[5] || '', customer: td[6] || '',
        complaint: td[7] || '', ageText: td[10] || '', serviceStatus: td[11] || '',
        partsStatus: td[12] || '', noteCount: td[13] || '',
        repairOrderId: m ? m[1] : '',
      };
    }).filter((r) => r.soNumber);
  }).catch(() => []);
}

/** Audit every open order. Returns [{ ...row, findings }]. */
async function auditOpenSos(page) {
  const rows = scopeRows(await readOpenSoRows(page), (r) => [r.serviceWriter, r.leadTech, r.assignedTech], 'open', false);
  if (!rows.length) { log('Open SOs: none found (or the list did not load).'); return []; }
  const limit = CONFIG.maxOpenOrders > 0 ? Math.min(CONFIG.maxOpenOrders, rows.length) : rows.length;
  log(`\nOpen SOs: ${rows.length} open order(s); auditing ${limit}.`);

  const out = [];
  for (let i = 0; i < limit; i++) {
    const r = rows[i];
    process.stdout.write(`  [${i + 1}/${limit}] ${r.soNumber} (${r.ageText}) ... `);
    if (!r.repairOrderId) { log('no order id — skipped'); out.push({ ...r, findings: [], error: 'No order id' }); continue; }
    try {
      const ok = await openOrderById(page, r.repairOrderId);
      if (!ok) { log('no action items — skipped'); out.push({ ...r, findings: [], error: 'No action items' }); continue; }
      const so = await page.evaluate(extractServiceOrderInPage);
      const merged = { ...so, ...r, actionItems: so.actionItems };
      const findings = runOpenAudit(merged, { staleDays: CONFIG.openStaleDays });
      out.push({ ...merged, findings });
      log(`${so.actionItems.length} items, ${findings.length} issue(s)`);
    } catch (e) {
      log('ERROR: ' + e.message);
      out.push({ ...r, findings: [], error: e.message });
    }
  }
  return out;
}


/*
 * writeOpenHtml — standalone report for the Open-SO audit, so "Run Open Audit"
 * has somewhere to land without touching the Ready-to-Invoice report.
 */
const OPEN_CHECK_NAMES = {
  O1: 'Open too long', O2: 'Still in progress', O3: 'Not started',
  O4: 'Awaiting parts quote', O5: 'No parts on repair',
  O6: 'No photos', O7: 'Missing before/after',
};

/*
 * Renders the Open-SO report. `opts.who` names one person, which puts their name
 * in the heading — the per-employee PDFs are the same report filtered down, so a
 * tech receives only their own orders rather than the whole shop's.
 * `opts.outFile` writes somewhere other than open-report.html; the HTML string is
 * returned either way.
 */
function writeOpenHtml(openOrders, opts = {}) {
  const flagged = openOrders.filter((o) => o.findings.length).length;
  const blockers = openOrders.reduce((n, o) => n + o.findings.filter((f) => f.severity === 'blocker').length, 0);
  const stale = openOrders.filter((o) => o.findings.some((f) => f.check === 'O1')).length;
  const sorted = openOrders.slice().sort((a, b) => ageInDaysSafe(b.ageText) - ageInDaysSafe(a.ageText));

  const cards = sorted.map((o) => {
    const worst = o.findings.some((f) => f.severity === 'blocker') ? 'blocker'
      : (o.findings.length ? 'warning' : 'ok');
    const items = o.findings.length
      ? o.findings.map((f) => `<div class="f ${f.severity}">
          <span class="tag">${f.check} · ${OPEN_CHECK_NAMES[f.check] || ''}</span>
          <strong>${esc(f.title)}</strong>${f.technician ? ' <span class="tech">' + esc(f.technician) + '</span>' : ''}
          <div class="det">${esc(f.detail)}</div></div>`).join('')
      : '<div class="f ok">Nothing outstanding.</div>';
    return `<div class="so ${worst}">
      <div class="so-head"><strong>${esc(o.soNumber)}</strong>
        <span class="age">${esc(o.ageText || '')}</span>
        <span class="meta">${o.unit ? 'Unit ' + esc(o.unit) : ''}
          ${o.assignedTech ? '· Tech: ' + esc(o.assignedTech) : ''}</span>
        ${custBadgeHtml(o.customer)}
        <span class="sheet ${/done/i.test(o.partsStatus || '') ? 'yes' : 'warn'}">Parts: ${esc(o.partsStatus || 'not set')}</span>
        <span class="sheet warn">${esc(o.serviceStatus || '')}</span>
      </div>${items}</div>`;
  }).join('');

  const html = `<!doctype html><html><head><meta charset="utf-8"><title>Open SO Audit</title>
<style>
  body{margin:0;background:#f4f7fb;font-family:"Segoe UI",system-ui,sans-serif;color:#0b2341}
  .banner{background:linear-gradient(120deg,#15356b,#0b2341);color:#fff;padding:26px 0}
  .banner h1{margin:0;font-size:24px;font-weight:800;letter-spacing:-.02em}
  .banner .sub{font-size:13px;color:#bcd0ee;margin-top:6px}
  .wrap{max-width:1120px;margin:0 auto;padding:0 18px}
  .tiles{max-width:1120px;margin:18px auto;padding:0 18px;display:grid;grid-template-columns:repeat(4,1fr);gap:14px}
  .tile{background:#fff;border:1px solid #e3e9f2;border-radius:14px;padding:16px;text-align:center}
  .tile .n{font-size:26px;font-weight:800}
  .tile .l{font-size:11.5px;color:#7b8aa3;margin-top:4px}
  .tile.red .n{color:#dc2626}.tile.amber .n{color:#a16207}.tile.green .n{color:#16a34a}
  .so{background:#fff;border:1px solid #e3e9f2;border-left:5px solid #cbd5e1;border-radius:12px;padding:14px 18px;margin-bottom:12px}
  .so.blocker{border-left-color:#dc2626}.so.warning{border-left-color:#f59e0b}.so.ok{border-left-color:#16a34a}
  .so-head{display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin-bottom:9px}
  .so-head strong{font-size:15px}
  .meta{font-size:12px;color:#7b8aa3}
  .age{font-size:11px;font-weight:700;background:#eef3fa;color:#15356b;border-radius:20px;padding:4px 11px;white-space:nowrap}
  .sheet{font-size:11px;font-weight:700;border-radius:20px;padding:4px 11px;white-space:nowrap}
  .sheet.yes{background:#dcfce7;color:#15803d}.sheet.warn{background:#fef3c7;color:#a16207}
  .cust{font-size:11px;font-weight:700;border-radius:20px;padding:4px 11px;white-space:nowrap;background:#ede9fe;color:#5b21b6}
  .cust.unknown{background:#f1f5f9;color:#64748b}
  .f{border-radius:9px;padding:9px 12px;margin-bottom:7px;font-size:13px;background:#f7f9fc}
  .f.blocker{background:#fef2f2}.f.warning{background:#fffbeb}.f.ok{background:#f0fdf4;color:#15803d}
  .tag{font-size:10.5px;font-weight:800;letter-spacing:.04em;color:#64748b;margin-right:7px}
  .tech{font-size:11px;color:#7b8aa3}
  .det{font-size:12px;color:#526179;margin-top:3px}
  @media(max-width:680px){.tiles{grid-template-columns:repeat(2,1fr)}}
</style></head><body>
  <div class="banner"><div class="wrap"><h1>Open SO Audit${opts.who ? ' — ' + esc(opts.who) : ''}</h1>
    <div class="sub">${openOrders.length} open order${openOrders.length === 1 ? '' : 's'}${opts.who ? ' assigned to ' + esc(opts.who) : ''}${TECHS && !opts.who ? ' · Techs: ' + esc(techfilter.label(TECHS)) : ''} · ${new Date().toLocaleString()}</div></div></div>
  <div class="tiles">
    <div class="tile"><div class="n">${openOrders.length}</div><div class="l">Open orders</div></div>
    <div class="tile red"><div class="n">${flagged}</div><div class="l">With something outstanding</div></div>
    <div class="tile amber"><div class="n">${stale}</div><div class="l">Open too long</div></div>
    <div class="tile red"><div class="n">${blockers}</div><div class="l">Blockers</div></div>
  </div>
  <div class="wrap">${cards}</div>
</body></html>`;
  fs.writeFileSync(opts.outFile || dataPath('open-report.html'), html, 'utf8');
  return html;
}

/*
 * Who is responsible for an open order. Fullbay fills these inconsistently, so
 * take the first that is actually set rather than assuming one field.
 */
function openOrderOwner(o) {
  return (o.leadTech || o.assignedTech || o.serviceWriter || '').trim() || 'Unassigned';
}

/** Roster for the per-employee reports: who has open orders, and how bad. */
function openRoster(orders) {
  const by = new Map();
  for (const o of orders || []) {
    const name = openOrderOwner(o);
    const r = by.get(name) || { name, orders: 0, flagged: 0, blockers: 0, oldestDays: 0 };
    r.orders += 1;
    const fs_ = o.findings || [];
    if (fs_.length) r.flagged += 1;
    r.blockers += fs_.filter((f) => f.severity === 'blocker').length;
    r.oldestDays = Math.max(r.oldestDays, ageInDaysSafe(o.ageText) || 0);
    by.set(name, r);
  }
  return [...by.values()].sort((a, b) => b.blockers - a.blockers || b.orders - a.orders || a.name.localeCompare(b.name));
}

/* node audit.js open — audit the open orders on their own. */
async function runOpenOnly(page, context) {
  if (!(await ensureListLoaded(page))) { log('Not signed into Fullbay — aborting.'); return; }
  const results = await auditOpenSos(page);
  fs.writeFileSync(dataPath('open-sos.json'),
    JSON.stringify({ generatedAt: new Date().toISOString(), orders: results }, null, 2), 'utf8');
  writeOpenHtml(results);
  // Record it for the Impact timeline. Best-effort: a history problem must never
  // cost the report that was just produced.
  try {
    if (require('./scorecard').recordRun(results, new Date(), 'open')) log('Open-SO run recorded.');
  } catch (e) { log('Could not record this open run — ' + e.message); }
  const flagged = results.filter((r) => r.findings.length).length;
  log(`\nDone. ${flagged} of ${results.length} open orders have something outstanding.`);
  log('Reports written: open-report.html  and  open-sos.json');
}

/* ----------------------------------------------------------------------------
 * OPEN-SO PROBE (READ-ONLY) — node audit.js opensos
 *
 * The audit only ever looks at Ready-to-Invoice. Tech Home has an "Open SO's"
 * tab listing orders still in progress and how long they have been open. This
 * finds that page and dumps its columns and rows, so we can see what is
 * available to audit before building anything on it.
 * -------------------------------------------------------------------------- */
async function runOpenSosProbe(page, context) {
  const out = [];
  const say = (s = '') => { log(s); out.push(s); };
  const finish = () => fs.writeFileSync(dataPath('opensos-probe.txt'), out.join('\n'), 'utf8');

  if (!(await ensureListLoaded(page))) { say('Not signed into Fullbay — aborting.'); finish(); return; }
  say('Signed in.');

  // Find Tech Home from the left nav rather than guessing at a URL.
  const navLinks = await page.evaluate(() => {
    const ZW = /[​-‍﻿­]/g;
    const clean = (s) => (s || '').replace(ZW, '').replace(/\s+/g, ' ').trim();
    return Array.from(document.querySelectorAll('a')).map((a) => ({
      text: clean(a.textContent).slice(0, 40), href: a.getAttribute('href') || '',
    })).filter((l) => /tech\s*home|open\s*so/i.test(l.text) || /techHome|technicianHome/i.test(l.href));
  }).catch(() => []);
  say('');
  say('=== NAV LINKS THAT LOOK RELEVANT ===');
  if (!navLinks.length) say('  (none found on the current page)');
  [...new Map(navLinks.map((l) => [l.text + l.href, l])).values()]
    .forEach((l) => say(`  "${l.text}"  href=${l.href}`));

  const techHref = (navLinks.find((l) => /tech\s*home/i.test(l.text)) || {}).href;
  if (techHref) {
    const url = techHref.startsWith('http') ? techHref : CONFIG.baseUrl + techHref;
    say('');
    say('=== TECH HOME: ' + url);
    await page.goto(url, { waitUntil: 'domcontentloaded' }).catch(() => {});
    await sleep(4500);
    say('  landed: ' + page.url());

    const tabs = await page.evaluate(() => {
      const ZW = /[​-‍﻿­]/g;
      const clean = (s) => (s || '').replace(ZW, '').replace(/\s+/g, ' ').trim();
      return Array.from(document.querySelectorAll('a,button,li'))
        .map((e) => ({ text: clean(e.textContent).slice(0, 40), href: e.getAttribute('href') || '',
          target: e.getAttribute('data-target') || e.getAttribute('data-modal') || '' }))
        .filter((t) => t.text && t.text.length < 34 && /open|invoice|progress|assigned|so/i.test(t.text));
    }).catch(() => []);
    say('');
    say('=== TABS / LINKS ON TECH HOME ===');
    [...new Map(tabs.map((t) => [t.text + t.href, t])).values()].slice(0, 30)
      .forEach((t) => say(`  "${t.text}"  href=${t.href} target=${t.target}`));

    // Click anything that reads as the Open SOs tab, then dump the table.
    const clicked = await page.evaluate(() => {
      const ZW = /[​-‍﻿­]/g;
      const clean = (s) => (s || '').replace(ZW, '').replace(/\s+/g, ' ').trim();
      const el = Array.from(document.querySelectorAll('a,button,li'))
        .find((e) => /^open\s*so'?s?$/i.test(clean(e.textContent)));
      if (!el) return false;
      el.click(); return true;
    }).catch(() => false);
    say('');
    say('clicked an "Open SOs" tab: ' + clicked);
    await sleep(2000);

    // The tab is its own page; go there directly so the table actually loads.
    const openHref = (tabs.find((t) => /indexOpenSOs/i.test(t.href)) || {}).href
      || '/office/indexOpenSOs.html';
    const openUrl = (openHref.startsWith('http') ? openHref : CONFIG.baseUrl + openHref);
    say('=== OPEN SOs PAGE: ' + openUrl);
    await page.goto(openUrl, { waitUntil: 'domcontentloaded' }).catch(() => {});
    await sleep(6000);
    say('  landed: ' + page.url());

    const tables = await page.evaluate(() => {
      const ZW = /[​-‍﻿­]/g;
      const clean = (s) => (s || '').replace(ZW, '').replace(/\s+/g, ' ').trim();
      const vis = (el) => !!(el.offsetParent || el.getClientRects().length);
      return Array.from(document.querySelectorAll('table')).filter(vis).map((t) => ({
        id: t.id || '(none)',
        rows: t.querySelectorAll('tbody tr').length,
        head: Array.from(t.querySelectorAll('thead th')).map((h) => clean(h.textContent)).filter(Boolean),
        sample: Array.from(t.querySelectorAll('tbody tr')).slice(0, 5)
          .map((tr) => Array.from(tr.querySelectorAll('td')).map((td) => clean(td.textContent).slice(0, 28))),
      })).filter((t) => t.rows > 0);
    }).catch(() => []);
    say('');
    say('=== TABLES VISIBLE NOW ===');
    if (!tables.length) say('  (none with rows)');
    tables.forEach((t) => {
      say('');
      say(`  table id=${t.id}  rows=${t.rows}`);
      if (t.head.length) say('    columns: ' + t.head.join(' | '));
      t.sample.forEach((r) => say('    ' + r.join(' | ')));
    });
  } else {
    say('');
    say('Could not find a Tech Home link from the current page.');
  }
  // Row ids so the orders can actually be opened, then inspect one to learn the
  // action-item status vocabulary and how parts state is shown.
  const rows = await page.evaluate(() => {
    const ZW = /[​-‍﻿­]/g;
    const clean = (s) => (s || '').replace(ZW, '').replace(/\s+/g, ' ').trim();
    const jq = window.jQuery || window.$;
    const out = [];
    const tbl = document.getElementById('openSOTable');
    if (!tbl) return out;
    // The repairOrderId hides in the DataTable's row data, same as the
    // Ready-to-Invoice list, not in the visible markup.
    let data = [];
    try { if (jq && jq.fn.dataTable) data = jq('#openSOTable').DataTable().rows().data().toArray(); } catch (e) { /* ignore */ }
    Array.from(tbl.querySelectorAll('tbody tr')).forEach((tr, i) => {
      const tds = Array.from(tr.querySelectorAll('td')).map((td) => clean(td.textContent));
      let id = '';
      const blob = JSON.stringify(data[i] || '');
      const m = blob.match(/repairOrderId[^0-9]{0,8}(\d+)/i) || blob.match(/windowOpen[^0-9]{0,20}(\d+)/i);
      if (m) id = m[1];
      out.push({ so: tds[1] || '', age: tds[10] || '', svc: tds[11] || '', parts: tds[12] || '', id });
    });
    return out;
  }).catch(() => []);
  say('');
  say('=== OPEN SOs WITH IDS ===');
  rows.forEach((r) => say(`  ${r.so.padEnd(10)} age=${r.age.padEnd(8)} service=${r.svc.padEnd(12)} parts=${(r.parts || '-').padEnd(8)} id=${r.id || 'NOT FOUND'}`));

  const first = rows.find((r) => r.id);
  if (first) {
    say('');
    say('=== ACTION ITEMS ON ' + first.so + ' (an open order) ===');
    await openOrderById(page, first.id);
    await sleep(2500);
    const items = await page.evaluate(() => {
      const ZW = /[​-‍﻿­]/g;
      const clean = (s) => (s || '').replace(ZW, '').replace(/\s+/g, ' ').trim();
      return Array.from(document.querySelectorAll('.soai-container')).map((c) => {
        const nEl = c.querySelector('[data-soai-action-item-number]');
        const sel = c.querySelector('select[id^="status"]');
        const status = sel && sel.options[sel.selectedIndex] ? clean(sel.options[sel.selectedIndex].textContent) : '';
        const allStatuses = sel ? Array.from(sel.options).map((o) => clean(o.textContent)) : [];
        const steps = Array.from(c.querySelectorAll('.progress-step label')).map((l) => clean(l.textContent));
        const body = clean(c.textContent);
        return {
          num: nEl ? nEl.getAttribute('data-soai-action-item-number') : '',
          note: clean((c.querySelector('.soai-original-note-container p') || {}).textContent).slice(0, 60),
          status,
          allStatuses,
          steps,
          quote: /needs?\s*quote|quote\s*needed|awaiting\s*quote/i.test(body),
        };
      });
    }).catch(() => []);
    items.forEach((it) => {
      say('');
      say(`  AI ${it.num}  status="${it.status}"  needsQuoteText=${it.quote}  "${it.note}"`);
      say('    progress steps: ' + (it.steps.join(' | ') || '(none)'));
    });
    if (items[0]) {
      say('');
      say('=== FULL STATUS VOCABULARY (dropdown options) ===');
      items[0].allStatuses.forEach((s) => say('    ' + s));
    }
  }

  finish();
  log('\nWrote opensos-probe.txt');
}

/* ----------------------------------------------------------------------------
 * PARTS PROBE (READ-ONLY) — node audit.js parts <SO or repairOrderId>
 *
 * Check B currently knows only a yes/no "No Parts" flag per action item. To
 * honour "the parts for both sensors went on one item", we need to know HOW
 * MANY parts each item carries. This dumps whatever the page exposes so we can
 * see whether a count is available at all.
 * -------------------------------------------------------------------------- */
async function runPartsProbe(page, context) {
  const out = [];
  const say = (s = '') => { log(s); out.push(s); };
  const finish = () => fs.writeFileSync(dataPath('parts-probe.txt'), out.join('\n'), 'utf8');

  if (!(await ensureListLoaded(page))) { say('Not signed into Fullbay — aborting.'); finish(); return; }
  let id = (process.argv[3] || '').trim();
  if (/^so-?\d+$/i.test(id) || /^\d{1,6}$/.test(id)) {
    await showAllRows(page);
    const rows = await readListRows(page);
    const want = id.replace(/^so-?/i, '');
    const hit = rows.find((r) => String(r.soNumber || '').replace(/^so-?/i, '') === want && r.repairOrderId);
    if (!hit) { say('SO not found in the list.'); finish(); return; }
    id = hit.repairOrderId;
  }
  await openOrderById(page, id);
  await sleep(2500);
  say('url: ' + page.url());

  const info = await page.evaluate(() => {
    const ZW = /[​-‍﻿­]/g;
    const clean = (s) => (s || '').replace(ZW, '').replace(/\s+/g, ' ').trim();
    return Array.from(document.querySelectorAll('.soai-container')).map((c) => {
      const nEl = c.querySelector('[data-soai-action-item-number]');
      const num = nEl ? nEl.getAttribute('data-soai-action-item-number') : '';
      const note = clean((c.querySelector('.soai-original-note-container p') || {}).textContent);
      let noParts = false;
      c.querySelectorAll('.progress-step label').forEach((l) => {
        if (/^No Parts$/i.test(clean(l.textContent))) noParts = true;
      });
      // Anything inside the item whose id/class/text mentions parts.
      const hits = [];
      c.querySelectorAll('*').forEach((e) => {
        if (e.children.length > 3) return;
        const key = (e.id || '') + ' ' + String(e.className && e.className.baseVal === undefined ? e.className : '');
        const txt = clean(e.textContent);
        if (/part/i.test(key) || /^\s*parts?/i.test(txt)) {
          hits.push({ tag: e.tagName.toLowerCase(), id: e.id || '', cls: String(key).slice(0, 46), txt: txt.slice(0, 70) });
        }
      });
      const seen = new Set();
      return { num, note: note.slice(0, 70), noParts,
        hits: hits.filter((h) => { const k = h.id + h.cls + h.txt; if (seen.has(k)) return false; seen.add(k); return true; }).slice(0, 10) };
    });
  }).catch(() => []);

  say('action items found: ' + info.length);
  info.forEach((ai) => {
    say('');
    say(`AI ${ai.num}  noParts=${ai.noParts}  "${ai.note}"`);
    if (!ai.hits.length) say('   (nothing parts-like inside this item)');
    ai.hits.forEach((h) => say(`   <${h.tag}> id="${h.id}" cls="${h.cls}" text="${h.txt}"`));
  });
  // Nothing parts-like sits inside an action item, so look at the Parts List tab.
  say('');
  say('=== PARTS LIST TAB ===');
  await page.goto(`${CONFIG.baseUrl}/office/workorder/partsList.html?repairOrderId=${id}`,
    { waitUntil: 'domcontentloaded' }).catch(() => {});
  await sleep(3500);
  say('url: ' + page.url());
  const parts = await page.evaluate(() => {
    const ZW = /[​-‍﻿­]/g;
    const clean = (s) => (s || '').replace(ZW, '').replace(/\s+/g, ' ').trim();
    const tables = Array.from(document.querySelectorAll('table')).map((t) => ({
      id: t.id || '(none)',
      rows: t.querySelectorAll('tbody tr').length,
      head: Array.from(t.querySelectorAll('thead th')).map((h) => clean(h.textContent)).filter(Boolean),
      sample: Array.from(t.querySelectorAll('tbody tr')).slice(0, 8)
        .map((tr) => Array.from(tr.querySelectorAll('td')).map((td) => clean(td.textContent).slice(0, 34))),
    }));
    return { tables, onLogin: !!document.querySelector('input[type="password"]') };
  }).catch((e) => ({ error: e.message }));
  if (parts.error) say('  could not read: ' + parts.error);
  else {
    say('  on login page: ' + parts.onLogin);
    (parts.tables || []).forEach((t) => {
      say('');
      say(`  table id=${t.id} rows=${t.rows}`);
      if (t.head.length) say('    columns: ' + t.head.join(' | '));
      t.sample.forEach((r) => say('    ' + r.join(' | ')));
    });
  }

  finish();
  log('\nWrote parts-probe.txt');
}

/* ----------------------------------------------------------------------------
 * ESTIMATE ADDRESS FIX — the one place FreeAudit WRITES to Fullbay.
 *
 * Sets the Bill To and Ship To addresses on an estimate to the facility that
 * matches the labour location on the order's action items ("GA Labor" -> the
 * Atlanta, GA address). The tax location is never touched, the labour rate is
 * never touched, and a new vendor address is never created.
 *
 * It refuses to act unless the situation is unambiguous:
 *   - every labour item on the order agrees on one location
 *   - that location resolves to exactly one facility (see taxmap.js)
 *   - the picker offers a row whose title matches that facility exactly
 * Anything else is reported and left alone. Every change is verified by
 * re-reading the field afterwards.
 * -------------------------------------------------------------------------- */
const ZW_SRC = '[\\u200B-\\u200D\\uFEFF\\u00AD]';

/** Read what the estimate currently says. Pure read. */
async function readEstimateState(page, repairOrderId) {
  await page.goto(`${CONFIG.baseUrl}/office/workorder/approveRepairOrderQuote.html?repairOrderId=${repairOrderId}`,
    { waitUntil: 'domcontentloaded' });
  // Wait for what we actually need instead of a flat 3.5s. The estimate is
  // usually ready in well under a second; occasionally it needs longer, and a
  // fixed pause was both slower on average and less reliable at the tail.
  await page.waitForSelector('#billingDisplayAddress', { timeout: 25000 }).catch(() => {});
  // The address fields are populated by script after the markup appears, so wait
  // for a value rather than merely the element. An empty value is legitimate on
  // an order with no address set, hence the short cap and the tolerated timeout.
  await page.waitForFunction(() => {
    const b = document.getElementById('billingDisplayAddress');
    const s = document.getElementById('shipToDisplayAddress');
    return (b && b.value.trim()) || (s && s.value.trim());
  }, { timeout: 6000 }).catch(() => {});
  return page.evaluate((zw) => {
    const ZW = new RegExp(zw, 'g');
    const clean = (s) => (s || '').replace(ZW, '').replace(/\s+/g, ' ').trim();
    const val = (id) => { const el = document.getElementById(id); return el ? clean(el.value) : ''; };
    // Labour location: the DISPLAYED value of each item's "<XX> Labor" dropdown.
    const RE = /^([A-Za-z]{2})\s+Labor$/;
    const abbrs = [];
    document.querySelectorAll('select').forEach((el) => {
      const o = el.options && el.selectedIndex >= 0 ? el.options[el.selectedIndex] : null;
      const m = o && clean(o.textContent).match(RE);
      if (m) abbrs.push(m[1].toUpperCase());
    });
    if (!abbrs.length) {
      document.querySelectorAll('*').forEach((el) => {
        if (el.children.length > 2) return;
        if (el.closest('select, option, .dropdown-menu, ul')) return;
        const m = clean(el.textContent).match(RE);
        if (m) abbrs.push(m[1].toUpperCase());
      });
    }
    return {
      billToDisplay: val('billingDisplayAddress'),
      shipToDisplay: val('shipToDisplayAddress'),
      billToId: val('billingCustomerAddressId'),
      shipToId: val('shipToCustomerAddressId'),
      laborAbbrs: [...new Set(abbrs)],
    };
  }, ZW_SRC);
}

/**
 * Point one address field at `facilityName` using the same picker a person uses.
 * Returns { ok, reason?, chose? }.
 */
/** Open a field's address picker and show all of its rows. Returns 'ok' or why not. */
async function openAddressPicker(page, fieldId) {
  const opened = await page.evaluate((fid) => {
    const el = document.getElementById(fid);
    if (!el) return 'field missing';
    const grp = el.closest('.input-group');
    const pencil = grp && grp.querySelector('span[onclick*="openFindAddressModal"]');
    if (!pencil) return 'no edit control';
    pencil.click();
    return 'ok';
  }, fieldId);
  if (opened !== 'ok') return opened;
  // The picker is fetched over AJAX; wait for its rows rather than guessing.
  await page.waitForFunction(() =>
    document.querySelectorAll('#addresslist tbody tr').length > 0,
  { timeout: 20000 }).catch(() => {});

  // Show every address — the picker paginates at 10 and the match may be deeper.
  // (Reset the settle counter: the picker opens several times per page.)
  await page.evaluate(() => {
    window.__faRows = -1;
    const sel = document.querySelector('select[name="addresslist_length"]');
    if (sel) {
      sel.value = '100';
      sel.dispatchEvent(new Event('change', { bubbles: true }));
    }
  }).catch(() => {});
  // DataTables redraws asynchronously — wait for the row count to settle rather
  // than pausing a fixed 1.2s on every single field of every single order.
  await page.waitForFunction(() => {
    const n = document.querySelectorAll('#addresslist tbody tr').length;
    if (window.__faRows === n) return true;
    window.__faRows = n;
    return false;
  }, { timeout: 6000, polling: 250 }).catch(() => {});
  return 'ok';
}

/*
 * A labour state tax-locations.json doesn't list yet (it ships inside
 * FreeAudit.exe, not with code updates, so a copy can lag behind): read the
 * facilities out of Fullbay's own address book instead. READ-ONLY — the picker
 * is closed without choosing anything. taxmap.facilityFromRows decides, and only
 * when exactly one facility is in that state.
 */
async function facilityFromPicker(page, abbr) {
  const opened = await openAddressPicker(page, 'billingDisplayAddress');
  if (opened !== 'ok') return { ok: false, reason: `could not open the address picker (${opened})` };
  const rows = await page.evaluate((zw) => {
    const ZW = new RegExp(zw, 'g');
    const clean = (s) => (s || '').replace(ZW, '').replace(/\s+/g, ' ').trim();
    return Array.from(document.querySelectorAll('#addresslist tbody tr'))
      .filter((tr) => /^selectAddress\(/.test(tr.getAttribute('onclick') || ''))   // not Add New / Clear
      .map((tr) => { const td = tr.querySelectorAll('td'); return { title: clean(td[1] && td[1].textContent), address: clean(td[2] && td[2].textContent) }; })
      .filter((r) => r.title && r.title !== 'Select Address');
  }, ZW_SRC).catch(() => []);
  // Close it with its own X, and wait until it is really gone, so the fix that
  // follows opens a fresh picker rather than clicking into this one.
  await page.evaluate(() => {
    const list = document.getElementById('addresslist');
    const modal = list && list.closest('.modal');
    const x = modal && modal.querySelector('button.close, [data-dismiss="modal"]');
    if (x) x.click();
  }).catch(() => {});
  await page.waitForFunction(() => { const l = document.getElementById('addresslist'); return !l || !l.offsetParent; }, { timeout: 8000 }).catch(() => {});
  await sleep(300);
  return require('./taxmap').facilityFromRows(rows, abbr);
}

async function applyAddress(page, which, facilityName) {
  const fieldId = which === 'billing' ? 'billingDisplayAddress' : 'shipToDisplayAddress';
  // What the field says now, so the save can be detected by the value CHANGING
  // rather than by waiting a fixed three seconds and hoping.
  const wasValue = await page.evaluate((fid) => {
    const el = document.getElementById(fid);
    return el ? el.value : '';
  }, fieldId).catch(() => '');

  const opened = await openAddressPicker(page, fieldId);
  if (opened !== 'ok') return { ok: false, reason: opened };

  // Click the row whose TITLE matches the facility exactly. Never "Add New Address".
  const picked = await page.evaluate((args) => {
    const ZW = new RegExp(args.zw, 'g');
    const clean = (s) => (s || '').replace(ZW, '').replace(/\s+/g, ' ').trim();
    const want = clean(args.facility).toLowerCase();
    const rows = Array.from(document.querySelectorAll('#addresslist tbody tr'));
    for (const tr of rows) {
      const oc = tr.getAttribute('onclick') || '';
      if (!/^selectAddress\(/.test(oc)) continue;         // ignore Add New / Clear
      const cells = tr.querySelectorAll('td');
      const title = clean(cells[1] ? cells[1].textContent : '');
      if (title.toLowerCase() === want) { tr.click(); return { ok: true, chose: title }; }
    }
    return { ok: false, reason: 'no row titled "' + args.facility + '" in the picker' };
  }, { facility: facilityName, zw: ZW_SRC });

  // selectAddress() closes the picker and writes the field. Wait for that to be
  // visible rather than pausing 3s per field — on an order needing both Bill To
  // and Ship To that pause alone cost six seconds.
  if (picked.ok) {
    await page.waitForFunction((args) => {
      const el = document.getElementById(args.fid);
      if (!el) return false;
      const open = document.querySelector('#addresslist');
      const closed = !open || !open.offsetParent;
      return closed && el.value !== args.was;
    }, { fid: fieldId, was: wasValue }, { timeout: 12000 }).catch(() => {});
    // A short settle so the field's own save request is away before the next
    // field opens its picker on the same page.
    await sleep(400);
  }
  return picked;
}

/**
 * Fix one order. Returns a result describing what happened — never throws.
 */
async function fixOrderAddresses(page, repairOrderId, soNumber) {
  const taxmap = require('./taxmap');
  const label = soNumber || repairOrderId;
  const before = await readEstimateState(page, repairOrderId);

  if (before.laborAbbrs.length === 0) {
    return { so: label, action: 'skipped', reason: 'no labour location on the estimate' };
  }
  if (before.laborAbbrs.length > 1) {
    return { so: label, action: 'skipped', reason: `mixed labour locations (${before.laborAbbrs.join(', ')}) — needs a human` };
  }
  const abbr = before.laborAbbrs[0];
  let verdict = taxmap.checkEstimate(before, abbr);
  // Not in tax-locations.json: Fullbay's address book may still have exactly one
  // facility in that state (how TX -> Dallas, TX reaches every copy).
  let fromBook = null;
  if (!verdict.ok && /^no facility in state/.test(verdict.reason)) {
    const f = await facilityFromPicker(page, abbr);
    if (!f.ok) return { so: label, action: 'skipped', reason: `${abbr}: ${f.reason}` };
    fromBook = f.address;
    verdict = taxmap.checkAgainst(before, fromBook);
  }
  if (!verdict.ok) return { so: label, action: 'skipped', reason: `${abbr}: ${verdict.reason}` };
  if (!verdict.problems.length) {
    return { so: label, action: 'ok', reason: `already set to ${verdict.expected.name}` };
  }

  const facility = verdict.expected.name;
  const changed = [];
  const failed = [];
  for (const p of verdict.problems) {
    const which = p.field === 'billTo' ? 'billing' : 'shipTo';
    const r = await applyAddress(page, which, facility);
    if (r.ok) changed.push(p.field); else failed.push(`${p.field}: ${r.reason}`);
  }

  // Verify by re-reading the estimate rather than trusting the click.
  const after = await readEstimateState(page, repairOrderId);
  const stillWrong = fromBook ? taxmap.checkAgainst(after, fromBook) : taxmap.checkEstimate(after, abbr);
  const verified = stillWrong.ok && stillWrong.problems.length === 0;

  return {
    so: label,
    action: verified ? 'fixed' : (changed.length ? 'partial' : 'failed'),
    facility,
    abbr,
    changed,
    failed,
    before: { billTo: before.billToDisplay, shipTo: before.shipToDisplay },
    after: { billTo: after.billToDisplay, shipTo: after.shipToDisplay },
    verified,
  };
}

/* ----------------------------------------------------------------------------
 * ADDRESS-PICKER PROBE (READ-ONLY) — node audit.js addrmodal <SO or id>
 *
 * Opens the Bill To address picker (the pencil next to the field, which calls
 * openFindAddressModal) and dumps the choices it offers, so the automatic fix
 * can select an entry the same way a person does. Nothing is chosen or saved.
 * Never touches the separate "Add Address" button — new vendor addresses are
 * strictly off-limits.
 * -------------------------------------------------------------------------- */
/*
 * node audit.js fixaddresses   — set Bill To / Ship To on EVERY Ready-to-Invoice
 * order to match its labour location. This is the only thing FreeAudit does that
 * writes to Fullbay, and it is deliberately SEPARATE from the audit: an audit
 * stays read-only and can be run any time without changing records.
 *
 * Skips anything ambiguous rather than guessing. Writes address-fixes.json.
 */
/* node audit.js addrbook <SO> <STATE> — READ-ONLY. Which facility would Fix
 * Addresses take from Fullbay's address book for that state? Opens the order's
 * Bill To picker, reads it, closes it; chooses and saves nothing. */
async function runAddrBookProbe(page, context) {
  if (!(await ensureListLoaded(page))) { log('Not signed into Fullbay — aborting.'); return; }
  const want = String(process.argv[3] || '').replace(/^so-?/i, '');
  const abbr = String(process.argv[4] || '').toUpperCase();
  if (!want || !/^[A-Z]{2}$/.test(abbr)) { log('usage: node audit.js addrbook <SO-number> <STATE>'); return; }
  await showAllRows(page);
  const hit = (await readListRows(page)).find((r) => String(r.soNumber).replace(/^so-?/i, '') === want && r.repairOrderId);
  if (!hit) { log(`SO ${want} is not in the Ready-to-Invoice list.`); return; }
  const before = await readEstimateState(page, hit.repairOrderId);
  log(`${hit.soNumber}: labour ${before.laborAbbrs.join(', ') || '(none)'} · bill to "${before.billToDisplay}" · ship to "${before.shipToDisplay}"`);
  const f = await facilityFromPicker(page, abbr);
  if (!f.ok) { log(`${abbr}: ${f.reason}`); return; }
  const v = require('./taxmap').checkAgainst(before, f.address);
  log(`${abbr} -> ${f.address.name}: ${f.address.street}, ${f.address.city}, ${f.address.state} ${f.address.zip}`);
  log(v.problems.length ? 'Fix Addresses would change: ' + v.problems.map((p) => p.field).join(', ') : 'Already correct — Fix Addresses would leave it.');
  const after = await readEstimateState(page, hit.repairOrderId);
  log(`unchanged after the lookup: ${after.billToDisplay === before.billToDisplay && after.shipToDisplay === before.shipToDisplay}`);
}

/* node audit.js techs — learn every tech name from Fullbay's Ready-to-Invoice and
 * Open SO lists for the picker. Read-only, and opens no orders. */
async function runTechsRefresh(page, context) {
  if (!(await ensureListLoaded(page))) { log('Not signed into Fullbay — aborting.'); return; }
  await showAllRows(page);
  const rti = await readListRows(page);
  const open = await readOpenSoRows(page);
  const names = techfilter.remember([
    ...rti.map((r) => r.serviceWriter),
    ...open.flatMap((r) => [r.serviceWriter, r.leadTech, r.assignedTech]),
  ]) || [];
  log(`Techs: ${names.length} known — ${names.join(', ')}`);
}

async function runFixAddresses(page, context) {
  // The facility list ships inside FreeAudit.exe, not with code updates (it is
  // kept out of the public repo), so a copy set up before it existed has none.
  // Say so once, instead of failing every order the same way.
  const noList = require('./taxmap').unavailable();
  if (noList) {
    log(`This PC has no facility address list (${noList}), so Fix Addresses cannot match labour states to addresses.`);
    log('Download the latest FreeAudit.exe and run it once; it brings the list with it.');
    return;
  }
  if (!(await ensureListLoaded(page))) { log('Not signed into Fullbay — aborting.'); return; }
  await showAllRows(page);
  const rows = scopeRows((await readListRows(page)).filter((r) => r.repairOrderId), (r) => [r.serviceWriter], 'Ready-to-Invoice', false);
  const limit = CONFIG.maxOrders > 0 ? Math.min(CONFIG.maxOrders, rows.length) : rows.length;
  log(`Fixing estimate addresses on ${limit} order(s).\n`);

  const out = [];
  for (let i = 0; i < limit; i++) {
    const r = rows[i];
    process.stdout.write(`  [${i + 1}/${limit}] ${r.soNumber} ... `);
    try {
      const fx = await fixOrderAddresses(page, r.repairOrderId, r.soNumber);
      out.push(fx);
      if (fx.action === 'fixed') log(`set to ${fx.facility} (labour ${fx.abbr})`);
      else if (fx.action === 'ok') log(`already correct (${fx.reason})`);
      else if (fx.action === 'skipped') log(`skipped — ${fx.reason}`);
      else log(`${fx.action} — ${(fx.failed || []).join('; ')}`);
    } catch (e) {
      log(`error — ${e.message}`);
      out.push({ so: r.soNumber, action: 'error', reason: e.message });
    }
  }

  const n = (a) => out.filter((f) => f.action === a).length;
  const problems = out.filter((f) => ['partial', 'failed', 'error'].includes(f.action));
  log(`\nDone. ${n('fixed')} fixed, ${n('ok')} already correct, ${n('skipped')} left for a human, ${problems.length} problem(s).`);
  if (problems.length) {
    log('Orders whose addresses could NOT be set:');
    problems.forEach((f) => log(`  ${f.so} — ${f.reason || (f.failed || []).join('; ')}`));
  }
  fs.writeFileSync(dataPath('address-fixes.json'),
    JSON.stringify({ ranAt: new Date().toISOString(), techs: TECHS ? TECHS.names : 'all', results: out }, null, 2), 'utf8');
  log('Wrote address-fixes.json');
}

/*
 * node audit.js fixaddr <SO or repairOrderId>   — fix ONE order (writes).
 * Used to verify the writer on a single known order before it runs across a
 * whole audit.
 */
async function runFixAddr(page, context) {
  if (!(await ensureListLoaded(page))) { log('Not signed into Fullbay — aborting.'); return; }
  let id = (process.argv[3] || '').trim();
  let so = '';
  if (!id) { log('usage: node audit.js fixaddr <SO-number or repairOrderId>'); return; }
  if (/^so-?\d+$/i.test(id) || /^\d{1,6}$/.test(id)) {
    await showAllRows(page);
    const rows = await readListRows(page);
    const want = id.replace(/^so-?/i, '');
    const hit = rows.find((r) => String(r.soNumber || '').replace(/^so-?/i, '') === want && r.repairOrderId);
    if (!hit) { log(`SO ${id} is not in the Ready-to-Invoice list.`); return; }
    so = hit.soNumber; id = hit.repairOrderId;
  }
  log(`Fixing addresses on ${so || id}…`);
  const r = await fixOrderAddresses(page, id, so);
  log('');
  log('  result   : ' + r.action.toUpperCase() + (r.reason ? ' — ' + r.reason : ''));
  if (r.facility) log('  facility : ' + r.facility + '  (labour ' + r.abbr + ')');
  if (r.before) {
    log('  bill to  : ' + JSON.stringify(r.before.billTo) + '  ->  ' + JSON.stringify(r.after.billTo));
    log('  ship to  : ' + JSON.stringify(r.before.shipTo) + '  ->  ' + JSON.stringify(r.after.shipTo));
  }
  if (r.failed && r.failed.length) r.failed.forEach((f) => log('  FAILED   : ' + f));
  if (r.verified !== undefined) log('  verified : ' + r.verified);
}

async function runAddrModalProbe(page, context) {
  const out = [];
  const say = (s = '') => { log(s); out.push(s); };
  const finish = () => fs.writeFileSync(dataPath('addr-modal.txt'), out.join('\n'), 'utf8');

  if (!(await ensureListLoaded(page))) { say('Not signed into Fullbay — aborting.'); finish(); return; }
  let id = (process.argv[3] || '').trim();
  const looksLikeSo = /^so-?\d+$/i.test(id) || /^\d{1,6}$/.test(id);
  if (looksLikeSo) {
    await showAllRows(page);
    const rows = await readListRows(page);
    const want = id.replace(/^so-?/i, '');
    const hit = rows.find((r) => String(r.soNumber || '').replace(/^so-?/i, '') === want && r.repairOrderId);
    if (!hit) { say(`SO ${id} not in the Ready-to-Invoice list.`); finish(); return; }
    id = hit.repairOrderId;
    say(`SO ${hit.soNumber} -> repairOrderId ${id}`);
  }

  await page.goto(`${CONFIG.baseUrl}/office/workorder/approveRepairOrderQuote.html?repairOrderId=${id}`,
    { waitUntil: 'domcontentloaded' });
  await sleep(4000);
  say('estimate url: ' + page.url());

  // Click the pencil beside "Bill to address" (never the Add Address button).
  const opened = await page.evaluate(() => {
    const el = document.getElementById('billingDisplayAddress');
    if (!el) return 'no billingDisplayAddress field';
    const grp = el.closest('.input-group');
    const pencil = grp && grp.querySelector('span[onclick*="openFindAddressModal"]');
    if (!pencil) return 'no pencil control found';
    pencil.click();
    return 'clicked';
  });
  say('open picker: ' + opened);
  await sleep(4000);

  const modal = await page.evaluate(() => {
    const ZW = /[​-‍﻿­]/g;
    const clean = (s) => (s || '').replace(ZW, '').replace(/\s+/g, ' ').trim();
    const vis = (el) => !!(el.offsetParent || el.getClientRects().length);
    const panel = Array.from(document.querySelectorAll('.modal, [role="dialog"]')).filter(vis)[0];
    if (!panel) return null;
    // Rows a person would click to choose an address.
    const rows = Array.from(panel.querySelectorAll('tr, li, .list-group-item, [onclick]'))
      .filter((el) => el.children.length <= 6)
      .map((el) => ({ text: clean(el.textContent).slice(0, 160), onclick: (el.getAttribute('onclick') || '').slice(0, 200) }))
      .filter((r) => r.text);
    const seen = new Set();
    return {
      title: clean((panel.querySelector('.modal-title') || {}).textContent || ''),
      rows: rows.filter((r) => { if (seen.has(r.text)) return false; seen.add(r.text); return true; }).slice(0, 40),
      html: clean(panel.outerHTML).slice(0, 2500),
    };
  });

  if (!modal) say('no visible modal appeared');
  else {
    say('');
    say('modal title: ' + modal.title);
    say('');
    say('=== CHOOSABLE ROWS ===');
    modal.rows.forEach((r) => { say('  ' + r.text); if (r.onclick) say('      onclick=' + r.onclick); });
    say('');
    say('=== MODAL HTML (truncated) ===');
    say('  ' + modal.html);
  }
  finish();
  log('\nWrote addr-modal.txt');
}

/* ----------------------------------------------------------------------------
 * Entry point.
 * -------------------------------------------------------------------------- */
// Allow requiring this file (e.g. for offline parser tests) without launching a browser.
if (require.main !== module) { module.exports = { loadSheetCompletionMap, extractTabCompletion, buildMapFromTabs, sheetPeriodRank, driveTimeFindings, photoRefsFrom, unitVariants, lookupUnit, writeJson, writeCsv, writeHtml, writeOpenHtml, openRoster, openOrderOwner, extractServiceOrderInPage }; }

if (require.main === module) (async () => {
  // Open the Vorto portal so a person can sign in (session saved to .vorto-profile).
  if (MODE === 'vorto-login') { await vorto.signIn(); return; }
  // Live check against the Vorto portal — e.g. node audit.js vortotest ALMZ1234DV:MT-XXXX
  if (MODE === 'vortotest') {
    const args = process.argv.slice(3);
    if (!args.length) { log('usage: node audit.js vortotest UNIT[:MT] [UNIT[:MT] ...]'); return; }
    const items = args.map((a) => { const [unit, mt] = a.split(':'); return { unit, mt: mt || '' }; });
    log(JSON.stringify(await vorto.lookupOrders(items), null, 2));
    return;
  }

  // Offline check of the sheet tracker — no browser needed.
  if (MODE === 'sheettest') {
    const s = await loadSheetCompletionMap();
    if (!s) { log('No .xlsx tracker found.'); return; }
    log(`Loaded ${s.map.size} units from ${s.tabsUsed.length} tab(s) across ${s.files.length} file(s): ${s.files.join(', ')}.`);
    log('Tabs used: ' + s.tabsUsed.join(' | '));
    // Includes units from tabs that previously failed to load.
    ['ALMZ8277DV', 'ALMZ9147DV', 'ALMZ3324DV', 'ALMZ1168HC', 'ALMZ1031FB', 'ALMZ1230FB'].forEach((u) => {
      const e = lookupUnit(s, u);
      log(`  ${u} -> ${e ? (e.complete ? 'COMPLETE' : 'not complete') + ' (raw: "' + e.status + '") [' + e.tab + ']' : 'Not found'}`);
    });
    return;
  }

  // Test whether Fullbay accepts a scripted login — uses a FRESH temp profile so the
  // real saved session is never touched.
  if (MODE === 'logintest') {
    if (!readFullbayCreds()) { log('No valid credentials in fullbay-credentials.json (still has placeholders?).'); return; }
    const dir = dataPath('.fb-logintest');
    fs.rmSync(dir, { recursive: true, force: true });
    const ctx = await chromium.launchPersistentContext(dir, { headless: false, viewport: null, args: ['--start-maximized'] });
    const pg = ctx.pages()[0] || (await ctx.newPage());
    try {
      await pg.goto(CONFIG.listUrl, { waitUntil: 'domcontentloaded' }).catch(() => {});
      await sleep(2000);
      log('Reached Fullbay. Attempting scripted sign-in…');
      await autoLoginFullbay(pg);
      await pg.goto(CONFIG.listUrl, { waitUntil: 'domcontentloaded' }).catch(() => {});
      const list = !!(await safe$(pg, '#readyToInvoice'));
      if (list) await waitForRows(pg);
      const stillLogin = !!(await safe$(pg, 'input[type="password"]'));
      log('\n' + (list ? '✅ SUCCESS — Fullbay accepted the scripted login (the list loaded).'
        : (stillLogin ? '❌ BLOCKED — still on the login screen (Fullbay rejected the scripted login).'
          : '⚠️ UNCLEAR — left the login page but the list did not load.')));
      const txt = await pg.evaluate(() => (document.body.innerText || '').replace(/\s+/g, ' ').slice(0, 220)).catch(() => '');
      log('Page now: ' + txt);
      log('\nBrowser stays open 12s.');
      await sleep(12000);
    } finally { await ctx.close(); fs.rmSync(dir, { recursive: true, force: true }); }
    return;
  }

  // A run that was force-killed can leave its Chromium alive holding this
  // profile; the next launch then attaches to that dead session and shows an
  // empty about:blank window. Handle that REACTIVELY — try to launch, and only
  // clear leftovers if Playwright actually reports the conflict. Killing
  // pre-emptively on every run risks killing the browser this run depends on.
  // Signing in is the one thing a person does BY HAND in this browser, so it is
  // always visible — a headless sign-in window cannot be typed into, and the run
  // would just sit there until it timed out.
  const mustBeVisible = (MODE === 'login');
  const launchOpts = {
    headless: mustBeVisible ? false : !!CONFIG.headless,
    viewport: null,
    args: ['--start-maximized'],
  };
  let context;
  try {
    context = await chromium.launchPersistentContext(PROFILE_DIR, launchOpts);
  } catch (e) {
    if (!/existing browser session|already in use/i.test(e.message || '')) throw e;
    log('  A leftover browser is holding the sign-in profile — clearing it…');
    await releaseProfileLock(PROFILE_DIR);
    await sleep(2500);
    context = await chromium.launchPersistentContext(PROFILE_DIR, launchOpts);
  }
  const page = context.pages()[0] || (await context.newPage());
  try {
    if (MODE === 'probe') await runProbe(page, context);
    else if (MODE === 'photos') await runPhotoProbe(page, context);
    else if (MODE === 'viewer') await runViewerProbe(page, context);
    else if (MODE === 'aihtml') await runAiHtmlProbe(page, context);
    else if (MODE === 'imgapi') await runImgApiProbe(page, context);
    else if (MODE === 'sheet') await runSheetProbe(page, context);
    else if (MODE === 'notes') await runNotesProbe(page, context);
    else if (MODE === 'estimate') await runEstimateProbe(page, context);
    else if (MODE === 'parts') await runPartsProbe(page, context);
    else if (MODE === 'opensos') await runOpenSosProbe(page, context);
    else if (MODE === 'sophotos') await runSoPhotosProbe(page, context);
    else if (MODE === 'open') await runOpenOnly(page, context);
    else if (MODE === 'addrmodal') await runAddrModalProbe(page, context);
    else if (MODE === 'fixaddr') await runFixAddr(page, context);
    else if (MODE === 'fixaddresses') await runFixAddresses(page, context);
    else if (MODE === 'techs') await runTechsRefresh(page, context);
    else if (MODE === 'addrbook') await runAddrBookProbe(page, context);
    else if (MODE === 'login') {
      // A person is signing in on purpose: never auto-fill (it breaks the SSO
      // screen), and give them 15 minutes to get through Microsoft.
      log('Opening Fullbay. Sign in in the browser window — including "Continue with Microsoft".');
      const ok = await ensureListLoaded(page, { autoLogin: false, waitMinutes: 15 });
      log(ok ? '\nFullbay connected — audits can be run now.' : '\nSign-in was not completed.');
      await sleep(1500);
    } else if (MODE === 'full' || MODE === 'audit') {
      await runFull(page, context);
    } else {
      // Refuse anything we don't recognise. This used to fall through to a full
      // audit, so a stale or mistyped mode — the portal agent still knows about
      // the removed "billed" mode, for instance — would quietly run a complete
      // audit against Fullbay and overwrite the report nobody asked to replace.
      log(`\nUnknown mode "${MODE}". Nothing was run.`);
      log('Valid modes: (none)=full audit, open, login, fixaddresses, fixaddr,');
      log('  probe, estimate, parts, opensos, addrmodal, photos, viewer, sheet, notes.');
      process.exitCode = 2;
    }
  } catch (e) {
    log('\nFATAL: ' + e.message);
    process.exitCode = 1;
  } finally {
    await context.close();
  }
})();
