// Homework Tracker
// Online (on Vercel): syncs with the server, which also pulls homework from Moodle.
// Opened as a local file: works offline with this browser's storage only.

const STORAGE_KEY = 'homework-tracker-v1';
const ONLINE = location.protocol.startsWith('http');
const GITHUB = 'https://github.com/Ashvath19/homework-tracker';
const reportLink = (text) => `<a href="${GITHUB}/issues/new" target="_blank" rel="noopener">${text}</a>`;
const COLORS = ['#e5484d', '#f76b15', '#e2a336', '#30a46c', '#12a594', '#0090ff', '#8e4ec6', '#d6409f'];
const TAGS = {
  homework: { label: 'Homework', icon: '📄' },
  reading:  { label: 'Reading',  icon: '📖' },
  essay:    { label: 'Essay',    icon: '✍️' },
  lab:      { label: 'Lab',      icon: '🧪' },
  project:  { label: 'Project',  icon: '🛠️' },
  review:   { label: 'Review',   icon: '📝' },
  quiz:     { label: 'Quiz',     icon: '❓', big: true },
  test:     { label: 'Test',     icon: '🚨', big: true },
};
const tagOptions = (sel) => Object.entries(TAGS)
  .map(([k, t]) => `<option value="${k}" ${k === sel ? 'selected' : ''}>${t.label}</option>`).join('');

// Each person's cached copy is stored separately, so siblings sharing a computer don't mix lists.
let userId = ONLINE ? safeGet('hw-last-user') : 'local';
let state = loadLocal();
let tagFilter = null;
let authed = false;
let me = null;              // { id, name }
let moodle = { connected: false };
let feed = null;            // { kind: 'canvas'|'schoology', label, host, name } when a "log your own" account reads a calendar link
const linked = () => moodle.connected || !!feed;
const srcName = () => (moodle.connected ? 'Moodle' : feed?.label || 'Canvas');
const SOURCE_NAMES = { moodle: 'Moodle', canvas: 'Canvas', schoology: 'Schoology' };
// How to find the calendar link on each site. Schoology's menu names differ a little between schools.
const FEED_HOWTO = {
  canvas: {
    placeholder: 'https://…instructure.com/feeds/calendars/user_….ics',
    steps: `<li>Open your school's Canvas website on a computer (not the app), for example <a href="https://esuhsd.instructure.com/calendar" target="_blank" rel="noopener">esuhsd.instructure.com</a>, and go to <b>Calendar</b>.</li>
      <li>Click <b>Calendar Feed</b> at the bottom right, under the list of calendars.</li>
      <li>Copy the link it shows and paste it here.</li>`,
  },
  schoology: {
    placeholder: 'https://…schoology.com/calendar/feed/ical/…/ical.ics',
    steps: `<li>Open your school's Schoology website on a computer (not the app) and go to your <b>Calendar</b>.</li>
      <li>At the bottom, click <b>Export</b>, then <b>Share Calendar</b>. If you don't see it, look in <b>Account Settings</b> for <b>Share your Schoology calendar</b> and turn it on. The names can be a little different at each school.</li>
      <li>Copy the iCal link it shows (it ends in <b>ical.ics</b>) and paste it here.</li>`,
  },
};
let meta = {};
let vapidKey = null;
let school = null;          // { today, letter: 'A'|'B'|'C'|null, nextA, nextB }

function safeGet(k) { try { return localStorage.getItem(k); } catch { return null; } }
function safeSet(k, v) { try { v == null ? localStorage.removeItem(k) : localStorage.setItem(k, v); } catch {} }
const storageKey = () => (userId && userId !== 'local' ? `${STORAGE_KEY}:${userId}` : STORAGE_KEY);

// ---------- local storage ----------
function loadLocal() {
  try {
    if (ONLINE && !userId) return { classes: [], tasks: [] };
    const s = JSON.parse(localStorage.getItem(storageKey()));
    if (s && Array.isArray(s.classes) && Array.isArray(s.tasks)) return { classes: s.classes, tasks: s.tasks };
  } catch {}
  return { classes: [], tasks: [] };
}
function saveLocal() {
  if (ONLINE && !userId) return;
  safeSet(storageKey(), JSON.stringify(state));
}
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
const touch = (o) => { o.updatedAt = Date.now(); return o; };

// Call after any change: saves, redraws, and sends to the server.
function commit() {
  saveLocal();
  render();
  pushSoon();
}

// ---------- server sync ----------
function mergeState(a, b) {
  const list = (x = [], y = []) => {
    const m = new Map();
    for (const it of [...x, ...y]) {
      const cur = m.get(it.id);
      if (!cur || (it.updatedAt || 0) > (cur.updatedAt || 0)) m.set(it.id, it);
    }
    return [...m.values()];
  };
  return { classes: list(a.classes, b.classes), tasks: list(a.tasks, b.tasks) };
}

async function api(method, path, body) {
  const r = await fetch(path, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  if (r.status === 401 && path !== '/api/session') { authed = false; render(); throw new Error('Please log in'); }
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error || r.statusText);
  return data;
}

let pushTimer;
function pushSoon() {
  if (!ONLINE || !authed) return;
  clearTimeout(pushTimer);
  pushTimer = setTimeout(async () => {
    try { adopt(await api('PUT', '/api/state', state)); } catch (e) { console.warn('save failed', e); }
  }, 300);
}
async function pull() {
  if (!ONLINE || !authed) return;
  try { adopt(await api('GET', '/api/state')); } catch (e) { console.warn('load failed', e); }
}

// The scheduled check runs every 2 hours, but a run can be missed. If Moodle hasn't been
// checked in over 2 hours when you open the site, check now (at most once every 10 minutes).
const STALE_MS = 2 * 60 * 60 * 1000;
let lastAutoSync = 0;
async function syncIfStale() {
  if (!ONLINE || !authed || !linked()) return;
  if (meta.lastSync && Date.now() - meta.lastSync < STALE_MS) return;
  if (Date.now() - lastAutoSync < 10 * 60 * 1000) return;
  lastAutoSync = Date.now();
  try { await api('POST', '/api/sync'); await pull(); } catch (e) { console.warn('auto check failed', e); }
}
function adopt(server) {
  meta = server.meta || {};
  const merged = mergeState(state, server);
  const before = JSON.stringify(state);
  const localHadNewer = JSON.stringify(mergeState(server, merged)) !== JSON.stringify(mergeState(server, server));
  state = merged;
  saveLocal();
  if (JSON.stringify(state) !== before || location.hash === '#/settings') softRender();
  if (localHadNewer) pushSoon();
}

// Don't redraw under someone's fingers while they're typing or editing.
let renderPending = false;
function softRender() {
  const typing = document.querySelector('.quick-add input[name=title]')?.value;
  if (typing || document.querySelector('dialog[open]')) { renderPending = true; return; }
  render();
}
document.addEventListener('focusout', () => setTimeout(() => {
  if (renderPending && !document.querySelector('dialog[open]') && !document.querySelector('.quick-add input[name=title]')?.value) {
    renderPending = false;
    render();
  }
}, 0));

// ---------- school schedules ----------
// VCS (Moodle) accounts: A/B/C letters from the VCS calendar, sent by the server.
// "Log your own" accounts: their own schedule — a built-in school file (e.g. Wilcox), or a pattern they set up.
let schedule = null;   // own accounts: { type: 'school'|'weekday'|'rotation'|'daily', ..., off: [dates] }
let schoolCal = null;  // the loaded school file, when schedule.type === 'school'
let schoolList = null; // /schools/index.json, loaded for the setup page
const isOwn = () => me?.kind === 'own';
const WEEKDAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

async function loadSchoolCal() {
  if (schedule?.type !== 'school') { schoolCal = null; return; }
  const key = `hw-school:${schedule.school}`;
  try {
    const r = await fetch(`/schools/${schedule.school}.json`, { cache: 'no-cache' });
    if (!r.ok) throw new Error(r.status);
    schoolCal = await r.json();
    safeSet(key, JSON.stringify(schoolCal));
  } catch {
    try { schoolCal = JSON.parse(safeGet(key)); } catch { schoolCal = null; }
  }
}

function addDaysStr(ds, n) { const d = parseDate(ds); d.setDate(d.getDate() + n); return dateStr(d); }
const isWeekend = (ds) => { const w = parseDate(ds).getDay(); return w === 0 || w === 6; };

// A pattern's label for a school day. skip(d) says whether a day doesn't count (weekend, day off, special day).
function patternLabel(p, ds, skip) {
  if (!p) return null;
  if (p.type === 'daily') return { label: '' };
  if (p.type === 'weekday') return { label: p.days?.[parseDate(ds).getDay()] || '' };
  if (p.type === 'rotation') {
    if (!p.anchor) return null;
    // count the school days from the anchor (which is labels[0])
    let n = 0;
    if (ds > p.anchor) { for (let d = addDaysStr(p.anchor, 1); d <= ds; d = addDaysStr(d, 1)) if (!skip(d)) n++; }
    else if (ds < p.anchor) { for (let d = addDaysStr(p.anchor, -1); d >= ds; d = addDaysStr(d, -1)) if (!skip(d)) n--; }
    return { label: p.labels[((n % 2) + 2) % 2] };
  }
  return null;
}
// The weekly pattern in use: the student's own, or the built-in school's.
function activePattern() {
  const s = schedule;
  if (!s) return null;
  if (s.type !== 'school') return s;
  return s.pattern || (schoolCal?.pattern?.type === 'rotation' && !schoolCal.pattern.anchor ? null : schoolCal?.pattern) || null;
}

// What kind of school day a date is: { off: true } for no school, { label, note } for a school day
// (label '' means a regular day when every class meets), or null when we don't know.
function dayInfo(ds) {
  if (!isOwn()) {
    if (!school?.days) return null;
    const L = school.days[ds];
    return L ? { label: L === 'C' ? '' : L } : { off: true };
  }
  const s = schedule;
  if (!s) return null;
  if (isWeekend(ds) || s.off?.includes(ds)) return { off: true };
  if (s.type !== 'school') return patternLabel(s, ds, (d) => isWeekend(d) || s.off?.includes(d));
  const f = schoolCal;
  if (!f) return null;
  if (ds < f.first) return { off: true };
  let unsure = false;
  if (ds > f.last) {
    // summer break, then (until next year's calendar is added) just the weekly pattern
    if (ds < `${f.last.slice(0, 4)}-08-01`) return { off: true };
    unsure = true;
  } else {
    if (f.off.includes(ds)) return { off: true };
    if (f.special?.[ds]) return { ...f.special[ds] };
  }
  const info = patternLabel(activePattern(), ds,
    (d) => isWeekend(d) || s.off?.includes(d) || f.off.includes(d) || !!f.special?.[d]);
  return info && { ...info, unsure };
}

// The day choices a class can have ("A"/"B", "Odd"/"Even", ...). Empty when classes meet every day.
function classDayOptions() {
  if (!isOwn()) return school ? ['A', 'B'] : [];
  const s = schedule;
  if (!s) return [];
  if (s.type === 'school' && schoolCal?.classDays?.length) return schoolCal.classDays;
  const p = activePattern();
  if (p?.type === 'rotation') return [...p.labels];
  if (p?.type === 'weekday') return [...new Set(Object.values(p.days || {}).filter((l) => l && l !== 'All'))];
  return [];
}
// Does this class meet on that day?
function meets(c, info) {
  if (!info || info.off) return false;
  if (!info.label || info.label === 'All' || info.label === 'Finals' || !c?.day) return true;
  return c.day === info.label || !classDayOptions().includes(info.label);
}
// Next day (after today) the class meets — the natural due date for new homework.
function nextMeeting(c) {
  let ds = dateStr(new Date());
  if (!c?.day || !classDayOptions().length) return tomorrow();
  for (let i = 0; i < 40; i++) {
    ds = addDaysStr(ds, 1);
    const info = dayInfo(ds);
    if (!info) return tomorrow();
    if (meets(c, info)) return ds;
  }
  return tomorrow();
}
// Short text for a day, for the calendar cell and pill.
function dayName(info, long) {
  if (!info || info.off || !info.label) return '';
  if (!isOwn()) return long ? `${info.label} day` : info.label;
  const names = (schedule?.type === 'school' && schoolCal?.labelNames) || {};
  return long ? (names[info.label] || `${info.label} day`) : (schoolCal?.short?.[info.label] || info.label);
}

// ---------- passkeys (browser side) ----------
const fromB64u = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (s.length % 4)) % 4)), (c) => c.charCodeAt(0));
const toB64u = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const passkeysSupported = () => !!window.PublicKeyCredential && !!navigator.credentials;

async function passkeyCreate(options) {
  const pk = PublicKeyCredential.parseCreationOptionsFromJSON ? PublicKeyCredential.parseCreationOptionsFromJSON(options) : {
    ...options, challenge: fromB64u(options.challenge), user: { ...options.user, id: fromB64u(options.user.id) },
    excludeCredentials: (options.excludeCredentials || []).map((c) => ({ ...c, id: fromB64u(c.id) })),
  };
  const cred = await navigator.credentials.create({ publicKey: pk });
  if (cred.toJSON) try { return cred.toJSON(); } catch {}
  const r = cred.response;
  return {
    id: cred.id, rawId: toB64u(cred.rawId), type: cred.type, authenticatorAttachment: cred.authenticatorAttachment,
    clientExtensionResults: cred.getClientExtensionResults(),
    response: { clientDataJSON: toB64u(r.clientDataJSON), attestationObject: toB64u(r.attestationObject), transports: r.getTransports?.() || [] },
  };
}
async function passkeyGet(options) {
  const pk = PublicKeyCredential.parseRequestOptionsFromJSON ? PublicKeyCredential.parseRequestOptionsFromJSON(options) : {
    ...options, challenge: fromB64u(options.challenge),
    allowCredentials: (options.allowCredentials || []).map((c) => ({ ...c, id: fromB64u(c.id) })),
  };
  const cred = await navigator.credentials.get({ publicKey: pk });
  if (cred.toJSON) try { return cred.toJSON(); } catch {}
  const r = cred.response;
  return {
    id: cred.id, rawId: toB64u(cred.rawId), type: cred.type, authenticatorAttachment: cred.authenticatorAttachment,
    clientExtensionResults: cred.getClientExtensionResults(),
    response: {
      clientDataJSON: toB64u(r.clientDataJSON), authenticatorData: toB64u(r.authenticatorData),
      signature: toB64u(r.signature), userHandle: r.userHandle ? toB64u(r.userHandle) : undefined,
    },
  };
}
// Runs both steps of a passkey ceremony with the server.
async function passkeyFlow(kind, extra = {}) {
  const start = await api('POST', '/api/login', { passkey: `${kind}-start`, ...extra });
  let credential;
  try {
    credential = kind === 'login' ? await passkeyGet(start.options) : await passkeyCreate(start.options);
  } catch (e) {
    if (e.name === 'NotAllowedError' || e.name === 'AbortError') throw new Error('Cancelled. Try again when you\'re ready.');
    if (e.name === 'InvalidStateError') throw new Error('This device already has a passkey for this account.');
    throw new Error("Your device couldn't make a passkey. Try another browser, or update this one.");
  }
  return api('POST', '/api/login', { passkey: `${kind}-finish`, ticket: start.ticket, credential });
}
async function saveSchedule(s) {
  const r = await api('PUT', '/api/account', { schedule: s });
  schedule = r.schedule;
  await loadSchoolCal();
}

// ---------- schedule setup page (#/setup), "log your own" accounts ----------
let setupMode = null;   // null (ask school) | 'manual' (own pattern) | 'today' (which rotation day is today)
let setupSchool = null; // the school file picked, when it still needs the student's pattern or today's day
function renderSetup() {
  const sch = schoolList?.schools || [];
  const today = dateStr(new Date());
  let nextSchoolDay = today;
  while (isWeekend(nextSchoolDay)) nextSchoolDay = addDaysStr(nextSchoolDay, 1);
  const whenWord = nextSchoolDay === today ? 'Today' : `${WEEKDAY_NAMES[parseDate(nextSchoolDay).getDay()]}`;
  const cur = setupSchool ? (schedule?.pattern || {}) : (schedule || {});
  if (setupMode === 'today' && setupSchool) {
    let d = today;
    while (isWeekend(d) || setupSchool.off.includes(d) || setupSchool.special?.[d] || d < setupSchool.first) d = addDaysStr(d, 1);
    const when = d === today ? 'today' : parseDate(d).toLocaleDateString(undefined, { weekday: 'long', month: 'short', day: 'numeric' });
    $('#main').innerHTML = `
      <div class="page-header"><h2>${esc(setupSchool.name)}</h2></div>
      <p class="subtitle">Holidays and finals are built in. One question so the days line up:</p>
      <section class="card setup">
        <h3>Is ${when} a ${setupSchool.pattern.labels.map(esc).join(' or ')} day?</h3>
        <div class="row">${setupSchool.pattern.labels.map((l, i) => `<button class="btn" data-action="pick-today" data-i="${i}" data-date="${d}">${esc(l)}</button>`).join('')}</div>
        <p class="hint">If it ever gets out of sync, you can fix it in Settings.</p>
        <button class="link-btn" data-action="setup-back">Back to the school list</button>
      </section>`;
    return;
  }
  const days = cur.type === 'weekday' ? cur.days : { 1: '', 2: '', 3: '', 4: '', 5: '' };
  const labels = cur.type === 'rotation' ? cur.labels : ['A', 'B'];

  $('#main').innerHTML = `
    <div class="page-header"><h2>Your school schedule</h2></div>
    <p class="subtitle">This lets the calendar show which classes meet each day, and new homework default to your next class.</p>
    ${setupMode !== 'manual' ? `
      <section class="card setup">
        <h3>What school do you go to?</h3>
        ${sch.length > 6 ? `<input class="field school-search" type="search" placeholder="Search for your school" aria-label="Search schools" autocomplete="off">` : ''}
        ${sch.length ? `<div class="school-pick">${sch.map((s) => `
          <button class="school-btn ${cur.type === 'school' && cur.school === s.id ? 'on' : ''}" data-action="pick-school" data-school="${s.id}">
            <b>${esc(s.name)}</b><small>${esc(s.place || '')}</small></button>`).join('')}</div>` : '<p class="hint">Loading schools…</p>'}
        <p class="hint">Schools near San Jose are built in so far. Not on the list? Set yours up yourself: it takes a minute.</p>
        <div class="row"><button class="btn" data-action="setup-manual">My school isn't listed</button></div>
      </section>` : `
      <form class="card setup" data-form="setup">
        ${setupSchool ? `<p>${esc(setupSchool.name)}'s holidays and breaks are built in, but not its weekly schedule yet.</p>` : ''}
        <h3>How does your ${setupSchool ? 'week' : 'schedule'} work?</h3>
        <label class="opt"><input type="radio" name="type" value="daily" ${cur.type === 'daily' ? 'checked' : ''}>
          <span><b>Every class, every day</b><small>A normal schedule with no rotation.</small></span></label>
        <label class="opt"><input type="radio" name="type" value="weekday" ${cur.type === 'weekday' ? 'checked' : ''}>
          <span><b>Same pattern every week</b><small>Like odd periods on Tue/Thu, even on Wed/Fri, and all classes Monday.</small></span></label>
        <div class="opt-more" data-for="weekday">
          <div class="wk-grid">${[1, 2, 3, 4, 5].map((d) => `
            <label>${WEEKDAY_NAMES[d].slice(0, 3)}<input name="d${d}" value="${esc(days[d] || '')}" maxlength="12" placeholder="All"></label>`).join('')}</div>
          <p class="hint">Name each day (like Odd, Even, All). Leave a day blank or type All if every class meets.
            <button type="button" class="link-btn" data-action="preset-oddeven">Fill in odd/even with all classes Monday</button></p>
        </div>
        <label class="opt"><input type="radio" name="type" value="rotation" ${cur.type === 'rotation' ? 'checked' : ''}>
          <span><b>Two days that alternate</b><small>A/B, Day 1/Day 2, and so on, switching every school day.</small></span></label>
        <div class="opt-more" data-for="rotation">
          <div class="row">
            <label>Day names <input name="l0" value="${esc(labels[0])}" maxlength="12" required class="field short"></label>
            <label>and <input name="l1" value="${esc(labels[1])}" maxlength="12" required class="field short"></label>
          </div>
          <label>${whenWord} is <select name="now">
            <option value="0">the first one (${esc(labels[0])})</option><option value="1">the second one (${esc(labels[1])})</option>
          </select></label>
          <p class="hint">Days off can throw it off. Mark them in the calendar, or fix it later in Settings.</p>
        </div>
        <div class="row">
          <button class="primary">Save schedule</button>
          <button type="button" class="link-btn" data-action="setup-back">Back to the school list</button>
        </div>
      </form>`}
    ${schedule ? '' : `<p><button class="link-btn" data-action="setup-skip">Skip for now</button></p>`}`;
}

// ---------- calendar (right side, wide screens) ----------
let calMonth = null; // 'YYYY-MM' being shown
let calSel = null;   // 'YYYY-MM-DD' selected day
const WEEKDAYS = ['S', 'M', 'T', 'W', 'T', 'F', 'S'];

// cls: a class to show only its homework, null for everything, undefined to hide the calendar
function renderCalendar(cls, el = $('#cal')) {
  if (!el) return;

  const today = dateStr(new Date());
  calSel ||= today;
  calMonth ||= today.slice(0, 7);
  const [y, m] = calMonth.split('-').map(Number);
  const first = new Date(y, m - 1, 1);
  const daysInMonth = new Date(y, m, 0).getDate();

  const mine = tasks().filter((t) => t.due && classById(t.classId) && (!cls || t.classId === cls.id));
  const byDay = {};
  for (const t of mine) (byDay[t.due] ||= []).push(t);

  const cells = [];
  for (let i = 0; i < first.getDay(); i++) cells.push('<span class="cal-cell empty"></span>');
  for (let d = 1; d <= daysInMonth; d++) {
    const ds = `${calMonth}-${String(d).padStart(2, '0')}`;
    const todo = (byDay[ds] || []).filter((t) => !t.done);
    const big = todo.some((t) => TAGS[t.tag]?.big);
    const dots = todo.slice(0, 3).map((t) => `<i style="background:${classColor(classById(t.classId))}"></i>`).join('')
      + (todo.length > 3 ? '<b>+</b>' : '');
    const info = dayInfo(ds);
    const letter = dayName(info);
    const cl = ['cal-cell', ds === today && 'today', ds === calSel && 'sel', ds < today && todo.length && 'late',
      big && 'big', (info ? info.off : isWeekend(ds)) && 'off'].filter(Boolean).join(' ');
    const label = parseDate(ds).toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric' })
      + (todo.length ? `, ${todo.length} due` : '') + (letter ? `, ${dayName(info, true)}` : info?.off ? ', no school' : '');
    cells.push(`<button class="${cl}" data-action="cal-day" data-date="${ds}" aria-label="${esc(label)}" aria-pressed="${ds === calSel}">
      <span class="cal-num">${d}</span>${letter ? `<span class="cal-letter">${esc(letter.slice(0, 4))}</span>` : ''}
      <span class="cal-dots">${dots}</span></button>`);
  }

  const sel = (byDay[calSel] || []).sort((a, b) => a.done - b.done || byDue(a, b));
  const selInfo = dayInfo(calSel);
  const canMark = isOwn() && schedule && !isWeekend(calSel) && !(selInfo?.off && !schedule.off?.includes(calSel));
  const selTitle = calSel === today ? 'Today' : calSel === tomorrow() ? 'Tomorrow'
    : parseDate(calSel).toLocaleDateString(undefined, { weekday: 'long', month: 'short', day: 'numeric' });

  el.innerHTML = `
    <div class="cal-inner">
      <div class="cal-head">
        <h3>${first.toLocaleDateString(undefined, { month: 'long', year: 'numeric' })}</h3>
        <button class="icon-btn" data-action="cal-move" data-step="-1" aria-label="Previous month">‹</button>
        <button class="icon-btn" data-action="cal-move" data-step="1" aria-label="Next month">›</button>
      </div>
      ${cls ? `<p class="cal-for"><span class="dot" style="background:${classColor(cls)}"></span>${esc(cls.name)} only</p>` : ''}
      <div class="cal-grid">${WEEKDAYS.map((w) => `<span class="cal-wd">${w}</span>`).join('')}${cells.join('')}</div>
      ${calMonth !== today.slice(0, 7) || calSel !== today ? `<button class="link-btn cal-today" data-action="cal-today">Back to today</button>` : ''}
      <div class="cal-day">
        <h4>${selTitle}${dayName(selInfo) ? ` <span class="cal-pill">${esc(dayName(selInfo, true))}</span>` : selInfo?.off ? ' <span class="cal-pill off">No school</span>' : ''}</h4>
        ${selInfo?.note ? `<p class="cal-note">${esc(selInfo.note)}</p>` : ''}
        ${sel.length ? `<ul class="cal-list">${sel.map((t) => {
          const c = classById(t.classId);
          return `<li data-id="${t.id}" class="${t.done ? 'done' : ''}"><button data-action="open-task">
            <span class="dot" style="background:${classColor(c)}"></span>
            <span class="cal-t">${TAGS[t.tag]?.big ? `<b>${TAGS[t.tag].label}:</b> ` : ''}${esc(t.title)}<small>${esc(c.name)}</small></span></button></li>`;
        }).join('')}</ul>` : `<p class="cal-none">Nothing due.</p>`}
        ${canMark ? `<button class="link-btn cal-mark" data-action="cal-mark-off">${schedule.off?.includes(calSel) ? 'Actually, there is school this day' : 'Mark as no school'}</button>` : ''}
      </div>
    </div>`;
}

// ---------- helpers ----------
const $ = (sel) => document.querySelector(sel);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const live = (arr) => arr.filter((x) => !x.deleted);
const classes = () => live(state.classes);
const tasks = () => live(state.tasks);
const classById = (id) => state.classes.find((c) => c.id === id && !c.deleted);
const pending = () => tasks().filter((t) => !t.done && classById(t.classId));

// ---------- celebrations (Settings > Animations; saved on this device) ----------
let anim = { one: true, day: true, oneStyle: 'confetti', dayStyle: 'confetti' };
try { anim = { ...anim, ...JSON.parse(safeGet('hw-anim') || '{}') }; } catch {}
const reducedMotion = () => !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
const CONFETTI = ['#ffd166', '#ef476f', '#06d6a0', '#118ab2', '#8b5cf6', '#f78c6b'];

// Call right after checking something off. rect = where the checkbox/button was (before the redraw).
function celebrate(t, rect) {
  if (!t?.done) return;
  const sameDay = t.due ? tasks().filter((x) => x.due === t.due && classById(x.classId)) : [];
  if (anim.day && sameDay.length >= 2 && sameDay.every((x) => x.done)) return celebrateDay(t.due);
  if (!anim.one) return;
  popCheck(t.id);
  if (!reducedMotion() && rect) (ONE_STYLES[anim.oneStyle] || ONE_STYLES.confetti).run(rect, classColor(classById(t.classId)));
}
function popCheck(id) {
  requestAnimationFrame(() => {
    const box = document.querySelector(`.task[data-id="${CSS.escape(id)}"] input[type=checkbox]`);
    if (box) { box.classList.remove('pop'); void box.offsetWidth; box.classList.add('pop'); }
  });
}
function confettiLayer() {
  const layer = document.createElement('div');
  layer.className = 'confetti';
  layer.setAttribute('aria-hidden', 'true');
  document.body.append(layer);
  return layer;
}
// A small burst from one spot.
function burst(rect, color) {
  const layer = confettiLayer();
  const x = rect.left + rect.width / 2, y = rect.top + rect.height / 2;
  for (let i = 0; i < 16; i++) {
    const p = document.createElement('i');
    p.style.left = `${x}px`; p.style.top = `${y}px`;
    p.style.background = i % 3 === 0 ? color : CONFETTI[i % CONFETTI.length];
    layer.append(p);
    const a = (Math.PI * 2 * i) / 16 + Math.random() * 0.4, d = 34 + Math.random() * 30;
    p.animate([
      { transform: 'translate(-50%, -50%) scale(1) rotate(0deg)', opacity: 1 },
      { transform: `translate(calc(-50% + ${Math.cos(a) * d}px), calc(-50% + ${Math.sin(a) * d + 18}px)) scale(.6) rotate(${200 + Math.random() * 300}deg)`, opacity: 0 },
    ], { duration: 650 + Math.random() * 200, easing: 'cubic-bezier(.2,.7,.4,1)', fill: 'forwards' });
  }
  setTimeout(() => layer.remove(), 1000);
}
// Everything due on a day is done: confetti across the whole screen, plus a message.
function celebrateDay(due) {
  const today = dateStr(new Date());
  const name = due === today ? 'today' : due === tomorrow() ? 'tomorrow'
    : new Date(`${due}T12:00`).toLocaleDateString('en-US', { weekday: 'long', ...(due < today || due > addDaysStr(today, 6) ? { month: 'short', day: 'numeric' } : {}) });
  toast(`All done for ${name}! 🎉`);
  if (reducedMotion()) return;
  (DAY_STYLES[anim.dayStyle] || DAY_STYLES.confetti).run();
}
function confettiRain() {
  const layer = confettiLayer();
  const w = window.innerWidth, h = window.innerHeight;
  for (let i = 0; i < 90; i++) {
    const p = document.createElement('i');
    p.className = i % 4 === 0 ? 'strip' : '';
    p.style.left = `${Math.random() * w}px`; p.style.top = '-12px';
    p.style.background = CONFETTI[i % CONFETTI.length];
    layer.append(p);
    const drift = (Math.random() - 0.5) * 160;
    p.animate([
      { transform: 'translate(0, 0) rotate(0deg)', opacity: 1 },
      { transform: `translate(${drift}px, ${h * 0.6}px) rotate(${360 + Math.random() * 360}deg)`, opacity: 1, offset: 0.75 },
      { transform: `translate(${drift * 1.3}px, ${h + 30}px) rotate(${540 + Math.random() * 360}deg)`, opacity: 0 },
    ], { duration: 1600 + Math.random() * 1200, delay: Math.random() * 400, easing: 'cubic-bezier(.25,.6,.5,1)', fill: 'forwards' });
  }
  setTimeout(() => layer.remove(), 3400);
}
// Small helper: animate one piece and let it disappear.
function piece(layer, x, y, { cls = '', bg = '', text = '' } = {}) {
  const p = document.createElement('i');
  if (cls) p.className = cls;
  if (bg) p.style.background = bg;
  if (text) p.textContent = text;
  p.style.left = `${x}px`; p.style.top = `${y}px`;
  layer.append(p);
  return p;
}
const removeLater = (layer, ms) => setTimeout(() => layer.remove(), ms);
const center = (r) => [r.left + r.width / 2, r.top + r.height / 2];

function sparkles(rect, color) {
  const layer = confettiLayer(); const [x, y] = center(rect);
  for (let i = 0; i < 10; i++) {
    const p = piece(layer, x, y, { cls: 'star', bg: i % 2 ? '#ffd166' : color });
    const a = Math.random() * Math.PI * 2, d = 22 + Math.random() * 34;
    p.animate([
      { transform: 'translate(-50%, -50%) scale(0) rotate(0deg)', opacity: 1 },
      { transform: `translate(calc(-50% + ${Math.cos(a) * d * 0.6}px), calc(-50% + ${Math.sin(a) * d * 0.6}px)) scale(1.2) rotate(90deg)`, opacity: 1, offset: 0.5 },
      { transform: `translate(calc(-50% + ${Math.cos(a) * d}px), calc(-50% + ${Math.sin(a) * d}px)) scale(0) rotate(180deg)`, opacity: 0 },
    ], { duration: 700 + Math.random() * 300, delay: Math.random() * 120, easing: 'ease-out', fill: 'forwards' });
  }
  removeLater(layer, 1200);
}
function ripple(rect, color) {
  const layer = confettiLayer(); const [x, y] = center(rect);
  for (let i = 0; i < 3; i++) {
    const p = piece(layer, x, y, { cls: 'ring' });
    p.style.borderColor = color;
    p.animate([
      { transform: 'translate(-50%, -50%) scale(.4)', opacity: 0.9 },
      { transform: 'translate(-50%, -50%) scale(4)', opacity: 0 },
    ], { duration: 800, delay: i * 140, easing: 'cubic-bezier(.2,.7,.4,1)', fill: 'forwards' });
  }
  removeLater(layer, 1300);
}
function emojiPop(rect) {
  const layer = confettiLayer(); const [x, y] = center(rect);
  const set = ['🎉', '✨', '⭐', '💪', '✅'];
  for (let i = 0; i < 5; i++) {
    const p = piece(layer, x, y, { cls: 'emoji', text: set[i] });
    const dx = (i - 2) * 16 + (Math.random() - 0.5) * 10;
    p.animate([
      { transform: 'translate(-50%, -50%) scale(.3)', opacity: 0 },
      { transform: `translate(calc(-50% + ${dx * 0.5}px), calc(-50% - 22px)) scale(1.1)`, opacity: 1, offset: 0.3 },
      { transform: `translate(calc(-50% + ${dx}px), calc(-50% - 60px)) scale(.9)`, opacity: 0 },
    ], { duration: 950, delay: i * 50, easing: 'ease-out', fill: 'forwards' });
  }
  removeLater(layer, 1400);
}
function fireworks() {
  const layer = confettiLayer();
  const w = window.innerWidth, h = window.innerHeight;
  for (let b = 0; b < 5; b++) {
    const x = w * (0.15 + Math.random() * 0.7), y = h * (0.15 + Math.random() * 0.4), col = CONFETTI[b % CONFETTI.length];
    for (let i = 0; i < 28; i++) {
      const p = piece(layer, x, y, { cls: 'spark', bg: i % 5 === 0 ? '#fff4c2' : col });
      const a = (Math.PI * 2 * i) / 28, d = 70 + Math.random() * 50;
      p.animate([
        { transform: 'translate(-50%, -50%) scale(1)', opacity: 1 },
        { transform: `translate(calc(-50% + ${Math.cos(a) * d}px), calc(-50% + ${Math.sin(a) * d}px)) scale(.9)`, opacity: 1, offset: 0.6 },
        { transform: `translate(calc(-50% + ${Math.cos(a) * d * 1.1}px), calc(-50% + ${Math.sin(a) * d * 1.1 + 40}px)) scale(.3)`, opacity: 0 },
      ], { duration: 1300, delay: b * 380, easing: 'cubic-bezier(.15,.8,.3,1)', fill: 'forwards' });
    }
  }
  removeLater(layer, 3500);
}
function balloons() {
  const layer = confettiLayer();
  const w = window.innerWidth, h = window.innerHeight;
  for (let i = 0; i < 14; i++) {
    const p = piece(layer, Math.random() * (w - 40) + 20, h + 20, { cls: 'balloon', bg: CONFETTI[i % CONFETTI.length] });
    const sway = (Math.random() - 0.5) * 80;
    p.animate([
      { transform: 'translate(-50%, 0) rotate(0deg)' },
      { transform: `translate(calc(-50% + ${sway}px), ${-h * 0.55}px) rotate(${sway / 8}deg)`, offset: 0.5 },
      { transform: `translate(calc(-50% - ${sway / 2}px), ${-h - 120}px) rotate(${-sway / 10}deg)` },
    ], { duration: 3200 + Math.random() * 1400, delay: Math.random() * 700, easing: 'ease-in-out', fill: 'forwards' });
  }
  removeLater(layer, 5400);
}
function emojiRain() {
  const layer = confettiLayer();
  const w = window.innerWidth, h = window.innerHeight;
  const set = ['🎉', '🥳', '✨', '⭐', '🏆', '🙌'];
  for (let i = 0; i < 40; i++) {
    const p = piece(layer, Math.random() * w, -40, { cls: 'emoji', text: set[i % set.length] });
    p.animate([
      { transform: 'translate(0, 0) rotate(0deg)', opacity: 1 },
      { transform: `translate(${(Math.random() - 0.5) * 120}px, ${h + 80}px) rotate(${(Math.random() - 0.5) * 360}deg)`, opacity: 1 },
    ], { duration: 1800 + Math.random() * 1200, delay: Math.random() * 600, easing: 'cubic-bezier(.3,.4,.6,1)', fill: 'forwards' });
  }
  removeLater(layer, 3800);
}
const ONE_STYLES = {
  confetti: { name: 'Confetti burst', run: burst },
  sparkle: { name: 'Sparkles', run: sparkles },
  ripple: { name: 'Ripple', run: ripple },
  emoji: { name: 'Emoji pop', run: emojiPop },
};
const DAY_STYLES = {
  confetti: { name: 'Confetti rain', run: () => confettiRain() },
  fireworks: { name: 'Fireworks', run: fireworks },
  balloons: { name: 'Balloons', run: balloons },
  emoji: { name: 'Emoji rain', run: emojiRain },
};

function animationsCard() {
  const row = (key, label, hint, styles) => `<div class="anim-row">
      <label class="check-row"><input type="checkbox" data-anim="${key}" ${anim[key] ? 'checked' : ''}>
        <span><b>${label}</b><small>${hint}</small></span></label>
      <div class="row anim-style">
        <select class="field" data-anim-style="${key}Style" aria-label="Style" ${anim[key] ? '' : 'disabled'}>
          ${Object.entries(styles).map(([id, st]) => `<option value="${id}" ${anim[`${key}Style`] === id ? 'selected' : ''}>${st.name}</option>`).join('')}
        </select>
        <button class="btn" data-action="anim-try" data-which="${key}" ${anim[key] ? '' : 'disabled'}>Try</button>
      </div>
    </div>`;
  return `${row('one', 'When you finish an assignment', 'A little celebration right where you checked it off.', ONE_STYLES)}
    ${row('day', 'When you finish everything due on a day', 'A big one across the screen, plus an "All done" message.', DAY_STYLES)}
    <p class="hint">Saved on this device only.${reducedMotion() ? ' Your device is set to reduce motion, so you\'ll see the message without the confetti.' : ''}</p>`;
}

function dateStr(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
function parseDate(s) {
  const [y, m, d] = s.split('-').map(Number);
  return new Date(y, m - 1, d);
}
function daysUntil(s) {
  return Math.round((parseDate(s) - parseDate(dateStr(new Date()))) / 86400000);
}
function tomorrow() {
  const d = new Date();
  d.setDate(d.getDate() + 1);
  return dateStr(d);
}
function dueInfo(due) {
  if (!due) return { label: 'No due date', cls: '' };
  const n = daysUntil(due);
  const d = parseDate(due);
  if (n < 0) return { label: n === -1 ? 'Yesterday' : `${-n} days late`, cls: 'late' };
  if (n === 0) return { label: 'Today', cls: 'today' };
  if (n === 1) return { label: 'Tomorrow', cls: '' };
  if (n < 7) return { label: d.toLocaleDateString(undefined, { weekday: 'long' }), cls: '' };
  return { label: d.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' }), cls: '' };
}
function ago(ms) {
  const m = Math.round((Date.now() - ms) / 60000);
  if (m < 1) return 'just now';
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  return h < 24 ? `${h} hr ago` : `${Math.round(h / 24)} days ago`;
}
function byDue(a, b) {
  if (a.due && b.due && a.due !== b.due) return a.due < b.due ? -1 : 1;
  if (!a.due !== !b.due) return a.due ? -1 : 1; // no-date items go last
  return a.title.localeCompare(b.title);
}
function toast(msg) {
  const el = $('#toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toast.t);
  toast.t = setTimeout(() => el.classList.remove('show'), 2600);
}

// ---------- rendering ----------
// Redrawing replaces everything in <main>, which would send a keyboard user back to the top of the page.
// Remember which control had focus (by its form, data-* values, name and id) and find it again afterwards.
const focusKey = (el) => [el.tagName, el.id, el.name || '', el.closest('[data-id]')?.dataset.id || '',
  el.closest('form')?.dataset.form || '', JSON.stringify(el.dataset)].join('|');
function render() {
  const main = $('#main');
  const el = document.activeElement;
  const had = el && el !== main && main.contains(el) ? el : null;
  const page = location.hash;
  const key = had && focusKey(had);
  // things inside a closed section (like Completed) can't take focus
  const shown = (x) => x.getClientRects().length > 0 && !x.closest('details:not([open]) > :not(summary)');
  const boxes = () => [...main.querySelectorAll('[data-action=toggle]')].filter(shown);
  const boxAt = had?.dataset.action === 'toggle' ? boxes().indexOf(had) : -1;
  draw();
  if (!had || had.isConnected || location.hash !== page) return;
  const left = boxes();
  const same = [...main.querySelectorAll(had.tagName)].find((x) => focusKey(x) === key && shown(x));
  // homework that was ticked off can move out of sight: go to the one that took its place
  (same || (boxAt >= 0 && left[Math.min(boxAt, left.length - 1)]))?.focus?.({ preventScroll: true });
}
function draw() {
  document.body.classList.toggle('locked', ONLINE && !authed);
  if (ONLINE && !authed) return renderLogin();

  const route = location.hash.slice(1) || '/';
  const m = route.match(/^\/class\/(.+)$/);
  const cls = m && classById(m[1]);
  if (m && !cls) { location.hash = '#/'; return; }

  renderTopbar(cls ? '/classes' : route);
  if (route === '/setup' && isOwn()) {
    renderSetup();
    if (!schoolList) fetch('/schools/index.json').then((r) => r.json()).then((j) => { schoolList = j; render(); }).catch(() => {});
  }
  else if (route === '/settings') renderSettings();
  else if (route === '/classes') renderClasses();
  else if (route === '/calendar') renderCalendarPage();
  else if (cls) renderClass(cls);
  else renderDashboard();
}

let loginMode = 'key';
let loginKind = safeGet('hw-login-kind') || 'vcs'; // 'vcs' (Moodle key) | 'canvas' | 'schoology' (calendar link) | 'own' (log your own, passkey)
function renderLogin() {
  if (loginKind === 'own' && loginMode !== 'code') return renderOwnLogin();
  if ((loginKind === 'canvas' || loginKind === 'schoology') && loginMode !== 'code') return renderFeedLogin(loginKind);
  const keyForm = `
    <form class="login-form" data-form="login-key">
      <label for="key">Moodle key</label>
      <input id="key" name="token" class="field" autocomplete="off" autocapitalize="off" spellcheck="false" required>
      <button class="primary">Log in</button>
      <details>
        <summary>Where do I find my key?</summary>
        <ol>
          <li>Log in to <a href="https://learn.vcs.net" target="_blank" rel="noopener">learn.vcs.net</a> on a computer.</li>
          <li>Open <a href="https://learn.vcs.net/user/managetoken.php" target="_blank" rel="noopener">Preferences, then Security keys</a>.</li>
          <li>In the <b>Moodle mobile web service</b> row, click <b>Reset</b>.</li>
          <li>Moodle shows your new key once, at the top of the page. Click <b>Copy to clipboard</b> and paste it here.</li>
        </ol>
        No row like that? Sign in to the Moodle app on your phone once, then reload the page.
      </details>
      <details>
        <summary>What happens to my key?</summary>
        <ul>
          <li>It's stored encrypted and only used to read your courses, assignments, quizzes, and calendar. This site never submits work, sends messages, or looks at your grades.</li>
          <li>Only you can see your homework list here.</li>
          <li>This site is run by a student, not by VCS. Whoever runs it could technically use your key, so only use it if you trust them.</li>
          <li>To cut off access anytime, click <b>Reset</b> on Moodle's <a href="https://learn.vcs.net/user/managetoken.php" target="_blank" rel="noopener">Security keys page</a>, or delete your account in Settings.</li>
        </ul>
      </details>
    </form>`;
  const codeForm = `
    <form class="login-form" data-form="login-code">
      <label for="code">6-digit code</label>
      <input id="code" name="code" class="field code-input" inputmode="numeric" maxlength="7" autocomplete="one-time-code" required>
      <button class="primary">Log in</button>
      <p class="hint">Get a code on a device where you're already logged in, under Settings.</p>
      <button type="button" class="link-btn switch" data-action="login-mode" data-mode="key">${loginKind === 'own' ? 'Log in with a passkey instead' : FEED_HOWTO[loginKind] ? `Log in with your ${SOURCE_NAMES[loginKind]} link instead` : 'Log in with your Moodle key instead'}</button>
    </form>`;
  $('#main').innerHTML = `
    <div class="login">
      <h1><span class="hl">Homework</span></h1>
      <p class="lede">Your Moodle assignments, sorted by when they're due.</p>
      ${loginTabs()}
      ${loginMode === 'code' ? '' : codeStrip()}
      <div class="beta-note">
        <p><b>Still being tested.</b> It might miss some homework or show the wrong due date, especially for classes with different teachers. Double-check Moodle for anything important, and ${reportLink('report it on GitHub')} if something's off.</p>
        <p><b>Your Moodle key is like a password.</b> This site stores it to read your Moodle account as you. It's run by a student, not VCS, so only use it if you trust whoever runs it. You can cut off access anytime by resetting your key on Moodle.</p>
      </div>
      ${loginMode === 'code' ? codeForm : keyForm}
      <p class="err" id="login-err" role="alert"></p>
    </div>`;
  $('#main input')?.focus();
}

// Already logged in somewhere else? Easier than finding your key or link again.
function codeStrip() {
  return `<button type="button" class="code-strip" data-action="login-mode" data-mode="code">
      <span class="code-strip-icon" aria-hidden="true">#</span>
      <span><b>Already logged in on another device?</b><small>Use a 6-digit code from its Settings instead</small></span>
      <span class="code-strip-go" aria-hidden="true">›</span>
    </button>`;
}

function loginTabs() {
  return `<div class="seg login-tabs" role="tablist">
    <button role="tab" aria-selected="${loginKind === 'vcs'}" data-action="login-kind" data-kind="vcs">Moodle</button>
    <button role="tab" aria-selected="${loginKind === 'canvas'}" data-action="login-kind" data-kind="canvas">Canvas</button>
    <button role="tab" aria-selected="${loginKind === 'schoology'}" data-action="login-kind" data-kind="schoology">Schoology</button>
    <button role="tab" aria-selected="${loginKind === 'own'}" data-action="login-kind" data-kind="own">Log your own</button>
  </div>`;
}
function renderFeedLogin(kind) {
  const name = SOURCE_NAMES[kind];
  $('#main').innerHTML = `
    <div class="login">
      <h1><span class="hl">Homework</span></h1>
      <p class="lede">Your ${name} assignments, sorted by when they're due.</p>
      ${loginTabs()}
      ${codeStrip()}
      <div class="beta-note">
        <p><b>Still being tested.</b> It might miss some homework or show the wrong due date. Double-check ${name} for anything important, and ${reportLink('report it on GitHub')} if something's off.</p>
        <p><b>Your ${name} link works like a password.</b> Anyone with it can see your ${name} calendar and log in here as you, so don't share it. It can't see your grades or messages, or turn anything in.</p>
      </div>
      <form class="login-form" data-form="login-feed" data-kind="${kind}">
        <label for="feed-link">${name} calendar link</label>
        <input id="feed-link" name="feed" class="field" placeholder="${FEED_HOWTO[kind].placeholder}" autocomplete="off" autocapitalize="off" spellcheck="false" required>
        <button class="primary">Log in</button>
        <details>
          <summary>Where do I find it?</summary>
          <ol>${FEED_HOWTO[kind].steps}</ol>
          The first time, this makes your account. After that, the same link logs you back in.
        </details>
        <details>
          <summary>What can it see?</summary>
          <ul>
            <li>Only your ${name} calendar: assignment names, due dates and instructions. ${name} doesn't share what you've turned in, so you check things off yourself${kind === 'schoology' ? `, which also means nothing gets marked done by mistake. Work from the last 2 weeks shows up too, so you can catch anything missing` : ''}.</li>
            <li>It's stored encrypted, and only you can see your homework list here.</li>
            <li>This site is run by a student, not your school. To cut it off, disconnect ${name} in Settings or delete your account.</li>
          </ul>
        </details>
      </form>
      <p class="err" id="login-err" role="alert"></p>
    </div>`;
  $('#main input')?.focus();
}

function renderOwnLogin() {
  const ok = passkeysSupported();
  $('#main').innerHTML = `
    <div class="login">
      <h1><span class="hl">Homework</span></h1>
      <p class="lede">Keep track of your homework, sorted by when it's due.</p>
      ${loginTabs()}
      ${codeStrip()}
      <div class="beta-note">
        <p><b>Still being tested.</b> Something might not work quite right. ${reportLink('Report it on GitHub')} if something's off.</p>
        <p><b>No password.</b> You log in with a passkey: your device's Face ID, fingerprint or PIN. The site never sees your face or fingerprint, and there's no password to leak.</p>
      </div>
      ${ok ? `
      <form class="login-form" data-form="signup">
        <label for="own-name">New here? Your name</label>
        <input id="own-name" name="name" class="field" maxlength="40" autocomplete="given-name" required>
        <button class="primary">Create account</button>
      </form>
      <div class="login-or"><span>or</span></div>
      <div class="login-form">
        <button class="btn" data-action="passkey-login">Log in with a passkey</button>
      </div>` : `
      <p class="bad">This browser can't use passkeys. Update it, or try Safari or Chrome.</p>`}
      <p class="err" id="login-err" role="alert"></p>
    </div>`;
}

function renderTopbar(active) {
  for (const a of document.querySelectorAll('.topnav .nav-link')) a.classList.toggle('active', a.dataset.route === active);
  $('#sync-status').textContent = !linked() ? (ONLINE && !isOwn() ? 'Moodle not connected' : '')
    : meta.lastError ? `${srcName()} sync problem`
    : meta.lastSync ? `${srcName()} checked ${ago(meta.lastSync)}` : '';
  $('#sync-status').classList.toggle('bad', !!(linked() && meta.lastError));
}

function quickAddForm(classId) {
  const classPicker = classId
    ? `<input type="hidden" name="classId" value="${classId}">`
    : `<select name="classId" required aria-label="Class">
         ${classes().map((c) => `<option value="${c.id}">${esc(c.name)}</option>`).join('')}
       </select>`;
  return `
    <form class="quick-add" data-form="add">
      <span class="qa-plus" aria-hidden="true">+</span>
      <input name="title" placeholder="Add homework" required autocomplete="off" aria-label="Homework title">
      <span class="qa-more">
        ${classPicker}
        <select name="tag" aria-label="Type">${tagOptions('homework')}</select>
        <input type="date" name="due" value="${nextMeeting(classId ? classById(classId) : classes()[0])}" aria-label="Due date">
        <button class="primary">Add</button>
      </span>
      <kbd class="qa-key" aria-hidden="true">/</kbd>
    </form>`;
}

function filterBar(list) {
  const used = new Set(list.map((t) => t.tag || 'homework'));
  if (used.size < 2 && !tagFilter) return '';
  return `<div class="filters">
    <button class="filter ${!tagFilter ? 'on' : ''}" data-action="filter" data-tag="">All</button>
    ${Object.entries(TAGS).filter(([k]) => used.has(k) || k === tagFilter).map(([k, t]) =>
      `<button class="filter ${tagFilter === k ? 'on' : ''}" data-action="filter" data-tag="${k}">${t.label}</button>`).join('')}
  </div>`;
}
const applyFilter = (list) => tagFilter ? list.filter((t) => (t.tag || 'homework') === tagFilter) : list;

const PENCIL = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>';

function taskRow(t, showClass) {
  const c = classById(t.classId);
  const due = dueInfo(t.due);
  const tag = TAGS[t.tag] || TAGS.homework;
  const title = `${esc(t.title)}${tag.big ? ` <span class="tag tag-${t.tag}">${tag.label.toLowerCase()}</span>` : ''}`;
  const meta = (showClass && c) || (t.tag && t.tag !== 'homework' && !tag.big) || t.notes || t.doneBy === 'moodle' || t.doneBy === 'canvas' || t.doneBy === 'schoology' || t.source === 'lesson' || t.files?.length || t.study?.length ? `<span class="task-meta">
          ${showClass && c ? `<span class="chip"><span class="dot" style="background:${classColor(c)}"></span>${esc(c.name)}</span>` : ''}
          ${!tag.big && t.tag && t.tag !== 'homework' ? `<span>${tag.label}</span>` : ''}
          ${t.source === 'lesson' && !t.done ? `<span title="From the lesson plan for ${esc(t.chapter || '')}">Lesson plan</span>` : ''}
          ${!t.done && (t.study?.length) ? `<span>${t.study.length} study file${t.study.length === 1 ? '' : 's'}</span>` : ''}
          ${!t.done && !t.study?.length && t.files?.length ? `<span>${t.files.length} file${t.files.length === 1 ? '' : 's'}</span>` : ''}
          ${t.notes ? `<span title="${esc(t.notes)}">Has notes</span>` : ''}
          ${t.done && t.doneBy === 'moodle' ? `<span>Submitted on Moodle</span>` : ''}
          ${t.done && (t.doneBy === 'canvas' || t.doneBy === 'schoology') ? `<span>Removed from ${SOURCE_NAMES[t.doneBy]}</span>` : ''}
        </span>` : '';
  return `
    <li class="task ${t.done ? 'done' : ''} ${tag.big ? 'big' : ''}" data-id="${t.id}">
      <input type="checkbox" data-action="toggle" ${t.done ? 'checked' : ''} aria-label="Mark ${esc(t.title)} done">
      <div class="task-body">
        <button class="task-title" data-action="open-task">${title}</button>
        ${meta}
      </div>
      ${t.done ? '' : `<span class="due ${due.cls}">${due.label}${t.dueEstimated ? '<span class="est" title="Estimated: the next lesson plan isn’t posted yet">?</span>' : ''}</span>`}
      <button class="edit-btn" data-action="edit-task" aria-label="Edit ${esc(t.title)}" title="Edit">${PENCIL}</button>
    </li>`;
}

function group(title, list, showClass, extraCls = '') {
  if (!list.length) return '';
  return `
    <section class="group ${extraCls}">
      <h3>${title} <span class="n">${list.length}</span></h3>
      <ul class="task-list">${list.map((t) => taskRow(t, showClass)).join('')}</ul>
    </section>`;
}

function completedSection(list, showClass) {
  if (!list.length) return '';
  list = [...list].sort((a, b) => (b.doneAt || 0) - (a.doneAt || 0));
  return `
    <details class="completed">
      <summary>Completed (${list.length})</summary>
      <ul class="task-list">${list.map((t) => taskRow(t, showClass)).join('')}</ul>
      <p><button class="link-btn" data-action="clear-done">Clear completed</button></p>
    </details>`;
}

// ---------- colors: backdrop + text color (saved on this device only) ----------
// mode: 'plain' | 'color' (one color) | 'gradient' (two colors + direction) | 'photo'
const GRAD_DIRS = { 180: 'Top to bottom', 135: 'Diagonal', 90: 'Left to right', 45: 'Other diagonal', radial: 'From the center' };
const OLD_PRESETS = { // presets from before you could pick your own colors
  sky: ['#a1c4fd', '#c2e9fb'], sunset: ['#ff9a8b', '#ffc796'], mint: ['#84fab0', '#8fd3f4'], lavender: ['#e0c3fc', '#8ec5fc'],
  peach: ['#ffecd2', '#fcb69f'], forest: ['#134e5e', '#71b280'], night: ['#0f2027', '#2c5364'], graph: ['#e8edf8', '#e8edf8'], dots: ['#efece4', '#efece4'],
};
const HEX = /^#[0-9a-f]{6}$/i;
const MAX_STOPS = 6;
// Backdrops drawn by friends of the site. To add one: put the full image and a ~240px-tall
// thumbnail in public/backdrops/, then add a line here. main = the color "Match to one color" uses;
// avg = its average color (for the text readability warning).
const ART = [
  { id: 'sky-birds', name: 'Sky and birds', by: 'Kelly Zhang', file: '/backdrops/sky-birds.jpg', thumb: '/backdrops/sky-birds-thumb.jpg', main: '#9fb4e6', avg: '#e7edfa', tone: 'light' },
  { id: 'sky-stars', name: 'Sky full of stars', by: 'April Tang', file: '/backdrops/sky-stars.jpg', thumb: '/backdrops/sky-stars-thumb.jpg', main: '#6a5acd', avg: '#261e58', tone: 'dark' },
];
const artById = (id) => ART.find((a) => a.id === id) || ART[0];
// Presets: the overall style of the site. pv = colors for the little preview in Settings
// [background, text, accent]. modes: which of light/dark it has ('light' = always light, 'dark' = always dark).
const LOOKS = [
  { id: 'minimal', name: 'Minimalist', pv: ['#ffffff', '#111111', '#111111'], modes: 'both' },
  { id: 'neo', name: 'Neo-minimalist', pv: ['#f6f4ee', '#111111', '#0f766e'], modes: 'both' },
  { id: 'paper', name: 'Paper', pv: ['#f6efdf', '#2b2520', '#2a4b8d'], modes: 'light', serif: true },
  { id: 'soft', name: 'Soft', pv: ['#f2f3f6', '#1f2430', '#6070ff'], modes: 'both' },
  { id: 'midnight', name: 'Midnight', pv: ['#000000', '#f5f5f7', '#7aa2ff'], modes: 'dark' },
  { id: 'contrast', name: 'High contrast', pv: ['#ffffff', '#000000', '#000000'], modes: 'both' },
  { id: 'terminal', name: 'Terminal', pv: ['#0a0f0b', '#5af78e', '#5af78e'], modes: 'both', mono: true },
];
const lookById = (id) => LOOKS.find((l) => l.id === id) || LOOKS[0];
// A light drawing, or the Paper preset, always uses the light look (light boxes, dark text), even in dark mode.
// Midnight is always dark (unless a light drawing is behind it).
// A dark drawing always uses the dark look, even with the Paper preset or in light mode.
const artTone = () => (backdrop.mode === 'art' ? artById(backdrop.art).tone : null);
const forcedDark = () => artTone() === 'dark';
const forcedLight = () => !forcedDark() && (artTone() === 'light' || lookById(backdrop.look).modes === 'light');
const isDark = () => forcedDark() || (!forcedLight() && (lookById(backdrop.look).modes === 'dark' || !!window.matchMedia?.('(prefers-color-scheme: dark)').matches));
let backdrop = { look: 'minimal', mode: 'plain', color: '#8ec5fc', stops: ['#a1c4fd', '#fbc2eb'], art: 'sky-birds', dir: '135', fade: 0.72, textLight: '', textDark: '',
  tintOn: false, tint: '#7c6cf0', tintStrength: 1, tintFrom: 'backdrop' };
// Text color is saved separately for light and dark mode, so dark text picked in the day
// doesn't vanish when your device switches to dark mode at night.
const darkMq = window.matchMedia?.('(prefers-color-scheme: dark)');
const textKey = () => (isDark() ? 'textDark' : 'textLight');
const textNow = () => backdrop[textKey()] || '';
try {
  const saved = JSON.parse(safeGet('hw-backdrop') || '{}');
  if (saved.id && !saved.mode) { // old format
    const old = OLD_PRESETS[saved.id];
    Object.assign(saved, saved.id === 'photo' ? { mode: 'photo' } : old ? { mode: 'gradient', stops: old, dir: '135' } : { mode: 'plain' });
  }
  if (!saved.stops && saved.g1 && saved.g2) saved.stops = [saved.g1, saved.g2]; // two-color version
  if (saved.stops && !(Array.isArray(saved.stops) && saved.stops.length >= 2 && saved.stops.every((c) => HEX.test(c)))) delete saved.stops;
  if (saved.stops) saved.stops = saved.stops.slice(0, MAX_STOPS);
  for (const k of ['color', 'textLight', 'textDark', 'tint']) if (saved[k] && !HEX.test(saved[k])) delete saved[k];
  backdrop = { ...backdrop, ...saved };
} catch {}

// The saved photo as a short blob: link. Putting the whole photo (often 1 MB+ of text) straight
// into the page's style works on computers but iPhone Safari can silently skip it.
let photoBlob = { data: null, url: null };
function photoUrl() {
  const data = safeGet('hw-backdrop-photo');
  if (!data) return null;
  if (photoBlob.data !== data) {
    if (photoBlob.url && photoBlob.url !== photoBlob.data) URL.revokeObjectURL(photoBlob.url);
    let url = data;
    try {
      const [head, b64] = data.split(',');
      const bin = atob(b64), bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      url = URL.createObjectURL(new Blob([bytes], { type: /data:([^;,]+)/.exec(head)?.[1] || 'image/jpeg' }));
    } catch {}
    photoBlob = { data, url };
  }
  return photoBlob.url;
}

// Your photo, placed the way you set it in the photo editor: s = zoom (1 = whole photo fits),
// x / y = where it sits (0-100%). Older photos without a setting just fill the screen.
function photoCss(photo, f, W, H) {
  if (!f?.w || !f?.h) return `center / cover no-repeat url("${photo}")`;
  const k = Math.min(W / f.w, H / f.h) * (f.s || 1);
  return `${HEX.test(f.avg || '') ? f.avg : '#000'} url("${photo}") ${f.x ?? 50}% ${f.y ?? 50}% / ${Math.round(f.w * k)}px ${Math.round(f.h * k)}px no-repeat`;
}
window.addEventListener('resize', () => { if (backdrop.mode === 'photo' || backdrop.mode === 'art') applyBackdrop(); });
const isImageBackdrop = () => backdrop.mode === 'art' || backdrop.mode === 'photo';
function backdropCss() {
  const b = backdrop;
  if (b.mode === 'photo') { const photo = photoUrl(); return photo ? photoCss(photo, b.photoFit, window.innerWidth, window.innerHeight) : ''; }
  if (b.mode === 'color') return b.color;
  // Tall screens (phones) show the whole drawing; wide screens are filled (the artist is credited in Settings).
  // The artist's drawing as is: phones (tall screens) show all of it; wide screens are filled.
  if (b.mode === 'art') { const a = artById(b.art); return `${a.avg} url("${a.file}") center / ${window.innerWidth < window.innerHeight ? 'contain' : 'cover'} no-repeat`; }
  if (b.mode === 'gradient') return b.dir === 'radial' ? `radial-gradient(circle at center, ${b.stops.join(', ')})` : `linear-gradient(${Number(b.dir) || 135}deg, ${b.stops.join(', ')})`;
  return '';
}
function applyBackdrop() {
  const look = lookById(backdrop.look);
  if (look.id === 'minimal') delete document.documentElement.dataset.look; else document.documentElement.dataset.look = look.id;
  const css = backdropCss();
  const st = document.body.style;
  document.body.classList.toggle('has-bd', !!css);
  // Drawings and photos show as they are: no tint or blur over them.
  document.body.classList.toggle('bd-image', !!css && isImageBackdrop());
  document.body.classList.toggle('force-light', forcedLight());
  document.body.classList.toggle('force-dark', forcedDark());
  st.setProperty('--bd', css || 'none');
  st.setProperty('--bd-fade', `${Math.round(Math.min(0.95, Math.max(0.4, +backdrop.fade || 0.72)) * 100)}%`);
  // Your text color, with lighter shades of it for hints and labels
  const text = textNow();
  // Everything drawn in "ink" follows it: secondary text, dates and labels (slightly softer shades
  // of your color), divider lines, borders and hover highlights.
  const mix = (pct, base = 'var(--paper)') => text && `color-mix(in srgb, ${text} ${pct}%, ${base})`;
  // A light text color on a light page (or dark on dark) also flips the solid surfaces (buttons, the add bar,
  // dialogs) and the text on black "selected" pills, so nothing ends up white on white.
  const lightText = text && (([r, g, b]) => 0.299 * r + 0.587 * g + 0.114 * b)([1, 3, 5].map((i) => parseInt(text.slice(i, i + 2), 16))) > 150;
  const darkPage = isDark() && !forcedLight();
  for (const [k, v] of Object.entries({
    '--ink': text, '--ink-2': mix(86), '--ink-3': mix(68), '--rule': mix(48), '--hover': mix(10, 'transparent'),
    '--on-ink': text && (lightText ? '#111111' : '#ffffff'),
    '--sheet': text && lightText !== darkPage ? (lightText ? '#1b1b1b' : '#ffffff') : null,
  })) {
    if (v) st.setProperty(k, v); else st.removeProperty(k);
  }
  const warn = document.getElementById('text-warn');
  if (warn) warn.hidden = !text || contrast() >= 3;
}
function saveBackdrop(changes) {
  backdrop = { ...backdrop, ...changes };
  const { look, mode, color, stops, art, dir, fade, textLight, textDark, tintOn, tint, tintStrength, tintFrom, photoFit } = backdrop;
  safeSet('hw-backdrop', JSON.stringify({ look, mode, color, stops, art, dir, fade, textLight, textDark, tintOn, tint, tintStrength, tintFrom, photoFit }));
  applyBackdrop();
}
applyBackdrop();
let lastDark = darkMq?.matches;
const themeCheck = () => { if (darkMq?.matches === lastDark) return; lastDark = darkMq?.matches; applyBackdrop(); if (location.hash === '#/settings') render(); };
darkMq?.addEventListener?.('change', themeCheck);
document.addEventListener('visibilitychange', themeCheck); // backup, in case the switch happened while the tab was asleep

// Roughly how readable your text color is on the panels (WCAG contrast ratio; 4.5+ is great, under 3 is hard).
const rgb = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
const lum = (c) => { const [r, g, b] = c.map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
function contrast() {
  const paperHex = getComputedStyle(document.body).getPropertyValue('--paper').trim();
  const paper = HEX.test(paperHex) ? rgb(paperHex) : [246, 247, 249];
  const b = backdrop;
  const under = b.mode === 'color' ? rgb(b.color) : b.mode === 'art' ? rgb(artById(b.art).avg) : b.mode === 'photo' && HEX.test(b.photoFit?.avg || '') ? rgb(b.photoFit.avg) : b.mode === 'gradient' ? [0, 1, 2].map((i) => b.stops.reduce((sum, c) => sum + rgb(c)[i], 0) / b.stops.length) : paper;
  const f = b.mode === 'plain' ? 1 : isImageBackdrop() ? 0 : +b.fade || 0.72;
  const panel = paper.map((v, i) => v * f + under[i] * (1 - f));
  const [x, y] = [lum(rgb(textNow())), lum(panel)].sort((m, n) => n - m);
  return (x + 0.05) / (y + 0.05);
}

// ---------- class colors: "match to one color" ----------
// Each class color is turned to gray (keeping how light or dark it is), then tinted with the color
// you picked. Lightness is spread across your classes so they stay easy to tell apart, and the
// strength slider keeps colors closer to their originals.
const hexOf = (r, g, b) => '#' + [r, g, b].map((v) => Math.round(Math.max(0, Math.min(255, v))).toString(16).padStart(2, '0')).join('');
function rgbToHsl([r, g, b]) {
  r /= 255; g /= 255; b /= 255;
  const max = Math.max(r, g, b), min = Math.min(r, g, b), l = (max + min) / 2;
  if (max === min) return [0, 0, l];
  const d = max - min, sat = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  const h = max === r ? (g - b) / d + (g < b ? 6 : 0) : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return [h / 6, sat, l];
}
function hslToRgb([h, sat, l]) {
  if (!sat) return [l * 255, l * 255, l * 255];
  const q = l < 0.5 ? l * (1 + sat) : l + sat - l * sat, p = 2 * l - q;
  const f = (t) => { t = (t + 1) % 1; return 255 * (t < 1 / 6 ? p + (q - p) * 6 * t : t < 1 / 2 ? q : t < 2 / 3 ? p + (q - p) * (2 / 3 - t) * 6 : p); };
  return [f(h + 1 / 3), f(h), f(h - 1 / 3)];
}
const grayOf = (hex) => { const [r, g, b] = rgb(hex); return 0.299 * r + 0.587 * g + 0.114 * b; };
let tintCache = null;
// The color class shades are made from: your backdrop's main color, or one you pick.
const backdropMain = () => backdrop.mode === 'color' ? backdrop.color : backdrop.mode === 'gradient' ? backdrop.stops[0] : backdrop.mode === 'art' ? artById(backdrop.art).main : null;
const tintBase = () => (backdrop.tintFrom === 'backdrop' && backdropMain()) || backdrop.tint;
function classColor(c) {
  const orig = HEX.test(c?.color || '') ? c.color : COLORS[0];
  if (!backdrop.tintOn) return orig;
  const base = tintBase();
  const dark = isDark();
  const key = `${base}|${backdrop.tintStrength}|${dark}|${state.classes.map((x) => `${x.id}${x.color}${x.deleted ? 'x' : ''}`).join()}`;
  if (tintCache?.key !== key) {
    // Your first class (top of the sidebar) gets the main color itself; each next class a darker
    // shade. If the main color is already very dark, the shades go lighter instead so they show up.
    const order = state.classes.filter((x) => !x.deleted);
    const [h, sat, l0] = rgbToHsl(rgb(base));
    const goLighter = l0 < 0.3;
    const end = goLighter ? Math.min(0.78, l0 + 0.5) : Math.max(dark ? 0.26 : 0.16, l0 * 0.38);
    const k = Math.min(1, Math.max(0.3, +backdrop.tintStrength || 1));
    const map = new Map(order.map((cls, i) => {
      const l = order.length > 1 ? l0 + ((end - l0) * i) / (order.length - 1) : l0;
      const shade = hslToRgb([h, sat, l]);
      const own = HEX.test(cls.color || '') ? cls.color : COLORS[0];
      return [cls.id, hexOf(...rgb(own).map((v, j) => v * (1 - k) + shade[j] * k))];
    }));
    tintCache = { key, map };
  }
  return tintCache.map.get(c?.id) || orig;
}

// Recolor the class dots already on screen, so dragging a picker doesn't redraw (and close) it.
function refreshClassColors() {
  for (const a of document.querySelectorAll('#class-list a[href^="#/class/"]')) {
    const c = classById(a.getAttribute('href').slice(8));
    const dot = a.querySelector('.dot');
    if (c && dot) dot.style.background = classColor(c);
  }
  const prev = document.querySelector('.tint-preview');
  if (prev) prev.innerHTML = classes().slice(0, 8).map((c) => `<span class="chip"><span class="dot" style="background:${classColor(c)}"></span>${esc(c.name)}</span>`).join('');
}

function backdropCard() {
  const b = backdrop;
  const photo = safeGet('hw-backdrop-photo');
  const text = textNow();
  const inkNow = text || getComputedStyle(document.body).getPropertyValue('--ink').trim();
  const modes = { plain: 'None', color: 'Color', gradient: 'Gradient', art: 'Art', photo: 'Photo' };
  const lookNow = lookById(b.look);
  const pick = (id, label, value) => `<label class="color-pick"><input type="color" id="${id}" value="${esc(value)}"><span>${label}</span></label>`;
  return `
    <h4 class="sub">Preset</h4>
    <div class="look-grid" role="group" aria-label="Preset">${LOOKS.map((l) => {
      const [bg, fg, ac] = l.pv;
      return `<button class="look-tile ${l.id === lookNow.id ? 'on' : ''}" data-action="look" data-look="${l.id}" aria-pressed="${l.id === lookNow.id}">
        <span class="look-pv" style="background:${bg};color:${fg};${l.serif ? 'font-family:Georgia,serif;' : ''}${l.mono ? 'font-family:ui-monospace,Menlo,monospace;' : ''}${l.id === 'neo' ? `outline:2px solid ${fg};outline-offset:-5px;` : ''}">
          <b>Aa</b><i style="background:${fg}"></i><i style="background:${fg}"></i>
          <span><em style="background:${ac}"></em><em style="border:1.5px solid ${fg}"></em></span></span>
        ${esc(l.name)}<small>${l.modes === 'both' ? 'Light and dark' : l.modes === 'light' ? 'Always light' : 'Always dark'}</small></button>`;
    }).join('')}</div>
    <h4 class="sub">Backdrop</h4>
    ${b.mode === 'plain' ? `<p class="hint">None: the ${esc(lookNow.name)} preset's own background.</p>` : ''}
    <div class="seg bd-modes" role="group" aria-label="Backdrop">
      ${Object.entries(modes).map(([id, label]) => `<button data-action="bd-mode" data-mode="${id}" aria-pressed="${b.mode === id}">${label}</button>`).join('')}
    </div>
    ${b.mode === 'color' ? `<div class="row">${pick('bd-color', 'Color', b.color)}</div>` : ''}
    ${b.mode === 'gradient' ? `<div class="bd-stops">
      ${b.stops.map((c, i) => `<span class="bd-stop">
        <input type="color" class="bd-stop-color" data-i="${i}" value="${esc(c)}" aria-label="Color ${i + 1}">
        ${b.stops.length > 2 ? `<button class="bd-stop-x" data-action="bd-stop-remove" data-i="${i}" aria-label="Remove color ${i + 1}">×</button>` : ''}
      </span>`).join('')}
      ${b.stops.length < MAX_STOPS ? `<button class="btn bd-stop-add" data-action="bd-stop-add" aria-label="Add a color">+ Add color</button>` : ''}
    </div>
    <div class="row bd-grad">
      <label class="color-pick">Direction <select id="bd-dir" class="field">${Object.entries(GRAD_DIRS).map(([v, n]) => `<option value="${v}" ${String(b.dir) === v ? 'selected' : ''}>${n}</option>`).join('')}</select></label>
      <button class="link-btn" data-action="bd-swap">Reverse order</button>
    </div>` : ''}
    ${b.mode === 'art' ? `<div class="art-grid">${ART.map((a) => `<button class="art-tile ${b.art === a.id ? 'on' : ''}" data-action="bd-art" data-art="${a.id}" aria-pressed="${b.art === a.id}">
        <img src="${a.thumb}" alt="" loading="lazy" style="background:${a.avg}"><span>${esc(a.name)}<small>by ${esc(a.by)}</small></span></button>`).join('')}</div>` : ''}
    ${b.mode === 'photo' ? `<div class="row">
      ${photo ? `<button class="btn" data-action="photo-adjust">Adjust photo</button>` : ''}
      <button class="btn" data-action="bd-upload">${photo ? 'Use a different photo' : 'Choose a photo'}</button>
      ${photo ? `<button class="link-btn" data-action="bd-photo-off">Remove photo</button>` : ''}
    </div>` : ''}
    <input type="file" id="bd-file" accept="image/*" hidden>
    ${b.mode === 'color' || b.mode === 'gradient' ? `<label class="bd-fade">How much shows through
      <input type="range" id="bd-fade" min="40" max="95" step="1" value="${Math.round(135 - b.fade * 100)}">
    </label>` : ''}

    <h4 class="sub">Class colors</h4>
    <div class="seg bd-modes" role="group" aria-label="Class colors">
      <button data-action="tint-mode" data-on="0" aria-pressed="${!b.tintOn}">Each class's own</button>
      <button data-action="tint-mode" data-on="1" aria-pressed="${!!b.tintOn}">Match to one color</button>
    </div>
    ${b.tintOn ? `<p class="hint">Each class gets a darker shade of the color, from your first class to your last.</p>
    <div class="seg bd-modes" role="group" aria-label="Shades of">
      <button data-action="tint-from" data-from="backdrop" aria-pressed="${b.tintFrom === 'backdrop'}" ${backdropMain() ? '' : 'disabled title="Pick a Color or Gradient backdrop first"'}>Backdrop color</button>
      <button data-action="tint-from" data-from="pick" aria-pressed="${b.tintFrom !== 'backdrop' || !backdropMain()}">Pick a color</button>
    </div>
    ${b.tintFrom === 'backdrop' && backdropMain() ? '' : `<div class="row">${pick('tint-color', 'Shades of', b.tint)}</div>`}
    <label class="bd-fade">How close to that color
      <input type="range" id="tint-strength" min="30" max="100" step="1" value="${Math.round((b.tintStrength || 1) * 100)}">
    </label>
    <div class="tint-preview">${classes().slice(0, 8).map((c) => `<span class="chip"><span class="dot" style="background:${classColor(c)}"></span>${esc(c.name)}</span>`).join('')}</div>
    <p class="hint">Turn the slider down to keep a hint of each class's own color. Your classes keep their own colors underneath, so you can switch back anytime.</p>` : ''}

    <h4 class="sub">Text color</h4>
    <div class="row">
      ${pick('text-color', text ? 'Your color' : 'Default', inkNow)}
      ${text ? `<button class="link-btn" data-action="text-reset">Back to default</button>` : ''}
    </div>
    <p class="hint">${forcedDark() && !darkMq?.matches ? 'This drawing always uses the dark look, so this is your dark mode text color.'
      : forcedLight() && darkMq?.matches ? `${lookById(backdrop.look).modes === 'light' ? `The ${esc(lookById(backdrop.look).name)} preset` : 'This drawing'} always uses the light look, so this is your light mode text color.`
      : lookById(backdrop.look).modes === 'dark' && !forcedLight() ? `The ${esc(lookById(backdrop.look).name)} preset is always dark, so this is your dark mode text color.`
      : `For ${isDark() ? 'dark' : 'light'} mode. ${isDark() ? 'Light' : 'Dark'} mode keeps its own text color.`}</p>
    <p class="bad" id="text-warn" ${!text || contrast() >= 3 ? 'hidden' : ''}>This text color is hard to read on your backdrop. Try a darker or lighter one.</p>
    <p class="hint">Saved on this device only.</p>`;
}

// Shrink photos before saving, so they fit in the browser's storage and load fast.
async function photoToDataUrl(file) {
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise((ok, bad) => { const i = new Image(); i.onload = () => ok(i); i.onerror = bad; i.src = url; });
    const scale = Math.min(1, 1440 / Math.max(img.naturalWidth, img.naturalHeight));
    const c = document.createElement('canvas');
    c.width = Math.round(img.naturalWidth * scale);
    c.height = Math.round(img.naturalHeight * scale);
    c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
    // the photo's average color fills any space around it, so it blends in
    // (averaged over a 24×24 grid; shrinking straight to 1 pixel just picks the middle)
    const N = 24, small = document.createElement('canvas'); small.width = small.height = N;
    small.getContext('2d').drawImage(c, 0, 0, N, N);
    const px = small.getContext('2d').getImageData(0, 0, N, N).data;
    const sum = [0, 0, 0];
    for (let i = 0; i < px.length; i += 4) { sum[0] += px[i]; sum[1] += px[i + 1]; sum[2] += px[i + 2]; }
    return { data: c.toDataURL('image/jpeg', 0.8), w: c.width, h: c.height, avg: hexOf(...sum.map((v) => v / (N * N))) };
  } finally { URL.revokeObjectURL(url); }
}

// ---------- photo editor: drag to move, slider to zoom ----------
// The preview has your screen's shape; the page behind updates live, and Cancel puts it back.
async function openPhotoEditor() {
  const photo = photoUrl();
  if (!photo) return;
  let f = { ...(backdrop.photoFit || {}) };
  if (!f.w || !f.h) { // a photo from before the editor: measure it and start where it was (filling the screen)
    const img = await new Promise((ok) => { const i = new Image(); i.onload = () => ok(i); i.onerror = () => ok(null); i.src = photo; });
    if (!img) return toast("Couldn't open that photo. Try choosing it again.");
    const W = innerWidth, H = innerHeight;
    f = { w: img.naturalWidth, h: img.naturalHeight, avg: '#000000', x: 50, y: 50,
      s: Math.max(W / img.naturalWidth, H / img.naturalHeight) / Math.min(W / img.naturalWidth, H / img.naturalHeight) };
  }
  const before = backdrop.photoFit;
  const coverS = () => Math.max(innerWidth / f.w, innerHeight / f.h) / Math.min(innerWidth / f.w, innerHeight / f.h);
  const dlg = document.createElement('dialog');
  dlg.className = 'photo-editor';
  dlg.innerHTML = `<h2>Place your photo</h2>
    <p class="hint">Drag the photo to move it. Use the slider to zoom.</p>
    <div class="pe-frame" aria-label="Photo preview, drag to move"></div>
    <label class="bd-fade">Zoom <input type="range" class="pe-zoom" min="100" max="400" step="1"></label>
    <div class="row pe-presets">
      <button type="button" class="btn" data-pe="fit">Fit whole photo</button>
      <button type="button" class="btn" data-pe="fill">Fill screen</button>
    </div>
    <div class="dialog-actions"><span class="spacer"></span>
      <button type="button" class="btn" data-pe="cancel">Cancel</button>
      <button type="button" class="primary" data-pe="save">Save</button>
    </div>`;
  document.body.append(dlg);
  const frame = dlg.querySelector('.pe-frame'), zoom = dlg.querySelector('.pe-zoom');
  // preview box: same shape as this screen, as big as fits in the dialog
  const ratio = innerHeight / innerWidth;
  const PW = Math.min(360, innerWidth - 80, 300 / ratio), PH = PW * ratio;
  frame.style.width = `${PW}px`; frame.style.height = `${PH}px`;
  const draw = () => {
    f.s = Math.min(4, Math.max(1, f.s)); f.x = Math.min(100, Math.max(0, f.x)); f.y = Math.min(100, Math.max(0, f.y));
    frame.style.background = photoCss(photo, f, PW, PH);
    zoom.value = Math.round(f.s * 100);
    backdrop = { ...backdrop, mode: 'photo', photoFit: { ...f } };
    applyBackdrop();
  };
  // drag: move by how far the pointer went, relative to the free space around the photo
  let last = null;
  frame.addEventListener('pointerdown', (e) => { last = [e.clientX, e.clientY]; frame.setPointerCapture(e.pointerId); });
  frame.addEventListener('pointermove', (e) => {
    if (!last) return;
    const k = Math.min(PW / f.w, PH / f.h) * f.s;
    const fx = PW - f.w * k, fy = PH - f.h * k;
    if (Math.abs(fx) > 0.5) f.x += ((e.clientX - last[0]) / fx) * 100;
    if (Math.abs(fy) > 0.5) f.y += ((e.clientY - last[1]) / fy) * 100;
    last = [e.clientX, e.clientY];
    draw();
  });
  const stop = () => { last = null; };
  frame.addEventListener('pointerup', stop); frame.addEventListener('pointercancel', stop);
  zoom.addEventListener('input', () => { f.s = +zoom.value / 100; draw(); });
  const close = (keep) => {
    if (keep) saveBackdrop({ mode: 'photo', photoFit: { ...f } });
    else { backdrop = { ...backdrop, photoFit: before }; applyBackdrop(); }
    dlg.close(); dlg.remove(); render();
  };
  dlg.addEventListener('click', (e) => {
    const a = e.target.closest('[data-pe]')?.dataset.pe;
    if (a === 'fit') { f.s = 1; f.x = 50; f.y = 50; draw(); }
    if (a === 'fill') { f.s = coverS(); f.x = 50; f.y = 50; draw(); }
    if (a === 'cancel') close(false);
    if (a === 'save') close(true);
  });
  dlg.addEventListener('cancel', (e) => { e.preventDefault(); close(false); });
  dlg.showModal();
  draw();
}

const sgySteps = (cls = 'hint') => `<ol class="${cls}">
        <li>Press <b>Copy bookmark code</b>.</li>
        <li>Bookmark any page (on iPhone or iPad: Share, then Add Bookmark), name it <b>Sync Homework</b>, and save.</li>
        <li>Edit that bookmark and replace its address with the copied code.</li>
        <li>Go to your Schoology tab so it's the page in front, then tap the <b>Sync Homework</b> bookmark there. It takes a few seconds and brings you back here.</li>
      </ol>`;

// First-time Schoology setup, at the top of the dashboard until the first sync (or "later").
function sgySetupCard() {
  if (feed?.kind !== 'schoology' || feed.synced || !me || safeGet(`hw-sgy-setup-later:${me.id}`)) return '';
  return `<section class="sgy-setup" aria-label="Finish setting up Schoology">
    <h3>One more step: sort your homework into classes</h3>
    <p>Schoology's calendar doesn't say which class each assignment is for. A bookmark fixes that: tap it while you're on Schoology and your homework gets sorted into your real classes. It never sees your password.</p>
    ${sgySteps('')}
    <div class="row">
      <button class="primary" data-action="sgy-bookmark-copy">Copy bookmark code</button>
      <button class="link-btn" data-action="sgy-setup-later">I'll do it later</button>
    </div>
    <p class="hint">Until then, new homework waits in a “To sort” list where you can pick each class. The steps are also in Settings, under Schoology.</p>
  </section>`;
}

// The sync bookmark: public/sgy-sync.js, pointed at this site, as a javascript: address.
let sgyBookmarkCache = null;
async function sgyBookmark() {
  if (!sgyBookmarkCache) {
    const code = (await (await fetch('/sgy-sync.js', { cache: 'no-store' })).text()).replace('__SITE__', location.origin);
    sgyBookmarkCache = `javascript:${encodeURIComponent(code)}`;
  }
  return sgyBookmarkCache;
}

function feedCard() {
  const form = (label, placeholder) => `<form class="row" data-form="feed">
      <input name="feed" placeholder="${placeholder}" aria-label="Calendar link" autocomplete="off" spellcheck="false" required class="field">
      <button class="btn">${label}</button>
    </form>`;
  if (!feed) return `
    <p>If your school uses Canvas or Schoology, connect it and your assignments show up here on their own, sorted into classes.</p>
    <details><summary class="hint">Where's my Canvas link?</summary><ol class="hint">${FEED_HOWTO.canvas.steps}</ol></details>
    <details><summary class="hint">Where's my Schoology link?</summary><ol class="hint">${FEED_HOWTO.schoology.steps}</ol></details>
    ${form('Connect', 'Paste your Canvas or Schoology calendar link')}
    <p class="hint">The link only shows your calendar. It can't see your grades or messages, or turn anything in. It also can't tell what you've turned in, so check things off yourself.</p>`;
  const name = feed.label;
  return `
    <p>Connected${feed.name ? ` as <b>${esc(feed.name)}</b>` : ''} on ${esc(feed.host)}. ${meta.lastSync ? `Last checked ${ago(meta.lastSync)}${meta.lastCount != null ? `, ${meta.lastCount} upcoming assignment${meta.lastCount === 1 ? '' : 's'}` : ''}.` : 'Not checked yet.'}
       It checks again every 2 hours on its own.</p>
    ${meta.lastError ? `<p class="bad">${esc(meta.lastError)}</p>` : ''}
    <div class="row">
      <button class="btn" data-action="sync-now">Check ${name} now</button>
      <button class="link-btn" data-action="feed-off">Disconnect</button>
    </div>
    <p class="hint">${name} doesn't share what you've turned in, so check things off yourself.${feed.kind === 'schoology' ? ' Anything past its due date stays here as overdue until you do, even if Schoology forgets to list it as missing.' : ''}</p>
    ${feed.kind === 'schoology' ? `<h4 class="sub">Sort into classes automatically</h4>
      <p class="hint">${feed.synced ? `Last synced ${ago(feed.synced.at)}: ${feed.synced.classes} classes, ${feed.synced.ids} assignments. Tap the bookmark again whenever new homework lands in “To sort”.` : 'A bookmark you tap while on Schoology. It reads which assignments are in which of your classes and sends just that here, so homework gets sorted with your real class names. It never sees your password.'}</p>
      ${sgySteps()}
      <div class="row">
        <button class="btn" data-action="sgy-bookmark-copy">Copy bookmark code</button>
        <a class="btn sgy-bookmark" href="#" data-action="sgy-bookmark-drag" title="On a computer, drag this to your bookmarks bar">Sync Homework</a>
      </div>
      <p class="hint">On a computer you can also drag the <b>Sync Homework</b> button to your bookmarks bar.</p>
` : ''}

    <details ${meta.lastError ? 'open' : ''}>
      <summary class="hint">Use a different ${name} link</summary>
      <ol class="hint">${FEED_HOWTO[feed.kind].steps}</ol>
      ${form('Save link', FEED_HOWTO[feed.kind].placeholder)}
    </details>`;
}

// ---------- dashboard ----------
// The slider: two weeks of days. Tap a day to see just what's due then; tap it again (or All) for everything.
let dashDay = null;   // 'YYYY-MM-DD' picked in the slider, or null for All
let slideStart = null; // first day shown in the slider
function mondayOf(ds) { const d = parseDate(ds); const back = (d.getDay() + 6) % 7; return addDaysStr(ds, -back); }
function daySlider(todo) {
  const today = dateStr(new Date());
  slideStart ||= mondayOf(today);
  const byDay = {};
  for (const t of todo) if (t.due) (byDay[t.due] ||= []).push(t);
  const days = Array.from({ length: 14 }, (_, i) => addDaysStr(slideStart, i));
  return `<div class="slider" role="group" aria-label="Pick a day">
    <button class="slide-all ${dashDay ? '' : 'on'}" data-action="dash-day" data-date="">All</button>
    <button class="slide-move" data-action="slide" data-step="-7" aria-label="Earlier week">‹</button>
    <div class="slide-days">${days.map((ds) => {
      const list = byDay[ds] || [];
      const info = dayInfo(ds);
      const off = info ? info.off : isWeekend(ds);
      const big = list.some((t) => TAGS[t.tag]?.big);
      const late = ds < today && list.length;
      const d = parseDate(ds);
      const label = `${d.toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric' })}, ${list.length ? `${list.length} due` : 'nothing due'}${big ? ', has a test or quiz' : ''}`;
      return `<button class="sday ${ds === today ? 'today' : ''} ${ds === dashDay ? 'pick' : ''} ${off ? 'off' : ''} ${late ? 'late' : ''}" data-action="dash-day" data-date="${ds}" aria-pressed="${ds === dashDay}" aria-label="${esc(label)}">
        <span class="sw">${WEEKDAY_NAMES[d.getDay()].slice(0, 3)}</span><b>${d.getDate()}</b>
        <i class="sbar ${big ? 'big' : ''}" style="width:${Math.min(list.length, 4) * 10}px"></i></button>`;
    }).join('')}</div>
    <button class="slide-move" data-action="slide" data-step="7" aria-label="Later week">›</button>
    ${slideStart !== mondayOf(today) ? `<button class="slide-today" data-action="slide" data-step="0">Today</button>` : ''}
  </div>`;
}

function dashSummary(allTodo, b) {
  const todayInfo = dayInfo(dateStr(new Date()));
  const letter = isOwn() ? dayName(todayInfo, true) : (school?.today === dateStr(new Date()) && school.letter ? `${school.letter} day` : '');
  const bigOne = [...allTodo].filter((t) => TAGS[t.tag]?.big && t.due && daysUntil(t.due) >= 0 && daysUntil(t.due) < 7).sort(byDue)[0];
  const parts = [`<b>${allTodo.length} open</b>`];
  if (b.late.length) parts.push(`<span class="bad">${b.late.length} overdue</span>`);
  if (bigOne) parts.push(`${esc(classById(bigOne.classId)?.name || '')} ${TAGS[bigOne.tag].label.toLowerCase()} ${dueInfo(bigOne.due).label.toLowerCase()}`);
  if (letter) parts.push(esc(letter));
  else if (todayInfo?.off) parts.push('No school today');
  return parts.join(' · ');
}

function renderDashboard() {
  const main = $('#main');
  const now = new Date();
  const head = (summary) => `<header class="dash-head">
      <p class="dash-date">${now.toLocaleDateString(undefined, { month: 'long', day: 'numeric' })}</p>
      <h1>${WEEKDAY_NAMES[now.getDay()]}</h1>
      ${summary ? `<p class="dash-sum">${summary}</p>` : ''}
    </header>`;
  if (!classes().length) {
    main.innerHTML = `
      ${head('')}
      ${sgySetupCard()}
      <div class="empty">
        <p>${ONLINE && isOwn() && feed ? `Nothing from ${feed.label} yet. Your classes show up here as soon as teachers post assignments, or you can add them yourself.` : ONLINE && isOwn() ? 'Add your classes to get started, or connect Canvas or Schoology in Settings if your school uses one. Then add homework as you get it.' : ONLINE ? 'Nothing from Moodle yet. Your classes show up here as soon as teachers post assignments, or you can add them yourself.' : 'Start by adding your classes.'}</p>
        <button class="btn" data-action="new-class">Add a class</button>
      </div>`;
    return;
  }

  const allTodo = pending();
  const todo = applyFilter(allTodo).sort(byDue);
  const buckets = { late: [], today: [], tomorrow: [], week: [], later: [], none: [] };
  for (const t of todo) {
    if (!t.due) { buckets.none.push(t); continue; }
    const n = daysUntil(t.due);
    if (n < 0) buckets.late.push(t);
    else if (n === 0) buckets.today.push(t);
    else if (n === 1) buckets.tomorrow.push(t);
    else if (n < 7) buckets.week.push(t);
    else buckets.later.push(t);
  }

  let body;
  if (dashDay) {
    // one day, picked in the slider
    const info = dayInfo(dashDay);
    const name = parseDate(dashDay).toLocaleDateString(undefined, { weekday: 'long', month: 'short', day: 'numeric' });
    const list = applyFilter(tasks().filter((t) => t.due === dashDay && classById(t.classId))).sort((a, b) => a.done - b.done || byDue(a, b));
    body = `<section class="day-view">
        <div class="day-view-head"><h2>${esc(name)}${dayName(info) ? ` · ${esc(dayName(info, true))}` : info?.off ? ' · No school' : ''}</h2>
          <button class="link-btn" data-action="dash-day" data-date="">Back to all</button></div>
        ${info?.note ? `<p class="hint">${esc(info.note)}</p>` : ''}
        ${list.length ? `<ul class="task-list">${list.map((t) => taskRow(t, true)).join('')}</ul>` : ''}
        <p class="empty-line">${list.length ? `That's everything due ${esc(WEEKDAY_NAMES[parseDate(dashDay).getDay()])}.` : 'Nothing due this day.'} Tap another day, or All to see everything.</p>
      </section>`;
  } else {
    const left = group('Overdue', buckets.late, true, 'overdue') + group('Today', buckets.today, true) + group('Tomorrow', buckets.tomorrow, true);
    const right = group('This week', buckets.week, true) + group('Later', buckets.later, true) + group('No due date', buckets.none, true);
    body = todo.length
      ? `<div class="dash-cols"><div>${left || right}</div><div>${left ? right : ''}</div></div>`
      : `<div class="empty"><p>Nothing due. Add homework below when you get some.</p></div>`;
  }

  main.innerHTML = `
    ${head(dashSummary(allTodo, buckets))}
    ${daySlider(allTodo)}
    ${sgySetupCard()}
    ${dayPicker()}
    ${sortBox()}
    ${filterBar(allTodo)}
    ${body}
    ${dashDay ? '' : completedSection(tasks().filter((t) => t.done && classById(t.classId)), true)}
    ${quickAddForm(null)}`;
}

// ---------- classes page ----------
function renderClasses() {
  const list = classes();
  const open = (c) => tasks().filter((t) => t.classId === c.id && !t.done);
  $('#main').innerHTML = `
    <div class="page-header"><h2>Classes</h2><div class="actions"><button class="btn" data-action="new-class">Add class</button></div></div>
    ${list.length ? `<ul class="class-rows">${list.map((c) => {
      const o = open(c).sort(byDue);
      const late = o.filter((t) => t.due && daysUntil(t.due) < 0).length;
      const next = o.find((t) => t.due && daysUntil(t.due) >= 0) || o[0];
      return `<li><a href="#/class/${c.id}">
        <span class="dot" style="background:${classColor(c)}"></span>
        <span class="cr-name">${esc(c.name)}${c.day ? `<small>${esc(c.day)} days</small>` : ''}</span>
        <span class="cr-next">${next ? `${esc(next.title)} · ${dueInfo(next.due).label.toLowerCase()}` : 'All caught up'}</span>
        <span class="cr-count">${late ? `<span class="bad">${late} late</span> · ` : ''}${o.length}</span></a></li>`;
    }).join('')}</ul>` : `<div class="empty"><p>No classes yet. Add one, or connect Moodle, Canvas or Schoology.</p></div>`}`;
}

// ---------- calendar page ----------
function renderCalendarPage() {
  $('#main').innerHTML = `<div class="page-header"><h2>Calendar</h2></div><div id="cal" class="cal-page"></div>`;
  renderCalendar(null, $('#cal'));
}

// ---------- Schoology "To sort" box ----------
// Schoology's calendar doesn't say which class things are for. Homework it couldn't place lands in
// the catch-all "Schoology" class; this box lets you put each one in a class with one pick.
const inboxClass = () => classes().find((c) => c.schoologyId === 'none');
function sortBox() {
  const inbox = inboxClass();
  if (!inbox) return '';
  const items = tasks().filter((t) => t.classId === inbox.id && !t.done)
    .sort((a, b) => (a.due || '9999').localeCompare(b.due || '9999'));
  if (!items.length) return '';
  const others = classes().filter((c) => c.id !== inbox.id);
  const opts = `<option value="">Move to…</option>${others.map((c) => `<option value="${c.id}">${esc(c.name)}</option>`).join('')}<option value="__new">New class…</option>`;
  const shown = items.slice(0, 15);
  return `<section class="sort-box" aria-label="Homework to sort into classes">
    <h3>To sort <span class="count">${items.length}</span></h3>
    <p class="hint">Schoology doesn't say which class these are for. Pick a class and they stay there.${feed?.kind === 'schoology' && !feed.synced ? ' The <a href="#/settings">sync bookmark in Settings</a> can sort them for you.' : ''}</p>
    ${feed?.kind === 'schoology' && feed.synced && items.length >= 3 ? `<p class="sort-nudge">${items.length} waiting to be sorted (last synced ${ago(feed.synced.at)}). Go to your Schoology tab and tap <b>Sync Homework</b> to sort them all at once.</p>` : ''}
    <ul>${shown.map((t) => `<li>
      <span class="sort-title">${esc(t.title)}<small class="${dueInfo(t.due).cls}">${dueInfo(t.due).label}</small></span>
      <select class="field" data-sort-task="${t.id}" aria-label="Class for ${esc(t.title)}">${opts}</select>
    </li>`).join('')}</ul>
    ${items.length > shown.length ? `<p class="hint">${items.length - shown.length} more after you sort these.</p>` : ''}
  </section>`;
}

function firstName() {
  const n = me?.name || '';
  return (n.match(/\(([^)]+)\)/)?.[1] || n.split(' ')[0] || '').trim();
}

// Classes from Moodle lesson plans need to know if you're in the A-day or B-day section.
function dayPicker() {
  if (isOwn()) {
    if (!schedule) return `
      <section class="day-setup">
        <h3>Set up your school schedule</h3>
        <p class="hint">Tell us your school or how your days work, so the calendar shows which classes meet each day.</p>
        <div class="row"><a class="btn" href="#/setup">Set up schedule</a></div>
      </section>`;
    const opts = classDayOptions();
    const need = opts.length ? classes().filter((c) => !c.day && !c.everyDay) : [];
    if (!need.length) return '';
    return `
    <section class="day-setup">
      <h3>Which days does each class meet?</h3>
      <p class="hint">So the calendar and due dates know when you have each class. You can change it later under Edit class.</p>
      <ul>
        ${need.map((c) => `
          <li>
            <span class="chip"><span class="dot" style="background:${classColor(c)}"></span>${esc(c.name)}</span>
            <span class="seg" role="group" aria-label="${esc(c.name)} day">
              ${opts.map((o) => `<button data-action="set-day" data-class="${c.id}" data-day="${esc(o)}">${esc(o)}</button>`).join('')}
              <button data-action="set-day" data-class="${c.id}" data-day="">Every day</button>
            </span>
          </li>`).join('')}
      </ul>
    </section>`;
  }
  const need = classes().filter((c) => c.moodleId && !c.day && !c.singleDay && tasks().some((t) => t.classId === c.id && t.source === 'lesson'));
  if (!need.length) return '';
  return `
    <section class="day-setup">
      <h3>Which day do you have each class?</h3>
      <p class="hint">Lesson plans list two dates, one for A days and one for B days. Pick yours so homework shows the right due date. You can change it later under Edit class.</p>
      <ul>
        ${need.map((c) => `
          <li>
            <span class="chip"><span class="dot" style="background:${classColor(c)}"></span>${esc(c.name)}</span>
            <span class="seg" role="group" aria-label="${esc(c.name)} day">
              <button data-action="set-day" data-class="${c.id}" data-day="A">A day</button>
              <button data-action="set-day" data-class="${c.id}" data-day="B">B day</button>
            </span>
          </li>`).join('')}
      </ul>
    </section>`;
}

// Switch a class between A and B days and move its lesson-plan due dates to match.
function setClassDay(c, day) {
  c.day = day;
  touch(c);
  for (const t of tasks()) {
    if (t.classId === c.id && t.lpDates && t.dueAuto !== false) {
      t.due = t.lpDates[day === 'B' ? 1 : 0];
      touch(t);
    }
  }
}

function renderClass(c) {
  const mine = tasks().filter((t) => t.classId === c.id);
  const allTodo = mine.filter((t) => !t.done);
  const todo = applyFilter(allTodo).sort(byDue);
  const late = todo.filter((t) => t.due && daysUntil(t.due) < 0).length;

  $('#main').innerHTML = `
    <div class="page-header">
      <span class="dot" style="background:${classColor(c)};width:14px;height:14px"></span>
      <h2>${esc(c.name)}</h2>
      <div class="actions"><button class="btn" data-action="edit-class" data-class="${c.id}">Edit class</button></div>
    </div>
    <p class="subtitle">${todo.length ? `${todo.length} to do` : "You're all caught up"}${late ? `, <span class="bad">${late} overdue</span>` : ''}.${c.moodleId ? ' Synced from Moodle.' : ''}</p>
    ${quickAddForm(c.id)}
    ${filterBar(allTodo)}
    ${todo.length ? group('To do', todo, false) : `<div class="empty"><p>No homework for ${esc(c.name)} right now.</p></div>`}
    ${completedSection(mine.filter((t) => t.done), false)}`;
}

function scheduleCard() {
  const s = schedule;
  if (!s) return `<p>Not set up yet.</p><div class="row"><a class="btn" href="#/setup">Set up schedule</a></div>`;
  let what;
  if (s.type === 'school') what = `${esc(schoolCal?.name || s.school)}'s ${esc(schoolCal?.year || '')} calendar, with its holidays built in.`
    + (s.pattern?.type === 'weekday' ? ` Your week: ${[1, 2, 3, 4, 5].map((d) => `${WEEKDAY_NAMES[d].slice(0, 3)} ${esc(s.pattern.days[d] || 'all')}`).join(', ')}.` : '')
    + (s.pattern?.type === 'daily' ? ' Every class meets every day.' : '');
  else if (s.type === 'daily') what = 'Every class meets every day.';
  else if (s.type === 'weekday') what = [1, 2, 3, 4, 5].map((d) => `${WEEKDAY_NAMES[d].slice(0, 3)}: ${esc(s.days[d] || 'all')}`).join(', ') + '.';
  else what = `${esc(s.labels[0])} and ${esc(s.labels[1])} days alternate.`;
  const info = dayInfo(dateStr(new Date()));
  const rot = activePattern()?.type === 'rotation' ? activePattern() : null;
  const fix = rot && info && !info.off && rot.labels.includes(info.label) ? `
    <p class="hint">Out of sync? Today shows as ${esc(info.label)}.
      <button class="link-btn" data-action="fix-rotation">Today is actually ${esc(rot.labels.find((l) => l !== info.label))}</button></p>` : '';
  const stale = s.type === 'school' && schoolCal && dateStr(new Date()) > schoolCal.last ? `<p class="bad">This calendar is for ${esc(schoolCal.year)}. Holidays for this year aren't added yet, so only the weekly pattern is used.</p>` : '';
  return `<p>${what}</p>${stale}${fix}
    ${s.off?.length ? `<p class="hint">${s.off.length} day${s.off.length === 1 ? '' : 's'} marked as no school. Change them by clicking the day in the calendar.</p>` : ''}
    <div class="row"><a class="btn" href="#/setup">Change schedule</a></div>`;
}

// Which alerts you get, and when (saved on your account, so they apply to every device).
const ALERT_START = { today: '07:00', tomorrow: '18:00' }; // where the time starts when you turn one on
function alertPrefsCard() {
  const a = me.alerts || { newWork: true, today: null, tomorrow: '18:00' };
  const row = (key, title, sub) => `
      <div class="alert-row">
        <label class="alert-name" for="alert-${key}-on"><b>${title}</b><small>${sub}</small></label>
        <input type="time" class="field alert-time" data-alert="${key}" value="${a[key] || ALERT_START[key]}" ${a[key] ? '' : 'hidden'} aria-label="${title} time">
        <input type="checkbox" class="switch-box" id="alert-${key}-on" data-alert-on="${key}" ${a[key] ? 'checked' : ''}>
      </div>`;
  return `<div class="alert-prefs">
      ${linked() ? `<div class="alert-row">
        <label class="alert-name" for="alert-new"><b>New homework</b><small>When something new shows up on ${srcName()}</small></label>
        <input type="checkbox" class="switch-box" id="alert-new" data-alert-on="newWork" ${a.newWork ? 'checked' : ''}></div>` : ''}
      ${row('today', 'Due today', "A list of what's due that day")}
      ${row('tomorrow', 'Due tomorrow', "A list of what's due the next day")}
    </div>
    <p class="hint">These go to every device you've turned notifications on for. Each one comes on the site's first check after that time, so it can be up to an hour late.</p>`;
}

function renderSettings() {
  const iOS = /iPhone|iPad|iPod/.test(navigator.userAgent);
  const installed = matchMedia('(display-mode: standalone)').matches || navigator.standalone;
  const pushSupported = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;

  let notif;
  if (!ONLINE) notif = `<p>Notifications only work on the website version.</p>`;
  else if (iOS && !installed) notif = `
    <p>On iPhone, notifications only work after you add this site to your home screen:</p>
    <ol><li>Tap the <b>Share</b> button in Safari</li><li>Tap <b>Add to Home Screen</b></li><li>Open Homework from your home screen and come back to this page</li></ol>`;
  else if (!pushSupported) notif = `<p>This browser doesn't support notifications.</p>`;
  else if (!vapidKey) notif = `<p>Notifications aren't set up on the server yet.</p>`;
  else notif = `
    <p id="push-state">Checking…</p>
    <div class="row">
      <button class="primary" data-action="push-on" id="push-on" hidden>Turn on notifications</button>
      <button class="btn" data-action="push-test" id="push-test" hidden>Send a test</button>
      <button class="link-btn" data-action="push-off" id="push-off" hidden>Turn off on this device</button>
    </div>
    ${me ? alertPrefsCard() : ''}`;

  const moodleCard = !ONLINE ? `<p>Moodle sync only works on the website version.</p>` : `
    <p>Connected as <b>${esc(moodle.name || 'you')}</b>. ${meta.lastSync ? `Last checked ${ago(meta.lastSync)}${meta.lastCount != null ? `, ${meta.lastCount} upcoming item${meta.lastCount === 1 ? '' : 's'}` : ''}.` : 'Not checked yet.'}
       It checks again every 2 hours on its own, and whenever you open the site after a longer gap.</p>
    ${meta.lastError ? `<p class="bad">${esc(meta.lastError)}</p>` : ''}
    <div class="row"><button class="btn" data-action="sync-now">Check Moodle now</button></div>
    <p class="hint">Things you submit on Moodle get checked off automatically.</p>
    <details ${meta.lastError ? 'open' : ''}>
      <summary class="hint">Replace your Moodle key</summary>
      <p class="hint">On Moodle's <a href="https://learn.vcs.net/user/managetoken.php" target="_blank" rel="noopener">Security keys page</a>, click Reset in the Moodle mobile web service row and copy the key it shows. Your other devices will be logged out and need a new code.</p>
      <form class="row" data-form="moodle">
        <input name="token" placeholder="Paste your new Moodle key" aria-label="New Moodle key" autocomplete="off" spellcheck="false" required class="field">
        <button class="btn">Save key</button>
      </form>
    </details>`;

  $('#main').innerHTML = `
    <div class="page-header"><h2>Settings</h2></div>
    <section class="card"><h3>Notifications</h3>${notif}</section>
    ${isOwn() ? `<section class="card"><h3>School schedule</h3>${scheduleCard()}</section>
    ${ONLINE ? `<section class="card"><h3>${feed ? feed.label : 'Canvas or Schoology'}</h3>${feedCard()}</section>` : ''}` : `<section class="card"><h3>Moodle</h3>${moodleCard}</section>`}
    <section class="card"><h3>Colors</h3>${backdropCard()}</section>
    <section class="card"><h3>Animations</h3>${animationsCard()}</section>
    <section class="card"><h3>Backup</h3>
      <div class="row">
        <button class="btn" data-action="export">Export backup</button>
        <button class="btn" data-action="import">Import backup</button>
      </div>
      <p class="hint">Import adds everything from a backup file to what's already here.</p>
    </section>
    ${ONLINE ? `<section class="card"><h3>Share with a friend</h3>
      <p>Send a friend the link. VCS students log in with their Moodle key, students at Canvas or Schoology schools with their calendar link, and anyone else can log their own homework. Everyone only sees their own list.</p>
      <div class="row"><button class="btn" data-action="share">Share the link</button></div>
    </section>` : ''}
    ${ONLINE && me ? `<section class="card"><h3>Nova</h3>
      <p>Nova is an iPad and Mac app that turns your handouts and slides into study guides, flashcards, quizzes and practice tests. Connecting it makes an API key named Nova: it can read your homework and its files, but it can't change anything.</p>
      <div class="row"><button class="primary" data-action="app-key">Connect Nova</button></div>
      <div id="app-key"></div>
    </section>
    <section class="card"><h3>API Key</h3>
      <p>Let other apps you use read your homework. A key can read your homework and its files, but it can't change anything. Treat it like a password.</p>
      <form class="row" data-form="api-key">
        <input name="name" class="field" maxlength="30" placeholder="Key name (optional)" aria-label="Key name" autocomplete="off">
        <button class="primary">Create API key</button>
      </form>
      <div id="api-key-new"></div>
      <div id="app-keys"></div>
    </section>` : ''}
    <section class="card"><h3>About</h3>
      <p>Made by a student. The code is open on GitHub, and you can report a problem or ask for a feature there.</p>
      <div class="row">
        <a class="btn" href="${GITHUB}/issues/new" target="_blank" rel="noopener">Report a problem</a>
        <a class="btn" href="${GITHUB}" target="_blank" rel="noopener">See the code</a>
      </div>
    </section>
    ${ONLINE && me ? `<section class="card"><h3>Account</h3>
      <div class="row account-name">
        <p>Logged in as <b>${esc(me.name)}</b></p>
        <button class="btn" data-action="rename-open">${PENCIL} Change name</button>
      </div>
      <form class="row" data-form="rename" hidden>
        <input name="name" class="field" maxlength="40" value="${esc(me.name)}" autocomplete="given-name" aria-label="Your name" required>
        <button class="btn">Save</button>
        <button type="button" class="link-btn" data-action="rename-cancel">Cancel</button>
      </form>
      ${me.kind === 'moodle' ? `<p class="hint">This only changes your name here. ${me.nameSet && me.moodleName ? `Moodle calls you ${esc(me.moodleName)}. <button class="link-btn" data-action="rename-moodle">Use that instead</button>` : 'Moodle keeps your real name.'}</p>` : ''}
      <div class="row"><button class="primary" data-action="link-device">Log in on another device</button></div>
      <div id="link-code"></div>
      ${isOwn() && passkeysSupported() ? `<p class="hint">You have ${me.passkeys || 0} passkey${me.passkeys === 1 ? '' : 's'}. After logging in on a new device with a code, add a passkey there so you can log in on it directly.</p>
      <div class="row"><button class="btn" data-action="add-passkey">Add a passkey on this device</button></div>` : ''}
      <div class="row">
        <button class="btn" data-action="logout">Log out</button>
        <button class="danger" data-action="delete-account">Delete my account</button>
      </div>
    </section>` : ''}`;

  if (ONLINE && pushSupported && vapidKey && !(iOS && !installed)) refreshPushState();
  if (ONLINE && me) loadAppKeys();
  const drag = document.querySelector('.sgy-bookmark');
  if (drag) sgyBookmark().then((href) => { drag.href = href; drag.removeAttribute('data-action'); }).catch(() => {});
}

// ---------- API keys (Nova and other apps) ----------
let newAppKey = null; // shown once, right after it's made
function appKeysList(keys) {
  const el = $('#app-keys');
  if (!el) return;
  el.innerHTML = keys.length ? `<p class="hint">Your keys (up to 5):</p><div class="key-list">${keys.map((k) => `
    <div class="key-row"><span><b>${esc(k.name || 'API key')}</b><small>Made ${esc(new Date(k.createdAt).toLocaleDateString())}</small></span>
      <button class="link-btn" data-action="app-key-off" data-id="${esc(k.id)}" data-name="${esc(k.name || 'API key')}">Turn off</button></div>`).join('')}</div>` : '';
}
const shownKey = (note) => `
  <div class="new-key">
    <code class="new-key-text">${esc(newAppKey)}</code>
    <div class="row"><button class="btn" data-action="copy-app-key">Copy</button></div>
    <p class="hint">${note} This key won't be shown again. If you lose it, turn it off and make a new one.</p>
  </div>`;
async function loadAppKeys() {
  try { appKeysList((await api('GET', '/api/app?action=keys')).keys); } catch { /* card just stays without the list */ }
}

async function refreshPushState() {
  const reg = await navigator.serviceWorker.ready;
  const sub = await reg.pushManager.getSubscription();
  const on = !!sub && Notification.permission === 'granted';
  const el = $('#push-state');
  if (!el) return;
  el.textContent = Notification.permission === 'denied'
    ? 'Notifications are blocked for this site. Allow them in your browser or System Settings, then reload.'
    : on ? 'Notifications are on for this device.' : 'Notifications are off on this device.';
  $('#push-on').hidden = on || Notification.permission === 'denied';
  $('#push-test').hidden = !on;
  $('#push-off').hidden = !on;
}

function b64ToBytes(b64) {
  const s = atob((b64 + '='.repeat((4 - (b64.length % 4)) % 4)).replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(s, (c) => c.charCodeAt(0));
}

// ---------- details view ----------
// Only web links can open. Links come from teachers' pages, so a "javascript:" one must never become a link here.
const webHref = (u) => { try { return /^https?:$/.test(new URL(String(u || ''), location.href).protocol) ? String(u) : ''; } catch { return ''; } };
const fileHref = (u) => (/^https:\/\/learn\.vcs\.net\/(webservice\/)?pluginfile\.php\//.test(u) && ONLINE ? `/api/file?u=${encodeURIComponent(u)}` : webHref(u));
function fileKind(f) {
  const ext = (f.name.match(/\.([a-z0-9]{2,5})$/i)?.[1] || f.url.split('?')[0].match(/\.([a-z0-9]{2,5})$/i)?.[1] || '').toLowerCase();
  if (/docs\.google\.com\/document/.test(f.url)) return 'Doc';
  if (/docs\.google\.com\/presentation/.test(f.url)) return 'Slides';
  if (/docs\.google\.com\/spreadsheets/.test(f.url)) return 'Sheet';
  if (/youtube\.com|youtu\.be|vimeo/.test(f.url)) return 'Video';
  return { pdf: 'PDF', doc: 'Word', docx: 'Word', ppt: 'PPT', pptx: 'PPT', xls: 'Excel', xlsx: 'Excel', jpg: 'Image', jpeg: 'Image', png: 'Image', gif: 'Image', heic: 'Image', mp4: 'Video', mov: 'Video' }[ext] || 'Link';
}
function descHtml(text) {
  const out = [];
  let list = [];
  const flush = () => { if (list.length) { out.push(`<ul>${list.map((l) => `<li>${esc(l)}</li>`).join('')}</ul>`); list = []; } };
  for (const line of text.split('\n')) {
    if (line.startsWith('• ')) list.push(line.slice(2));
    else { flush(); out.push(`<p>${esc(line)}</p>`); }
  }
  flush();
  return out.join('');
}

function fileList(title, list, cls = '') {
  list = list.filter((f) => fileHref(f.url));
  if (!list.length) return '';
  return `
      <section class="detail-files ${cls}">
        <h3>${title} <span class="n">${list.length}</span></h3>
        <ul>${list.map((f) => `
          <li><a href="${esc(fileHref(f.url))}" target="_blank" rel="noopener">
            <span class="kind">${fileKind(f)}</span><span class="fname">${esc(f.name)}</span>
          </a></li>`).join('')}
        </ul>
      </section>`;
}

let detailId = null;
function openDetail(id) {
  const t = state.tasks.find((x) => x.id === id);
  if (!t) return;
  detailId = id;
  const c = classById(t.classId);
  const tag = TAGS[t.tag] || TAGS.homework;
  const files = t.files?.length ? t.files : (t.link ? [{ name: 'Linked file', url: t.link }] : []);
  const dueText = t.due ? parseDate(t.due).toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric' }) : 'No due date';
  const lesson = webHref(t.lessonUrl || (t.source === 'lesson' ? t.url : null));
  const fileUrls = new Set(files.map((f) => f.url));
  const study = (t.study || []).filter((f) => !fileUrls.has(f.url));
  const lessonTitle = t.lessonTitle || t.chapter;

  $('#detail-body').innerHTML = `
    <div class="detail-top">
      <span class="tag tag-${t.tag || 'homework'}">${tag.label}</span>
      ${c ? `<span class="chip"><span class="dot" style="background:${classColor(c)}"></span>${esc(c.name)}</span>` : ''}
      <button class="icon-btn detail-close" data-action="detail-close" aria-label="Close">×</button>
    </div>
    <h2>${esc(t.title)}</h2>
    <p class="detail-due ${!t.done && t.due && daysUntil(t.due) < 0 ? 'bad' : ''}">${t.done ? 'Done' : `Due ${esc(dueText)}`}${t.dueEstimated && !t.done ? ' (estimated)' : ''}</p>

    ${fileList('Files', files)}
    ${(t.tag === 'quiz' || t.tag === 'test') ? (study.length
      ? fileList(t.tag === 'test' ? 'Study materials' : 'Practice and review', study, 'study')
      : `<p class="hint">No practice or study materials matched this ${t.tag} on the course page yet.</p>`) : ''}

    ${t.desc ? `<section class="detail-desc"><h3>Instructions</h3>${descHtml(t.desc)}</section>` : ''}
    ${!files.length && !t.desc && !study.length ? `<p class="hint">Your teacher didn't post a description or files with this one. Check the lesson plan below.</p>` : ''}
    ${t.notes ? `<section class="detail-desc"><h3>Your notes</h3>${descHtml(t.notes)}</section>` : ''}

    ${lesson ? `<a class="detail-lesson" href="${esc(lesson)}" target="_blank" rel="noopener">
      <span>Lesson plan</span><strong>${esc(lessonTitle || 'Open in Moodle')}</strong></a>` : ''}

    <div class="detail-actions">
      <button class="primary" data-action="detail-done">${t.done ? 'Mark not done' : 'Mark done'}</button>
      <button class="btn" data-action="detail-edit">Edit</button>
      ${t.source === 'moodle' && webHref(t.url) ? `<a class="link-btn" href="${esc(webHref(t.url))}" target="_blank" rel="noopener">Open on Moodle</a>` : ''}
      ${(t.source === 'canvas' || t.source === 'schoology') && webHref(t.url) ? `<a class="link-btn" href="${esc(webHref(t.url))}" target="_blank" rel="noopener">Open on ${SOURCE_NAMES[t.source]}</a>` : ''}
    </div>`;
  $('#detail-dialog').showModal();
}
$('#detail-dialog').addEventListener('close', () => {
  detailId = null;
  if (renderPending) { renderPending = false; render(); }
});
// click outside the panel to close
$('#detail-dialog').addEventListener('click', (e) => { if (e.target === e.currentTarget) e.currentTarget.close(); });

// ---------- task dialog ----------
let editingTaskId = null;
function openTaskDialog(id) {
  const t = state.tasks.find((x) => x.id === id);
  if (!t) return;
  editingTaskId = id;
  const f = $('#task-form');
  f.title.value = t.title;
  f.classId.innerHTML = classes().map((c) => `<option value="${c.id}">${esc(c.name)}</option>`).join('');
  f.classId.value = t.classId;
  f.tag.innerHTML = tagOptions(t.tag || 'homework');
  f.due.value = t.due || '';
  f.notes.value = t.notes || '';
  const link = $('#task-link');
  const href = webHref(t.link || t.url);
  link.hidden = !href;
  if (href) { link.href = href; link.textContent = t.link ? 'Open linked file' : SOURCE_NAMES[t.source] && t.source !== 'moodle' ? `Open in ${SOURCE_NAMES[t.source]}` : 'Open in Moodle'; }
  $('#task-dialog').showModal();
}
$('#task-dialog').addEventListener('close', () => {
  const dlg = $('#task-dialog');
  const t = state.tasks.find((x) => x.id === editingTaskId);
  if (dlg.returnValue === 'save' && t) {
    const f = $('#task-form');
    t.title = f.title.value.trim() || t.title;
    t.classId = f.classId.value;
    if (f.tag.value !== (t.tag || 'homework')) t.tagByYou = true; // sync won't retag it
    t.tag = f.tag.value;
    if (f.due.value !== (t.due || '')) t.dueAuto = false; // you picked a date; sync won't move it
    t.due = f.due.value;
    t.notes = f.notes.value.trim();
    touch(t);
    commit();
  }
  dlg.returnValue = '';
  editingTaskId = null;
  if (renderPending) { renderPending = false; render(); }
});

// ---------- class dialog ----------
let editingClassId = null;
function openClassDialog(id) {
  const c = id ? classById(id) : null;
  editingClassId = c ? c.id : null;
  const f = $('#class-form');
  $('#class-dialog-title').textContent = c ? 'Edit class' : 'New class';
  f.querySelector('[data-action="delete-class"]').hidden = !c;
  f.name.value = c ? c.name : '';
  const opts = classDayOptions();
  $('#class-day-row').hidden = !opts.length || (!isOwn() && !c?.moodleId);
  f.day.innerHTML = `<option value="">${isOwn() ? 'Every day' : 'Not set'}</option>`
    + opts.map((o) => `<option value="${esc(o)}">${esc(isOwn() ? o : `${o} days`)}</option>`).join('');
  f.day.value = c?.day || '';
  const used = new Set(classes().map((x) => x.color));
  const color = c ? c.color : COLORS.find((x) => !used.has(x)) || COLORS[classes().length % COLORS.length];
  $('#color-swatches').innerHTML = `<label class="color-pick class-color"><input type="color" name="color" value="${esc(color)}"><span>Pick any color</span></label>`;
  $('#class-dialog').showModal();
}
$('#class-dialog').addEventListener('close', () => {
  const dlg = $('#class-dialog');
  if (dlg.returnValue === 'save') {
    const f = $('#class-form');
    const name = f.name.value.trim();
    const color = /^#[0-9a-f]{6}$/i.test(f.color?.value || '') ? f.color.value.toLowerCase() : COLORS[0];
    if (name) {
      if (editingClassId) {
        const c = classById(editingClassId);
        if (name !== c.name) c.renamed = true; // the sync won't touch names you chose
        touch(Object.assign(c, { name, color }));
        if (f.day.value && f.day.value !== c.day) setClassDay(c, f.day.value);
        else if (isOwn() && !f.day.value && c.day) touch(Object.assign(c, { day: '', everyDay: true }));
        commit();
      } else {
        const id = uid();
        const day = isOwn() ? f.day.value : '';
        state.classes.push(touch({ id, name, color, ...(isOwn() && classDayOptions().length ? { day, everyDay: !day } : {}) }));
        commit();
        location.hash = `#/class/${id}`;
      }
    }
  }
  dlg.returnValue = '';
  editingClassId = null;
  if (renderPending) { renderPending = false; render(); }
});

// ---------- events ----------
document.addEventListener('click', async (e) => {
  const el = e.target.closest('[data-action]');
  if (!el) return;
  const taskId = el.closest('[data-id]')?.dataset.id;

  switch (el.dataset.action) {
    case 'filter': tagFilter = el.dataset.tag || null; render(); break;
    case 'cal-day': calSel = el.dataset.date; render(); break;
    case 'dash-day': dashDay = el.dataset.date && el.dataset.date !== dashDay ? el.dataset.date : null; render(); break;
    case 'slide': {
      const step = +el.dataset.step;
      slideStart = step ? addDaysStr(slideStart || mondayOf(dateStr(new Date())), step) : mondayOf(dateStr(new Date()));
      render(); break;
    }
    case 'cal-today': calSel = calMonth = null; render(); break;
    case 'cal-move': {
      const [y, m] = calMonth.split('-').map(Number);
      const d = new Date(y, m - 1 + Number(el.dataset.step), 1);
      calMonth = dateStr(d).slice(0, 7);
      render();
      break;
    }
    case 'new-class': openClassDialog(null); break;
    case 'edit-class': openClassDialog(el.dataset.class); break;
    case 'edit-task': openTaskDialog(taskId); break;
    case 'open-task': openDetail(taskId); break;
    case 'detail-close': $('#detail-dialog').close(); break;
    case 'detail-edit': { const id = detailId; $('#detail-dialog').close(); openTaskDialog(id); break; }
    case 'detail-done': {
      const t = state.tasks.find((x) => x.id === detailId);
      if (t) {
        t.done = !t.done;
        t.doneAt = t.done ? Date.now() : null;
        t.doneBy = t.done ? 'you' : null;
        touch(t);
        const rect = el.getBoundingClientRect();
        $('#detail-dialog').close();
        commit();
        if (t.done) { toast('Marked done'); celebrate(t, rect); }
      }
      break;
    }
    case 'delete-task': {
      const t = state.tasks.find((x) => x.id === editingTaskId);
      if (t) touch(Object.assign(t, { deleted: true }));
      $('#task-dialog').close();
      commit();
      break;
    }
    case 'delete-class': {
      const c = classById(editingClassId);
      const mine = tasks().filter((t) => t.classId === c.id);
      const extra = c.moodleId ? '\n\nMoodle homework for this class will stop showing up.' : '';
      if (!confirm(`Delete "${c.name}"${mine.length ? ` and its ${mine.length} homework item${mine.length === 1 ? '' : 's'}` : ''}?${extra}`)) return;
      touch(Object.assign(c, { deleted: true }));
      mine.forEach((t) => touch(Object.assign(t, { deleted: true })));
      $('#class-dialog').close();
      location.hash = '#/';
      commit();
      break;
    }
    case 'clear-done': {
      const onClass = location.hash.match(/^#\/class\/(.+)$/)?.[1];
      tasks().filter((t) => t.done && (!onClass || t.classId === onClass))
        .forEach((t) => touch(Object.assign(t, { deleted: true })));
      commit();
      break;
    }
    case 'export': {
      const blob = new Blob([JSON.stringify(state, null, 2)], { type: 'application/json' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `homework-backup-${dateStr(new Date())}.json`;
      a.click();
      URL.revokeObjectURL(a.href);
      break;
    }
    case 'import': $('#import-file').click(); break;
    case 'sync-now': {
      el.disabled = true;
      el.textContent = 'Checking…';
      try {
        const r = await api('POST', '/api/sync');
        await pull();
        toast(r.added ? `Found ${r.added} new assignment${r.added === 1 ? '' : 's'}` : 'Up to date');
      } catch (err) {
        toast(`Couldn't check ${srcName()}: ${err.message}`);
        await pull();
      }
      render();
      break;
    }
    case 'push-on': {
      // Safari needs the permission prompt to happen right inside the tap.
      const perm = await Notification.requestPermission();
      if (perm !== 'granted') { refreshPushState(); break; }
      try {
        const reg = await navigator.serviceWorker.ready;
        const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64ToBytes(vapidKey) });
        await api('POST', '/api/push', sub.toJSON());
        toast('Notifications on');
      } catch (err) { toast(`Couldn't turn on notifications: ${err.message}`); }
      refreshPushState();
      break;
    }
    case 'push-test': {
      try { await api('POST', '/api/push?test=1'); toast('Test sent. It should appear in a few seconds.'); }
      catch (err) { toast(err.message); }
      break;
    }
    case 'push-off': {
      const reg = await navigator.serviceWorker.ready;
      const sub = await reg.pushManager.getSubscription();
      if (sub) {
        await api('DELETE', '/api/push', { endpoint: sub.endpoint }).catch(() => {});
        await sub.unsubscribe();
      }
      refreshPushState();
      break;
    }
    case 'sgy-setup-later': safeSet(`hw-sgy-setup-later:${me?.id}`, '1'); toast('The steps are in Settings, under Schoology'); render(); break;
    case 'sgy-bookmark-drag': toast('Drag it to your bookmarks bar, or use Copy bookmark code'); break;
    case 'sgy-bookmark-copy':
      try { await navigator.clipboard.writeText(await sgyBookmark()); toast('Copied. Paste it as the bookmark\'s address.'); }
      catch { toast("Couldn't copy. Long-press Sync Homework and copy the link instead."); }
      break;
    case 'feed-off': {
      if (!confirm(`Disconnect ${feed?.label}? Homework it already added stays, but new assignments won't show up on their own. Your other devices will be logged out.`)) break;
      try { const name = feed?.label; await api('PUT', '/api/account', { feed: null }); feed = null; await pull(); toast(`${name} disconnected`); render(); }
      catch (err) { toast(err.message); }
      break;
    }
    case 'bd-mode':
      saveBackdrop({ mode: el.dataset.mode });
      if (el.dataset.mode === 'photo' && !safeGet('hw-backdrop-photo')) $('#bd-file')?.click();
      render(); break;
    case 'bd-art': saveBackdrop({ mode: 'art', art: el.dataset.art }); render(); break;
    case 'look': saveBackdrop({ look: lookById(el.dataset.look).id }); render(); break;
    case 'bd-swap': saveBackdrop({ stops: [...backdrop.stops].reverse() }); render(); break;
    case 'bd-stop-add': { // new color: a blend of the last two, so the gradient stays smooth until you change it
      const [a, z] = backdrop.stops.slice(-2).map(rgb);
      const mid = '#' + a.map((v, i) => Math.round((v + z[i]) / 2).toString(16).padStart(2, '0')).join('');
      saveBackdrop({ stops: [...backdrop.stops, mid].slice(0, MAX_STOPS) }); render(); break;
    }
    case 'bd-stop-remove':
      if (backdrop.stops.length > 2) saveBackdrop({ stops: backdrop.stops.filter((_, i) => i !== +el.dataset.i) });
      render(); break;
    case 'photo-adjust': openPhotoEditor(); break;
    case 'bd-upload': $('#bd-file')?.click(); break;
    case 'bd-photo-off': safeSet('hw-backdrop-photo', null); saveBackdrop({ mode: 'plain' }); render(); break;
    case 'text-reset': saveBackdrop({ [textKey()]: '' }); render(); break;
    case 'anim-try':
      if (el.dataset.which === 'day') celebrateDay(dateStr(new Date()));
      else if (reducedMotion()) toast('Your device is set to reduce motion');
      else (ONE_STYLES[anim.oneStyle] || ONE_STYLES.confetti).run(el.getBoundingClientRect(), CONFETTI[4]);
      break;
    case 'tint-mode': saveBackdrop({ tintOn: el.dataset.on === '1' }); render(); break;
    case 'tint-from': saveBackdrop({ tintFrom: el.dataset.from }); render(); break;
    case 'rename-open': {
      const f = document.querySelector('[data-form=rename]');
      f.hidden = false; el.closest('.account-name').hidden = true;
      f.name.focus(); f.name.select();
      break;
    }
    case 'rename-cancel': render(); break;
    case 'rename-moodle':
      try { const r = await api('PUT', '/api/account', { name: null }); me = { ...me, name: r.name, nameSet: false }; toast('Using your Moodle name'); render(); }
      catch (err) { toast(err.message); }
      break;
    case 'logout': {
      await api('DELETE', '/api/session').catch(() => {});
      forgetDevice();
      break;
    }
    case 'delete-account': {
      if (!confirm('Delete your account and all your homework? This can\'t be undone.')) break;
      try { await api('DELETE', '/api/account'); } catch (err) { toast(err.message); break; }
      forgetDevice();
      break;
    }
    case 'login-mode': loginMode = el.dataset.mode; render(); break;
    case 'login-kind': loginKind = el.dataset.kind; loginMode = 'key'; safeSet('hw-login-kind', loginKind); render(); break;
    case 'passkey-login': {
      el.disabled = true;
      try { await passkeyFlow('login'); await boot(true); }
      catch (err) { $('#login-err').textContent = err.message; el.disabled = false; }
      break;
    }
    case 'add-passkey': {
      try { await passkeyFlow('add'); me.passkeys = (me.passkeys || 0) + 1; toast('Passkey added. You can log in with it on this device now.'); render(); }
      catch (err) { toast(err.message); }
      break;
    }
    case 'pick-school': {
      try {
        const id = el.dataset.school;
        const f = await (await fetch(`/schools/${id}.json`)).json();
        if (!f.pattern || (f.pattern.type === 'rotation' && !f.pattern.anchor)) {
          setupSchool = f;
          setupMode = f.pattern ? 'today' : 'manual';
          render();
          break;
        }
        await saveSchedule({ type: 'school', school: id, off: [] });
        toast(`Using ${schoolCal?.name || 'that school'}'s calendar`);
        location.hash = '#/';
      } catch (err) { toast(err.message); }
      break;
    }
    case 'pick-today': {
      const labels = setupSchool.pattern.labels;
      const i = Number(el.dataset.i);
      try {
        await saveSchedule({ type: 'school', school: setupSchool.id, off: [], pattern: { type: 'rotation', labels: [labels[i], labels[1 - i]], anchor: el.dataset.date } });
        toast(`Using ${setupSchool.name}'s calendar`);
        setupSchool = null; setupMode = null;
        location.hash = '#/';
      } catch (err) { toast(err.message); }
      break;
    }
    case 'setup-manual': setupMode = 'manual'; setupSchool = null; render(); break;
    case 'setup-back': setupMode = null; setupSchool = null; render(); break;
    case 'setup-skip': location.hash = '#/'; break;
    case 'preset-oddeven': {
      const f = el.closest('form');
      f.type.value = 'weekday';
      ['All', 'Odd', 'Even', 'Odd', 'Even'].forEach((v, i) => { f[`d${i + 1}`].value = v; });
      break;
    }
    case 'cal-mark-off': {
      const off = new Set(schedule.off || []);
      off.has(calSel) ? off.delete(calSel) : off.add(calSel);
      try { await saveSchedule({ ...schedule, off: [...off] }); render(); }
      catch (err) { toast(err.message); }
      break;
    }
    case 'fix-rotation': {
      const info = dayInfo(dateStr(new Date()));
      const rot = activePattern();
      const now = rot.labels.find((l) => l !== info.label);
      const fixed = { type: 'rotation', labels: [now, info.label], anchor: dateStr(new Date()) };
      try { await saveSchedule(schedule.type === 'school' ? { ...schedule, pattern: fixed } : { ...schedule, ...fixed }); toast(`Today is ${now} now`); render(); }
      catch (err) { toast(err.message); }
      break;
    }
    case 'set-day': {
      const c = classById(el.dataset.class);
      if (c) {
        if (el.dataset.day) setClassDay(c, el.dataset.day);
        else touch(Object.assign(c, { day: '', everyDay: true }));
        commit();
        toast(el.dataset.day ? `${c.name}: ${el.dataset.day}` : `${c.name}: every day`);
      }
      break;
    }
    case 'app-key': {
      try {
        const r = await api('POST', '/api/app?action=key', { name: 'Nova' });
        newAppKey = r.key;
        $('#app-key').innerHTML = `
          <div class="row"><a class="primary" href="${esc(r.connectUrl)}">Open in Nova</a>
            <button class="btn" data-action="copy-app-key">Copy app key</button></div>
          <p class="hint">On this iPad or Mac, tap Open. On another device, copy the key into Nova → Settings → Homework tracker. The key is only shown now.</p>`;
        appKeysList(r.keys);
      } catch (err) { toast(err.message); }
      break;
    }
    case 'copy-app-key': {
      try { await navigator.clipboard.writeText(newAppKey || ''); toast('Copied'); }
      catch { toast("Couldn't copy. Select the key and copy it yourself."); }
      break;
    }
    case 'app-key-off': {
      if (!confirm(`Turn off "${el.dataset.name}"? Anything using it stops working right away.`)) break;
      try { appKeysList((await api('DELETE', `/api/app?action=key&id=${encodeURIComponent(el.dataset.id)}`)).keys); toast('That key is off.'); }
      catch (err) { toast(err.message); }
      break;
    }
    case 'link-device': {
      try {
        const { code, expiresAt } = await api('POST', '/api/link');
        showLinkCode(code, expiresAt);
      } catch (err) { toast(err.message); }
      break;
    }
    case 'share': {
      const url = location.origin;
      const text = 'I use this to keep track of homework. It sorts everything by due date, has a calendar, and can remind you at 6pm what\'s due tomorrow. It can pull homework straight from Moodle, Canvas or Schoology, or you can log your own.';
      try {
        if (navigator.share) await navigator.share({ title: 'Homework', text, url });
        else { await navigator.clipboard.writeText(`${text}\n${url}`); toast('Copied. Paste it to a friend.'); }
      } catch (err) {
        if (err.name !== 'AbortError') toast('Couldn\'t share. The link is ' + url);
      }
      break;
    }
  }
});

// The add bar opens (class, type, date) when you tap into it and stays open until you tap somewhere
// else. It used to close the moment focus left the text box, and on phones focus leaves for a split
// second when you tap the class picker, so the picker vanished under your finger.
document.addEventListener('focusin', (e) => { e.target.closest?.('.quick-add')?.classList.add('open'); });
document.addEventListener('pointerdown', (e) => {
  const bar = document.querySelector('.quick-add.open');
  if (bar && !bar.contains(e.target)) bar.classList.remove('open');
});
document.addEventListener('keydown', (e) => {
  const bar = e.target.closest?.('.quick-add.open');
  if (e.key === 'Escape' && bar) { bar.classList.remove('open'); document.activeElement?.blur(); }
});

document.addEventListener('keydown', (e) => {
  if (e.key !== '/' || e.metaKey || e.ctrlKey || e.altKey) return;
  if (/^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName) || document.querySelector('dialog[open]')) return;
  const box = $('.quick-add input[name=title]');
  if (box) { e.preventDefault(); box.focus(); }
});

document.addEventListener('input', (e) => {
  // range 40–95 → panels 95%–40% solid
  if (e.target.id === 'bd-fade') { saveBackdrop({ fade: (135 - +e.target.value) / 100 }); return; }
  if (e.target.id === 'tint-strength') { saveBackdrop({ tintStrength: +e.target.value / 100 }); refreshClassColors(); return; }
  if (e.target.id === 'tint-color' && HEX.test(e.target.value)) { saveBackdrop({ tint: e.target.value.toLowerCase() }); refreshClassColors(); return; }
  // color pickers update live as you drag, without redrawing the page (that would close the picker)
  if (e.target.matches('.bd-stop-color') && HEX.test(e.target.value)) {
    const stops = [...backdrop.stops];
    stops[+e.target.dataset.i] = e.target.value.toLowerCase();
    saveBackdrop({ stops });
    refreshClassColors();
    return;
  }
  const colorKey = { 'bd-color': 'color', 'text-color': textKey() }[e.target.id];
  if (colorKey && HEX.test(e.target.value)) { saveBackdrop({ [colorKey]: e.target.value.toLowerCase() }); refreshClassColors(); return; }
  if (!e.target.matches('.school-search')) return;
  const q = e.target.value.trim().toLowerCase();
  document.querySelectorAll('.school-btn').forEach((b) => { b.hidden = !!q && !b.textContent.toLowerCase().includes(q); });
});

document.addEventListener('change', async (e) => {
  if (e.target.dataset.alert || e.target.dataset.alertOn) {
    const box = e.target.closest('.alert-prefs');
    const on = (k) => box.querySelector(`[data-alert-on="${k}"]`)?.checked;
    const time = (k) => {
      const el = box.querySelector(`[data-alert="${k}"]`);
      el.hidden = !on(k);
      return on(k) ? (el.value || ALERT_START[k]) : null;
    };
    const nw = box.querySelector('[data-alert-on="newWork"]');
    const alerts = { newWork: nw ? nw.checked : me.alerts?.newWork !== false, today: time('today'), tomorrow: time('tomorrow') };
    try { const r = await api('PUT', '/api/account', { alerts }); me = { ...me, alerts: r.alerts }; toast('Saved'); }
    catch (err) { toast(err.message); render(); }
    return;
  }
  if (e.target.dataset.sortTask) {
    const t = state.tasks.find((x) => x.id === e.target.dataset.sortTask);
    let classId = e.target.value;
    if (!t || !classId) return;
    if (classId === '__new') {
      const name = (prompt('Name of the new class (for example, Biology)') || '').trim().slice(0, 60);
      if (!name) { e.target.value = ''; return; }
      const used = new Set(classes().map((x) => x.color));
      classId = uid();
      state.classes.push(touch({ id: classId, name, color: COLORS.find((x) => !used.has(x)) || COLORS[classes().length % COLORS.length], everyDay: true }));
    }
    touch(Object.assign(t, { classId }));
    commit();
    toast(`Moved to ${classById(classId)?.name || 'class'}`);
    return;
  }
  if (e.target.id === 'bd-dir') { saveBackdrop({ dir: e.target.value }); return; }
  if (e.target.id === 'text-color') { render(); return; } // show "Back to default" once you've picked one
  if (e.target.id === 'bd-file') {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const ph = await photoToDataUrl(file);
      localStorage.setItem('hw-backdrop-photo', ph.data);
      saveBackdrop({ mode: 'photo', photoFit: { w: ph.w, h: ph.h, avg: ph.avg, s: 1, x: 50, y: 50 } });
      render();
      openPhotoEditor(); // place it right away
    } catch {
      toast("That photo couldn't be used. Try a smaller JPG or PNG.");
    }
    return;
  }
  const qa = e.target.closest('.quick-add');
  if (qa && e.target.name === 'classId' && !qa.due.dataset.touched) qa.due.value = nextMeeting(classById(e.target.value));
  if (qa && e.target.name === 'due') qa.due.dataset.touched = '1';
  if (e.target.dataset.action === 'toggle') {
    const t = state.tasks.find((x) => x.id === e.target.closest('[data-id]').dataset.id);
    const rect = e.target.getBoundingClientRect(); // before the redraw replaces the checkbox
    t.done = e.target.checked;
    t.doneAt = t.done ? Date.now() : null;
    t.doneBy = t.done ? 'you' : null;
    touch(t);
    commit();
    celebrate(t, rect);
  }
  if (e.target.dataset.anim) { anim = { ...anim, [e.target.dataset.anim]: e.target.checked }; safeSet('hw-anim', JSON.stringify(anim)); render(); }
  if (e.target.dataset.animStyle) { anim = { ...anim, [e.target.dataset.animStyle]: e.target.value }; safeSet('hw-anim', JSON.stringify(anim)); }
});

document.addEventListener('submit', async (e) => {
  const f = e.target;
  if (f.dataset.form === 'api-key') {
    e.preventDefault();
    const btn = f.querySelector('button');
    btn.disabled = true;
    try {
      const r = await api('POST', '/api/app?action=key', { name: f.name.value });
      newAppKey = r.key;
      f.reset();
      $('#api-key-new').innerHTML = shownKey('Paste it into the app that asked for it.');
      appKeysList(r.keys);
    } catch (err) { toast(err.message); }
    btn.disabled = false;
    return;
  }
  if (f.dataset.form === 'login-key' || f.dataset.form === 'login-code') {
    e.preventDefault();
    const btn = f.querySelector('button.primary');
    btn.disabled = true;
    btn.textContent = f.dataset.form === 'login-key' ? 'Checking with Moodle…' : 'Logging in…';
    try {
      if (f.dataset.form === 'login-key' && /^webservice-/i.test(f.token.value.trim())) {
        throw new Error("That's the key's name. Copy the key itself: the 32-character code in the same row.");
      }
      const body = f.dataset.form === 'login-key' ? { token: f.token.value } : { code: f.code.value };
      await api('POST', '/api/login', body);
      await boot(true);
    } catch (err) {
      $('#login-err').textContent = err.message;
      btn.disabled = false;
      btn.textContent = 'Log in';
    }
    return;
  }
  if (f.dataset.form === 'rename') {
    e.preventDefault();
    try {
      const r = await api('PUT', '/api/account', { name: f.name.value });
      me = { ...me, name: r.name, nameSet: r.nameSet };
      toast('Name changed');
      render();
    } catch (err) { toast(err.message); }
    return;
  }
  if (f.dataset.form === 'login-feed') {
    e.preventDefault();
    const btn = f.querySelector('button.primary');
    btn.disabled = true;
    btn.textContent = `Checking with ${SOURCE_NAMES[f.dataset.kind]}…`;
    try {
      const r = await api('POST', '/api/login', { feed: f.feed.value, kind: f.dataset.kind });
      if (r.created) justSignedUp = true;
      await boot(true);
    } catch (err) {
      $('#login-err').textContent = err.message;
      btn.disabled = false;
      btn.textContent = 'Log in';
    }
    return;
  }
  if (f.dataset.form === 'signup') {
    e.preventDefault();
    const btn = f.querySelector('button.primary');
    btn.disabled = true;
    btn.textContent = 'Making your passkey…';
    try {
      await passkeyFlow('signup', { name: f.name.value });
      justSignedUp = true;
      await boot(true);
    } catch (err) {
      $('#login-err').textContent = err.message;
      btn.disabled = false;
      btn.textContent = 'Create account';
    }
    return;
  }
  if (f.dataset.form === 'setup') {
    e.preventDefault();
    const type = f.type.value;
    let s;
    if (type === 'daily') s = { type };
    else if (type === 'weekday') {
      s = { type, days: {} };
      for (let d = 1; d <= 5; d++) s.days[d] = f[`d${d}`].value.trim();
    } else if (type === 'rotation') {
      const l = [f.l0.value.trim(), f.l1.value.trim()];
      if (!l[0] || !l[1] || l[0] === l[1]) return toast('Give the two days different names.');
      let anchor = dateStr(new Date());
      while (isWeekend(anchor)) anchor = addDaysStr(anchor, 1);
      s = { type, labels: f.now.value === '1' ? [l[1], l[0]] : l, anchor };
    } else return toast('Pick how your schedule works.');
    try {
      if (setupSchool) await saveSchedule({ type: 'school', school: setupSchool.id, off: [], pattern: s });
      else await saveSchedule({ ...s, off: schedule?.type === type ? schedule.off : [] });
      setupMode = null; setupSchool = null;
      toast('Schedule saved');
      location.hash = '#/';
    } catch (err) { toast(err.message); }
    return;
  }
  if (f.dataset.form === 'feed') {
    e.preventDefault();
    const btn = f.querySelector('button');
    const label = btn.textContent;
    btn.disabled = true;
    btn.textContent = 'Checking…';
    try {
      const r = await api('PUT', '/api/account', { feed: f.feed.value });
      feed = r.feed;
      await pull();
      toast(r.added ? `Connected. Found ${r.added} assignment${r.added === 1 ? '' : 's'}.` : `Connected to ${feed?.label}`);
      render();
    } catch (err) {
      toast(err.message);
      btn.disabled = false;
      btn.textContent = label;
    }
    return;
  }
  if (f.dataset.form === 'moodle') {
    e.preventDefault();
    const btn = f.querySelector('button');
    btn.disabled = true;
    btn.textContent = 'Checking…';
    try {
      await api('POST', '/api/moodle', { token: f.token.value });
      await pull();
      toast('New key saved');
      render();
    } catch (err) {
      toast(err.message);
      btn.disabled = false;
      btn.textContent = 'Save key';
    }
    return;
  }
  if (f.dataset.form !== 'add') return;
  e.preventDefault();
  const title = f.title.value.trim();
  if (!title || !f.classId.value) return;
  state.tasks.push(touch({ id: uid(), title, classId: f.classId.value, tag: f.tag.value, due: f.due.value, notes: '', done: false, doneAt: null }));
  const keepClass = f.classId.value;
  const keepTag = f.tag.value;
  commit();
  // keep the same class + type selected so you can add several in a row
  const next = $('.quick-add');
  if (next?.classId?.tagName === 'SELECT') next.classId.value = keepClass;
  if (next) next.tag.value = keepTag;
  next?.title.focus();
});

$('#import-file').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  try {
    const data = JSON.parse(await file.text());
    if (!Array.isArray(data.classes) || !Array.isArray(data.tasks)) throw new Error();
    const now = Date.now();
    state = mergeState(state, {
      classes: data.classes.map((c) => ({ ...c, updatedAt: now })),
      tasks: data.tasks.map((t) => ({ ...t, updatedAt: now })),
    });
    commit();
    toast(`Imported ${live(data.tasks).length} homework items`);
  } catch {
    alert("That file doesn't look like a homework backup.");
  }
});

function showLinkCode(code, expiresAt) {
  const box = $('#link-code');
  if (!box) return;
  clearInterval(showLinkCode.t);
  const tick = () => {
    const left = Math.max(0, Math.round((expiresAt - Date.now()) / 1000));
    if (!document.body.contains(box)) return clearInterval(showLinkCode.t);
    box.innerHTML = left ? `
      <div class="link-box">
        <div class="link-code">${code.slice(0, 3)} ${code.slice(3)}</div>
        <p class="hint">On your other device, open this site, choose <b>Log in with a code</b>, and enter this.
        Expires in ${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}. Works once.</p>
      </div>` : `<p class="hint">That code expired. Make a new one if you still need it.</p>`;
    if (!left) clearInterval(showLinkCode.t);
  };
  tick();
  showLinkCode.t = setInterval(tick, 1000);
}

// ---------- startup ----------
function userChanged(id) {
  if (userId === id) return false;
  userId = id;
  safeSet('hw-last-user', id);
  return true;
}
function forgetDevice() {
  if (userId && userId !== 'local') safeSet(storageKey(), null);
  safeSet('hw-last-user', null);
  userId = null;
  authed = false;
  me = null;
  state = { classes: [], tasks: [] };
  render();
}
function registerSW() {
  if (ONLINE && 'serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(console.warn);
}

let justSignedUp = false;

// The sync bookmark's list: which Schoology assignment numbers are in which class.
async function importSgySync() {
  let data;
  try { data = sessionStorage.getItem('hw-sgy-import'); sessionStorage.removeItem('hw-sgy-import'); } catch {}
  if (!data) return;
  try {
    const json = decodeURIComponent(escape(atob(data.replace(/-/g, '+').replace(/_/g, '/'))));
    const r = await api('PUT', '/api/account', { sgyMap: JSON.parse(json) });
    feed = r.feed;
    await pull();
    toast(`Synced ${r.classes} class${r.classes === 1 ? '' : 'es'} from Schoology (${r.assignments} assignments)`);
    render();
  } catch (err) {
    toast(`Schoology sync didn't work: ${err.message}`);
  }
}
async function boot(again = false) {
  if (!again) {
    // Came back from the Schoology sync bookmark: hold its class list until we know who's logged in.
    if (location.hash.startsWith('#/sgy-import=')) {
      try { sessionStorage.setItem('hw-sgy-import', location.hash.slice('#/sgy-import='.length)); } catch {}
      history.replaceState(null, '', location.pathname + '#/');
    }
    window.addEventListener('hashchange', () => {
      if (location.hash.startsWith('#/sgy-import=')) { // the bookmark came back while the site was already open
        try { sessionStorage.setItem('hw-sgy-import', location.hash.slice('#/sgy-import='.length)); } catch {}
        history.replaceState(null, '', location.pathname + '#/');
        render();
        if (authed) importSgySync();
        return;
      }
      render();
    });
    if (!ONLINE) { render(); return; }
    // stay fresh: re-check when you come back to the tab/app, and every few minutes while open
    document.addEventListener('visibilitychange', async () => { if (!document.hidden) { await pull(); syncIfStale(); } });
    setInterval(() => { if (!document.hidden) pull(); }, 3 * 60 * 1000);
  }

  authed = !!userId; // optimistic: show the last person's cached homework instantly
  render();
  try {
    const s = await api('GET', '/api/session');
    vapidKey = s.vapidPublicKey;
    authed = s.authed;
    me = s.user;
    school = s.school || null;
    schedule = s.schedule || null;
    moodle = me?.kind === 'moodle' ? { connected: true, name: me.moodleName || me.name } : { connected: false };
    feed = me?.feed || null;
  } catch {
    return; // offline — keep showing the cached copy
  }
  if (!authed) { forgetDevice(); return; }
  if (userChanged(me.id)) state = loadLocal();
  if (location.search) history.replaceState(null, '', location.pathname + location.hash);
  await loadSchoolCal();
  if (isOwn() && !schedule && justSignedUp) { justSignedUp = false; location.hash = '#/setup'; }
  render();
  await importSgySync();
  registerSW();
  await pull();
  syncIfStale();
}
boot();
