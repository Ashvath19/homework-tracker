// The weekdays without school for one person, for apps that plan around them (Jarvis).
// Follows the same rules as dayInfo() in public/app.js.
import { ymd, addDays } from './_lib.js';
import SCHOOL from './_schoolDays.json' with { type: 'json' };

const isWeekday = (d) => { const w = new Date(`${d}T00:00:00Z`).getUTCDay(); return w > 0 && w < 6; };
// Summer break, until next year's calendar could be starting. After that we don't know.
const inSummer = (d, last) => d > last && d < `${last.slice(0, 4)}-08-01`;

// A built-in school's calendar, from our own site. Null when it can't be read.
async function fetchSchool(id) {
  const host = process.env.VERCEL_PROJECT_PRODUCTION_URL;
  if (!host || !/^[a-z0-9-]{1,40}$/.test(id || '')) return null;
  try {
    const r = await fetch(`https://${host}/schools/${id}.json`, { signal: AbortSignal.timeout(4000) });
    const f = r.ok ? await r.json() : null;
    return Array.isArray(f?.off) && typeof f.first === 'string' && typeof f.last === 'string' ? f : null;
  } catch { return null; }
}

// Sorted dates from a week ago to 200 days ahead, or null when we don't know their school days.
export async function noSchool(profile, { today = ymd(new Date()), loadSchool = fetchSchool } = {}) {
  let isOff;
  if (profile?.moodle) {
    const listed = Object.keys(SCHOOL.days).sort();
    const first = listed[0], last = listed[listed.length - 1];
    isOff = (d) => (d >= first && d <= last && !SCHOOL.days[d]) || inSummer(d, last);
  } else if (profile?.schedule) {
    const s = profile.schedule;
    const f = s.type === 'school' ? await loadSchool(s.school) : null;
    if (s.type === 'school' && !f) return null; // never half a list
    isOff = (d) => !!s.off?.includes(d) || (!!f && (d < f.first || f.off.includes(d) || inSummer(d, f.last)));
  } else return null;

  const out = [];
  for (let i = -7; i <= 200; i++) {
    const d = addDays(today, i);
    if (isWeekday(d) && isOff(d)) out.push(d);
  }
  return out;
}
