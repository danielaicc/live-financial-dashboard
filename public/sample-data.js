// "Look around with sample data": a visit by this one browser tab. While it
// lasts, every request the page makes to the dashboard's API is marked, and
// the server answers marked requests from a separate, made-up database (see
// `sampleData` in src/app.js). Your real data is neither shown nor changed.
// Loaded before app.js, so nothing can be sent unmarked.
(function () {
  const KEY = 'pfd-sample-data';
  const HEADER = 'X-Sample-Data';
  // Signing in and out is about the real dashboard, never the sample.
  const isMarked = (url) =>
    url.origin === location.origin && url.pathname.startsWith('/api/') && url.pathname !== '/api/session';

  let active = false;
  try { active = sessionStorage.getItem(KEY) === '1'; } catch { /* no storage: never in a visit */ }

  // A full reload, so no real number stays on screen or in memory either way.
  const reopen = () => {
    history.replaceState(null, '', '#/overview');
    location.reload();
  };

  const realFetch = window.fetch.bind(window);

  window.SampleData = {
    active,
    async enter() {
      const res = await realFetch('/api/sample-data/start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      if (res.status === 401) {
        location.replace('/login.html');
        return;
      }
      if (!res.ok) throw new Error('Could not open the sample data. Try again.');
      sessionStorage.setItem(KEY, '1');
      reopen();
    },
    exit() {
      sessionStorage.removeItem(KEY);
      reopen();
    },
  };

  if (!active) return;

  window.fetch = (input, init = {}) => {
    const url = new URL(input instanceof Request ? input.url : input, location.href);
    if (!isMarked(url)) return realFetch(input, init);
    const headers = new Headers(init.headers || (input instanceof Request ? input.headers : undefined));
    headers.set(HEADER, '1');
    return realFetch(input, { ...init, headers });
  };

  // Plain download links (the report CSV) cannot carry the mark, so fetch the
  // file here and hand it over.
  document.addEventListener('click', async (event) => {
    const link = event.target.closest?.('a[href]');
    if (!link) return;
    const url = new URL(link.getAttribute('href'), location.href);
    if (!isMarked(url)) return;
    event.preventDefault();
    const res = await window.fetch(url);
    if (!res.ok) return;
    const name = /filename="([^"]+)"/.exec(res.headers.get('Content-Disposition') || '')?.[1] || 'sample.csv';
    const a = document.createElement('a');
    a.href = URL.createObjectURL(await res.blob());
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }, true);
})();
