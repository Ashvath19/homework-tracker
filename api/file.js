// GET /api/file?u=<moodle file address> → streams a Moodle file using *your* Moodle key,
// so handouts open without logging in to learn.vcs.net. Only Moodle file addresses are allowed.
import { Readable } from 'node:stream';
import { requireUser, getProfile, decrypt } from './_lib.js';
import { MOODLE_BASE } from './_moodle.js';

export default async function handler(req, res) {
  const uid = await requireUser(req, res, { allowAppKey: true }); // the study app downloads handouts too
  if (!uid) return;
  let url;
  try { url = new URL(String(req.query.u || '')); } catch { return res.status(400).send('Bad file address'); }
  if (url.origin !== new URL(MOODLE_BASE).origin || !/^\/(webservice\/)?pluginfile\.php\//.test(url.pathname)) {
    return res.status(400).send('Only Moodle files can be opened here');
  }
  const profile = await getProfile(uid);
  if (!profile?.moodle?.tokenEnc) return res.status(401).send('Log in again');

  url.pathname = url.pathname.replace(/^\/pluginfile\.php/, '/webservice/pluginfile.php');
  url.searchParams.set('token', decrypt(profile.moodle.tokenEnc));
  url.searchParams.delete('forcedownload');

  const r = await fetch(url);
  if (!r.ok || (r.headers.get('content-type') || '').includes('application/json')) {
    return res.status(404).send("Moodle wouldn't share that file. It may have been removed.");
  }
  const name = decodeURIComponent(url.pathname.split('/').pop() || 'file');
  // Files come from other people but open on this site's address, so a web page or SVG with a script in
  // it could act as you here. "sandbox" shows it cut off from the site, with scripts turned off.
  // PDFs are the exception: browsers won't show them sandboxed, and they can't run scripts on the site.
  const pdf = /^\s*application\/pdf\s*(;[^,]*)?$/i.test(r.headers.get('content-type') || '');
  res.setHeader('Content-Type', pdf ? 'application/pdf' : r.headers.get('content-type') || 'application/octet-stream');
  res.setHeader('X-Content-Type-Options', 'nosniff'); // open it as the type it says it is, never as a guessed web page
  res.setHeader('Content-Security-Policy', pdf ? "frame-ancestors 'none'" : "sandbox; script-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
  if (r.headers.get('content-length')) res.setHeader('Content-Length', r.headers.get('content-length'));
  res.setHeader('Content-Disposition', `inline; filename*=UTF-8''${encodeURIComponent(name)}`);
  res.setHeader('Cache-Control', 'private, max-age=600');
  Readable.fromWeb(r.body).pipe(res);
}
