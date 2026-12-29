// POST /api/sync             → check Moodle now (you: just your account; scheduler: everyone,
//                                then each person's "due today" / "due tomorrow" reminders at the times they picked)
// POST /api/sync?mode=remind → only the reminder (scheduler only)
// POST /api/sync?force=1     → scheduler: run even if another run happened in the last ~2 hours
import { waitUntil } from '@vercel/functions';
import {
  redis, K, getState, putState, mergeState, getProfile, saveProfile, currentUser, isCron,
  decrypt, sendPush, ymd, addDays, dueLabel, TZ, alertPrefs, allowSync,
} from './_lib.js';
import { diffWithMoodle } from './_moodle.js';
import { fetchFeed, diffWithFeed, feedKinds, FEEDS } from './_feeds.js';
import { diffLessonPlans, LP_VERSION } from './_lessons.js';

const ICONS = { homework: '📄', reading: '📖', essay: '✍️', lab: '🧪', review: '📝', project: '🛠️', quiz: '❓', test: '🚨' };
const CRON_LOCK = 'hw:cron:last';
const CRON_GAP_MIN = 100; // a bit under 2 hours, so a slightly early run still counts

// Everyone, a few at a time: one person's sync takes ~15-20 seconds and a run must finish
// within Vercel's 5-minute limit. 3 at a time keeps the load on the school's Moodle gentle.
// A problem with one person never blocks the rest.
const PARALLEL = 3;
async function runAll(mode) {
  const users = (await redis.smembers(K.users)) || [];
  const results = [];
  const queue = [...users];
  const worker = async () => {
    for (let uid; (uid = queue.shift()); ) {
      const r = {};
      try { if (mode === 'sync') r.sync = await syncUser(uid, { notify: true }); }
      catch (e) { r.sync = { error: String(e.message || e) }; }
      try { r.remind = await remindUser(uid); } // each person's reminders when it's their time, once a day
      catch (e) { r.remind = { error: String(e.message || e) }; }
      results.push(r);
    }
  };
  await Promise.all(Array.from({ length: Math.min(PARALLEL, users.length) }, worker));
  return { users: users.length, results };
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  const mode = req.query.mode === 'remind' ? 'remind' : 'sync';

  if (isCron(req)) {
    // Two schedulers call this (cron-job.org, with GitHub Actions as a backup). Only the first
    // call in each ~2-hour window does anything, so they never double-check or double-notify.
    if (mode === 'sync') {
      const fresh = await redis.set(CRON_LOCK, Date.now(), { nx: true, ex: CRON_GAP_MIN * 60 });
      if (!fresh && !req.query.force) {
        // checked Moodle recently, but reminders still go out on time if the scheduler calls hourly
        // (one reminder pass per ~20 minutes, so two schedulers calling together never double-send)
        if (!(await redis.set('hw:cron:remind', Date.now(), { nx: true, ex: 20 * 60 }))) return res.status(200).json({ ok: true, skipped: 'checked recently' });
        waitUntil(runAll('remind').then((r) => console.log('scheduled run', 'remind', JSON.stringify(r))));
        return res.status(202).json({ ok: true, skipped: 'checked recently', started: 'remind' });
      }
      if (!fresh) await redis.set(CRON_LOCK, Date.now(), { ex: CRON_GAP_MIN * 60 });
    }
    // Reply right away and keep working in the background: checking everyone takes longer than
    // cron-job.org waits for an answer (30 seconds).
    waitUntil(runAll(mode).then((r) => console.log('scheduled run', mode, JSON.stringify(r))));
    return res.status(202).json({ ok: true, started: mode });
  }

  const uid = await currentUser(req);
  if (!uid) return res.status(401).json({ error: 'login' });
  if (mode !== 'sync') return res.status(403).json({ error: 'not allowed' });
  try {
    res.json({ ok: true, ...(await syncNow(uid)) });
  } catch (e) {
    res.status(e.status || 500).json({ ok: false, error: String(e.message || e) });
  }
}

const TOO_MANY = 'Checked too many times this hour. Try again in a bit.';
// A check someone started themselves (by logging in, saving a link or pressing the button), so it's limited.
export async function syncNow(uid) {
  if (!(await allowSync(uid))) throw Object.assign(new Error(TOO_MANY), { status: 429 });
  return syncUser(uid, { notify: false });
}

async function syncUser(uid, { notify }) {
  const profile = await getProfile(uid);
  const feedKind = !profile?.moodle && feedKinds.find((k) => profile?.[k]?.feedEnc);
  if (feedKind) return finishSync(uid, await feedDiff(uid, profile, feedKind), notify);
  if (!profile?.moodle?.tokenEnc) return { skipped: 'nothing to check' };
  const token = decrypt(profile.moodle.tokenEnc);

  let diff;
  try {
    const before = await getState(uid);
    diff = await diffWithMoodle(before, token);
    // Lesson plans see the classes the timeline just created, so colors don't collide.
    const withTimeline = mergeState(before, { classes: diff.changedClasses, tasks: diff.changedTasks });
    withTimeline.meta = before.meta;
    try {
      const lp = await diffLessonPlans(withTimeline, token, profile.moodle.userid);
      diff.changedClasses.push(...lp.changedClasses);
      diff.changedTasks.push(...lp.changedTasks);
      diff.newTasks.push(...lp.newTasks);
      diff.lpSeen = lp.lpSeen;
      diff.lpAssign = lp.lpAssign;
    } catch (e) {
      console.error('lesson plans failed', e); // never let this block the regular Moodle sync
    }
  } catch (e) {
    const s = await getState(uid);
    const msg = /invalid|token/i.test(e.message) ? 'Your Moodle key stopped working. Reconnect it in Settings.' : String(e.message || e);
    s.meta = { ...s.meta, lastError: msg, lastErrorAt: Date.now() };
    await putState(uid, s);
    throw e;
  }
  return finishSync(uid, diff, notify);
}

// "Log your own" accounts connected to Canvas or Schoology: read their calendar link.
async function feedDiff(uid, profile, kind) {
  const label = FEEDS[kind].name;
  try {
    const feed = await fetchFeed(kind, decrypt(profile[kind].feedEnc));
    // Schoology class calendars: a class whose link stops working just isn't used this time.
    const classes = kind === 'schoology' ? profile.schoologyClasses || [] : [];
    const got = await Promise.allSettled(classes.map(async (c) => ({ key: c.key, name: c.name, feed: await fetchFeed('schoology', decrypt(c.feedEnc)) })));
    const classFeeds = got.filter((g) => g.status === 'fulfilled').map((g) => g.value);
    if (got.length > classFeeds.length) console.warn('schoology class calendars failed', got.length - classFeeds.length);
    return diffWithFeed(kind, await getState(uid), feed, ymd(new Date()), { classFeeds, classMap: kind === 'schoology' ? profile.schoologyMap?.courses || [] : [] });
  } catch (e) {
    const s = await getState(uid);
    const msg = /stopped working|bad feed/i.test(e.message) ? `Your ${label} link stopped working. Paste a new one in Settings.` : `Couldn't reach ${label}: ${e.message}`;
    s.meta = { ...s.meta, lastError: msg, lastErrorAt: Date.now() };
    await putState(uid, s);
    throw e;
  }
}

async function finishSync(uid, diff, notify) {
  const { changedClasses, changedTasks, newTasks, eventCount } = diff;

  // re-read right before writing so we don't clobber edits made while Moodle was loading
  const fresh = await getState(uid);
  const merged = mergeState(fresh, { classes: changedClasses, tasks: changedTasks });
  const firstSync = !fresh.meta.lastSync;
  merged.meta = {
    ...fresh.meta, lastSync: Date.now(), lastError: null, lastCount: eventCount,
    ...(diff.lpSeen ? { lpSeen: diff.lpSeen, lpAssign: diff.lpAssign, lpInitialized: true, lpVersion: LP_VERSION } : {}),
    ...(diff.feedTags ? { feedTags: diff.feedTags } : {}),
  };
  await putState(uid, merged);

  // don't spam on the very first sync, when *everything* is new
  if (notify && newTasks.length && !firstSync && alertPrefs(await getProfile(uid)).newWork) {
    const className = (id) => merged.classes.find((c) => c.id === id)?.name || 'class';
    if (newTasks.length === 1) {
      const t = newTasks[0];
      await sendPush(uid, { title: `New in ${className(t.classId)}`, body: `${ICONS[t.tag] || ''} ${t.title} — due ${dueLabel(t.due)}`, url: '/', tag: 'new' });
    } else {
      const lines = newTasks.slice(0, 4).map((t) => `${className(t.classId)}: ${t.title} (${dueLabel(t.due)})`);
      if (newTasks.length > 4) lines.push(`+${newTasks.length - 4} more`);
      await sendPush(uid, { title: `${newTasks.length} new assignments`, body: lines.join('\n'), url: '/', tag: 'new' });
    }
  }
  return { checked: eventCount, changed: changedTasks.length, added: newTasks.length };
}

// "Due today" and "due tomorrow" lists. Each at most once a day, on the first scheduled run at or
// after the time you picked. A "due today" alert more than 4 hours late is skipped,
// so a missed run never sends "due today" at night.
async function remindUser(uid) {
  const [h, m] = new Intl.DateTimeFormat('en-US', { timeZone: TZ, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date()).split(':').map(Number);
  const now = h * 60 + m; // minutes since midnight, school time
  const mins = (t) => (t === null ? null : Number(t.slice(0, 2)) * 60 + Number(t.slice(3)));
  const prefs = alertPrefs(await getProfile(uid));
  const todayAt = mins(prefs.today), tomorrowAt = mins(prefs.tomorrow);
  const morningOpen = todayAt !== null && now >= todayAt && now < todayAt + 240;
  const eveningOpen = tomorrowAt !== null && now >= tomorrowAt;
  const hour = `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
  if (!morningOpen && !eveningOpen) return { skipped: 'not time yet', hour };

  const s = await getState(uid);
  const today = ymd(new Date());
  const liveClass = new Set(s.classes.filter((c) => !c.deleted).map((c) => c.id));
  const live = s.tasks.filter((t) => !t.deleted && !t.done && liveClass.has(t.classId));
  const overdue = live.filter((t) => t.due && t.due < today);
  const className = (id) => s.classes.find((c) => c.id === id)?.name || '';
  const lines = (list) => {
    const out = list.slice(0, 5).map((t) => `${ICONS[t.tag] || '📄'} ${className(t.classId)}: ${t.title}`);
    if (list.length > 5) out.push(`+${list.length - 5} more`);
    if (overdue.length) out.push(`⚠️ ${overdue.length} overdue`);
    return out.join('\n');
  };

  const result = { hour };
  if (morningOpen && s.meta.lastMorning !== today) {
    const dueToday = live.filter((t) => t.due === today);
    const sent = dueToday.length
      ? await sendPush(uid, { title: `${dueToday.length} due today`, body: lines(dueToday), url: '/', tag: 'remind-today' })
      : 0;
    s.meta = { ...s.meta, lastMorning: today };
    result.morning = { dueToday: dueToday.length, overdue: overdue.length, sent };
  }
  if (eveningOpen && s.meta.lastRemind !== today) {
    const dueTomorrow = live.filter((t) => t.due === addDays(today, 1));
    const sent = dueTomorrow.length || overdue.length
      ? await sendPush(uid, { title: dueTomorrow.length ? `${dueTomorrow.length} due tomorrow` : 'Overdue homework', body: lines(dueTomorrow), url: '/', tag: 'remind' })
      : 0;
    s.meta = { ...s.meta, lastRemind: today };
    result.evening = { dueTomorrow: dueTomorrow.length, overdue: overdue.length, sent };
  }
  if (result.morning || result.evening) await putState(uid, s);
  return result;
}
