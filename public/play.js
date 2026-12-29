// The challenge is after the # in the link, so it never reaches this server. This page just shows it
// and hands it to the app.
(function () {
  const data = location.hash.slice(1);
  if (!/^[\w-]{20,6000}$/.test(data)) { document.getElementById('sub').textContent = 'This challenge link is incomplete.'; document.getElementById('open').remove(); return; }
  const appLink = 'graphitestudy://match?d=' + data;
  document.getElementById('open').href = appLink;
  try {
    const b = data.replace(/-/g, '+').replace(/_/g, '/');
    const c = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(b + '==='.slice((b.length + 3) % 4)), (ch) => ch.charCodeAt(0))));
    document.getElementById('head').textContent = 'Beat ' + Number(c.seconds).toFixed(1) + ' seconds';
    document.getElementById('sub').textContent = 'Match these ' + String(c.title || '') + ' terms with their definitions:';
    const ul = document.getElementById('terms');
    for (const t of (c.terms || []).slice(0, 8)) { const li = document.createElement('li'); li.textContent = String(t); ul.appendChild(li); }
  } catch { /* still offer the button */ }
  location.href = appLink;
})();
