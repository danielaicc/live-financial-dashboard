// Runs before the page paints: applies the saved light/dark choice so the
// page never flashes the wrong theme. "system" (the default) follows the device.
(function () {
  try {
    const t = localStorage.getItem('theme');
    if (t === 'light' || t === 'dark') document.documentElement.dataset.theme = t;
  } catch { /* private mode: follow the device */ }
})();
