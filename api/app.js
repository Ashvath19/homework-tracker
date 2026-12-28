// API keys: read-only access for your own apps (Nova, the iPad/Mac study app; Jarvis; anything else).
// GET    /api/app?action=homework   → your classes + homework with attached files, and days off   (app key or login)
// GET    /api/app?action=keys       → the app keys you've made                       (login only)
// POST   /api/app?action=key { name? } → make a new app key (shown once)             (login only)
// DELETE /api/app?action=key&id=…   → turn an app key off                            (login only)
// App keys are read-only: they can list homework and days off, and download files (/api/file), nothing else.
import crypto from 'node:crypto';
import { redis, K, requireUser, getProfile, saveProfile, getState, sessionFp, appKeyHash } from './_lib.js';
import { noSchool } from './_noSchool.js';

const MAX_KEYS = 5;

export default async function handler(req, res) {
  const action = String(req.query.action || '');

  if (action === 'homework' && req.method === 'GET') {
    const uid = await requireUser(req, res, { allowAppKey: true });
    if (!uid) return;
    const [profile, state] = await Promise.all([getProfile(uid), getState(uid)]);
    const files = (list) => (Array.isArray(list) ? list : [])
      .filter((f) => f && typeof f.url === 'string')
      .map((f) => ({ name: String(f.name || 'File'), url: f.url }));
    return res.json({
      name: profile?.name || null,
      noSchool: await noSchool(profile), // weekdays off, or null when we don't know
      classes: state.classes.filter((c) => !c.deleted).map((c) => ({ id: c.id, name: c.name, color: c.color || null })),
      tasks: state.tasks.filter((t) => !t.deleted).map((t) => ({
        id: t.id,
        classId: t.classId || null,
        title: t.title || t.moodleTitle || 'Homework',
        tag: t.tag || null,
        due: t.due || null,
        dueAt: t.dueAt ? t.dueAt * 1000 : (t.due ? Date.parse(`${t.due}T23:59:00`) || null : null), // ms for the app
        files: files(t.files),
        study: files(t.study),
        done: !!t.done,
      })),
    });
  }

  // Managing keys needs the normal website login, never an app key.
  const uid = await requireUser(req, res);
  if (!uid) return;
  const profile = await getProfile(uid);
  const keys = profile.appKeys || [];
  // Keys made before they had names show as "API key".
  const list = () => keys.map(({ id, createdAt, name }) => ({ id, createdAt, name: name || 'API key' }));

  if (action === 'keys' && req.method === 'GET') return res.json({ keys: list() });

  if (action === 'key' && req.method === 'POST') {
    // Never turn an old key off by surprise: that would quietly disconnect an app.
    if (keys.length >= MAX_KEYS) return res.status(409).json({ error: `You have ${MAX_KEYS} keys, the most you can have. Turn one off first.`, keys: list() });
    const name = String(req.body?.name || '').replace(/[\u0000-\u001f\u007f<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, 30) || 'API key';
    const key = `gs_${crypto.randomBytes(32).toString('base64url')}`;
    const hash = appKeyHash(key);
    const id = hash.slice(0, 10);
    await redis.set(K.appKey(hash), { uid, fp: sessionFp(profile), id });
    keys.push({ id, hash, createdAt: Date.now(), name });
    profile.appKeys = keys;
    await saveProfile(uid, profile);
    const site = `https://${req.headers['x-forwarded-host'] || req.headers.host}`;
    const connectUrl = `graphitestudy://connect?key=${encodeURIComponent(key)}&site=${encodeURIComponent(site)}`;
    return res.json({ key, id, connectUrl, keys: list() });
  }

  if (action === 'key' && req.method === 'DELETE') {
    const id = String(req.query.id || '');
    const k = keys.find((x) => x.id === id);
    if (!k) return res.status(404).json({ error: 'That key is already off.' });
    await redis.del(K.appKey(k.hash));
    keys.splice(keys.indexOf(k), 1);
    profile.appKeys = keys;
    await saveProfile(uid, profile);
    return res.json({ keys: list() });
  }

  res.status(405).end();
}
