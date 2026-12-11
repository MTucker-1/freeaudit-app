/*
 * inspections.js — when was this unit LAST inspected?
 *
 * Read off the unit's Service History (closed repairs) so an order billing an
 * inspection can be checked against the one before it. A unit inspected a week
 * ago rarely needs another, and the order under review is the moment to notice.
 *
 * A unit can be on TWO programmes at the same time, and California is: its units
 * take a BIT every 90 days AND the annual DOT/FHWA inspection once a year, same
 * as every other market. The two run on their own clocks, so each is tracked
 * separately — a BIT done last month says nothing about whether the annual is
 * current, and judging them together either hides an overdue annual or marks a
 * BIT that was simply due.
 *
 * Read-only: it navigates and reads. It never submits a change.
 *
 * TWO THINGS THIS PAGE WILL CATCH YOU OUT ON — both learned the hard way on the
 * Albany DOT-PM report, where 90 units with real history were reported as having
 * none and the report went out wrong:
 *
 * 1. THE DATE RANGE IS HELD IN THE FULLBAY SESSION, not in the request. It
 *    carries over from whatever was looked at last, so the page you get is
 *    filtered by a window nobody here chose. One session held
 *    01/01/2015 -> 10/28/2026 and every repair closed in the previous week was
 *    invisible. The range is therefore always stated explicitly below.
 *
 * 2. AN ABSENT TABLE IS NOT AN EMPTY HISTORY. A missing #dataTable is equally
 *    consistent with a page that failed to load. Fullbay prints "There are no
 *    closed repairs at this time" when a unit really has none, so that sentence
 *    is the only thing accepted as proof of empty. Anything else is reported as
 *    unknown, never as "no inspections".
 */

/*
 * What counts as an inspection, by SERVICE NAME.
 *
 * Deliberately narrow. An earlier version matched /dot|pm/ and picked
 * "5F - DOT TAPE R\R" (0.5 hr) as the inspection on an order that also carried
 * the real "5F - DOT - PM CHECKLIST" (1.25 hr). The name is authoritative and
 * hours are not: real DOT-PM items bill 0.5, 1.0, 1.25 and 1.5.
 */
const INSPECTION_RE = /pm\s*-?\s*checklist|quarterly\s*inspection|\bbit\b/i;
const DOT_RE = /\bdot\b/i;
const BIT_RE = /\bbit\b/i;

/* Shown as the kind of inspection it was, for the report line. */
function inspectionType(name) {
  // BIT first: California's BIT items often carry DOT wording too, and BIT is
  // the more specific of the two.
  if (BIT_RE.test(name)) return 'BIT';
  if (/quarterly/i.test(name)) return 'Quarterly';
  if (DOT_RE.test(name)) return 'DOT-PM';
  if (/pm/i.test(name)) return 'PM only';
  return 'Inspection';
}

/*
 * Every closed action item for a unit, newest first.
 *
 * Returns { rows, note }. `note` is set only when the rows could not be trusted:
 * 'empty' for a unit the page states has no closed repairs, or a message for a
 * page that would not load. Callers must treat a note as "unknown".
 */
async function readHistory(page, baseUrl, customerUnitId) {
  const url = baseUrl + '/office/customer/viewCustomerUnitClosedRepairs.html'
    + '?customerUnitId=' + encodeURIComponent(customerUnitId)
    + '&dateRange=all'
    + '&startDate=' + encodeURIComponent('01/01/2005')
    + '&endDate=' + encodeURIComponent('12/31/2035');

  let loaded = false;
  for (let attempt = 0; attempt < 3 && !loaded; attempt += 1) {
    await page.goto(url, { waitUntil: 'networkidle', timeout: 60000 }).catch(() => {});
    loaded = await page.$('#dataTable').then((h) => !!h).catch(() => false);
    if (loaded) break;
    const saysEmpty = await page
      .evaluate(() => /There are no closed repairs/i.test(document.body.innerText || ''))
      .catch(() => false);
    if (saysEmpty) return { rows: [], note: 'empty' };
    await new Promise((res) => setTimeout(res, 1500));
  }
  if (!loaded) return { rows: [], note: 'service history could not be read' };

  const rows = await page.evaluate(() => {
    const table = document.querySelector('#dataTable');
    if (!table) return [];

    const heads = [...table.querySelectorAll('thead th')]
      .map((th) => th.textContent.trim().replace(/\s+/g, ' ').toLowerCase());
    const col = (re) => heads.findIndex((h) => re.test(h));
    const iSo = col(/^so$/); const iComplaint = col(/complaint/);
    const iCorrection = col(/correction/); const iHours = col(/hours/);
    const iDate = col(/date action completed/);

    /* Read the DataTable's own data, not the visible DOM: the table is paginated
     * and the DOM holds only the page currently shown. */
    let data = null;
    try {
      if (window.jQuery && jQuery.fn.DataTable.isDataTable(table)) {
        data = jQuery(table).DataTable().rows().data().toArray();
      }
    } catch (e) { /* fall through to the DOM */ }

    const cells = (r) => (Array.isArray(r) ? r : Object.keys(r).sort((a, b) => a - b).map((k) => r[k]));
    const strip = (h) => String(h == null ? '' : h).replace(/<[^>]*>/g, ' ').replace(/&amp;/g, '&')
      .replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();

    const raw = (data && data.length)
      ? data.map(cells)
      : [...table.querySelectorAll('tbody tr')]
        .map((tr) => [...tr.querySelectorAll('td')].map((td) => td.innerHTML));

    return raw.map((c) => {
      const soCell = c[iSo] == null ? '' : String(c[iSo]);
      const dateCell = c[iDate] == null ? '' : String(c[iDate]);
      // The sortable unix timestamp is hidden in a span beside the shown date.
      const ts = parseInt((dateCell.match(/>(\d{9,})</) || dateCell.match(/^(\d{9,})/) || [, '0'])[1], 10) || 0;
      return {
        so: strip(soCell),
        repairOrderId: (soCell.match(/repairOrderId=(\d+)/) || [, ''])[1],
        complaint: strip(c[iComplaint]),
        correction: strip(c[iCorrection]),
        hours: parseFloat(strip(c[iHours])) || 0,
        ts,
      };
    }).filter((r) => r.so || r.complaint);
  }).catch(() => null);

  if (!rows) return { rows: [], note: 'service history could not be read' };
  rows.sort((a, b) => b.ts - a.ts);
  return { rows, note: '' };
}

/* yyyy-mm-dd in local time, which is how the rest of the report prints dates. */
function fmtDate(ts) {
  const d = new Date(ts * 1000);
  const p = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
}

/*
 * The most recent inspection on a unit, EXCLUDING the order being audited.
 *
 * Excluding it matters both ways round: the order under review may already be
 * closed and would otherwise answer "last inspected" with itself, reporting a
 * 0-day gap on every inspection order.
 *
 * Returns:
 *   { known: true,  last: {date, daysAgo, type, service, so, hours} | null,
 *                   byProgram: { bit: <same shape>|null, annual: ...|null } }
 *   { known: false, why: '<reason>' }   nothing could be established
 *
 * `last` is the newest inspection of ANY kind; `byProgram` is the newest of each
 * programme, because a unit on both clocks needs both answers.
 */
async function lastInspection(page, baseUrl, customerUnitId, opts) {
  const o = opts || {};
  if (!customerUnitId) return { known: false, why: 'no unit link on the order' };

  const { rows, note } = await readHistory(page, baseUrl, customerUnitId);
  if (note && note !== 'empty') return { known: false, why: note };
  if (note === 'empty') return { known: true, last: null, byProgram: emptyByProgram() };

  const exclude = String(o.excludeSo || '').replace(/\s+/g, '').toUpperCase();
  const excludeRoId = String(o.excludeRepairOrderId || '');

  const insps = rows.filter((r) => {
    if (!r.ts) return false;
    if (excludeRoId && r.repairOrderId === excludeRoId) return false;
    if (exclude && r.so.replace(/\s+/g, '').toUpperCase().includes(exclude)) return false;
    return INSPECTION_RE.test(r.complaint + ' ' + r.correction);
  });
  if (!insps.length) return { known: true, last: null, byProgram: emptyByProgram() };

  const byProgram = {};
  PROGRAMS.forEach((p) => {
    byProgram[p.key] = newestOf(insps.filter((r) => {
      const f = programFor(r.complaint + ' ' + r.correction);
      return f && f.key === p.key;
    }));
  });

  return { known: true, last: newestOf(insps), byProgram };
}

const emptyByProgram = () => PROGRAMS.reduce((o, p) => ({ ...o, [p.key]: null }), {});

/*
 * The newest row of a set, in the shape the report wants. `rows` must already be
 * newest first, which readHistory guarantees.
 *
 * A unit can carry a DOT-PM and a Quarterly on the same visit. Both are the same
 * inspection; DOT-PM is the more specific label, so prefer it among everything
 * sharing the newest date.
 */
function newestOf(rows) {
  if (!rows || !rows.length) return null;
  const newest = fmtDate(rows[0].ts);
  const sameDay = rows.filter((r) => fmtDate(r.ts) === newest);
  const p = sameDay.find((r) => DOT_RE.test(r.complaint + ' ' + r.correction)) || sameDay[0];
  return {
    date: newest,
    daysAgo: Math.floor((Date.now() - p.ts * 1000) / 86400000),
    type: inspectionType(p.complaint + ' ' + p.correction),
    service: p.correction || p.complaint,
    so: p.so,
    hours: p.hours || null,
  };
}

/*
 * HOW OFTEN EACH PROGRAMME COMES DUE — i.e. when a fresh inspection is a
 * problem and when it is simply the next one.
 *
 * "Last inspected 72 days ago" means opposite things depending on the programme
 * the unit is on:
 *
 *   BIT / quarterly (California)  every 90 days  -> at 72 days the next one is
 *                                                   nearly due. Billing it now
 *                                                   is the scheduled work, not
 *                                                   a second inspection.
 *   DOT / FHWA                    annual         -> at 72 days another full
 *                                                   inspection is ten months
 *                                                   early.
 *
 * So the gap is judged against that programme's own cycle. One fixed number of
 * days cannot do it: a flat 90 called out every California unit that was simply
 * due, which is most of them.
 *
 * The last stretch of a cycle counts as near enough to due (default 20%),
 * because inspections are legitimately scheduled a little ahead of the date.
 * Cycles and that share are settings — inspectionCycleBitDays,
 * inspectionCycleDotDays, inspectionEarlyOkPct — so a cadence can be corrected
 * without a code change.
 */
const PROGRAMS = [
  // BIT first: it is the more specific name, and a California BIT item can carry
  // DOT wording as well.
  { key: 'bit', label: 'BIT', re: /\bbit\b|quarterly/i, setting: 'inspectionCycleBitDays', days: 90 },
  {
    key: 'annual',
    label: 'Annual DOT',
    re: /\bdot\b|\bfhwa\b|\bannual\b/i,
    /* "DOT" on its own does NOT mean an inspection. "5F - DOT TAPE R\R" is a
     * parts job, and reading it as the annual would report an order as billing
     * an inspection it never touched — the same trap INSPECTION_RE was narrowed
     * for. FHWA and "annual" name the programme by themselves; DOT has to be
     * accompanied by inspection wording. */
    needs: /\bfhwa\b|\bannual\b|checklist|inspection|\bpm\b/i,
    setting: 'inspectionCycleAnnualDays',
    days: 365,
  },
];

/* With no programme named in the wording there is no cadence to judge against,
 * so only a gap that NO cycle could justify is called out: a unit inspected
 * inside the last month is not due on any programme FLSS runs. */
const UNKNOWN_FLAG_DAYS = 30;

const matches = (p, text) => p.re.test(text) && (!p.needs || p.needs.test(text));

/**
 * Which inspection programme this wording belongs to, or null if it doesn't say.
 * For ONE service name — a history row, or a single action item.
 */
function programFor(text) {
  const s = String(text || '');
  return PROGRAMS.find((p) => matches(p, s)) || null;
}

/**
 * The programmes named across a '|'-joined list of action items.
 *
 * Each item is tested on its own: against the joined wording, a "5F - DOT TAPE
 * R\R" line could borrow the word "checklist" from an unrelated item and be read
 * as the annual inspection.
 */
function programsIn(text) {
  const items = String(text || '').split('|');
  return PROGRAMS.filter((p) => items.some((it) => matches(p, it)));
}

const pos = (v, dflt) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : dflt);

/**
 * Is billing an inspection NOW too soon, given the last one was `daysAgo` ago?
 *
 * `text` is the wording this judgement is about: the inspection service(s) being
 * billed on the order, plus the name of the last inspection found in history.
 * Either one identifies the programme, and a unit whose history is all BITs is a
 * California unit whatever this particular order happens to be called.
 *
 * Returns { program, cycleDays, dueInDays, tooSoon }, or null when there is no
 * usable gap to judge. `cycleDays` is null when the programme is unknown — the
 * caller must not print a cycle it was not given.
 */
function dueState(text, daysAgo, cfg) {
  if (!Number.isFinite(Number(daysAgo))) return null;
  const days = Number(daysAgo);
  const prog = programFor(text);
  if (!prog) {
    return { program: '', cycleDays: null, dueInDays: null, tooSoon: days < UNKNOWN_FLAG_DAYS };
  }
  return { program: prog.label, ...gap(prog, days, cfg) };
}

/* How far through a cycle counts as near enough to due. */
function earlyPct(cfg) {
  const raw = Number((cfg || {}).inspectionEarlyOkPct);
  return (raw > 0 && raw <= 1) ? raw : 0.8;
}

/** Where `days` since the last one puts a unit in this programme's own cycle. */
function gap(prog, days, cfg) {
  const c = cfg || {};
  const cycleDays = pos(c[prog.setting], prog.days);
  const pct = earlyPct(cfg);
  return {
    cycleDays,
    dueInDays: cycleDays - days,
    /* Strictly inside the window, so on a 90-day cycle at 80% a unit inspected
     * 72 days ago is NOT flagged — the shop's own example of one that is due
     * anyway. */
    tooSoon: days < Math.round(cycleDays * pct),
  };
}

/*
 * EVERY programme this unit is on, each judged against its own clock.
 *
 * This is what the report shows. A California order billing a BIT gets two
 * lines: the BIT on its 90-day cycle, and the annual DOT on its 365-day one, so
 * an annual that has quietly gone overdue is visible while the shop still has
 * the unit — and without the BIT being called a double bill for being due.
 *
 * A programme is reported when the order bills it, when the unit's history has
 * it, or when it is the annual on a unit that takes BITs: a California unit with
 * no annual on record is exactly the thing worth saying out loud.
 *
 * `trackerEntry` is this unit's row from the tracker (as lookupUnit returns it).
 * Where it carries a "DOT Annual Exp" date, that date decides the annual line
 * instead of a year counted off the service history — see annualFromTracker.
 * Those entries carry source:'tracker' and an `exp`, and no `last`.
 *
 * `state` is one of:
 *   too-soon  the previous one is still well inside its cycle AND this order is
 *             billing that programme — the double-bill case. `basis` is
 *             'billing' for that, or 'unnamed' when the order named no
 *             programme and the fallback rule below fired instead.
 *   overdue   the cycle has run out, or the tracker's expiry has passed
 *   due-soon  tracker expiry only: inside the window where doing it is normal
 *   current   done, not due yet
 *   none      nothing on record for this programme
 *   unreadable  the tracker holds an expiry that could not be read as a date
 *
 * Returns [] when no programme can be named at all, which is the caller's cue to
 * fall back to the single last-inspection line.
 */
/*
 * THE ANNUAL'S DUE DATE COMES FROM THE TRACKER, not from counting a year off the
 * last one.
 *
 * California is why this exists. Those units are on two programmes at once — a
 * BIT every 90 days and the annual DOT once a year — and the tracker already
 * holds the real answer for the annual in its "DOT Annual Exp" column: the date
 * the inspection actually runs out. That is the thing to keep up with. Counting
 * 365 days off whatever the service history last shows is a guess that drifts
 * every time one is done early or late, and it cannot see an expiry the office
 * has already corrected on the list.
 *
 * So the list is the source, the same way Albany's project worked: the tracker
 * says what is owed and when.
 *
 * Returns null when the tracker row carries no expiry at all. When it carries
 * one that cannot be read as a date, `parsed` is false and the raw text comes
 * back to be printed as-is — an unreadable expiry is never quietly treated as
 * "no expiry", which is the mistake that put 90 wrongly-cleared units in the
 * Albany report.
 */
function annualFromTracker(entry) {
  const raw = String((entry && entry.annualExp) || '').trim();
  const status = String((entry && entry.annualStatus) || '').trim();
  if (!raw) return null;
  const ts = parseTrackerDate(raw);
  if (ts == null) return { raw, status, parsed: false };
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  return {
    raw,
    status,
    parsed: true,
    exp: fmtDate(ts / 1000),
    daysUntil: Math.round((ts - today.getTime()) / 86400000),
  };
}

/* Dates as the trackers actually write them: 2027-04-04, 4/4/2027, Apr 2027. */
function parseTrackerDate(s) {
  const t = String(s).trim();
  let m = t.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (m) return new Date(+m[1], +m[2] - 1, +m[3]).getTime();
  m = t.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/);
  if (m) return new Date(+m[3], +m[1] - 1, +m[2]).getTime();
  const d = new Date(t);
  return isNaN(d.getTime()) ? null : d.getTime();
}

/*
 * The annual line when the tracker gives us its expiry date.
 *
 * Judged on the same terms as a cycle: the last stretch before expiry counts as
 * due (the share of the cycle an inspection may legitimately be done early), so
 * an order billing the annual well outside that window is the double-bill case.
 */
function annualFromExpiry(p, ta, billing, cfg) {
  const cycleDays = pos((cfg || {})[p.setting], p.days);
  const base = {
    key: p.key, label: p.label, billing, cycleDays, source: 'tracker',
    trackerStatus: ta.status, expRaw: ta.raw, last: null,
  };
  if (!ta.parsed) return { ...base, exp: '', dueInDays: null, state: 'unreadable', basis: '' };
  const dueInDays = ta.daysUntil;
  const window = Math.round(cycleDays * (1 - earlyPct(cfg)));
  let state = 'current';
  let basis = '';
  if (dueInDays < 0) state = 'overdue';
  else if (billing && dueInDays > window) { state = 'too-soon'; basis = 'billing'; }
  else if (dueInDays <= window) state = 'due-soon';
  return { ...base, exp: ta.exp, dueInDays, window, state, basis };
}

function programStatus(lastInsp, orderText, cfg, trackerEntry) {
  if (!lastInsp || !lastInsp.known) return [];
  /* The tracker's own expiry wins for the annual, where the tracker has one. */
  const ta = annualFromTracker(trackerEntry);
  const by = lastInsp.byProgram || {};
  const billed = programsIn(orderText);
  const bills = (p) => billed.some((b) => b.key === p.key);
  const onBit = !!by.bit || bills(PROGRAMS[0]);
  const named = billed.length > 0;

  return PROGRAMS.map((p) => {
    const last = by[p.key] || null;
    const billing = bills(p);
    /* BIT is California's 90-day programme, and its box is only wanted on an
     * order that actually has a BIT action item. A DOT/PM order on a unit that
     * happens to have BIT history gets no BIT box. */
    if (p.key === 'bit' && !billing) return null;
    if (p.key === 'annual' && ta) return annualFromExpiry(p, ta, billing, cfg);
    if (!last && !billing && !(p.key === 'annual' && onBit)) return null;
    const base = { key: p.key, label: p.label, billing, last };
    if (!last) {
      return { ...base, cycleDays: pos((cfg || {})[p.setting], p.days), dueInDays: null, state: 'none' };
    }
    const g = gap(p, last.daysAgo, cfg);
    let state = 'current';
    let basis = '';
    if (billing && g.tooSoon) { state = 'too-soon'; basis = 'billing'; }
    /* The inspection on this order names no programme, so which clock it is
     * being billed against cannot be told. Keep the safety net: a gap no cycle
     * could justify is still called out, and `basis` says which rule fired so
     * the report does not claim the order bills something it never named. */
    else if (!named && last.daysAgo < UNKNOWN_FLAG_DAYS) { state = 'too-soon'; basis = 'unnamed'; }
    else if (g.dueInDays < 0) state = 'overdue';
    return { ...base, ...g, state, basis };
  }).filter(Boolean);
}

module.exports = {
  lastInspection, readHistory, inspectionType, INSPECTION_RE, fmtDate,
  dueState, programStatus, programFor, programsIn, PROGRAMS,
  annualFromTracker, parseTrackerDate,
};
