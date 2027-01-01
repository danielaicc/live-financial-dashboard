// Hide amounts: one tap turns every amount of money on screen into dots, for a
// screen someone else can see. It works on the finished page, not on the code
// that draws it, so a new page or a sentence from the server needs nothing extra.
// Loaded before app.js. What is hidden is only the picture: nothing is changed
// or sent anywhere.

const Privacy = (() => {
  const KEY = 'pfd-hide-amounts';
  const DOTS = '••••';
  // "$1,234.56", "$2.46k", "CA$120" and "CHF 1,200", with or without cents.
  const AMOUNT = /((?:\b[A-Z]{1,3})?\p{Sc}|\b[A-Z]{3}\u00a0)\d(?:[\d,.]*\d)?(?:[kMB]\b)?/gu;
  const ATTRS = ['aria-label', 'title', 'aria-valuetext', 'placeholder'];
  const SKIP = 'script, style, textarea, [data-public]';
  const mask = (text) => text.replace(AMOUNT, (all, unit) => `${unit}${DOTS}`);

  let on = false;
  try { on = localStorage.getItem(KEY) === '1'; } catch { /* no storage: shown */ }
  // What was there before, so showing again needs no reload.
  const texts = new Map();
  const attrs = new Map();

  function hideText(node) {
    if (node.parentElement?.closest(SKIP)) return;
    const masked = mask(node.data);
    if (masked === node.data) return;
    texts.set(node, { before: node.data, masked });
    node.data = masked;
  }
  function hideAttr(el, name) {
    const before = el.getAttribute(name);
    if (before == null || el.closest(SKIP)) return;
    const masked = mask(before);
    if (masked === before) return;
    if (!attrs.has(el)) attrs.set(el, {});
    attrs.get(el)[name] = { before, masked };
    el.setAttribute(name, masked);
  }
  function hideAll(root) {
    if (root.nodeType === Node.TEXT_NODE) { hideText(root); return; }
    if (root.nodeType !== Node.ELEMENT_NODE) return;
    const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
    for (let n = root; n; n = walk.nextNode()) {
      if (n.nodeType === Node.TEXT_NODE) hideText(n);
      else for (const name of ATTRS) hideAttr(n, name);
    }
  }
  const observer = new MutationObserver((list) => {
    for (const m of list) {
      if (m.type === 'childList') m.addedNodes.forEach(hideAll);
      else if (m.type === 'characterData') hideText(m.target);
      else hideAttr(m.target, m.attributeName);
    }
    // Forget what has left the page.
    if (texts.size > 4000) for (const n of texts.keys()) if (!n.isConnected) texts.delete(n);
    if (attrs.size > 4000) for (const n of attrs.keys()) if (!n.isConnected) attrs.delete(n);
  });

  function apply() {
    document.documentElement.classList.toggle('amounts-hidden', on);
    if (on) {
      hideAll(document.body);
      // Runs before the browser paints, so an amount never flashes by.
      observer.observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ATTRS });
    } else {
      observer.disconnect();
      for (const [n, t] of texts) if (n.data === t.masked) n.data = t.before;
      for (const [el, names] of attrs) for (const [name, t] of Object.entries(names)) if (el.getAttribute(name) === t.masked) el.setAttribute(name, t.before);
      texts.clear();
      attrs.clear();
    }
    for (const b of document.querySelectorAll('[data-hide-amounts]')) {
      b.setAttribute('aria-pressed', String(on));
      b.title = on ? 'Show amounts' : 'Hide amounts';
      b.querySelector('use').setAttribute('href', on ? '#i-eye-off' : '#i-eye');
    }
  }

  function toggle() {
    on = !on;
    try { localStorage.setItem(KEY, on ? '1' : '0'); } catch { /* lasts until the page closes */ }
    apply();
  }

  for (const b of document.querySelectorAll('[data-hide-amounts]')) b.onclick = toggle;
  apply();
  return { toggle, mask, get on() { return on; } };
})();
