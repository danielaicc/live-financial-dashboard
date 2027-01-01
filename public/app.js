// The web dashboard: overview, reports, interest, cards and groups, loans and
// gifts, import and bank connections. Plain JavaScript, no build step. Views
// live in the URL hash (e.g. #/reports?range=last_month&scope=acct:5), so any
// view can be bookmarked or added to the phone's home screen.

const $ = (id) => document.getElementById(id);
let status = null;
let meta = { accounts: [], groups: [], categories: [], report_types: {} };
const reduceMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;

// ---------------------------------------------------------------------------
// Formatting and small helpers

// The currency the totals on screen are in; the server says which.
let viewCurrency = 'USD';
function setViewCurrency(code) {
  viewCurrency = code || 'USD';
  Charts.setCurrency(viewCurrency);
}
const money = (cents, currency = viewCurrency) =>
  cents == null ? '—' : (cents / 100).toLocaleString('en-US', { style: 'currency', currency });
const money0 = (cents, currency = viewCurrency) =>
  cents == null ? '—' : (cents / 100).toLocaleString('en-US', { style: 'currency', currency, maximumFractionDigits: 0 });
const pct = (x) => (x == null ? '—' : `${Math.round(x * 100)}%`);
const category = (c) =>
  c ? c.toLowerCase().replace(/_/g, ' ').replace(/^\w/, (s) => s.toUpperCase()) : 'Uncategorized';
const monthLabel = (m, long = false) =>
  new Date(`${m}-15T12:00:00`).toLocaleString('en-US', long ? { month: 'long', year: 'numeric' } : { month: 'short' });
const shortDate = (d) => {
  if (!d) return '—';
  const date = new Date(`${d}T12:00:00`);
  const sameYear = d.slice(0, 4) === today().slice(0, 4);
  return date.toLocaleDateString('en-US', sameYear ? { month: 'short', day: 'numeric' } : { month: 'short', day: 'numeric', year: 'numeric' });
};
const daysUntil = (d) => Math.round((new Date(`${d}T12:00:00`) - new Date(`${today()}T12:00:00`)) / 86400000);
const plural = (n, singular, pluralForm = `${singular}s`) => `${n.toLocaleString()} ${n === 1 ? singular : pluralForm}`;
const dueText = (d) => {
  const n = daysUntil(d);
  return n === 0 ? 'today' : n === 1 ? 'tomorrow' : n < 0 ? `${plural(-n, 'day')} ago` : `in ${plural(n, 'day')}`;
};

function today() {
  const d = new Date();
  return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
}
const addDays = (date, n) => {
  const d = new Date(`${date}T12:00:00`);
  d.setDate(d.getDate() + n);
  return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
};
const shiftMonth = (m, n) => {
  const [y, mo] = m.split('-').map(Number);
  const d = new Date(Date.UTC(y, mo - 1 + n, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
};
const monthEnd = (m) => {
  const [y, mo] = m.split('-').map(Number);
  return `${m}-${String(new Date(Date.UTC(y, mo, 0)).getUTCDate()).padStart(2, '0')}`;
};
const signedMoney0 = (cents) => `${cents >= 0 ? '+' : '−'}${money0(Math.abs(cents))}`;
const relativeSyncText = (iso) => {
  if (!iso) return null;
  const normalized = iso.includes('T') ? iso : `${iso.replace(' ', 'T')}Z`;
  const ms = Date.parse(normalized);
  if (!Number.isFinite(ms)) return null;
  const mins = Math.max(0, Math.round((Date.now() - ms) / 60000));
  if (mins < 2) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.round(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  const days = Math.round(hrs / 24);
  if (days === 1) return 'yesterday';
  if (days < 14) return `${days}d ago`;
  return shortDate(new Date(ms).toISOString().slice(0, 10));
};
const spanLabel = (startIso, endIso = today()) => {
  if (!startIso) return null;
  const days = Math.max(0, Math.round((Date.parse(`${endIso}T12:00:00Z`) - Date.parse(`${startIso}T12:00:00Z`)) / 86400000));
  if (days < 2) return 'Today';
  if (days < 45) return `${days}d`;
  const months = Math.max(1, Math.round(days / 30.44));
  if (months < 24) return `${months} mo`;
  const years = (months / 12).toFixed(months % 12 === 0 ? 0 : 1);
  return `${years} yr`;
};

function h(tag, attrs = {}, ...children) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === 'class') e.className = v;
    else if (k.startsWith('on')) e[k] = v;
    else if (k === 'text') e.textContent = v;
    else if (k === 'value') e.value = v;
    else if (k === 'checked') e.checked = Boolean(v);
    else e.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) if (c != null) e.append(c instanceof Node ? c : String(c));
  return e;
}

function icon(name, cls = 'icon') {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('class', cls);
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  use.setAttribute('href', `#i-${name}`);
  svg.append(use);
  return svg;
}

function cell(content, className) {
  const td = document.createElement('td');
  if (content instanceof Node) td.append(content);
  else td.textContent = content;
  if (className) td.className = className;
  return td;
}

function emptyRow(tbody, cols, text) {
  const td = cell(text, 'empty');
  td.colSpan = cols;
  tbody.replaceChildren(h('tr', {}, td));
}

// A stable color dot per spending category.
const CAT_COLORS = ['--s0', '--s1', '--s2', '--s3', '--s4', '--s5'];
// The common ones get their own, so the biggest categories never share a color.
const CAT_KNOWN = { RENT_AND_UTILITIES: '--s4', FOOD_AND_DRINK: '--s1', GENERAL_MERCHANDISE: '--s3', TRANSPORTATION: '--s0', GENERAL_SERVICES: '--s5', MEDICAL: '--s2', UNCATEGORIZED: '--muted' };
const catColor = (c) => {
  if (CAT_KNOWN[c]) return `var(${CAT_KNOWN[c]})`;
  let n = 0;
  for (const ch of c || '') n = (n * 31 + ch.charCodeAt(0)) >>> 0;
  return `var(${CAT_COLORS[n % CAT_COLORS.length]})`;
};

// Big numbers roll from their last value to the new one.
const lastShown = new Map();
function rollNumber(el, key, cents, fmt = money0) {
  const from = lastShown.get(key);
  lastShown.set(key, cents);
  if (from == null || from === cents || cents == null || reduceMotion()) {
    el.textContent = fmt(cents);
    return;
  }
  const start = performance.now();
  const duration = 650;
  const frame = (now) => {
    const t = Math.min(1, (now - start) / duration);
    const k = 1 - (1 - t) ** 4;
    el.textContent = fmt(Math.round(from + (cents - from) * k));
    if (t < 1 && el.isConnected) requestAnimationFrame(frame);
  };
  el.textContent = fmt(from);
  requestAnimationFrame(frame);
}

function stat(key, label, cents, sub, className = '', fmt = money0) {
  const value = h('strong');
  rollNumber(value, key, cents, fmt);
  return h('div', { class: `stat ${className}` }, h('span', { text: label }), value, sub ? h('small', {}, sub) : null);
}

function change(cur, prev) {
  if (!prev) return null;
  const diff = cur - prev;
  const c = diff / Math.abs(prev);
  if (!Number.isFinite(c)) return null;
  if (Math.abs(prev) < 5000 || Math.abs(c) >= 3) {
    if (Math.abs(diff) < 50) return { text: 'Unchanged', neutral: true, bad: false };
    return { text: `${diff > 0 ? '+' : '−'}${money0(Math.abs(diff))}`, bad: diff > 0, neutral: false };
  }
  const pctVal = Math.round(c * 100);
  if (pctVal === 0) return { text: 'Unchanged', neutral: true, bad: false };
  return { text: `${pctVal > 0 ? '↑' : '↓'} ${Math.abs(pctVal)}%`, bad: pctVal > 0, neutral: false };
}

// ---------------------------------------------------------------------------
// Talking to the server. GET answers are kept for a minute so going back and
// forth (or something prefetched) shows instantly; any change clears them.

const cache = new Map();
const CACHE_MS = 60_000;

async function request(path, body) {
  const res = await fetch(path, body === undefined ? {} : {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (res.status === 401) {
    location.replace('/login.html');
    throw new Error('Please sign in.');
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || data.help?.title || `Request failed (${res.status})`);
    err.status = res.status;
    err.code = data.code || null;
    err.outcome = data.outcome || null;
    err.data = data;
    throw err;
  }
  return data;
}

function api(path, body) {
  if (body !== undefined) {
    cache.clear();
    return request(path, body);
  }
  const hit = cache.get(path);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.promise;
  const person = Household.person;
  // An answer for the person picked before is the wrong one: ask again.
  const promise = request(Household.url(path)).then((data) => (person === Household.person ? data : api(path)));
  cache.set(path, { at: Date.now(), promise });
  promise.catch(() => cache.delete(path));
  return promise;
}
const prefetch = (path) => { api(path).catch(() => {}); };

/**
 * Reusable D9 step-up prompt (used by PR-07, PR-10, PR-12): asks for the
 * dashboard password in place, signs in via POST /login, and returns true when
 * verified or false if the user cancelled.
 */
async function promptStepUp(actionPhrase = 'to finish this change') {
  let promptText = `For your safety, enter your dashboard password again ${actionPhrase}.`;
  while (true) {
    const vals = await ask({
      title: 'Confirm your password',
      text: promptText,
      fields: [{ name: 'password', label: 'Dashboard password', type: 'password', placeholder: 'Enter password' }],
      ok: 'Continue',
    });
    if (!vals) return false;
    try {
      const res = await fetch('/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: vals.password }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok) return true;
      promptText = data.error || 'That password did not work. Try again.';
    } catch {
      promptText = 'Could not reach the dashboard. Check the connection and try again.';
    }
  }
}

/**
 * Sends a JSON POST and, if the server answers 403 REAUTH_REQUIRED (D9),
 * prompts for the password in place and retries the exact same request
 * without making the user retype their form inputs.
 */
async function apiWithStepUp(path, body, { actionPhrase } = {}) {
  try {
    return await api(path, body);
  } catch (err) {
    if (err?.status === 403 && err?.code === 'REAUTH_REQUIRED') {
      const ok = await promptStepUp(actionPhrase);
      if (!ok) {
        const cancelErr = new Error('Cancelled.');
        cancelErr.cancelled = true;
        throw cancelErr;
      }
      return api(path, body);
    }
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Toasts and dialogs (instead of the browser's alert/confirm/prompt)

/** `action` ({ label, run }) adds a button to the message, such as Undo. */
function showMessage(text, isError = false, action = null) {
  if (!text) return;
  const box = $('toasts');
  const isPhone = window.matchMedia('(max-width: 720px)').matches;
  const close = () => {
    toast.classList.add('leaving');
    setTimeout(() => toast.remove(), 200);
  };
  const toast = h('div', { class: `toast${isError ? ' error' : ''}`, role: isError ? 'alert' : null },
    icon(isError ? 'alert' : 'check'), h('p', { text }),
    action ? h('button', { type: 'button', class: 'toast-action', text: action.label, onclick: () => { close(); action.run(); } }) : null,
    h('button', { type: 'button', 'aria-label': 'Dismiss', onclick: close }, icon('x')));
  box.append(toast);
  const maxToasts = isPhone ? 1 : 3;
  while (box.children.length > maxToasts) box.firstChild.remove();
  const duration = isError ? (isPhone ? 5500 : 9000) : action ? 9000 : 4500;
  setTimeout(close, duration);
}

/**
 * Asks a question in a dialog. `fields`: [{ name, label, type, value,
 * inputmode, placeholder }]. Resolves to the field values, true (no fields),
 * or null when cancelled.
 */
const skipLink = document.querySelector('.skip');
if (skipLink) {
  skipLink.addEventListener('click', (e) => {
    e.preventDefault();
    const main = $('main');
    main.focus();
    main.scrollIntoView({ block: 'start' });
  });
}

$('ask-cancel')?.addEventListener('click', () => $('ask').close('cancel'));

let activeAskCleanup = null;
const heldConfirmKeys = new Set();
window.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' || e.key === ' ') heldConfirmKeys.add(e.key);
}, true);
window.addEventListener('keyup', (e) => {
  heldConfirmKeys.delete(e.key);
}, true);
window.addEventListener('blur', () => heldConfirmKeys.clear());

function ask({ title, text = '', warning = '', fields = [], ok = 'OK', danger = false, onSubmit = null }) {
  activeAskCleanup?.();
  const dlg = $('ask');
  const form = dlg.querySelector('form');
  const errEl = $('ask-error');
  const okBtn = $('ask-ok');
  const opener = document.activeElement;
  const waitingForRelease = new Set(heldConfirmKeys);
  $('ask-title').textContent = title;
  $('ask-text').textContent = text;
  $('ask-text').hidden = !text;
  if (errEl) { errEl.textContent = ''; errEl.hidden = true; }
  okBtn.textContent = ok;
  okBtn.disabled = false;
  okBtn.className = danger ? 'primary danger-fill' : 'primary';
  const fieldNodes = [];
  if (warning) fieldNodes.push(h('div', { class: 'ask-warn', role: 'note', text: warning }));
  for (const f of fields) {
    if (f.type === 'select') {
      const sel = h('select', { name: f.name, required: f.required !== false },
        (f.options || []).map((opt) => h('option', { value: opt.value, text: opt.label })));
      if (f.value != null) sel.value = String(f.value);
      fieldNodes.push(h('label', { class: 'field' }, f.label, sel));
    } else if (f.type === 'radio') {
      const fs = h('fieldset', { class: 'ask-radios' },
        f.label ? h('legend', { text: f.label }) : null,
        ...(f.options || []).map((opt, idx) => h('label', { class: 'ask-radio-opt' },
          h('input', {
            type: 'radio',
            name: f.name,
            value: opt.value,
            checked: f.value != null ? String(f.value) === String(opt.value) : idx === 0,
          }),
          h('strong', { text: opt.label }),
          opt.desc ? h('small', { text: opt.desc }) : null)));
      fieldNodes.push(fs);
    } else if (f.type === 'checkbox') {
      fieldNodes.push(h('label', { class: 'ask-check' }, h('input', { type: 'checkbox', name: f.name, checked: Boolean(f.value) }), f.label));
    } else {
      fieldNodes.push(h('label', { class: 'field' }, f.label,
        h('input', {
          name: f.name,
          type: f.type || 'text',
          value: f.value ?? '',
          inputmode: f.inputmode,
          placeholder: f.placeholder,
          maxlength: f.maxlength,
          required: f.required !== false,
        })));
    }
  }
  $('ask-fields').replaceChildren(...fieldNodes);
  dlg.returnValue = '';
  dlg.showModal();
  (dlg.querySelector('#ask-fields input:not([type=radio]), #ask-fields select, #ask-fields input[type=radio]:checked') || okBtn).focus();
  return new Promise((resolve) => {
    let submittedResult;
    let submitting = false;
    const readValues = () => (!fields.length ? true : Object.fromEntries(fields.map((f) => {
      if (f.type === 'radio') {
        const checked = dlg.querySelector(`input[type="radio"][name="${f.name}"]:checked`);
        return [f.name, checked ? checked.value : ''];
      }
      const input = dlg.querySelector(`[name="${f.name}"]`);
      return [f.name, f.type === 'checkbox' ? input.checked : input.value];
    })));
    const onFormSubmit = async (e) => {
      if (!onSubmit) return;
      e.preventDefault();
      if (submitting) return;
      submitting = true;
      if (errEl) { errEl.textContent = ''; errEl.hidden = true; }
      okBtn.disabled = true;
      okBtn.classList.add('busy');
      try {
        const values = readValues();
        submittedResult = await onSubmit(values);
        dlg.close('ok');
      } catch (err) {
        if (errEl) {
          errEl.textContent = err?.message || 'Could not save.';
          errEl.hidden = false;
        }
        (dlg.querySelector('#ask-fields input:not([type=radio]), #ask-fields select') || okBtn).focus();
      } finally {
        submitting = false;
        okBtn.disabled = false;
        okBtn.classList.remove('busy');
      }
    };
    const onKeyDown = (e) => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      if (e.target === $('ask-cancel')) return;
      if (e.repeat || waitingForRelease.has(e.key)) {
        e.preventDefault();
        e.stopPropagation();
      }
    };
    const onKeyUp = (e) => {
      waitingForRelease.delete(e.key);
    };
    const onBlur = () => {
      waitingForRelease.clear();
    };
    const detach = () => {
      form?.removeEventListener('submit', onFormSubmit);
      dlg.removeEventListener('close', onClose);
      dlg.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('keyup', onKeyUp, true);
      window.removeEventListener('blur', onBlur);
    };
    const onClose = () => {
      // Ignore a stale queued 'close' event from a prior dialog close if a new dialog is already open.
      if (dlg.open) return;
      detach();
      if (activeAskCleanup === cleanup) activeAskCleanup = null;
      if (
        opener &&
        opener.isConnected &&
        typeof opener.focus === 'function' &&
        (!document.activeElement || document.activeElement === document.body || dlg.contains(document.activeElement))
      ) {
        opener.focus();
      }
      if (dlg.returnValue !== 'ok') return resolve(null);
      if (onSubmit) return resolve(submittedResult === undefined ? true : submittedResult);
      resolve(readValues());
    };
    const cleanup = () => {
      detach();
      resolve(null);
    };
    activeAskCleanup = cleanup;
    form?.addEventListener('submit', onFormSubmit);
    dlg.addEventListener('close', onClose);
    dlg.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('keyup', onKeyUp, true);
    window.addEventListener('blur', onBlur);
  });
}

async function busy(button, fn) {
  const hadFocus = document.activeElement === button;
  button.classList.add('busy');
  button.disabled = true;
  try {
    return await fn();
  } finally {
    button.classList.remove('busy');
    button.disabled = false;
    if (hadFocus && button.isConnected && !button.hidden && (!document.activeElement || document.activeElement === document.body)) {
      button.focus();
    }
  }
}

// ---------------------------------------------------------------------------
// Theme: match the device, or always light / dark.

function applyThemeButtons() {
  let t = 'system';
  try { t = localStorage.getItem('theme') || 'system'; } catch { /* ignore */ }
  for (const b of document.querySelectorAll('[data-theme-set]')) b.setAttribute('aria-checked', String(b.dataset.themeSet === t));
}
function setTheme(t) {
  const apply = () => {
    if (t === 'system') delete document.documentElement.dataset.theme;
    else document.documentElement.dataset.theme = t;
    try {
      if (t === 'system') localStorage.removeItem('theme');
      else localStorage.setItem('theme', t);
    } catch { /* private mode */ }
    applyThemeButtons();
  };
  if (document.startViewTransition && !reduceMotion()) document.startViewTransition(apply).ready.catch(() => {});
  else apply();
}
for (const b of document.querySelectorAll('[data-theme-set]')) b.onclick = () => setTheme(b.dataset.themeSet);
applyThemeButtons();

// ---------------------------------------------------------------------------
// Experience mode: 'simple' (default) vs. 'advanced', saved in ui_settings.

const EXPERIENCE_MODE_KEY = 'experience-mode';
const layoutKeyForMode = (mode) => (mode === 'advanced' ? 'overview-layout-advanced' : 'overview-layout');
let experienceMode = document.documentElement.dataset.experienceMode === 'advanced' ? 'advanced' : 'simple';
const layoutCache = { simple: null, advanced: null };

function normalizeExperienceMode(value) {
  const mode = typeof value === 'string' ? value : value?.mode;
  return mode === 'advanced' ? 'advanced' : 'simple';
}

function applyExperienceModeButtons() {
  document.documentElement.dataset.experienceMode = experienceMode;
  for (const b of document.querySelectorAll('[data-mode-set]')) {
    b.setAttribute('aria-pressed', String(b.dataset.modeSet === experienceMode));
  }
}

let experienceModeSeq = 0;

async function loadExperienceMode() {
  const seq = ++experienceModeSeq;
  let loaded = 'simple';
  try {
    const { value } = await request(`/api/ui-settings/${EXPERIENCE_MODE_KEY}`);
    loaded = normalizeExperienceMode(value);
  } catch {
    loaded = 'simple';
  }
  if (seq !== experienceModeSeq) return;
  experienceMode = loaded;
  applyExperienceModeButtons();
}

function setExperienceMode(nextMode, { persist = true, announce = false } = {}) {
  const target = nextMode === 'advanced' ? 'advanced' : 'simple';
  if (target === experienceMode) return;
  experienceModeSeq += 1;
  flushSaveLayout();
  layoutCache[experienceMode] = structuredClone(layout);
  experienceMode = target;
  applyExperienceModeButtons();

  if (layoutCache[target]) {
    layout = structuredClone(layoutCache[target]);
    applyLayout();
  } else {
    loadLayout(target);
  }

  if (persist) {
    request(`/api/ui-settings/${EXPERIENCE_MODE_KEY}`, { value: { mode: target } })
      .catch((err) => showMessage(`Couldn't save view mode: ${err.message}`, true));
  }
  if (announce) {
    showMessage(`Switched to ${target === 'advanced' ? 'Advanced' : 'Simple'} view.`);
  }
}

for (const b of document.querySelectorAll('[data-mode-set]')) {
  b.onclick = () => setExperienceMode(b.dataset.modeSet);
  b.addEventListener('keydown', (e) => {
    const keys = ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'];
    if (!keys.includes(e.key)) return;
    e.preventDefault();
    const buttons = [...b.closest('.mode-switch').querySelectorAll('[data-mode-set]')];
    const i = buttons.indexOf(b);
    const dir = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : -1;
    const next = buttons[(i + dir + buttons.length) % buttons.length];
    next.focus();
    setExperienceMode(next.dataset.modeSet);
  });
}
for (const b of document.querySelectorAll('[data-switch-mode]')) {
  b.onclick = () => setExperienceMode(b.dataset.switchMode, { announce: true });
}
applyExperienceModeButtons();

// ---------------------------------------------------------------------------
// Account pickers (all, all cards, a group, or one account)

const accountName = (id) => meta.accounts.find((a) => a.id === Number(id))?.display_name ?? `Account ${id}`;

function scopeQuery(scope, params = new URLSearchParams()) {
  if (!scope || scope === 'all') return params;
  if (scope === 'cards' || scope === 'cash') params.set('scope', scope);
  else {
    const [kind, id] = scope.split(':');
    if (kind === 'group') params.set('group', id);
    if (kind === 'acct') params.set('accounts', id);
  }
  return params;
}

function scopeLabel(scope) {
  if (!scope || scope === 'all') return 'All accounts';
  if (scope === 'cards') return 'All cards';
  if (scope === 'cash') return 'Bank accounts';
  const [kind, id] = scope.split(':');
  if (kind === 'group') return meta.groups.find((g) => g.id === Number(id))?.name ?? 'Group';
  return accountName(id);
}

function fillScopeSelect(select, value, { cardsOnly = false } = {}) {
  const opts = [];
  if (!cardsOnly) opts.push(h('option', { value: 'all', text: 'All accounts' }));
  opts.push(h('option', { value: 'cards', text: 'All cards' }));
  if (!cardsOnly) opts.push(h('option', { value: 'cash', text: 'Bank accounts (checking & savings)' }));
  const accounts = meta.accounts.filter(Household.includes);
  const groups = meta.groups.filter(Household.includesGroup);
  if (groups.length) {
    opts.push(h('optgroup', { label: 'Your groups' },
      groups.map((g) => h('option', { value: `group:${g.id}`, text: g.name }))));
  }
  const cards = accounts.filter((a) => a.is_card);
  if (cards.length) {
    opts.push(h('optgroup', { label: 'Cards' }, cards.map((a) => h('option', { value: `acct:${a.id}`, text: a.display_name }))));
  }
  const others = accounts.filter((a) => !a.is_card);
  if (others.length && !cardsOnly) {
    opts.push(h('optgroup', { label: 'Other accounts' }, others.map((a) => h('option', { value: `acct:${a.id}`, text: a.display_name }))));
  }
  select.replaceChildren(...opts);
  select.value = value || (cardsOnly ? 'cards' : 'all');
  if (select.value === '') select.value = cardsOnly ? 'cards' : 'all';
}

// ---------------------------------------------------------------------------
// Routing

const VIEW_TITLES = {
  overview: 'Overview', transactions: 'Transactions', reports: 'Reports', calendar: 'Calendar', payday: 'Until payday', budget: 'Budget', goals: 'Goals', briefing: 'Weekly briefing', categories: 'Categories', interest: 'Interest & fees', accounts: 'Accounts', account: 'Account', cards: 'Names & groups',
  assets: 'Assets & home', credit: 'Credit profile', loans: 'Loans & gifts', investments: 'Investments', import: 'Import', settings: 'Banks & sync', diagnostics: 'Diagnostics',
};

function parseHash() {
  const raw = location.hash.replace(/^#\/?/, '');
  const [view, query = ''] = raw.split('?');
  return { view: view || 'overview', params: new URLSearchParams(query) };
}

function hashFor(view, params = {}) {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v != null && v !== '' && v !== false) q.set(k, v);
  return `#/${view}${q.toString() ? `?${q}` : ''}`;
}

function go(view, params = {}, { replace = false } = {}) {
  const hash = hashFor(view, params);
  if (replace) {
    history.replaceState(null, '', hash);
    route();
  } else {
    location.hash = hash;
  }
}

const VIEWS = {
  overview: renderOverview,
  transactions: Transactions.render,
  reports: renderReports,
  calendar: renderCalendar,
  payday: renderPayday,
  budget: renderBudget,
  briefing: renderBriefing,
  goals: renderGoals,
  categories: renderCategories,
  interest: renderInterest,
  accounts: Accounts.renderAll,
  account: Accounts.renderOne,
  cards: renderCards,
  assets: renderAssets,
  credit: renderCredit,
  loans: renderLoans,
  investments: renderInvestments,
  import: renderImport,
  settings: renderSettings,
  diagnostics: renderDiagnostics,
};

let currentView = null;
let routeToken = 0;

async function route() {
  const { view, params } = parseHash();
  const canDiagnostics = Boolean(status?.capabilities?.diagnostics);
  const name = VIEWS[view] && (view !== 'diagnostics' || canDiagnostics) ? view : 'overview';
  const token = ++routeToken;
  const switching = currentView !== name;
  const show = () => {
    for (const v of document.querySelectorAll('.view')) v.hidden = v.dataset.view !== name;
    Nav.draw(name);
    $('topbar-title').textContent = VIEW_TITLES[name];
    document.title = `${VIEW_TITLES[name]} · Finances`;
    $('env-note').hidden = name !== 'settings';
    if (name !== 'overview') setEditing(false);
    if (name !== 'reports') clearTimeout(reportTypeTimer);
    if (name !== 'transactions') Transactions.leave();
    if (name !== 'account') Accounts.leave();
    if (name !== 'settings' && mcpUi.newToken) mcpUi.newToken = null;
  };
  if (switching && document.startViewTransition && !reduceMotion() && currentView) {
    const vt = document.startViewTransition(show);
    vt.ready.catch(() => {});
    vt.finished.catch(() => {});
    await vt.updateCallbackDone.catch(show);
  } else show();
  if (switching) {
    window.scrollTo({ top: 0 });
    if (name === 'diagnostics') $('dg-heading')?.focus({ preventScroll: true });
  }
  currentView = name;
  Household.draw(name, params);
  Accounts.drawMenu(name, params);
  if (!['overview', 'transactions', 'reports'].includes(name)) setViewCurrency(Household.currency());
  const viewEl = document.querySelector(`.view[data-view="${name}"]`);
  viewEl.classList.add('loading');
  viewEl.setAttribute('aria-busy', 'true');
  try {
    await VIEWS[name](params);
  } catch (err) {
    if (token === routeToken) showMessage(err.message, true);
  } finally {
    if (token === routeToken) {
      viewEl.classList.remove('loading');
      viewEl.removeAttribute('aria-busy');
    }
  }
}

async function loadMeta() {
  cache.delete('/api/meta');
  meta = await api('/api/meta');
}

// Phone tables: label each cell with its column name so rows can stack.
new MutationObserver((mutations) => {
  const bodies = new Set();
  for (const m of mutations) {
    const tb = m.target.closest?.('tbody') ?? (m.target.tagName === 'TBODY' ? m.target : null);
    if (tb) bodies.add(tb);
  }
  for (const tb of bodies) {
    const heads = [...(tb.closest('table')?.querySelectorAll('thead th') ?? [])].map((th) => th.textContent.trim());
    for (const tr of tb.rows) [...tr.cells].forEach((td, i) => { if (!td.dataset.label) td.dataset.label = heads[i] ?? ''; });
  }
}).observe(document.querySelector('main'), { childList: true, subtree: true });

// ---------------------------------------------------------------------------
// Overview: a grid of panels you can reorder, resize, hide and add back.

const WIDGETS = {
  balance: 'Balances', insights: 'Heads-up', month: 'Cash flow (30 days)', networth: 'Net worth & account timeline',
  accounts: 'Accounts', recent: 'Recent activity', trend: '12-month cash flow',
  categories: 'Spending by category (30d)', merchants: 'Top merchants (30d)', cards: 'Cards',
  credit: 'Credit', upcoming: 'Upcoming payments', loans: 'Loans & gifts',
  attention: 'Needs attention', keys: 'Key numbers', flow: 'Where your money went',
  payday: 'OK until payday', budget: 'Budget', goals: 'Goals and cushion', briefing: 'Weekly briefing', investments: 'Investments',
};
// Home fits one screen: net worth, what needs attention, three numbers and where
// the money went. Advanced view adds the details below; the rest waits in Customize.
const HOME_TOP = [
  { id: 'balance', size: 'two-thirds' },
  { id: 'attention', size: 'third' },
  { id: 'keys', size: 'full' },
  { id: 'flow', size: 'full' },
];
const HOME_DETAILS = [
  { id: 'insights', size: 'full' },
  { id: 'month', size: 'full' },
  { id: 'networth', size: 'full' },
  { id: 'accounts', size: 'full' },
  { id: 'recent', size: 'full' },
  { id: 'trend', size: 'full' },
  { id: 'categories', size: 'half' },
  { id: 'merchants', size: 'half' },
  { id: 'credit', size: 'half' },
  { id: 'upcoming', size: 'half' },
  { id: 'loans', size: 'half' },
  { id: 'investments', size: 'half' },
];
const HOME_EXTRAS = [
  { id: 'briefing', size: 'full', hidden: true },
  { id: 'payday', size: 'full', hidden: true },
  { id: 'budget', size: 'full', hidden: true },
  { id: 'goals', size: 'full', hidden: true },
  { id: 'cards', size: 'full', hidden: true },
];
const defaultLayout = (mode = experienceMode) => structuredClone([...HOME_TOP,
  ...HOME_DETAILS.map((w) => (mode === 'advanced' ? w : { ...w, hidden: true })), ...HOME_EXTRAS]);
const SIZES = [['third', '⅓'], ['half', '½'], ['two-thirds', '⅔'], ['full', 'Full']];
let layout = defaultLayout();
/** Whether each view still has a layout arranged before the one-screen Home. */
const oldLayout = { simple: false, advanced: false };
let editing = false;

function normalizeLayout(saved, mode) {
  if (!Array.isArray(saved?.widgets)) return defaultLayout(mode);
  const seen = new Set();
  const out = [];
  for (const w of saved.widgets) {
    if (!WIDGETS[w?.id] || seen.has(w.id)) continue;
    seen.add(w.id);
    out.push({ id: w.id, size: SIZES.some(([s]) => s === w.size) ? w.size : 'full', hidden: Boolean(w.hidden) });
  }
  // Alerts were always on top before they became a panel.
  if (!seen.has('attention')) out.unshift({ id: 'attention', size: 'full' });
  // Panels added in a later version wait under Customize, so an arranged page stays as it was.
  for (const w of defaultLayout(mode)) if (w.id !== 'attention' && !seen.has(w.id)) out.push({ ...w, hidden: true });
  return out;
}

async function loadLayout(mode = experienceMode) {
  const key = layoutKeyForMode(mode);
  let loaded;
  try {
    const { value } = await request(`/api/ui-settings/${key}`);
    loaded = normalizeLayout(value, mode);
    oldLayout[mode] = Array.isArray(value?.widgets) && !value.version;
  } catch {
    loaded = defaultLayout(mode);
  }
  layoutCache[mode] = structuredClone(loaded);
  if (mode === experienceMode) {
    layout = loaded;
    applyLayout();
  }
}

// Until the new layout is taken or turned down, an old one is saved without a version.
const layoutValue = (mode, widgets) => (oldLayout[mode] ? { widgets } : { version: Home.LAYOUT_VERSION, widgets });

let saveTimer;
let pendingSaveMode = null;
function flushSaveLayout() {
  if (!saveTimer) return;
  clearTimeout(saveTimer);
  saveTimer = null;
  const mode = pendingSaveMode || experienceMode;
  pendingSaveMode = null;
  const snapshot = structuredClone(layout);
  layoutCache[mode] = snapshot;
  request(`/api/ui-settings/${layoutKeyForMode(mode)}`, { value: layoutValue(mode, snapshot) })
    .catch((err) => showMessage(`Couldn't save the layout: ${err.message}`, true));
}

function saveLayout() {
  layoutCache[experienceMode] = structuredClone(layout);
  pendingSaveMode = experienceMode;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    saveTimer = null;
    const mode = pendingSaveMode || experienceMode;
    pendingSaveMode = null;
    const snapshot = structuredClone(layoutCache[mode] || layout);
    request(`/api/ui-settings/${layoutKeyForMode(mode)}`, { value: layoutValue(mode, snapshot) })
      .catch((err) => showMessage(`Couldn't save the layout: ${err.message}`, true));
  }, 400);
}

/** Shows the new layout to someone who arranged the old one. Nothing is saved until they choose. */
function offerNewLayout() {
  const mode = experienceMode;
  const mine = structuredClone(layout);
  const show = (next) => {
    flip(() => { layout = structuredClone(next); applyLayout(); });
    route();
  };
  Home.offer({
    old: oldLayout[mode] && !editing && meta.accounts.length > 0,
    mode,
    preview: (on) => show(on ? defaultLayout(mode) : mine),
    keep: (useNew) => {
      oldLayout[mode] = false;
      if (!useNew) layout = structuredClone(mine);
      saveLayout();
      $('ov-new-layout').hidden = true;
      showMessage(useNew ? 'Home has the new layout now.' : 'Your layout stays as it is.');
    },
  });
}

/** Hidden in Customize, unless one account or group is picked and the panel is about that. */
const panelHidden = (id) => Boolean(layout.find((w) => w.id === id)?.hidden)
  && !(!editing && lastOverviewScope && lastOverviewScope !== 'all' && Home.FOCUS.has(id));

const widgetEl = (id) => document.querySelector(`#ov-grid > [data-widget="${id}"]`);

function applyLayout() {
  const grid = $('ov-grid');
  for (const w of layout) {
    const el = widgetEl(w.id);
    if (!el) continue;
    el.dataset.size = w.size;
    el.hidden = panelHidden(w.id) || (el.dataset.empty === 'true' && !editing);
    grid.append(el);
  }
  renderTray();
}

// Animates every panel from where it was to where it is now (FLIP).
function flip(change) {
  const els = [...$('ov-grid').children];
  const before = new Map(els.map((el) => [el, el.getBoundingClientRect()]));
  change();
  if (reduceMotion()) return;
  for (const el of $('ov-grid').children) {
    const a = before.get(el);
    if (!a || el.hidden || el.classList.contains('dragging')) continue;
    const b = el.getBoundingClientRect();
    const dx = a.left - b.left;
    const dy = a.top - b.top;
    const sx = a.width / (b.width || 1);
    if (!dx && !dy && sx === 1) continue;
    el.animate([
      { transformOrigin: 'top left', transform: `translate(${dx}px, ${dy}px) scaleX(${sx})` },
      { transformOrigin: 'top left', transform: 'none' },
    ], { duration: 360, easing: 'cubic-bezier(0.16, 1, 0.3, 1)' });
  }
}

function setEditing(on) {
  if (editing === on) return;
  editing = on;
  const grid = $('ov-grid');
  $('ov-editbar').hidden = !on;
  $('ov-edit').hidden = on;
  grid.classList.toggle('editing', on);
  for (const el of grid.querySelectorAll(':scope > .widget')) {
    el.querySelector(':scope > .widget-tools')?.remove();
    if (on) el.prepend(widgetTools(el));
  }
  applyLayout();
}

function widgetTools(el) {
  const id = el.dataset.widget;
  const entry = () => layout.find((w) => w.id === id);
  const grip = h('button', { type: 'button', class: 'grip', 'aria-label': `Move ${WIDGETS[id]}. Use arrow keys to move.`, title: 'Drag to move' }, icon('grip'));
  grip.addEventListener('pointerdown', (e) => startDrag(el, e));
  grip.addEventListener('keydown', (e) => {
    const dir = { ArrowUp: -1, ArrowLeft: -1, ArrowDown: 1, ArrowRight: 1 }[e.key];
    if (!dir) return;
    e.preventDefault();
    moveBy(id, dir);
    grip.focus();
  });
  const sizes = h('div', { class: 'size-pick', role: 'group', 'aria-label': 'Width' }, SIZES.map(([size, label]) =>
    h('button', { type: 'button', 'aria-pressed': String(entry().size === size), 'aria-label': `Width ${size.replace('-', ' ')}`, text: label,
      onclick: (e) => {
        flip(() => { entry().size = size; el.dataset.size = size; });
        for (const b of e.currentTarget.parentElement.children) b.setAttribute('aria-pressed', String(b === e.currentTarget));
        saveLayout();
      } })));
  const remove = h('button', { type: 'button', class: 'remove', 'aria-label': `Hide ${WIDGETS[id]}`, title: 'Hide' }, icon('eye-off'));
  remove.onclick = () => {
    flip(() => { entry().hidden = true; el.hidden = true; });
    renderTray();
    saveLayout();
  };
  return h('div', { class: 'widget-tools' }, grip, h('span', { class: 'title', text: WIDGETS[id] }), sizes, remove);
}

function renderTray() {
  const hidden = layout.filter((w) => w.hidden);
  $('ov-tray').replaceChildren(...hidden.map((w) => h('button', { type: 'button', class: 'ghost', onclick: () => {
    flip(() => {
      w.hidden = false;
      const el = widgetEl(w.id);
      el.hidden = false;
      // A panel you add back goes to the top, where you'll see it.
      layout = [w, ...layout.filter((x) => x !== w)];
      $('ov-grid').prepend(el);
    });
    renderTray();
    saveLayout();
    route();
  } }, icon('plus'), WIDGETS[w.id])));
  if (hidden.length) $('ov-tray').prepend(h('span', { class: 'muted', text: 'Add back:', style: 'align-self:center;font-size:13px' }));
}

function syncLayoutFromDom() {
  const order = [...$('ov-grid').querySelectorAll(':scope > .widget')].map((el) => el.dataset.widget);
  layout.sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
  saveLayout();
}

function moveBy(id, dir) {
  const visible = [...$('ov-grid').querySelectorAll(':scope > .widget:not([hidden])')];
  const i = visible.findIndex((el) => el.dataset.widget === id);
  const target = visible[i + dir];
  if (!target) return;
  flip(() => (dir < 0 ? target.before(visible[i]) : target.after(visible[i])));
  syncLayoutFromDom();
}

function startDrag(el, e) {
  if (e.button !== 0) return;
  e.preventDefault();
  const grid = $('ov-grid');
  const rect = el.getBoundingClientRect();
  const slot = h('div', { class: 'drop-slot', 'data-size': el.dataset.size, style: `height:${rect.height}px` });
  const off = { x: e.clientX - rect.left, y: e.clientY - rect.top };
  el.before(slot);
  Object.assign(el.style, { position: 'fixed', left: `${rect.left}px`, top: `${rect.top}px`, width: `${rect.width}px`, margin: '0' });
  el.classList.add('dragging');
  if (!reduceMotion()) el.animate([{ transform: 'scale(1)' }, { transform: 'scale(1.015)' }], { duration: 160, fill: 'forwards' });
  let last = { x: e.clientX, y: e.clientY };
  let scrollRaf = null;

  const place = (x, y) => {
    el.style.left = `${x - off.x}px`;
    el.style.top = `${y - off.y}px`;
    const under = document.elementFromPoint(x, y)?.closest('#ov-grid > .widget:not(.dragging)');
    if (!under) return;
    const r = under.getBoundingClientRect();
    const sameRow = r.width < grid.clientWidth * 0.9;
    const after = sameRow ? x > r.left + r.width / 2 : y > r.top + r.height / 2;
    const ref = after ? under.nextElementSibling : under;
    if (ref === slot || (after ? under.nextElementSibling === slot : under.previousElementSibling === slot)) return;
    flip(() => grid.insertBefore(slot, ref));
  };
  const autoscroll = () => {
    const edge = 70;
    const v = last.y < edge ? -12 : last.y > window.innerHeight - edge ? 12 : 0;
    if (v) {
      window.scrollBy(0, v);
      place(last.x, last.y);
    }
    scrollRaf = requestAnimationFrame(autoscroll);
  };
  scrollRaf = requestAnimationFrame(autoscroll);

  const move = (ev) => {
    last = { x: ev.clientX, y: ev.clientY };
    place(ev.clientX, ev.clientY);
  };
  const end = () => {
    cancelAnimationFrame(scrollRaf);
    window.removeEventListener('pointermove', move);
    window.removeEventListener('pointerup', end);
    window.removeEventListener('pointercancel', end);
    const from = el.getBoundingClientRect();
    el.getAnimations().forEach((a) => a.cancel());
    el.classList.remove('dragging');
    el.removeAttribute('style');
    slot.replaceWith(el);
    const to = el.getBoundingClientRect();
    if (!reduceMotion()) {
      el.animate([
        { transform: `translate(${from.left - to.left}px, ${from.top - to.top}px) scale(1.015)` },
        { transform: 'none' },
      ], { duration: 320, easing: 'cubic-bezier(0.16, 1, 0.3, 1)' });
    }
    syncLayoutFromDom();
  };
  window.addEventListener('pointermove', move);
  window.addEventListener('pointerup', end);
  window.addEventListener('pointercancel', end);
}

$('ov-edit').onclick = () => setEditing(true);
$('ov-done').onclick = () => setEditing(false);
$('ov-reset').onclick = async () => {
  const ok = await ask({ title: 'Reset the layout?', text: 'Puts every panel back where it started, on your phone and laptop.', ok: 'Reset' });
  if (!ok) return;
  flip(() => {
    layout = defaultLayout();
    applyLayout();
  });
  for (const el of $('ov-grid').querySelectorAll(':scope > .widget')) {
    el.querySelector(':scope > .widget-tools')?.remove();
    el.prepend(widgetTools(el));
  }
  saveLayout();
};

const overviewUrl = (scope = 'all') => {
  const q = scopeQuery(scope);
  const qs = q.toString();
  return qs ? `/api/overview?${qs}` : '/api/overview';
};

const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
let lastOverviewScope = null;

const ACCOUNT_GROUPS = [
  { key: 'cash', label: 'Cash' },
  { key: 'credit_cards', label: 'Credit cards' },
  { key: 'investments', label: 'Investments' },
  { key: 'assets', label: 'Real estate & assets', match: (g) => g === 'real_estate' || g === 'other_assets' },
  { key: 'loans', label: 'Loans' },
];

async function renderOverview(params) {
  const scope = params.get('scope') || 'all';
  const curMonth = today().slice(0, 7);
  const rawMonth = params.get('month');
  // Legacy month bookmarks route cleanly to Reports, where date browsing lives.
  if (rawMonth) {
    if (MONTH_RE.test(rawMonth) && rawMonth <= curMonth) {
      go('reports', {
        range: 'custom',
        from: `${rawMonth}-01`,
        to: rawMonth === curMonth ? today() : monthEnd(rawMonth),
        scope,
      }, { replace: true });
      return;
    }
    history.replaceState(null, '', hashFor('overview', { scope: scope === 'all' ? null : scope }));
  }

  fillScopeSelect($('ov-scope'), scope);
  $('ov-scope').onchange = (e) => go('overview', { scope: e.target.value });

  const titleEl = $('ov-title');
  if (titleEl) {
    titleEl.textContent = scope === 'all' ? 'Overview' : scopeLabel(scope);
    titleEl.classList.toggle('sr-only', scope === 'all'); // the tab above already says it
  }
  // Quick chips: all, all cards, your groups, then accounts.
  const chips = [
    ['all', 'All'], ['cards', 'All cards'],
    ...meta.groups.filter(Household.includesGroup).map((g) => [`group:${g.id}`, g.name]),
    ...meta.accounts.filter(Household.includes).map((a) => [`acct:${a.id}`, a.display_name]),
  ];
  $('ov-chips').replaceChildren(...chips.map(([value, label]) => {
    const b = h('button', { type: 'button', class: `chip${value === scope ? ' active' : ''}`, text: label, 'aria-pressed': String(value === scope),
      onclick: () => go('overview', { scope: value }) });
    const warm = () => prefetch(overviewUrl(value));
    b.addEventListener('pointerenter', warm);
    b.addEventListener('focus', warm);
    return b;
  }));

  const [o, soon, attention] = await Promise.all([api(overviewUrl(scope)), api(upcomingUrl(scope)).catch(() => null), loadAttention(scope)]);
  // Sync chart account focus when the Overview scope changes to/from a specific account.
  if (scope !== lastOverviewScope) {
    lastOverviewScope = scope;
    nwState.accountId = scope.startsWith('acct:') ? scope.slice(5) : '';
    if ($('nw-account')) $('nw-account').value = nwState.accountId;
  }
  applyLayout();

  setViewCurrency(o.currency);
  await Welcome.render(o, scope);
  Welcome.renderLeftOut($('ov-currency'), o);
  drawAttention(attention);
  const syncBtn = $('ov-sync');
  if (syncBtn) {
    const hasPlaid = Boolean(status?.plaidEnabled || (o.connections?.length > 0));
    syncBtn.hidden = !hasPlaid;
    syncBtn.disabled = !(o.connections?.length > 0);
    syncBtn.onclick = (e) => syncNow(e.currentTarget);
  }

  // Live freshness header subtitle
  const liveMeta = $('ov-live-meta');
  if (liveMeta) {
    const ss = o.sync_status || {};
    const acctList = o.accounts || [];
    if (ss.needs_attention_count > 0) {
      liveMeta.replaceChildren(
        h('span', { class: 'live-dot warn', 'aria-hidden': 'true' }),
        `${plural(ss.needs_attention_count, 'bank')} need${ss.needs_attention_count === 1 ? 's' : ''} a fresh login · `,
        h('a', { href: '#/settings', text: 'Reconnect' })
      );
    } else if (ss.last_synced_at) {
      const ago = relativeSyncText(ss.last_synced_at);
      const span = ss.earliest_transaction_date ? ` · history from ${shortDate(ss.earliest_transaction_date)}` : '';
      liveMeta.replaceChildren(
        h('span', { class: 'live-dot ok', 'aria-hidden': 'true' }),
        `Live · Synced ${ago || 'recently'}${span}`
      );
    } else if (acctList.length) {
      const span = ss.earliest_transaction_date ? ` · history from ${shortDate(ss.earliest_transaction_date)}` : '';
      liveMeta.replaceChildren(
        h('span', { class: 'live-dot ok', 'aria-hidden': 'true' }),
        `Live balances · ${plural(acctList.length, 'account')}${span}`
      );
    } else {
      liveMeta.replaceChildren(
        h('span', { class: 'live-dot muted', 'aria-hidden': 'true' }),
        'Connect a bank or import statements to get started'
      );
    }
  }

  const r30 = o.rolling_30d || { ...o.this_month, prior_30d: o.this_month.last_month };
  const prior30 = r30.prior_30d || o.this_month.last_month;
  const k = (name) => `ov:${name}`;

  // Balances hero
  const bs = o.balance_sheet;
  const sel = o.selection;
  const balance = $('ov-balance');
  if (scope === 'all') {
    const figure = h('div', { class: 'balance-figure' });
    rollNumber(figure, k('net'), bs.net_worth_cents);
    const nwDeltaSlot = h('span', { id: 'ov-nw-delta', class: 'delta', hidden: true });
    const rawParts = [
      ['cash', 'Cash', bs.cash_cents || 0, 'c-income'],
      ['investments', 'Investments', bs.investments_cents || 0, 'c-spend'],
      ['real_estate', 'Real estate', bs.real_estate_cents || 0, 'c-real-estate'],
      ['other_assets', 'Other assets', bs.other_assets_cents || 0, 'c-other'],
      ['credit_cards', 'Cards', bs.credit_cards_cents || 0, 'c-interest'],
      ['loans', 'Loans', bs.loans_cents || 0, 'c-s3'],
      ['owed', 'Owed to people', bs.owed_to_people_cents || 0, 'c-s1'],
    ];
    const parts = rawParts.filter(([, , v]) => v > 0);
    if (!parts.length) parts.push(rawParts[0]);
    const total = parts.reduce((s, [, , v]) => s + Math.max(0, v), 0) || 1;
    const bar = h('div', { class: 'sheet-bar', role: 'img', 'aria-label': parts.map(([, l, v]) => `${l} ${money0(v)}`).join(', ') },
      parts.map(([cls, , v]) => h('span', { class: cls, style: `flex-grow:${Math.max(0, v) / total}` })));
    const legend = h('div', { class: 'sheet-legend' }, parts.map(([, label, v, sw]) => {
      const s = h('strong');
      rollNumber(s, k(label), v);
      return h('div', {}, h('span', {}, h('span', { class: `sw ${sw}` }), label), s);
    }));
    const paidOff = sel.cards > 0 && sel.card_debt_cents === 0;
    balance.replaceChildren(...[
      h('div', {},
        h('div', { class: 'balance-label', text: Household.person ? `Net worth · ${Household.label()}` : 'Net worth' }),
        h('div', { class: 'balance-figure-row' }, figure, nwDeltaSlot)),
      h('div', { id: 'ov-spark', hidden: true }),
      bar, legend, Household.split(o),
      bs.real_estate_cents > 0 ? h('div', { class: 'balance-sub advanced-only' },
        'Includes real estate. ', h('a', { href: '#/assets', text: 'View home equity & estimates' })) : null,
      sel.cards && sel.utilization != null ? h('div', { class: 'balance-foot advanced-only' },
        h('span', { class: 'balance-label', text: 'Card limits used' }),
        h('div', { class: 'util-wrap' },
          h('div', { class: 'util' }, h('div', { class: `util-fill${sel.utilization >= 0.9 ? ' bad' : sel.utilization >= 0.3 ? ' warn' : ''}`, style: `transform:scaleX(${Math.min(1, sel.utilization)})` })),
          `${pct(sel.utilization)} of ${money0(sel.credit_limit_cents)}`)) : null,
      paidOff ? h('div', { class: 'paid-off' }, icon('check'), 'Every card is paid off. No interest is building.') : null].filter(Boolean));
  } else {
    const isCards = scopeIsCardsOnly(scope);
    const singleAcct = scope.startsWith('acct:') ? (o.accounts || []).find((a) => String(a.id) === scope.slice(5)) : null;
    const isLiab = isCards || singleAcct?.kind === 'liability';
    const primaryVal = singleAcct
      ? (singleAcct.balance_cents ?? 0)
      : isCards
        ? sel.card_debt_cents
        : (sel.net_worth_cents ?? sel.cash_cents);
    const primaryLabel = singleAcct
      ? `${singleAcct.display_name} · ${singleAcct.kind === 'liability' ? 'current balance owed' : 'current balance'}`
      : isCards
        ? `${scopeLabel(scope)} · owed on cards`
        : `${scopeLabel(scope)} · live balance`;
    const figure = h('div', { class: 'balance-figure' });
    rollNumber(figure, k(`sel:${scope}`), primaryVal);
    const nwDeltaSlot = h('span', { id: 'ov-nw-delta', class: 'delta', hidden: true });
    const util = sel.utilization;
    const histStart = singleAcct?.history_starts_on;
    balance.replaceChildren(...[
      h('div', {},
        h('div', { class: 'balance-label', text: primaryLabel }),
        h('div', { class: 'balance-figure-row' }, figure, nwDeltaSlot)),
      singleAcct ? h('div', { id: 'ov-spark', hidden: true }) : null,
      isCards && util != null ? h('div', { class: 'util-wrap' },
        h('div', { class: 'util' }, h('div', { class: `util-fill${util >= 0.9 ? ' bad' : util >= 0.3 ? ' warn' : ''}`, style: `transform:scaleX(${Math.min(1, util)})` })),
        `${pct(util)} of ${money0(sel.credit_limit_cents)} limit`) : null,
      !isLiab && sel.cards ? h('div', { class: 'balance-sub', text: `Card balances ${money0(sel.card_debt_cents)}` }) : null,
      histStart ? h('div', { class: 'balance-sub', text: `History from ${shortDate(histStart)} (${spanLabel(histStart, o.as_of)}) · ${plural(singleAcct.transaction_count || 0, 'transaction')}` }) : null,
      isCards && sel.card_debt_cents === 0 ? h('div', { class: 'paid-off' }, icon('check'), 'Paid off.') : null].filter(Boolean));
  }

  Home.trend(scope, scope !== 'all' && (o.accounts || []).find((a) => `acct:${a.id}` === scope)?.kind === 'liability').catch(() => {});

  // About all the money together, so not for one account.
  widgetEl('keys').dataset.empty = String(scope !== 'all' || !o.accounts.length);
  if (!editing) widgetEl('keys').hidden = panelHidden('keys') || widgetEl('keys').dataset.empty === 'true';
  if (!widgetEl('keys').hidden && widgetEl('keys').dataset.empty !== 'true') Home.keys(o);
  widgetEl('flow').dataset.empty = String(Home.flow(o, scope));
  if (!editing) widgetEl('flow').hidden = panelHidden('flow') || widgetEl('flow').dataset.empty === 'true';
  offerNewLayout();

  // Actionable Heads-up
  const insightIcon = { warning: 'alert', good: 'check', info: 'info' };
  const liveIns = (Array.isArray(o.live_insights) ? o.live_insights : (o.insights || []))
    .filter((i) => !(attention && i.attention)); // already under Needs attention
  $('ov-insights').replaceChildren(...(liveIns.length
    ? liveIns.map((i) => {
        const body = h('div', { class: 'insight-body' }, h('span', { text: i.text }));
        if (i.action?.kind === 'link' && i.action.hash) {
          body.append(' ', h('a', { class: 'insight-link', href: i.action.hash, text: i.action.label }));
        } else if (i.action?.kind === 'full_history' && status?.plaidEnabled) {
          body.append(' ', h('button', {
            type: 'button',
            class: 'link-btn insight-action',
            text: i.action.label,
            onclick: (e) => pullFullHistory(e.currentTarget),
          }));
        }
        return h('li', { class: `insight ${i.level}` }, icon(insightIcon[i.level] || 'info'), body);
      })
    : [h('li', { class: 'insight empty', text: 'Nothing new to point out.' })]));

  // Live rolling 30-day cash flow strip (with month-to-date context)
  const spendChange = change(r30.spending_cents, prior30.spending_cents);
  const showIncome = !(scopeIsCardsOnly(scope) && r30.income_cents === 0);
  const deltaClass = spendChange ? (spendChange.neutral ? 'delta muted' : `delta ${spendChange.bad ? 'bad' : 'good'}`) : '';
  const spendSub = spendChange
    ? [h('span', { class: deltaClass, text: spendChange.text }), ' vs prior 30d']
    : prior30.spending_cents > 0
      ? `Prior 30d ${money0(prior30.spending_cents)}`
      : `This month ${money0(o.this_month.spending_cents)}`;
  const incomeSub = r30.savings_rate != null
    ? `${Math.round(r30.savings_rate * 100)}% net cash flow`
    : o.this_month.income_cents > 0 ? `This month ${money0(o.this_month.income_cents)}` : null;
  $('ov-tiles').replaceChildren(...[
    stat(k('spent30'), 'Spent (30d)', r30.spending_cents, spendSub),
    showIncome ? stat(k('income30'), 'Income (30d)', r30.income_cents, incomeSub) : null,
    showIncome ? stat(k('netflow30'), 'Net cash flow (30d)', r30.net_cents, 'Left over after spending', r30.net_cents < 0 ? 'bad' : r30.net_cents > 0 ? 'good' : '') : null,
    stat(k('interest30'), 'Interest & fees (30d)', r30.interest_and_fees_cents,
      `${money0(o.last_12_months.interest_and_fees_cents)} in 12 months`, r30.interest_and_fees_cents > 0 ? 'bad' : ''),
  ].filter(Boolean));

  // Live Accounts grouped overview (checking, savings, cards, investments, real estate, loans)
  const acctList = o.accounts || [];
  const accountsWidget = widgetEl('accounts');
  if (accountsWidget) accountsWidget.dataset.empty = String(!acctList.length);
  const accountsBox = $('ov-accounts');
  if (accountsBox) {
    if (!acctList.length) {
      accountsBox.replaceChildren(h('p', { class: 'muted', text: 'No accounts yet.' }));
    } else {
      const groupsDom = [];
      for (const grp of ACCOUNT_GROUPS) {
        const rows = acctList.filter((a) => (grp.match ? grp.match(a.group) : a.group === grp.key));
        if (!rows.length) continue;
        const summed = rows.filter((a) => (a.currency ?? viewCurrency) === viewCurrency);
        const grpTotal = summed.length ? summed.reduce((s, a) => s + (a.balance_cents ?? 0), 0) : null;
        const listEl = h('div', { class: 'acct-group-list' }, ...rows.map((a) => {
          const isFocused = scope === `acct:${a.id}`;
          const span = spanLabel(a.history_starts_on, o.as_of);
          const d = a.card_details || {};
          const u = a.utilization;
          const due = d.next_payment_due_date;
          const paidCard = a.is_card && a.balance_cents === 0;
          const subParts = [];
          if (a.institution && a.institution !== a.display_name) subParts.push(a.institution);
          if (a.mask && !String(a.display_name || '').includes(a.mask)) subParts.push(`••${a.mask}`);
          if (a.is_card && d.purchase_apr != null) subParts.push(`${d.purchase_apr.toFixed(2)}% APR`);
          if (due && !paidCard) subParts.push(`due ${shortDate(due)}`);
          if (span) subParts.push(`${span} history`);
          const metaEl = h('div', { class: 'acct-meta' },
            a.is_card && u != null
              ? h('span', { class: 'util-wrap' },
                  h('span', { class: 'util' }, h('span', { class: `util-fill${u >= 0.9 ? ' bad' : u >= 0.3 ? ' warn' : ''}`, style: `transform:scaleX(${Math.min(1, u)})` })),
                  h('span', { text: `${pct(u)} used` }))
              : (a.available_cents != null && a.available_cents !== a.balance_cents && !a.is_card
                  ? h('span', { class: 'muted', text: `${money0(a.available_cents, a.currency)} available` })
                  : null)
          );
          return h('button', {
            type: 'button',
            class: `acct-row${isFocused ? ' active' : ''}`,
            'aria-pressed': String(isFocused),
            onclick: () => go('account', { id: a.id }),
          },
            h('span', { class: 'acct-name' },
              h('strong', { text: a.display_name }),
              h('small', { text: subParts.join(' · ') || ' ' })),
            metaEl,
            h('span', { class: `acct-bal${paidCard ? ' pos' : ''}` }, money(a.balance_cents, a.currency), balanceAge(a))
          );
        }));
        groupsDom.push(
          h('div', { class: 'acct-group' },
            h('div', { class: 'acct-group-head' },
              h('span', { text: grp.label }),
              h('strong', { class: 'num', text: money0(grpTotal) })),
            listEl)
        );
      }
      accountsBox.replaceChildren(...groupsDom);
    }
    if (!editing && accountsWidget) {
      accountsWidget.hidden = panelHidden('accounts') || !acctList.length;
    }
  }

  // 12-month cash flow: clicking any month opens that exact month in Reports.
  Charts.bars($('ov-trend'), {
    labels: o.months.map((m) => monthLabel(m.month)),
    selected: o.months.length ? o.months.length - 1 : undefined,
    ariaLabel: 'Spending, interest and income for the last 12 months',
    series: [
      { name: 'Spending', stack: 'out', className: 'c-spend', values: o.months.map((m) => m.spending_cents - m.interest_cents - m.fees_cents) },
      { name: 'Interest & fees', stack: 'out', className: 'c-interest', values: o.months.map((m) => m.interest_cents + m.fees_cents) },
      { name: 'Income', stack: 'in', className: 'c-income', values: o.months.map((m) => m.income_cents) },
    ],
    onClick: (i) => {
      const m = o.months[i].month;
      go('reports', {
        range: 'custom',
        from: `${m}-01`,
        to: m === curMonth ? today() : monthEnd(m),
        scope,
      });
    },
  });

  // Categories & merchants over rolling 30 days; clicking opens Reports for that exact 30d slice.
  const cats = o.rolling_categories ?? o.categories ?? [];
  const merchs = o.rolling_merchants ?? o.top_merchants ?? [];
  Charts.hbars($('ov-categories'), cats.filter((c) => c.spending_cents > 0).map((c) => ({
    label: c.label,
    value: c.spending_cents,
    compare: c.prior_30d_cents ?? c.last_month_cents,
    tone: c.category === 'CARD_INTEREST' ? 'interest' : null,
    onClick: () => go('reports', { range: 'last_30', scope, category: c.category, type: 'spending' }),
  })));
  Charts.hbars($('ov-merchants'), merchs.filter((m) => m.spending_cents > 0).map((m) => ({
    label: m.merchant,
    value: m.spending_cents,
    note: plural(m.transaction_count, 'transaction'),
    onClick: () => go('reports', { range: 'last_30', scope, text: m.merchant }),
  })));

  // Legacy standalone Cards widget (kept for Customize / existing saved layouts)
  const cardsWidget = widgetEl('cards');
  cardsWidget.dataset.empty = String(!o.cards.length);
  $('ov-cards').replaceChildren(...o.cards.map((c) => {
    const d = c.card_details || {};
    const u = c.utilization;
    const due = d.next_payment_due_date;
    const paid = c.balance_cents === 0;
    return h('button', { type: 'button', class: 'card-row', onclick: () => go('account', { id: c.id }),
      'aria-label': `${c.display_name}, balance ${money(c.balance_cents, c.currency)}. See this card.` },
    h('span', { class: 'name' }, c.display_name,
      h('small', { text: [d.purchase_apr != null ? `${d.purchase_apr.toFixed(2)}% APR` : null, c.interest_12m_cents > 0 ? `${money0(c.interest_12m_cents)} interest in 12 mo` : null].filter(Boolean).join(' · ') || ' ' })),
    h('span', { class: 'util-wrap' }, u == null ? '' : [
      h('span', { class: 'util' }, h('span', { class: `util-fill${u >= 0.9 ? ' bad' : u >= 0.3 ? ' warn' : ''}`, style: `transform:scaleX(${Math.min(1, u)})` })),
      h('span', { text: `${pct(u)} used` })]),
    h('span', { class: `due${due && daysUntil(due) <= 7 && !paid ? ' soon' : ''}` },
      paid ? h('span', { class: 'paid-off' }, icon('check'), 'Paid off')
        : due ? [h('strong', { text: `${money(d.minimum_payment_cents)} min` }), ` due ${shortDate(due)}`] : ''),
    h('span', { class: `bal${c.balance_cents > 0 ? '' : ' pos'}`, text: money(c.balance_cents, c.currency) }));
  }));
  // Keep the order: name, usage, due, balance on laptops; balance next to the name on phones.
  for (const row of $('ov-cards').children) row.insertBefore(row.querySelector('.bal'), row.children[1]);
  if (!editing) cardsWidget.hidden = panelHidden('cards') || !o.cards.length;

  // OK until payday: about all the money together, so not for one account.
  const paydayHidden = panelHidden('payday');
  if (!editing) widgetEl('payday').hidden = paydayHidden || scope !== 'all' || !o.accounts.length;
  if (!paydayHidden && scope === 'all') renderPaydayPanel();

  // Budget and credit: one for the whole household, so not for one person either.
  const budgetHidden = panelHidden('budget');
  if (!editing) widgetEl('budget').hidden = budgetHidden || scope !== 'all' || Household.person || !o.accounts.length;
  if (!budgetHidden && scope === 'all' && !Household.person) renderBudgetPanel();

  // Weekly briefing: about everything together too.
  const briefingHidden = panelHidden('briefing');
  if (!editing) widgetEl('briefing').hidden = briefingHidden || scope !== 'all' || Household.person || !o.accounts.length;
  if (!briefingHidden && scope === 'all' && !Household.person) renderBriefingPanel();

  // Goals and cushion: also about all the money together.
  const goalsHidden = panelHidden('goals');
  if (!editing) widgetEl('goals').hidden = goalsHidden || scope !== 'all' || Household.person || !o.accounts.length;
  if (!goalsHidden && scope === 'all' && !Household.person) renderGoalsPanel();

  // Upcoming payments
  const upcoming = (soon?.items ?? []).filter((i) => i.direction === 'out' && ['expected', 'overdue'].includes(i.status));
  const upcomingWidget = widgetEl('upcoming');
  if (upcomingWidget) upcomingWidget.dataset.empty = String(!upcoming.length);
  $('ov-upcoming').replaceChildren(...(upcoming.length
    ? upcoming.slice(0, 6).map((p) => paymentRow(p))
    : [h('li', { class: 'muted', text: 'Nothing due in the next 30 days.' })]));
  if (!editing && upcomingWidget) {
    upcomingWidget.hidden = panelHidden('upcoming') || !upcoming.length;
  }

  // Credit summary card (compact on Overview in Simple and Advanced modes)
  const creditHidden = panelHidden('credit');
  if (!editing && widgetEl('credit')) widgetEl('credit').hidden = creditHidden || Boolean(Household.person);
  if (!creditHidden && !Household.person) {
    api('/api/credit-profile').then((cp) => {
      const box = $('ov-credit');
      if (!box) return;
      const latest = cp.latest_score;
      const util = cp.live?.overall_utilization;
      const utilText = util == null ? '—' : `${Math.round(util * 100)}%`;
      const primary = latest
        ? h('div', { class: 'ov-credit-primary' },
            h('strong', { class: 'ov-credit-score', text: String(latest.score) }),
            h('span', { class: `band-pill band-${latest.band_key}`, text: latest.band }))
        : h('div', { class: 'ov-credit-primary' },
            h('span', { class: 'muted', text: 'No score logged yet' }));
      const metaParts = [];
      if (latest) {
        metaParts.push(h('span', {}, latest.bureau_label, ' · ', latest.model_label, ' · ', shortDate(latest.as_of_date)));
      }
      metaParts.push(h('span', {}, 'Utilization ', h('strong', { text: utilText }), cp.live?.utilization_band ? ` (${cp.live.utilization_band})` : ''));
      box.replaceChildren(primary, h('div', { class: 'ov-credit-meta' }, metaParts));
    }).catch(() => {
      const box = $('ov-credit');
      if (box) box.replaceChildren(h('span', { class: 'muted', text: 'Credit details unavailable.' }));
    });
  }

  if (!panelHidden('investments')) {
    renderInvestmentsPanel($('ov-investments')).then((empty) => {
      const el = widgetEl('investments');
      el.dataset.empty = String(empty);
      if (!editing) el.hidden = empty || panelHidden('investments');
    }).catch(() => {});
  }

  // Loans & gifts (only fetched when the panel is showing)
  if (!panelHidden('loans')) {
    renderLoansPanel($('ov-loans')).then((empty) => {
      const el = widgetEl('loans');
      el.dataset.empty = String(empty);
      if (!editing) el.hidden = empty || panelHidden('loans');
    }).catch(() => {});
  }

  // Always show the latest transactions regardless of calendar month boundary.
  const latestRows = o.latest_transactions ?? o.recent_transactions ?? [];
  renderTxRows($('ov-recent'), latestRows, 5, 'No transactions recorded yet.');
  const seeAllParams = new URLSearchParams();
  if (scope !== 'all') seeAllParams.set('scope', scope);
  $('ov-see-all').href = seeAllParams.size ? `#/transactions?${seeAllParams}` : '#/transactions';

  if (!panelHidden('networth')) {
    renderNetWorthChart().catch(() => {});
  }
}

let txDlgOpener = null;
const txDlg = $('tx-dlg');
if (txDlg) {
  const restoreTxDlgFocus = () => {
    const opener = txDlgOpener;
    txDlgOpener = null;
    if (opener?.isConnected && typeof opener.focus === 'function') opener.focus();
  };
  const closeTxDlg = () => {
    if (txDlg.open) txDlg.close();
    restoreTxDlgFocus();
  };
  $('tx-dlg-close').onclick = closeTxDlg;
  txDlg.addEventListener('click', (e) => { if (e.target === txDlg) closeTxDlg(); });
  txDlg.addEventListener('close', restoreTxDlgFocus);
}

/** The fields to change it, right in the panel. Without them the panel still shows the details. */
let txEditSeq = 0;
async function loadTransactionEdit(id) {
  const mine = ++txEditSeq;
  const form = $('tx-dlg-edit');
  const details = $('tx-dlg-more');
  form.hidden = true;
  form.replaceChildren();
  details.open = !id;
  if (!id) return;
  let info;
  try {
    info = await request(`/api/transactions/${id}`);
  } catch {
    if (mine === txEditSeq) details.open = true;
    return;
  }
  if (mine !== txEditSeq || !txDlg.open) return;
  const fields = fixFields(info, { close: () => txDlg.close() });
  const error = h('p', { class: 'ask-error', role: 'alert', hidden: true });
  const save = h('button', { type: 'submit', class: 'primary', text: 'Save' });
  form.onsubmit = (e) => {
    e.preventDefault();
    if (save.disabled) return;
    error.hidden = true;
    busy(save, async () => {
      try {
        await fields.save();
        if (mine === txEditSeq) txDlg.close();
      } catch (err) {
        error.textContent = err.message;
        error.hidden = false;
      }
    });
  };
  form.replaceChildren(fields.body, error, h('div', { class: 'actions' }, fields.extra, save));
  form.hidden = false;
}

function openTransactionSheet(t, triggerEl = null) {
  if (!txDlg || !t) return;
  txDlgOpener = triggerEl || document.activeElement;
  const title = t.merchant_name || t.description || 'Transaction';
  const isIn = t.amount_cents > 0;
  const fullDate = t.date
    ? new Date(`${t.date}T12:00:00`).toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' })
    : '—';
  const kindLabels = { spending: 'Spending', income: 'Income', interest: 'Interest charge', fee: 'Bank fee', transfer: 'Transfer / payment', excluded: 'Left out of totals' };
  const primaryCat = transactionCategoryText(t);
  const byBank = !t.category_source || t.category_source === 'bank';
  const detailedCat = byBank && t.category_detailed ? category(t.category_detailed) : '';
  const catDisplay = detailedCat && detailedCat.toLowerCase() !== primaryCat.toLowerCase()
    ? `${primaryCat} · ${detailedCat}` : primaryCat;
  const acctText = t.institution_name && t.account_name && !t.account_name.toLowerCase().includes(t.institution_name.toLowerCase())
    ? `${t.account_name} (${t.institution_name})` : (t.account_name || accountName(t.account_id));

  $('tx-dlg-title').textContent = title;
  $('tx-dlg-summary').replaceChildren(
    h('span', { class: `tx-dlg-amount${isIn ? ' pos' : ''}`, text: `${isIn ? '+' : ''}${money(t.amount_cents, t.currency)}` }),
    h('span', { class: 'tx-dlg-meta' },
      h('span', { text: [fullDate, acctText].filter(Boolean).join(' · ') }),
      t.pending ? h('span', { class: 'pending-tag', text: 'Pending' }) : null)
  );

  const rows = [
    ['Description', t.description || '—'],
    ['Date', t.date ? `${fullDate} (${t.date})` : '—'],
    ['Account', acctText || '—'],
    ['Category', catDisplay || 'Uncategorized'],
    byBank || t.source === 'manual' ? null : ['Bank’s category', categoryName(t.bank_category_detailed || t.bank_category_primary)],
    t.note ? ['Note', t.note] : null,
    ['Type', kindLabels[t.kind] || 'Transaction'],
    ['Status', t.pending ? 'Pending (may still change)' : 'Posted'],
    ['Source', t.source === 'import' ? 'Imported from bank file' : t.source === 'manual' ? 'Added by hand' : 'Synced from bank'],
  ].filter(Boolean);
  const dl = $('tx-dlg-fields');
  dl.replaceChildren(...rows.flatMap(([k, v]) => [h('dt', { text: k }), h('dd', {}, v)]));

  const searchTerm = (t.merchant_name || t.description || '').trim();
  const actions = [];
  if (searchTerm) {
    actions.push(h('button', {
      type: 'button',
      class: 'ghost tx-action-link',
      text: `See all from ${searchTerm.length > 26 ? `${searchTerm.slice(0, 25)}…` : searchTerm}`,
      onclick: () => { txDlg.close(); go('transactions', { text: searchTerm }); },
    }));
  }
  if (t.category_primary) {
    actions.push(h('button', {
      type: 'button',
      class: 'ghost',
      text: `See ${category(t.category_primary)}`,
      onclick: () => { txDlg.close(); go('transactions', { category: t.category_primary }); },
    }));
  }
  $('tx-dlg-actions').replaceChildren(...actions);
  loadTransactionEdit(t.id);
  if (!txDlg.open) txDlg.showModal();
  $('tx-dlg-close')?.focus();
}

function renderTxRows(tbody, transactions, cols, emptyText, { append = false } = {}) {
  if (!transactions.length && !append) return emptyRow(tbody, cols, emptyText);
  const rows = transactions.map((t) => {
    const kind = transactionCategoryText(t);
    const isIn = t.amount_cents > 0;
    const btn = h('button', {
      type: 'button',
      class: 'row-link merchant',
      text: t.merchant_name || t.description,
      onclick: () => openTransactionSheet(t, btn),
    });
    const tr = h('tr', {
      class: `clickable${t.pending ? ' pending' : ''}`,
      onclick: (e) => { if (!e.target.closest('button, a')) openTransactionSheet(t, btn); },
    },
      cell(shortDate(t.date)),
      cell(h('span', {}, btn, t.pending ? h('span', { class: 'pending-tag', text: 'Pending' }) : null,
        t.note ? h('small', { class: 'tx-note', text: t.note }) : null), 'desc'),
      cell(h('button', { type: 'button', class: 'row-link cat', 'aria-label': `Change category: ${kind}`, onclick: () => openFixTransaction(t.id), style: `--cat-color:${t.kind === 'interest' || t.kind === 'fee' ? 'var(--c-interest)' : catColor(t.category_primary)}`, text: kind })),
      cell(t.account_name),
      cell(`${isIn ? '+' : ''}${money(t.amount_cents, t.currency)}`, isIn ? 'num pos' : 'num'));
    tr.title = t.description;
    return tr;
  });
  if (append) tbody.append(...rows);
  else tbody.replaceChildren(...rows);
}

// ---------------------------------------------------------------------------
// Reports

const RANGES = {
  this_month: () => ({ from: `${today().slice(0, 7)}-01`, to: today() }),
  last_month: () => { const m = shiftMonth(today().slice(0, 7), -1); return { from: `${m}-01`, to: monthEnd(m) }; },
  last_30: () => ({ from: addDays(today(), -29), to: today() }),
  last_90: () => ({ from: addDays(today(), -89), to: today() }),
  ytd: () => ({ from: `${today().slice(0, 4)}-01-01`, to: today() }),
  last_year: () => { const y = Number(today().slice(0, 4)) - 1; return { from: `${y}-01-01`, to: `${y}-12-31` }; },
  last_12m: () => ({ from: `${shiftMonth(today().slice(0, 7), -11)}-01`, to: today() }),
  all: () => ({ from: '', to: '' }),
};
const REPORT_FIELDS = ['range', 'from', 'to', 'scope', 'type', 'category', 'text', 'min', 'max', 'direction', 'sort', 'detailed'];
let reportOffset = 0;
let reportTypeTimer = null;
let reportSyncingFromInput = false;
let reportRenderSeq = 0;

function reportState(params) {
  const s = Object.fromEntries(REPORT_FIELDS.map((k) => [k, params.get(k) || '']));
  s.range ||= (s.from || s.to ? 'custom' : 'this_month');
  if (s.range !== 'custom') Object.assign(s, (RANGES[s.range] ?? RANGES.this_month)());
  s.scope ||= 'all';
  s.type ||= 'all';
  s.sort ||= 'date_desc';
  return s;
}

function reportQuery(s, extra = {}) {
  const q = scopeQuery(s.scope);
  for (const k of ['from', 'to', 'type', 'category', 'text', 'min', 'max', 'direction', 'sort']) if (s[k]) q.set(k, s[k]);
  if (s.detailed) q.set('detailed', '1');
  for (const [k, v] of Object.entries(extra)) q.set(k, v);
  return q;
}
const reportUrl = (params) => `/api/report?${reportQuery(reportState(params), { limit: 100 })}`;

function readReportTextInputs() {
  return {
    text: $('rp-text').value.trim(),
    min: $('rp-min').value.trim(),
    max: $('rp-max').value.trim(),
  };
}

function describeReportPeriod(s) {
  const now = today();
  const curMonth = now.slice(0, 7);
  const curYear = Number(now.slice(0, 4));
  if (s.range === 'all' || (!s.from && !s.to)) {
    return { label: 'All time', sub: 'Every recorded transaction', canPrev: false, canNext: false, step: null };
  }
  const reversed = Boolean(s.from && s.to && s.from > s.to);
  if (reversed || !s.from || !s.to) {
    const label = s.from && s.to
      ? `${shortDate(s.from)} – ${shortDate(s.to)}`
      : s.from ? `Since ${shortDate(s.from)}` : `Through ${shortDate(s.to)}`;
    return { label, sub: reversed ? 'Adjust dates below' : 'Custom dates', canPrev: false, canNext: false, step: null };
  }

  const ym = s.from.slice(0, 7);
  const isSingleMonth =
    s.range === 'this_month' ||
    s.range === 'last_month' ||
    (s.from.endsWith('-01') &&
      ym === s.to.slice(0, 7) &&
      (s.to === monthEnd(ym) || (ym === curMonth && s.to === now)));
  if (isSingleMonth) {
    return {
      label: monthLabel(ym, true),
      sub: `${shortDate(s.from)} – ${shortDate(s.to)}`,
      canPrev: true,
      canNext: ym < curMonth,
      step: (dir) => {
        const nextM = shiftMonth(ym, dir);
        if (nextM >= curMonth) return { range: 'this_month', from: '', to: '' };
        if (nextM === shiftMonth(curMonth, -1)) return { range: 'last_month', from: '', to: '' };
        return { range: 'custom', from: `${nextM}-01`, to: monthEnd(nextM) };
      },
    };
  }

  const yr = Number(s.from.slice(0, 4));
  const isFullYear =
    s.range === 'ytd' ||
    s.range === 'last_year' ||
    (s.from.endsWith('-01-01') && s.to.endsWith('-12-31') && s.from.slice(0, 4) === s.to.slice(0, 4));
  if (isFullYear) {
    return {
      label: yr === curYear ? `${yr} (Year to date)` : String(yr),
      sub: `${shortDate(s.from)} – ${shortDate(s.to)}`,
      canPrev: true,
      canNext: yr < curYear,
      step: (dir) => {
        const nextYr = yr + dir;
        if (nextYr >= curYear) return { range: 'ytd', from: '', to: '' };
        if (nextYr === curYear - 1) return { range: 'last_year', from: '', to: '' };
        return { range: 'custom', from: `${nextYr}-01-01`, to: `${nextYr}-12-31` };
      },
    };
  }

  const spanDays = Math.max(
    1,
    Math.round((Date.parse(`${s.to}T12:00:00Z`) - Date.parse(`${s.from}T12:00:00Z`)) / 86400000) + 1
  );
  const presetSub =
    s.range === 'last_30' ? 'Rolling 30 days'
      : s.range === 'last_90' ? 'Rolling 90 days'
        : s.range === 'last_12m' ? 'Last 12 months'
          : plural(spanDays, 'day');
  return {
    label: `${shortDate(s.from)} – ${shortDate(s.to)}`,
    sub: presetSub,
    canPrev: true,
    canNext: s.to < now,
    step: (dir) => {
      const shift = dir * spanDays;
      let nextFrom = addDays(s.from, shift);
      let nextTo = addDays(s.to, shift);
      if (nextTo > now) {
        nextTo = now;
        nextFrom = addDays(now, -(spanDays - 1));
      }
      return { range: 'custom', from: nextFrom, to: nextTo };
    },
  };
}

function setupReportControls(s) {
  const fromInput = reportSyncingFromInput;
  reportSyncingFromInput = false;
  if (!fromInput) clearTimeout(reportTypeTimer);

  $('rp-range').value = s.range;
  // Never overwrite a date input while the user is typing into it, because
  // Chrome fires `change` on every keystroke and setting `.value` resets the
  // internal date-segment cursor.
  if (!fromInput || document.activeElement !== $('rp-from')) $('rp-from').value = s.from;
  if (!fromInput || document.activeElement !== $('rp-to')) $('rp-to').value = s.to;
  const dateNote = $('rp-date-note');
  const reversed = Boolean(s.from && s.to && s.from > s.to);
  if (dateNote) {
    dateNote.hidden = !reversed;
    dateNote.textContent = reversed ? 'From date is after To date.' : '';
  }
  const filtersBody = $('rp-filters-body');
  const filtersToggle = $('rp-filters-toggle');
  if (filtersBody && filtersToggle) {
    if (reversed) {
      filtersBody.dataset.collapsed = 'false';
      filtersToggle.setAttribute('aria-expanded', 'true');
    }
    filtersToggle.onclick = () => {
      const nextOpen = filtersBody.dataset.collapsed !== 'false';
      filtersBody.dataset.collapsed = nextOpen ? 'false' : 'true';
      filtersToggle.setAttribute('aria-expanded', String(nextOpen));
    };
  }
  fillScopeSelect($('rp-scope'), s.scope);
  $('rp-type').replaceChildren(...Object.entries(meta.report_types).map(([v, label]) => h('option', { value: v, text: label })));
  $('rp-type').value = s.type;
  $('rp-category').replaceChildren(h('option', { value: '', text: 'All categories' }),
    ...meta.categories.map((c) => h('optgroup', { label: c.label },
      h('option', { value: c.category, text: c.detailed.length ? `All ${c.label.toLowerCase()}` : c.label }),
      c.detailed.length ? c.detailed.map((d) => h('option', { value: d.category, text: d.label })) : null)));
  $('rp-category').value = s.category;
  // Don't overwrite the field currently being typed into during our own debounced
  // input sync; on every other navigation (jump palette, reset, chart click),
  // sync all three text boxes so what is visible always matches what is applied.
  for (const [id, key] of [['rp-text', 'text'], ['rp-min', 'min'], ['rp-max', 'max']]) {
    if (!fromInput || document.activeElement !== $(id)) $(id).value = s[key];
  }
  $('rp-direction').value = s.direction;
  $('rp-sort').value = s.sort;
  $('rp-detailed').checked = Boolean(s.detailed);

  // Update the closed filters' summary and active filter count badge.
  const badge = $('rp-filters-badge');
  const summary = $('rp-filters-summary');
  if (badge && summary) {
    const activeCount = [
      s.range && s.range !== 'this_month',
      s.scope && s.scope !== 'all',
      s.type && s.type !== 'all',
      Boolean(s.category),
      Boolean(s.text),
      Boolean(s.min),
      Boolean(s.max),
      Boolean(s.direction),
    ].filter(Boolean).length;
    badge.hidden = activeCount === 0;
    badge.textContent = String(activeCount);
    const rangeLabel = $('rp-range').selectedOptions[0]?.textContent || s.range;
    const parts = [rangeLabel];
    if (s.scope && s.scope !== 'all') parts.push(scopeLabel(s.scope));
    if (s.type && s.type !== 'all') parts.push(meta.report_types[s.type] || s.type);
    if (s.category) parts.push(category(s.category));
    if (s.text) parts.push(`"${s.text}"`);
    summary.textContent = parts.join(' · ');
  }

  const update = (patch, { syncFromInput = false } = {}) => {
    clearTimeout(reportTypeTimer);
    const next = { ...s, ...readReportTextInputs(), ...patch };
    if (syncFromInput) reportSyncingFromInput = true;
    go('reports', next, { replace: true });
  };

  // Always-visible Reports Date Bar (period stepper + quick presets)
  const period = describeReportPeriod(s);
  const periodLabelEl = $('rp-period-label');
  if (periodLabelEl) periodLabelEl.textContent = period.label;
  const periodSubEl = $('rp-period-sub');
  if (periodSubEl) periodSubEl.textContent = period.sub;
  const prevBtn = $('rp-prev');
  const nextBtn = $('rp-next');
  if (prevBtn) {
    prevBtn.disabled = !period.canPrev;
    prevBtn.onclick = () => { if (period.canPrev && period.step) update(period.step(-1)); };
  }
  if (nextBtn) {
    nextBtn.disabled = !period.canNext;
    nextBtn.onclick = () => { if (period.canNext && period.step) update(period.step(1)); };
  }
  const quickRanges = $('rp-quick-ranges');
  if (quickRanges) {
    for (const btn of quickRanges.querySelectorAll('button[data-range]')) {
      const isAct = btn.dataset.range === s.range;
      btn.classList.toggle('active', isAct);
      btn.setAttribute('aria-pressed', String(isAct));
      btn.onclick = () => update({ range: btn.dataset.range, from: '', to: '' });
    }
  }

  $('rp-range').onchange = (e) => {
    const range = e.target.value;
    update(range === 'custom' ? { range } : { range, from: '', to: '' });
  };
  $('rp-from').onchange = (e) => update({ range: 'custom', from: e.target.value }, { syncFromInput: true });
  $('rp-to').onchange = (e) => update({ range: 'custom', to: e.target.value }, { syncFromInput: true });
  $('rp-scope').onchange = (e) => update({ scope: e.target.value });
  $('rp-type').onchange = (e) => update({ type: e.target.value });
  $('rp-category').onchange = (e) => update({ category: e.target.value });
  $('rp-direction').onchange = (e) => update({ direction: e.target.value });
  $('rp-sort').onchange = (e) => update({ sort: e.target.value });
  $('rp-detailed').onchange = (e) => update({ detailed: e.target.checked ? '1' : '' });
  const scheduleTyped = () => {
    clearTimeout(reportTypeTimer);
    reportTypeTimer = setTimeout(() => update({}, { syncFromInput: true }), 450);
  };
  $('rp-text').oninput = scheduleTyped;
  $('rp-min').oninput = scheduleTyped;
  $('rp-max').oninput = scheduleTyped;
  $('rp-reset').onclick = () => {
    clearTimeout(reportTypeTimer);
    go('reports', {}, { replace: true });
  };
}

function scopeIsCardsOnly(scope) {
  if (scope === 'cards') return true;
  if (scope?.startsWith('acct:')) {
    const a = meta.accounts.find((x) => String(x.id) === scope.slice(5));
    return Boolean(a?.is_card);
  }
  if (scope?.startsWith('group:')) {
    const g = meta.groups.find((x) => String(x.id) === scope.slice(6));
    if (!g || !g.account_ids?.length) return false;
    return g.account_ids.every((id) => meta.accounts.find((x) => x.id === id)?.is_card);
  }
  return false;
}

function selectionCanHaveIncome({ scope, type, category: cat, direction, text }, incomeCents) {
  if (type && type !== 'all' && type !== 'income') return false;
  if (direction === 'out') return false;
  if (cat && cat !== 'INCOME') return false;
  if ((scopeIsCardsOnly(scope) || text) && incomeCents === 0) return false;
  return true;
}

/**
 * A single month is one lonely bar by month, so this month is drawn day by day
 * next to a usual one instead. Only for everything spent: a filter on a shop or
 * category has nothing usual to be compared with.
 */
function loadPace(s) {
  const whole = s.range === 'this_month' && ['all', 'spending'].includes(s.type) && !s.category && !s.text && !s.min && !s.max && !s.direction;
  return whole ? api(`/api/spending-pace?${scopeQuery(s.scope)}`).catch(() => null) : null;
}

function drawPace(p) {
  const on = Boolean(p?.usual_month_count);
  $('rp-pace').hidden = !on;
  $('rp-by-month').hidden = on;
  if (!on) return;
  const diff = p.spent_cents - p.usual_by_now_cents;
  const near = Math.abs(diff) < Math.max(2500, p.usual_by_now_cents * 0.05);
  $('rp-pace-text').replaceChildren(h('strong', { class: near ? '' : diff > 0 ? 'neg' : 'pos', text: near ? 'About the same as usual' : `${money0(Math.abs(diff))} ${diff > 0 ? 'more' : 'less'} than usual` }),
    ` by this day. You spent ${money0(p.spent_cents)}; a usual month comes to ${money0(p.usual_month_cents)}.`);
  Charts.lines($('rp-pace-chart'), {
    points: p.days, height: 220, ariaLabel: 'Spending so far this month, next to a usual month',
    series: [{ name: 'A usual month', className: 'c-usual', dashed: true, values: p.days.map((d) => d.usual_cents) },
      { name: 'This month', className: 'c-spend', area: true, values: p.days.map((d) => d.spent_cents) }],
  });
}

async function renderReports(params) {
  const seq = ++reportRenderSeq;
  const s = reportState(params);
  setupReportControls(s);
  reportOffset = 0;
  const [r, pace] = await Promise.all([api(`/api/report?${reportQuery(s, { limit: 100 })}`), loadPace(s)]);
  if (seq !== reportRenderSeq) return;
  setViewCurrency(r.currency);
  Welcome.renderLeftOut($('rp-currency'), r);
  $('rp-csv').href = Household.url(`/api/report.csv?${reportQuery(s)}`);
  const sum = r.summary;
  const csvNote = $('rp-csv-note');
  if (csvNote) {
    const capped = sum.transaction_count > 5000;
    csvNote.hidden = !capped;
    csvNote.textContent = capped ? `CSV includes first 5,000 of ${sum.transaction_count.toLocaleString()} rows` : '';
  }
  const typeName = meta.report_types[s.type] || 'Transactions';
  const k = (n) => `rp:${n}`;
  const showIncome = selectionCanHaveIncome(s, sum.income_cents);
  const avgSub = sum.show_monthly_average ? `${money0(sum.avg_monthly_spending_cents)} a month on average` : null;
  $('rp-tiles').replaceChildren(...[
    stat(k('spend'), 'Spending', sum.spending_cents, avgSub),
    showIncome ? stat(k('income'), 'Income', sum.income_cents) : null,
    showIncome ? stat(k('net'), 'Left over', sum.net_cents, null, sum.net_cents < 0 ? 'bad' : 'good') : null,
    stat(k('interest'), 'Interest', sum.interest_cents, null, sum.interest_cents > 0 ? 'bad' : ''),
    stat(k('fees'), 'Fees', sum.fees_cents, null, sum.fees_cents > 0 ? 'bad' : ''),
    stat(k('count'), 'Transactions', sum.transaction_count,
      sum.first_date ? `${shortDate(sum.first_date)} – ${shortDate(sum.last_date)}` : 'None match', '', (n) => n.toLocaleString()),
  ].filter(Boolean));

  drawPace(pace);
  Charts.bars($('rp-months'), {
    labels: r.by_month.map((m) => monthLabel(m.month) + (r.by_month.length > 12 ? ` ’${m.month.slice(2, 4)}` : '')),
    ariaLabel: 'Spending, interest and income by month',
    series: [
      { name: 'Spending', stack: 'out', className: 'c-spend', values: r.by_month.map((m) => m.spending_cents - m.interest_cents - m.fees_cents) },
      { name: 'Interest & fees', stack: 'out', className: 'c-interest', values: r.by_month.map((m) => m.interest_cents + m.fees_cents) },
      { name: 'Income', stack: 'in', className: 'c-income', values: r.by_month.map((m) => m.income_cents) },
    ],
    onClick: (i) => go('reports', { ...s, range: 'custom', from: `${r.by_month[i].month}-01`, to: monthEnd(r.by_month[i].month) }),
  });

  Charts.hbars($('rp-categories'), r.by_category.filter((c) => c.spending_cents > 0).map((c) => ({
    label: c.label, value: c.spending_cents, tone: c.category === 'CARD_INTEREST' ? 'interest' : null,
    note: `${Math.round(c.share * 100)}% · ${plural(c.transaction_count, 'transaction')}`,
    onClick: () => go('reports', { ...s, category: c.category }),
  })));

  if (!r.by_account.length) emptyRow($('rp-accounts'), 5, 'No matching transactions.');
  else {
    $('rp-accounts').replaceChildren(...r.by_account.map((a) => {
      const openAccount = () => go('reports', { ...s, scope: `acct:${a.account_id}` });
      return h('tr', {
        class: 'clickable',
        title: 'Show only this account',
        onclick: (e) => { if (!e.target.closest('button, a')) openAccount(); },
      },
      h('td', {}, h('button', { type: 'button', class: 'row-link', text: a.display_name, onclick: openAccount })),
      cell(money(a.spending_cents), 'num'),
      cell(money(a.income_cents), 'num'),
      cell(money(a.interest_cents), a.interest_cents > 0 ? 'num neg' : 'num'),
      cell(money(a.fees_cents), a.fees_cents > 0 ? 'num neg' : 'num'));
    }));
  }

  Charts.hbars($('rp-merchants'), r.top_merchants.filter((m) => m.spending_cents > 0).map((m) => ({
    label: m.merchant, value: m.spending_cents, note: plural(m.transaction_count, 'transaction'),
    onClick: () => go('reports', { ...s, text: m.merchant }),
  })));

  $('rp-tx-title').textContent = `${typeName} · ${sum.transaction_count.toLocaleString()}`;
  renderTxRows($('rp-transactions'), r.transactions, 5, 'No transactions match these filters. Try a wider date range or Reset filters.');
  reportOffset = r.transactions.length;
  $('rp-more').hidden = reportOffset >= sum.transaction_count;
  $('rp-more').onclick = (e) => busy(e.currentTarget, async () => {
    const more = await api(`/api/report?${reportQuery(s, { limit: 200, offset: reportOffset })}`);
    renderTxRows($('rp-transactions'), more.transactions, 5, '', { append: true });
    reportOffset += more.transactions.length;
    $('rp-more').hidden = reportOffset >= sum.transaction_count || !more.transactions.length;
  });
}

// ---------------------------------------------------------------------------
// Interest and fees

async function renderInterest(params) {
  const scope = params.get('scope') || 'cards';
  const range = params.get('range') || 'last_12m';
  fillScopeSelect($('in-scope'), scope, { cardsOnly: true });
  $('in-range').value = range;
  $('in-scope').onchange = (e) => go('interest', { scope: e.target.value, range });
  $('in-range').onchange = (e) => go('interest', { scope, range: e.target.value });

  const { from, to } = (RANGES[range] ?? RANGES.last_12m)();
  const q = scopeQuery(scope);
  q.set('from', from || '2000-01-01');
  if (to) q.set('to', to);
  if (range === 'all') {
    const first = await api(`/api/report?${scopeQuery(scope, new URLSearchParams({ type: 'interest_fees', sort: 'date_asc', limit: 1 }))}`);
    q.set('from', first.summary.first_date || today());
  }
  const r = await api(`/api/interest?${q}`);

  const needsOk = meta.accounts.some((a) => a.is_card && a.card_details?.status === 'consent_required');
  $('in-apr-note').hidden = !needsOk;
  $('in-apr-note').replaceChildren('Interest rates (APR), minimum payments and due dates are not turned on yet for some cards. ',
    h('a', { href: '#/settings', text: 'Turn them on in Banks & sync' }), ' (a one-time OK in Plaid; it does not use a new connection).');

  const k = (n) => `in:${n}`;
  $('in-tiles').replaceChildren(
    stat(k('interest'), 'Interest paid', r.totals.interest_cents, `${shortDate(r.from)} – ${shortDate(r.to)}`, r.totals.interest_cents > 0 ? 'bad' : 'good'),
    stat(k('fees'), 'Fees', r.totals.fees_cents, null, r.totals.fees_cents > 0 ? 'bad' : ''),
    stat(k('avg'), 'Average a month', r.totals.avg_monthly_interest_cents, 'interest'),
    stat(k('pace'), 'Yearly pace', r.totals.pace_per_year_cents, 'if the last 3 full months continue', r.totals.pace_per_year_cents > 0 ? 'bad' : 'good'),
  );

  const cardsWithCharges = r.by_card.filter((c) => c.total_cents > 0);
  Charts.bars($('in-chart'), {
    labels: r.by_month.map((m) => monthLabel(m.month) + (r.by_month.length > 12 ? ` ’${m.month.slice(2, 4)}` : '')),
    ariaLabel: 'Interest and fees by month, per card',
    series: cardsWithCharges.map((c, i) => ({
      name: c.display_name, stack: 'all', className: `c-s${i % 6}`,
      values: c.series.map((x) => x.interest_cents + x.fees_cents),
    })),
    onClick: (i) => go('reports', { range: 'custom', from: `${r.by_month[i].month}-01`, to: monthEnd(r.by_month[i].month), scope, type: 'interest_fees' }),
  });
  $('in-legend').replaceChildren(...cardsWithCharges.map((c, i) => h('span', {}, h('span', { class: `sw c-s${i % 6}` }), c.display_name)));

  if (!r.by_card.length) emptyRow($('in-cards'), 7, 'No interest or fees in this period.');
  else {
    $('in-cards').replaceChildren(...r.by_card.map((c) => {
      const openCharges = () => go('reports', { range: 'custom', from: r.from, to: r.to, scope: `acct:${c.account_id}`, type: 'interest_fees' });
      return h('tr', {
        class: 'clickable',
        title: 'See these charges',
        onclick: (e) => { if (!e.target.closest('button, a')) openCharges(); },
      },
      h('td', {}, h('button', { type: 'button', class: 'row-link', text: c.display_name, onclick: openCharges })),
      cell(c.purchase_apr != null ? `${c.purchase_apr.toFixed(2)}%` : 'not shared yet', 'num'),
      cell(money(c.balance_cents), 'num'),
      cell(money(c.interest_cents), c.interest_cents > 0 ? 'num neg' : 'num'),
      cell(money(c.fees_cents), c.fees_cents > 0 ? 'num neg' : 'num'),
      cell(money(c.pace_per_year_cents), 'num'),
      cell(String(c.months_with_interest), 'num'));
    }));
  }

  if (!r.charges.length) emptyRow($('in-charges'), 5, 'No interest or fees in this period. That\'s the goal.');
  else {
    $('in-charges').replaceChildren(...r.charges.map((t) => {
      const btn = h('button', {
        type: 'button',
        class: 'row-link',
        text: t.description,
        onclick: () => openTransactionSheet(t, btn),
      });
      return h('tr', {
        class: 'clickable',
        onclick: (e) => { if (!e.target.closest('button, a')) openTransactionSheet(t, btn); },
      },
      cell(shortDate(t.date)), cell(btn, 'desc'), cell(t.kind === 'interest' ? 'Interest' : 'Fee'), cell(t.account_name),
      cell(money(t.amount_cents), t.amount_cents < 0 ? 'num neg' : 'num pos'));
    }));
  }
}

// ---------------------------------------------------------------------------
// Cards and groups

async function renderCards() {
  await loadMeta();
  Household.renderPeople();
  if (!meta.accounts.length) {
    const td = h('td', { class: 'empty', colSpan: 8 },
      'No accounts yet. ',
      status?.plaidEnabled
        ? [h('a', { href: '#/settings', text: 'Link a bank in Banks & sync' }), ' or ', h('a', { href: '#/import', text: 'add an account in Import' }), '.']
        : [h('a', { href: '#/import', text: 'Add an account in Import' }), ' to bring in bank files, or ', h('a', { href: '#/settings', text: 'set up Plaid in Banks & sync' }), '.']
    );
    $('cd-accounts').replaceChildren(h('tr', {}, td));
  } else {
    $('cd-accounts').replaceChildren(...meta.accounts.filter(Household.includes).map((a) => {
      const input = h('input', { value: a.nickname ?? '', placeholder: a.display_name, maxlength: 40, class: 'nickname', 'aria-label': `Short name for ${a.name}` });
      input.onchange = async () => {
        try {
          await api(`/api/accounts/${a.id}/nickname`, { nickname: input.value });
          showMessage(input.value.trim() ? `Saved "${input.value.trim()}".` : 'Short name removed.');
          await loadMeta();
          renderCards();
        } catch (err) {
          showMessage(err.message, true);
        }
      };
      input.onkeydown = (e) => { if (e.key === 'Enter') input.blur(); };
      const hideBtn = h('button', {
        type: 'button',
        class: 'small ghost',
        'data-focus-key': `hide-acct-${a.id}`,
        'aria-label': `Hide ${a.display_name}`,
        text: 'Hide',
        onclick: () => busy(hideBtn, async () => {
          try {
            await api(`/api/accounts/${a.id}/hidden`, { hidden: true });
            cache.clear();
            await loadMeta();
            await renderCards();
            showMessage(`Hid ${a.display_name}. It stays under Hidden accounts and keeps syncing.`);
            document.querySelector(`#cd-hidden button[data-focus-key="show-acct-${a.id}"]`)?.focus();
          } catch (err) {
            showMessage(err.message, true);
          }
        }),
      });
      return h('tr', {},
        cell(a.institution),
        cell(`${a.name}${a.mask ? ` ••${a.mask}` : ''}`),
        h('td', {}, input),
        Household.ownerCell(a),
        cell(money(a.balance_cents, a.currency), 'num'),
        cell(a.credit_limit_cents != null ? money(a.credit_limit_cents, a.currency) : '—', 'num'),
        cell(a.groups.map((g) => g.name).join(', ') || '—'),
        h('td', { class: 'row-actions' }, h('div', {}, hideBtn)));
    }));
  }

  const hiddenSection = $('cd-hidden-section');
  const hiddenAccounts = meta.hidden_accounts ?? [];
  if (hiddenSection) {
    hiddenSection.hidden = hiddenAccounts.length === 0;
    $('cd-hidden').replaceChildren(...hiddenAccounts.map((a) => {
      const showBtn = h('button', {
        type: 'button',
        class: 'small',
        'data-focus-key': `show-acct-${a.id}`,
        'aria-label': `Show ${a.display_name}`,
        text: 'Show',
        onclick: () => busy(showBtn, async () => {
          try {
            await api(`/api/accounts/${a.id}/hidden`, { hidden: false });
            cache.clear();
            await loadMeta();
            await renderCards();
            showMessage(`Showing ${a.display_name} again.`);
            document.querySelector(`#cd-accounts button[data-focus-key="hide-acct-${a.id}"]`)?.focus();
          } catch (err) {
            showMessage(err.message, true);
          }
        }),
      });
      return h('tr', {},
        cell(a.institution),
        cell(`${a.display_name}${a.mask && !a.display_name.includes(a.mask) ? ` ••${a.mask}` : ''}`),
        cell(money(a.balance_cents, a.currency), 'num'),
        h('td', { class: 'row-actions' }, h('div', {}, showBtn)));
    }));
  }

  const checkList = (selected = []) => h('div', { class: 'check-list' }, meta.accounts.map((a) =>
    h('label', {}, h('input', { type: 'checkbox', value: String(a.id), checked: selected.includes(a.id) }), a.display_name)));
  const chosen = (root) => [...root.querySelectorAll('input[type=checkbox]:checked')].map((x) => Number(x.value));

  $('cd-groups').replaceChildren(...(meta.groups.length ? meta.groups.map((g) => {
    const name = h('input', { value: g.name, maxlength: 40, 'aria-label': 'Group name', class: 'group-name' });
    const list = checkList(g.account_ids);
    return h('div', { class: 'group-card' },
      name, list,
      h('div', { class: 'actions' },
        h('button', { type: 'button', class: 'small', text: 'Save', onclick: (e) => busy(e.currentTarget, async () => {
          try {
            await api(`/api/groups/${g.id}/update`, { name: name.value, accountIds: chosen(list) });
            showMessage(`Saved group "${name.value.trim()}".`);
            await loadMeta();
            renderCards();
          } catch (err) { showMessage(err.message, true); }
        }) }),
        h('button', { type: 'button', class: 'ghost small danger', text: 'Delete', onclick: async () => {
          const ok = await ask({ title: `Delete "${g.name}"?`, text: 'The accounts themselves stay as they are.', ok: 'Delete group', danger: true });
          if (!ok) return;
          try {
            await api(`/api/groups/${g.id}/delete`, {});
            showMessage('Group deleted.');
            await renderCards();
            ($('cd-groups').querySelector('input.group-name') || $('cd-new-wrap')?.querySelector('summary'))?.focus();
          } catch (err) { showMessage(err.message, true); }
        } })));
  }) : [h('p', { class: 'muted', text: 'No groups yet. Make one below, like "Business cards".' })]));

  const form = $('cd-new');
  form.querySelector('[data-accounts]').replaceChildren(checkList([]));
  form.onsubmit = async (e) => {
    e.preventDefault();
    try {
      await api('/api/groups', { name: form.elements.name.value, accountIds: chosen(form) });
      showMessage(`Created group "${form.elements.name.value.trim()}".`);
      form.reset();
      $('cd-new-wrap').open = false;
      await renderCards();
      $('cd-new-wrap').querySelector('summary')?.focus();
    } catch (err) {
      showMessage(err.message, true);
    }
  };

  // Run payoff planner refresh concurrently so focus restoration on Names & groups
  // actions (Create/Delete group, Hide/Show account) is never delayed by its HTTP round-trip.
  renderCardPayoffPlanner().catch(() => {});
}

const payoffState = {
  budget: '',
  extraDelta: 50,
  aprOverrides: {},
};
let payoffRequestSeq = 0;

function formatPayoffMonth(ym) {
  if (!ym) return '—';
  const [y, m] = ym.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, 15)).toLocaleDateString('en-US', {
    month: 'short',
    year: 'numeric',
    timeZone: 'UTC',
  });
}

function renderPayoffPlanData(plan) {
  const section = $('cd-payoff-section');
  const statusEl = $('pf-status');
  const aprsEl = $('pf-aprs');
  const resultsEl = $('pf-results');
  const budgetInput = $('pf-budget');
  const extraInput = $('pf-extra');
  const extraVal = $('pf-extra-val');
  if (!section) return;

  if (!plan || plan.status === 'no_debt') {
    section.hidden = true;
    return;
  }
  section.hidden = false;

  if (budgetInput && document.activeElement !== budgetInput && payoffState.budget === '') {
    budgetInput.value = (plan.monthly_budget_cents / 100).toFixed(2);
    budgetInput.placeholder = (plan.suggested_budget_cents / 100).toFixed(0);
  }
  if (extraInput && extraVal) {
    extraInput.value = String(payoffState.extraDelta);
    extraVal.textContent = `+$${payoffState.extraDelta}`;
  }

  // Show APR inputs whenever any card lacks a bank-reported APR (or user typed an override).
  const cardsMissingBankApr = plan.cards.filter((c) => c.bank_apr_percent == null);
  if (aprsEl) {
    if (cardsMissingBankApr.length > 0) {
      aprsEl.hidden = false;
      const grid = h('div', { class: 'payoff-apr-grid' },
        ...cardsMissingBankApr.map((c) => {
          const val = payoffState.aprOverrides[String(c.id)] ?? (c.apr_source === 'typed' ? String(c.apr_percent) : '');
          const badgeText = c.apr_source === 'typed' ? 'Typed' : 'Missing';
          const badgeCls = c.apr_source === 'typed' ? 'payoff-badge typed' : 'payoff-badge missing';
          const inp = h('input', {
            type: 'text',
            inputmode: 'decimal',
            class: 'payoff-apr-input',
            value: val,
            placeholder: 'e.g. 22.9',
            'data-payoff-apr': String(c.id),
            'aria-label': `APR percent for ${c.display_name}`,
          });
          inp.oninput = () => {
            payoffState.aprOverrides[String(c.id)] = inp.value;
          };
          inp.onkeydown = (e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              fetchAndRenderPayoffPlan({ useInputBudget: true });
            }
          };
          return h('label', { class: 'payoff-apr-item' },
            h('span', { class: 'payoff-apr-label' },
              h('span', { text: `${c.display_name} APR (%)` }),
              h('span', { class: badgeCls, text: badgeText })),
            inp);
        }));
      aprsEl.replaceChildren(
        h('div', { class: 'payoff-aprs-head', text: 'Interest rates missing from your bank — enter an APR to calculate:' }),
        grid
      );
    } else {
      aprsEl.hidden = true;
      aprsEl.replaceChildren();
    }
  }

  if (plan.status !== 'ready') {
    if (resultsEl) resultsEl.hidden = true;
    if (statusEl) {
      statusEl.hidden = false;
      statusEl.className = plan.status === 'below_minimums' || plan.status === 'cannot_pay_off' ? 'payoff-status warn' : 'payoff-status';
      statusEl.textContent = plan.message || 'Unable to calculate payoff plan.';
    }
    return;
  }

  if (statusEl) {
    const anyEstimatedMin = plan.cards.some((c) => c.minimum_source === 'estimated');
    if (anyEstimatedMin) {
      statusEl.hidden = false;
      statusEl.className = 'payoff-status';
      statusEl.textContent = 'Where your bank did not report a minimum payment, this estimate uses 2% of the balance (at least $25).';
    } else {
      statusEl.hidden = true;
    }
  }

  const { avalanche, snowball, minimums_only: minOnly } = plan.plans;
  const avSavesVsSb = (plan.comparison?.avalanche_vs_snowball_interest_saved_cents ?? 0) > 0;
  const buildCard = (title, p, { highlight = false, isMin = false } = {}) => {
    const nodes = [h('div', { class: 'payoff-card-title', text: title })];
    if (p.cannot_pay_off) {
      nodes.push(h('div', { class: 'payoff-card-main', text: 'Does not pay off' }));
      nodes.push(h('div', { class: 'payoff-card-sub', text: `Paying ${money(plan.minimums_total_cents)}/mo does not outpace monthly interest.` }));
      return h('div', { class: 'payoff-card' }, ...nodes);
    }
    nodes.push(h('div', { class: 'payoff-card-main', text: formatPayoffMonth(p.debt_free_month) }));
    nodes.push(h('div', { class: 'payoff-card-meta', text: `${plural(p.months, 'month')} · ${money(p.total_interest_cents)} interest` }));
    if (isMin) {
      nodes.push(h('div', { class: 'payoff-card-sub', text: `Paying ${money(plan.minimums_total_cents)}/mo in minimums across ${plural(plan.cards.length, 'card')}.` }));
    } else if (minOnly.cannot_pay_off) {
      nodes.push(h('div', { class: 'payoff-card-sub', text: 'Minimums alone would not pay these cards off.' }));
    } else if (p.vs_minimums?.interest_saved_cents != null) {
      const savedInt = p.vs_minimums.interest_saved_cents;
      const savedMo = p.vs_minimums.months_saved;
      nodes.push(h('div', {
        class: 'payoff-card-sub',
        text: savedInt > 0 || savedMo > 0
          ? `Saves ${money(Math.max(0, savedInt))} and ${plural(Math.max(0, savedMo), 'month')} vs. minimums only.`
          : 'Matches paying minimums only.',
      }));
    }
    if (!isMin && p.with_extra && !p.with_extra.cannot_pay_off && plan.extra_delta_cents > 0) {
      const ex = p.with_extra;
      const sooner = ex.months_saved > 0 ? `${plural(ex.months_saved, 'month')} sooner (${formatPayoffMonth(ex.debt_free_month)})` : formatPayoffMonth(ex.debt_free_month);
      nodes.push(h('div', {
        class: 'payoff-card-extra',
        text: `+${money(plan.extra_delta_cents)}/mo: ${sooner}, saves ${money(Math.max(0, ex.interest_saved_cents))} interest.`,
      }));
    }
    return h('div', { class: `payoff-card${highlight ? ' best' : ''}` }, ...nodes);
  };

  $('pf-summary').replaceChildren(
    buildCard('Highest interest first (Avalanche)', avalanche, { highlight: avSavesVsSb || plan.cards.length === 1 }),
    buildCard('Smallest balance first (Snowball)', snowball, { highlight: !avSavesVsSb && plan.cards.length > 1 }),
    buildCard('Minimums only', minOnly, { isMin: true })
  );

  const avById = new Map(avalanche.cards.map((c) => [c.id, c]));
  const sbById = new Map(snowball.cards.map((c) => [c.id, c]));
  $('pf-cards').replaceChildren(...plan.cards.map((c) => {
    const avC = avById.get(c.id);
    const sbC = sbById.get(c.id);
    const aprCell = h('td', { class: 'num' },
      `${c.apr_percent}% `,
      h('span', { class: `payoff-badge${c.apr_source === 'typed' ? ' typed' : ''}`, text: c.apr_source === 'typed' ? 'Typed' : 'From bank' }));
    const minCell = h('td', { class: 'num' },
      money(c.minimum_payment_cents),
      c.minimum_source === 'estimated' ? h('span', { class: 'muted', text: ' (est.)' }) : null);
    const fmtSched = (sc) => sc?.payoff_month ? `${formatPayoffMonth(sc.payoff_month)} · ${money(sc.total_interest_cents)} int.` : '—';
    return h('tr', {},
      cell(c.display_name),
      cell(money(c.balance_cents), 'num'),
      aprCell,
      minCell,
      cell(fmtSched(avC)),
      cell(fmtSched(sbC)));
  }));

  if ($('pf-disclaimer')) $('pf-disclaimer').textContent = plan.disclaimer;
  if (resultsEl) resultsEl.hidden = false;
}

async function fetchAndRenderPayoffPlan({ useInputBudget = false } = {}) {
  const seq = ++payoffRequestSeq;
  const budgetInput = $('pf-budget');
  if (useInputBudget && budgetInput) payoffState.budget = budgetInput.value.trim();

  const aprOverrides = {};
  for (const [id, raw] of Object.entries(payoffState.aprOverrides)) {
    if (String(raw ?? '').trim() !== '') aprOverrides[id] = String(raw).trim();
  }

  const body = {
    extraDelta: payoffState.extraDelta,
    aprOverrides,
  };
  if (payoffState.budget !== '') body.monthlyBudget = payoffState.budget;
  if (Household.person) body.person = Household.person;

  try {
    const plan = await request('/api/cards/payoff-plan', body);
    if (seq !== payoffRequestSeq) return;
    renderPayoffPlanData(plan);
  } catch (err) {
    if (seq !== payoffRequestSeq) return;
    const statusEl = $('pf-status');
    const resultsEl = $('pf-results');
    if (resultsEl) resultsEl.hidden = true;
    if (statusEl) {
      statusEl.hidden = false;
      statusEl.className = 'payoff-status warn';
      statusEl.textContent = err.message;
    }
  }
}

async function renderCardPayoffPlanner() {
  const section = $('cd-payoff-section');
  if (!section) return;
  const hasCardDebt = (meta?.accounts || []).some((a) => a.is_card && a.balance_cents > 0 && Household.includes(a));
  if (!hasCardDebt) {
    section.hidden = true;
    return;
  }

  const form = $('pf-form');
  const extraInput = $('pf-extra');
  const extraVal = $('pf-extra-val');
  if (form && !form.dataset.bound) {
    form.dataset.bound = '1';
    form.onsubmit = (e) => {
      e.preventDefault();
      fetchAndRenderPayoffPlan({ useInputBudget: true });
    };
    if (extraInput) {
      extraInput.oninput = () => {
        payoffState.extraDelta = Number(extraInput.value) || 0;
        if (extraVal) extraVal.textContent = `+$${payoffState.extraDelta}`;
      };
      extraInput.onchange = () => {
        payoffState.extraDelta = Number(extraInput.value) || 0;
        if (extraVal) extraVal.textContent = `+$${payoffState.extraDelta}`;
        fetchAndRenderPayoffPlan({ useInputBudget: true });
      };
    }
  }

  await fetchAndRenderPayoffPlan();
}

// ---------------------------------------------------------------------------
// Credit score & credit report profile (Issue #74)

const CREDIT_CHECKLIST_KEY = 'credit-report-checklist';
const BUREAU_CLASS = { experian: 'cr-exp', transunion: 'cr-tu', equifax: 'cr-eq', other: 'cr-oth' };
const SCORE_BANDS_CHART = [
  { from: 300, to: 580, label: 'Poor', className: 'b-poor' },
  { from: 580, to: 670, label: 'Fair', className: 'b-fair' },
  { from: 670, to: 740, label: 'Good', className: 'b-good' },
  { from: 740, to: 800, label: 'Very good', className: 'b-vgood' },
  { from: 800, to: 850, label: 'Exceptional', className: 'b-vgood' },
];

let lastCreditProfile = null;

function formatAgeMonths(months) {
  if (months == null) return '—';
  const yrs = Math.floor(months / 12);
  const rem = months % 12;
  if (!yrs) return `${rem} mo`;
  if (!rem) return `${yrs} yr`;
  return `${yrs}y ${rem}m`;
}

function drawCreditTrend() {
  const cp = lastCreditProfile;
  const chartEl = $('cr-trend');
  const legendEl = $('cr-legend');
  if (!cp || !chartEl || !legendEl) return;

  const bureauFilter = $('cr-filter-bureau').value;
  const modelFilter = $('cr-filter-model').value;
  const filtered = (cp.trend ?? []).filter((s) =>
    (!bureauFilter || s.bureau === bureauFilter) && (!modelFilter || s.model === modelFilter));

  const groups = new Map();
  for (const s of filtered) {
    const key = `${s.bureau}|${s.model}`;
    if (!groups.has(key)) {
      groups.set(key, {
        key,
        bureau: s.bureau,
        name: `${s.bureau_label} · ${s.model_label}`,
        className: BUREAU_CLASS[s.bureau] || 'cr-oth',
        points: [],
      });
    }
    const x = Date.parse(`${s.as_of_date}T12:00:00Z`);
    const tipParts = [
      `<strong>${escHtml(s.bureau_label)} · ${escHtml(s.model_label)}</strong>`,
      `<div><span>${escHtml(shortDate(s.as_of_date))}</span><span>${s.score} (${escHtml(s.band)})</span></div>`,
    ];
    if (s.source) tipParts.push(`<div><span>Source</span><span>${escHtml(s.source)}</span></div>`);
    groups.get(key).points.push({
      x,
      value: s.score,
      label: shortDate(s.as_of_date),
      shortLabel: new Date(x).toLocaleDateString('en-US', { month: 'short', year: '2-digit' }),
      tip: tipParts.join(''),
    });
  }

  const series = [...groups.values()];
  Charts.trendLines(chartEl, {
    series,
    height: window.innerWidth <= 720 ? 220 : 260,
    yMin: 300,
    yMax: 850,
    yTicks: [300, 580, 670, 740, 800, 850],
    bands: SCORE_BANDS_CHART,
    ariaLabel: 'Credit score trend over time',
  });

  legendEl.replaceChildren(...series.map((s) =>
    h('span', {}, h('span', { class: `sw ${s.className}` }), s.name)));
}

function escHtml(s) {
  return String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}

function resetCreditScoreForm() {
  const form = $('cr-score-form');
  form.reset();
  form.id.value = '';
  form.as_of_date.value = today();
  $('cr-score-form-title').textContent = 'Log a credit score';
  $('cr-score-submit').textContent = 'Save score';
  $('cr-score-cancel').hidden = true;
}

function editCreditScore(entry) {
  const form = $('cr-score-form');
  form.id.value = String(entry.id);
  form.score.value = String(entry.score);
  form.as_of_date.value = entry.as_of_date;
  form.bureau.value = entry.bureau;
  form.model.value = entry.model;
  form.source.value = entry.source ?? '';
  form.notes.value = entry.notes ?? '';
  $('cr-score-form-title').textContent = `Edit ${entry.bureau_label} score (${shortDate(entry.as_of_date)})`;
  $('cr-score-submit').textContent = 'Update score';
  $('cr-score-cancel').hidden = false;
  $('cr-score-wrap').open = true;
  form.score.focus();
  $('cr-score-wrap').scrollIntoView({ behavior: reduceMotion() ? 'auto' : 'smooth', block: 'nearest' });
}

function resetCreditFactorsForm() {
  const form = $('cr-factors-form');
  form.reset();
  form.id.value = '';
  form.as_of_date.value = today();
  $('cr-factors-form-title').textContent = 'Add a report snapshot';
  $('cr-factors-submit').textContent = 'Save snapshot';
  $('cr-factors-cancel').hidden = true;
}

function editCreditFactors(entry) {
  const form = $('cr-factors-form');
  form.id.value = String(entry.id);
  form.as_of_date.value = entry.as_of_date;
  form.bureau.value = entry.bureau;
  form.on_time_payment_pct.value = entry.on_time_payment_pct ?? '';
  form.oldest_account_months.value = entry.oldest_account_months ?? '';
  form.average_account_months.value = entry.average_account_months ?? '';
  form.hard_inquiries_2y.value = entry.hard_inquiries_2y ?? '';
  form.derogatory_marks.value = entry.derogatory_marks ?? '';
  form.notes.value = entry.notes ?? '';
  $('cr-factors-form-title').textContent = `Edit ${entry.bureau_label} snapshot (${shortDate(entry.as_of_date)})`;
  $('cr-factors-submit').textContent = 'Update snapshot';
  $('cr-factors-cancel').hidden = false;
  $('cr-factors-wrap').open = true;
  form.on_time_payment_pct.focus();
  $('cr-factors-wrap').scrollIntoView({ behavior: reduceMotion() ? 'auto' : 'smooth', block: 'nearest' });
}

async function deleteCreditScoreRow(entry) {
  const ok = await ask({
    title: `Delete ${entry.bureau_label} score (${entry.score})?`,
    text: `Recorded on ${shortDate(entry.as_of_date)}.`,
    ok: 'Delete',
    danger: true,
  });
  if (!ok) return;
  try {
    await api(`/api/credit-profile/scores/${entry.id}/delete`, {});
    showMessage('Score deleted.');
    if ($('cr-score-form').id.value === String(entry.id)) resetCreditScoreForm();
    await renderCredit();
  } catch (err) {
    showMessage(err.message, true);
  }
}

async function deleteCreditFactorsRow(entry) {
  const ok = await ask({
    title: `Delete ${entry.bureau_label} report snapshot?`,
    text: `Recorded on ${shortDate(entry.as_of_date)}.`,
    ok: 'Delete',
    danger: true,
  });
  if (!ok) return;
  try {
    await api(`/api/credit-profile/factors/${entry.id}/delete`, {});
    showMessage('Report snapshot deleted.');
    if ($('cr-factors-form').id.value === String(entry.id)) resetCreditFactorsForm();
    await renderCredit();
  } catch (err) {
    showMessage(err.message, true);
  }
}

async function loadCreditChecklist() {
  try {
    const { value } = await api(`/api/ui-settings/${CREDIT_CHECKLIST_KEY}`);
    const checked = value && typeof value === 'object' ? value : {};
    for (const input of $('cr-checklist').querySelectorAll('input[data-check-bureau]')) {
      input.checked = Boolean(checked[input.dataset.checkBureau]);
    }
  } catch { /* ignore */ }
}

async function saveCreditChecklist() {
  const value = {};
  for (const input of $('cr-checklist').querySelectorAll('input[data-check-bureau]')) {
    value[input.dataset.checkBureau] = input.checked;
  }
  try {
    await api(`/api/ui-settings/${CREDIT_CHECKLIST_KEY}`, { value });
  } catch (err) {
    showMessage(`Couldn't save checklist: ${err.message}`, true);
  }
}

async function renderCredit() {
  const cp = await api('/api/credit-profile');
  lastCreditProfile = cp;

  // Latest score cards per bureau
  const latestEntries = Object.values(cp.latest_by_bureau ?? {});
  if (latestEntries.length) {
    $('cr-latest').replaceChildren(...latestEntries.map((s) => {
      const deltaEl = s.delta == null || s.delta === 0
        ? (s.delta === 0 ? h('span', { class: 'credit-delta', text: '0 pts' }) : null)
        : h('span', { class: `credit-delta ${s.delta > 0 ? 'up' : 'down'}`, text: `${s.delta > 0 ? '+' : ''}${s.delta} pts` });
      return h('div', { class: 'credit-bureau-card' },
        h('div', { class: 'credit-bureau-top' },
          h('strong', { text: s.bureau_label }),
          h('span', { class: `band-pill band-${s.band_key}`, text: s.band })),
        h('div', { class: 'credit-bureau-score-row' },
          h('strong', { class: 'credit-bureau-score', text: String(s.score) }),
          deltaEl),
        h('div', { class: 'credit-bureau-sub', text: [s.model_label, s.source, shortDate(s.as_of_date)].filter(Boolean).join(' · ') }));
    }));
  } else {
    $('cr-latest').replaceChildren(
      h('div', { class: 'credit-bureau-card' },
        h('strong', { text: 'No credit scores logged yet' }),
        h('div', { class: 'credit-bureau-sub', text: 'Click "Log score" to track Experian, Equifax, or TransUnion readings over time.' })));
  }

  // Trend chart
  drawCreditTrend();

  // Live credit factors from connected cards
  const live = cp.live;
  const utilPct = live.overall_utilization == null ? '—' : `${Math.round(live.overall_utilization * 1000) / 10}%`;
  const utilTone = live.overall_utilization == null ? '' : live.overall_utilization >= 0.7 ? 'bad' : live.overall_utilization >= 0.3 ? 'warn' : 'good';
  $('cr-live-stats').replaceChildren(
    h('div', { class: `stat ${utilTone}` },
      h('span', { text: 'Overall utilization' }),
      h('strong', { text: utilPct }),
      live.utilization_band ? h('small', { text: live.utilization_band }) : null),
    stat('cr:debt', 'Total revolving debt', live.total_revolving_debt_cents, null, '', money),
    stat('cr:limit', 'Total credit limit', live.total_credit_limit_cents, null, '', money),
    h('div', { class: `stat${live.overdue_count ? ' bad' : ''}` },
      h('span', { text: 'Cards tracked' }),
      h('strong', { text: String(live.card_count) }),
      live.overdue_count ? h('small', { text: `${live.overdue_count} overdue` }) : h('small', { text: `${live.upcoming_due_dates.length} due soon` })));

  if (!live.cards.length) {
    emptyRow($('cr-live-cards'), 6, 'No credit cards connected yet. Link a bank or import a card account to see live utilization.');
  } else {
    $('cr-live-cards').replaceChildren(...live.cards.map((c) => {
      const u = c.utilization;
      const due = c.next_payment_due_date;
      const paid = (c.balance_cents ?? 0) <= 0;
      const utilNode = u == null ? '—' : h('div', { class: 'util-wrap' },
        h('span', { class: 'util' }, h('span', { class: `util-fill${u >= 0.7 ? ' bad' : u >= 0.3 ? ' warn' : ''}`, style: `transform:scaleX(${Math.min(1, u)})` })),
        h('span', { text: pct(u) }));
      const dueNode = paid
        ? h('span', { class: 'paid-off' }, icon('check'), 'Paid off')
        : c.is_overdue
          ? h('span', { class: 'credit-delta down', text: 'Overdue' })
          : due ? `${shortDate(due)} (${dueText(due)})` : '—';
      return h('tr', {},
        cell(c.display_name),
        cell(money(c.balance_cents), 'num'),
        cell(money(c.credit_limit_cents), 'num'),
        cell(utilNode, 'cr-util-cell'),
        cell(c.purchase_apr != null ? `${c.purchase_apr.toFixed(2)}%` : '—', 'num'),
        cell(dueNode));
    }));
  }

  // Score history table
  if (!cp.scores.length) {
    emptyRow($('cr-scores'), 8, 'No scores recorded yet. Use "Log a credit score" above to add your first reading.');
  } else {
    $('cr-scores').replaceChildren(...cp.scores.map((s) =>
      h('tr', {},
        cell(shortDate(s.as_of_date)),
        cell(String(s.score), 'num'),
        cell(h('span', { class: `band-pill band-${s.band_key}`, text: s.band })),
        cell(s.bureau_label),
        cell(s.model_label),
        cell(s.source || '—'),
        cell(s.notes || '—', 'cr-notes-cell'),
        h('td', { class: 'row-actions' },
          h('div', {},
            h('button', { type: 'button', class: 'small ghost', text: 'Edit', onclick: () => editCreditScore(s) }),
            h('button', { type: 'button', class: 'small ghost danger', text: 'Delete', onclick: () => deleteCreditScoreRow(s) }))))));
  }

  // Manual credit report factors
  const lf = cp.latest_factors;
  if (lf) {
    $('cr-factors-latest').replaceChildren(
      h('div', { class: 'stat' }, h('span', { text: 'On-time payments' }), h('strong', { text: lf.on_time_payment_pct == null ? '—' : `${lf.on_time_payment_pct}%` }), h('small', { text: `${lf.bureau_label} · ${shortDate(lf.as_of_date)}` })),
      h('div', { class: 'stat' }, h('span', { text: 'Oldest account' }), h('strong', { text: formatAgeMonths(lf.oldest_account_months) })),
      h('div', { class: 'stat' }, h('span', { text: 'Average age' }), h('strong', { text: formatAgeMonths(lf.average_account_months) })),
      h('div', { class: 'stat' }, h('span', { text: 'Hard inquiries (2y)' }), h('strong', { text: lf.hard_inquiries_2y == null ? '—' : String(lf.hard_inquiries_2y) })),
      h('div', { class: `stat${(lf.derogatory_marks ?? 0) > 0 ? ' bad' : ''}` }, h('span', { text: 'Derogatory marks' }), h('strong', { text: lf.derogatory_marks == null ? '—' : String(lf.derogatory_marks) })));
  } else {
    $('cr-factors-latest').replaceChildren();
  }

  if (!cp.factors.length) {
    emptyRow($('cr-factors-list'), 8, 'No report factor snapshots yet. Optional — add one after checking AnnualCreditReport.com.');
  } else {
    $('cr-factors-list').replaceChildren(...cp.factors.map((f) =>
      h('tr', {},
        cell(shortDate(f.as_of_date)),
        cell(f.bureau_label),
        cell(f.on_time_payment_pct == null ? '—' : `${f.on_time_payment_pct}%`, 'num'),
        cell(formatAgeMonths(f.oldest_account_months), 'num'),
        cell(formatAgeMonths(f.average_account_months), 'num'),
        cell(f.hard_inquiries_2y == null ? '—' : String(f.hard_inquiries_2y), 'num'),
        cell(f.derogatory_marks == null ? '—' : String(f.derogatory_marks), 'num'),
        h('td', { class: 'row-actions' },
          h('div', {},
            h('button', { type: 'button', class: 'small ghost', text: 'Edit', onclick: () => editCreditFactors(f) }),
            h('button', { type: 'button', class: 'small ghost danger', text: 'Delete', onclick: () => deleteCreditFactorsRow(f) }))))));
  }

  if (cp.annual_report?.url) $('cr-annual-link').href = cp.annual_report.url;
  if (cp.annual_report?.note) $('cr-annual-note').textContent = cp.annual_report.note;

  await loadCreditChecklist();
}

$('cr-add-score-btn').onclick = () => {
  resetCreditScoreForm();
  $('cr-score-wrap').open = true;
  $('cr-score-form').score.focus();
  $('cr-score-wrap').scrollIntoView({ behavior: reduceMotion() ? 'auto' : 'smooth', block: 'nearest' });
};
$('cr-score-cancel').onclick = () => {
  resetCreditScoreForm();
  $('cr-score-wrap').open = false;
};
$('cr-factors-cancel').onclick = () => {
  resetCreditFactorsForm();
  $('cr-factors-wrap').open = false;
};
$('cr-filter-bureau').onchange = drawCreditTrend;
$('cr-filter-model').onchange = drawCreditTrend;
for (const input of $('cr-checklist').querySelectorAll('input[data-check-bureau]')) {
  input.onchange = saveCreditChecklist;
}

$('cr-score-form').as_of_date.value = today();
$('cr-score-form').onsubmit = async (event) => {
  event.preventDefault();
  const form = event.target;
  const raw = Object.fromEntries(new FormData(form));
  const id = raw.id;
  const body = {
    score: raw.score,
    as_of_date: raw.as_of_date,
    bureau: raw.bureau,
    model: raw.model,
    source: raw.source,
    notes: raw.notes,
  };
  await busy(form.querySelector('[type=submit]'), async () => {
    try {
      if (id) {
        await api(`/api/credit-profile/scores/${id}/update`, body);
        showMessage('Credit score updated.');
      } else {
        await api('/api/credit-profile/scores', body);
        showMessage('Credit score saved.');
      }
      resetCreditScoreForm();
      $('cr-score-wrap').open = false;
      await renderCredit();
    } catch (err) {
      showMessage(err.message, true);
    }
  });
};

$('cr-factors-form').as_of_date.value = today();
$('cr-factors-form').onsubmit = async (event) => {
  event.preventDefault();
  const form = event.target;
  const raw = Object.fromEntries(new FormData(form));
  const id = raw.id;
  const body = {
    as_of_date: raw.as_of_date,
    bureau: raw.bureau,
    on_time_payment_pct: raw.on_time_payment_pct === '' ? null : raw.on_time_payment_pct,
    oldest_account_months: raw.oldest_account_months === '' ? null : raw.oldest_account_months,
    average_account_months: raw.average_account_months === '' ? null : raw.average_account_months,
    hard_inquiries_2y: raw.hard_inquiries_2y === '' ? null : raw.hard_inquiries_2y,
    derogatory_marks: raw.derogatory_marks === '' ? null : raw.derogatory_marks,
    notes: raw.notes,
  };
  await busy(form.querySelector('[type=submit]'), async () => {
    try {
      if (id) {
        await api(`/api/credit-profile/factors/${id}/update`, body);
        showMessage('Report snapshot updated.');
      } else {
        await api('/api/credit-profile/factors', body);
        showMessage('Report snapshot saved.');
      }
      resetCreditFactorsForm();
      $('cr-factors-wrap').open = false;
      await renderCredit();
    } catch (err) {
      showMessage(err.message, true);
    }
  });
};

// ---------------------------------------------------------------------------
// Loans and gifts (entered by hand)

async function renderLoans() {
  const { summary } = await api('/api/accounts');
  await Promise.all([renderLoanPayoff(), renderManualEntries(summary.netCashCents)]);
}

async function renderManualEntries(netCashCents) {
  const { summary, entries } = await api('/api/manual-entries');
  rollNumber($('me-owed'), 'me:owed', summary.loansOutstandingCents, money);
  rollNumber($('me-gifts'), 'me:gifts', summary.giftsTotalCents, money);
  rollNumber($('me-net'), 'me:net', netCashCents - summary.loansOutstandingCents, money);

  $('me-people').replaceChildren(...summary.byCounterparty.map((p) => {
    const parts = [];
    if (p.outstandingCents) parts.push(`owe ${money(p.outstandingCents)}`);
    if (p.repaidCents) parts.push(`repaid ${money(p.repaidCents)}`);
    if (p.giftsCents) parts.push(`gifts ${money(p.giftsCents)}`);
    return h('li', {}, h('strong', { text: p.counterparty }), `: ${parts.join(', ') || 'nothing owed'}`);
  }));
  $('me-people-list').replaceChildren(...summary.byCounterparty.map((p) => h('option', { value: p.counterparty })));

  if (entries.length === 0) return emptyRow($('manual-entries'), 7, 'No loans or gifts yet. Use "Add a loan or gift" above.');
  $('manual-entries').replaceChildren(...entries.map((e) => {
    const actions = h('div');
    if (e.type === 'loan' && e.outstanding_cents > 0) {
      actions.append(h('button', { type: 'button', class: 'small', 'data-focus-key': `repay-${e.id}`, text: 'Record repayment', onclick: () => recordRepayment(e) }));
    }
    actions.append(h('button', { type: 'button', class: 'small ghost', 'data-focus-key': `edit-${e.id}`, text: 'Edit', onclick: () => editEntry(e) }));
    actions.append(h('button', { type: 'button', class: 'small ghost danger', text: 'Delete', onclick: () => deleteEntry(e) }));
    const repayments = e.repayments ?? [];
    const repaymentsNode = repayments.length
      ? h('details', { class: 'repayments-disclosure' },
          h('summary', { text: `${plural(repayments.length, 'repayment')} (${money(e.repaid_cents, e.currency)})` }),
          h('ul', { class: 'repayments-list' }, ...repayments.map((r) => h('li', {},
            h('span', { text: `${shortDate(r.date)} · ${money(r.amount_cents, e.currency)}${r.notes ? ` · ${r.notes}` : ''}` }),
            h('button', {
              type: 'button',
              class: 'small ghost danger',
              'aria-label': `Delete repayment of ${money(r.amount_cents, e.currency)} on ${shortDate(r.date)}`,
              text: 'Remove',
              onclick: () => deleteRepaymentItem(e, r),
            })))))
      : null;
    const descCell = h('td', {},
      h('div', { text: `${e.counterparty} · ${e.description}` }),
      e.notes ? h('div', { class: 'muted entry-note', text: e.notes }) : null,
      repaymentsNode);
    return h('tr', {},
      descCell,
      cell(shortDate(e.date)),
      h('td', {}, h('span', { class: `tag ${e.type}`, text: e.type === 'loan' ? 'Loan' : 'Gift' })),
      cell(e.category ? category(e.category) : '—'),
      cell(money(e.amount_cents, e.currency), 'num'),
      cell(e.type === 'loan' ? money(e.outstanding_cents, e.currency) : '—', 'num'),
      h('td', { class: 'row-actions' }, actions));
  }));
}

async function editEntry(entry) {
  const saved = await ask({
    title: `Edit ${entry.type === 'loan' ? 'loan' : 'gift'}`,
    fields: [
      {
        name: 'type',
        label: 'Type',
        type: 'select',
        value: entry.type,
        options: [
          { value: 'loan', label: 'Loan (to be repaid)' },
          { value: 'gift', label: 'Gift (not repaid)' },
        ],
      },
      { name: 'counterparty', label: 'Who', value: entry.counterparty, maxlength: 100 },
      { name: 'description', label: 'What for', value: entry.description, maxlength: 200 },
      { name: 'amount', label: 'Amount ($)', inputmode: 'decimal', value: (entry.amount_cents / 100).toFixed(2) },
      { name: 'date', label: 'Date', type: 'date', value: entry.date },
      { name: 'category', label: 'Category (optional)', value: entry.category || '', maxlength: 60, required: false },
      { name: 'notes', label: 'Notes (optional)', value: entry.notes || '', maxlength: 1000, required: false },
    ],
    ok: 'Save changes',
    onSubmit: (v) => api(`/api/manual-entries/${entry.id}/update`, v),
  });
  if (!saved) return;
  showMessage('Entry updated.');
  await renderLoans();
  (document.querySelector(`[data-focus-key="edit-${entry.id}"]`) || $('me-form-wrap')?.querySelector('summary'))?.focus();
}

async function deleteRepaymentItem(entry, repayment) {
  const ok = await ask({
    title: 'Delete this repayment?',
    text: `Removes the ${money(repayment.amount_cents, entry.currency)} repayment on ${shortDate(repayment.date)} for "${entry.description}". This increases what is still owed.`,
    ok: 'Delete repayment',
    danger: true,
  });
  if (!ok) return;
  try {
    await api(`/api/manual-entries/repayments/${repayment.id}/delete`, {});
    showMessage('Repayment deleted.');
    await renderLoans();
    (document.querySelector(`[data-focus-key="repay-${entry.id}"]`) || document.querySelector(`[data-focus-key="edit-${entry.id}"]`) || $('me-form-wrap')?.querySelector('summary'))?.focus();
  } catch (err) {
    showMessage(err.message, true);
  }
}

async function recordRepayment(entry) {
  const saved = await ask({
    title: `Repayment to ${entry.counterparty}`,
    text: `Still owed: ${money(entry.outstanding_cents)}`,
    fields: [
      { name: 'amount', label: 'Amount ($)', inputmode: 'decimal', placeholder: (entry.outstanding_cents / 100).toFixed(2) },
      { name: 'date', label: 'Date', type: 'date', value: today() },
    ],
    ok: 'Save repayment',
    onSubmit: (v) => api(`/api/manual-entries/${entry.id}/repayments`, v),
  });
  if (!saved) return;
  showMessage('Repayment saved.');
  await renderLoans();
  (document.querySelector(`[data-focus-key="repay-${entry.id}"]`) || $('me-form-wrap')?.querySelector('summary'))?.focus();
}

async function deleteEntry(entry) {
  const ok = await ask({ title: `Delete "${entry.description}"?`, text: `${money(entry.amount_cents)} from ${entry.counterparty}. This also removes its repayments.`, ok: 'Delete', danger: true });
  if (!ok) return;
  try {
    await api(`/api/manual-entries/${entry.id}/delete`, {});
    showMessage('Entry deleted.');
    await renderLoans();
    $('me-form-wrap')?.querySelector('summary')?.focus();
  } catch (err) {
    showMessage(err.message, true);
  }
}

$('me-form').date.value = today();
$('me-form').onsubmit = async (event) => {
  event.preventDefault();
  const form = event.target;
  const body = Object.fromEntries(new FormData(form));
  const parsedAmount = Number(String(body.amount || '').replace(/[$,\s]/g, ''));
  const warnings = [];
  if (Number.isFinite(parsedAmount) && parsedAmount > 1_000_000) {
    warnings.push(`the amount is ${money(Math.round(parsedAmount * 100))}`);
  }
  const curDate = today();
  if (body.date && body.date > curDate) {
    warnings.push(`the date (${shortDate(body.date)}) is in the future`);
  } else if (body.date && Number(body.date.slice(0, 4)) < Number(curDate.slice(0, 4)) - 50) {
    warnings.push(`the date (${shortDate(body.date)}) is more than 50 years ago`);
  }
  if (warnings.length) {
    const ok = await ask({
      title: 'Are you sure?',
      text: `Please double-check this entry: ${warnings.join(' and ')}. Save it anyway?`,
      ok: 'Yes, save it',
    });
    if (!ok) return;
  }
  await busy(form.querySelector('[type=submit]'), async () => {
    try {
      await api('/api/manual-entries', body);
      showMessage(`Saved ${body.type} from ${body.counterparty}.`);
      form.reset();
      form.date.value = today();
      $('me-form-wrap').open = false;
      await renderLoans();
      $('me-form-wrap').querySelector('summary')?.focus();
    } catch (err) {
      showMessage(err.message, true);
    }
  });
};

// ---------------------------------------------------------------------------
// Import transactions from bank files

const FORMAT_NAMES = {
  chase_card_csv: 'Chase credit card CSV',
  chase_bank_csv: 'Chase checking/savings CSV',
  bofa_card_csv: 'Bank of America credit card CSV',
  bofa_bank_csv: 'Bank of America checking/savings CSV',
  wells_fargo_csv: 'Wells Fargo CSV',
  capital_one_card_csv: 'Capital One credit card CSV',
  capital_one_bank_csv: 'Capital One 360 CSV',
  amex_csv: 'American Express CSV',
  citi_csv: 'Citi CSV',
  discover_card_csv: 'Discover CSV',
  apple_card_csv: 'Apple Card CSV',
  us_bank_csv: 'U.S. Bank CSV',
  generic_csv: 'Bank CSV',
  ofx: 'QFX/OFX',
  pdf_statement: 'PDF statement',
};

// "as of Mar 3" under a balance only the person can refresh, flagged once it is old.
function balanceAge(a) {
  if (a.connection_id != null || a.balance_cents == null || !a.balance_date) return null;
  return h('small', { class: `balance-age${a.balance_is_old ? ' stale-pill' : ''}`, text: `${a.balance_is_old ? 'Old balance: ' : ''}as of ${shortDate(a.balance_date)}` });
}

// Accounts you added yourself (no bank connection): list, add, update, delete.
function renderOwnAccounts() {
  const own = meta.accounts.filter((a) => a.connection_id == null);
  const kinds = meta.account_kinds || [];
  if (!own.length) emptyRow($('im-accounts'), 5, 'None yet. Use "Add an account" below if your bank is not linked in Banks & sync.');
  else {
    $('im-accounts').replaceChildren(...own.map((a) => h('tr', {},
      cell(a.institution),
      cell(a.display_name),
      cell(a.is_card ? 'Credit card' : category(a.subtype || a.type)),
      h('td', { class: 'num' }, money(a.balance_cents, a.currency), balanceAge(a)),
      h('td', { class: 'row-actions' }, h('div', {},
        h('button', { type: 'button', class: 'small ghost', 'data-focus-key': `rename-acct-${a.id}`, 'aria-label': `Rename ${a.display_name}`, text: 'Rename', onclick: async () => {
          const v = await ask({
            title: `Rename ${a.display_name}`,
            text: a.name ? `Leave blank to use "${a.name}".` : 'Leave blank to clear.',
            fields: [{ name: 'nickname', label: 'Short name', value: a.nickname || '', placeholder: a.name || '', maxlength: 40, required: false }],
            ok: 'Save',
          });
          if (!v) return;
          try {
            await api(`/api/accounts/${a.id}/nickname`, { nickname: v.nickname });
            cache.clear();
            await loadMeta();
            renderOwnAccounts();
            showMessage(v.nickname.trim() ? 'Account renamed.' : 'Account name reset.');
            document.querySelector(`[data-focus-key="rename-acct-${a.id}"]`)?.focus();
          } catch (err) { showMessage(err.message, true); }
        } }),
        h('button', { type: 'button', class: 'small ghost', 'data-focus-key': `balance-${a.id}`, text: 'Set balance', onclick: async () => {
          const v = await ask({
            title: `Balance today for ${a.display_name}`,
            text: a.kind === 'liability' ? 'For a card, enter what you owe.' : '',
            fields: [{ name: 'balance', label: 'Balance ($)', value: a.balance_cents != null ? (a.balance_cents / 100).toFixed(2) : '', inputmode: 'decimal', placeholder: '0.00' }],
            ok: 'Save',
          });
          if (!v?.balance) return;
          try {
            await api(`/api/accounts/${a.id}/balance`, { balance: v.balance });
            cache.clear();
            await loadMeta();
            renderOwnAccounts();
            document.querySelector(`[data-focus-key="balance-${a.id}"]`)?.focus();
          } catch (err) { showMessage(err.message, true); }
        } }),
        h('button', { type: 'button', class: 'small ghost', text: 'Delete', onclick: async () => {
          const ok = await ask({ title: `Delete ${a.display_name}?`, text: 'This also deletes every transaction imported into it.', ok: 'Delete account', danger: true });
          if (!ok) return;
          try {
            const r = await api(`/api/accounts/${a.id}/delete`, {});
            showMessage(`Deleted, along with ${plural(r.transactions, 'transaction')}.`);
            await loadMeta();
            await renderImport();
            $('im-account-wrap')?.querySelector('summary')?.focus();
          } catch (err) { showMessage(err.message, true); }
        } }))))));
  }
  const kind = $('im-account-kind');
  if (!kind.options.length) kind.replaceChildren(...kinds.map((k) => h('option', { value: k.value, text: k.label })));
  $('im-account-form').onsubmit = async (event) => {
    event.preventDefault();
    const form = event.target;
    try {
      const created = await api('/api/accounts', Object.fromEntries(new FormData(form)));
      form.reset();
      $('im-account-wrap').open = false;
      await loadMeta();
      renderOwnAccounts();
      const refreshed = refreshOpenImportPreviews(created?.id ?? null);
      showMessage(refreshed ? 'Account added and ready for your file above.' : 'Account added. Now drop its bank file above.');
      if (!refreshed) $('im-account-wrap').querySelector('summary')?.focus();
    } catch (err) {
      showMessage(err.message, true);
    }
  };
}

function refreshOpenImportPreviews(newAccountId = null) {
  let count = 0;
  for (const card of $('im-previews').querySelectorAll('.import-card')) {
    if (typeof card._refreshPreview === 'function') {
      card._refreshPreview(newAccountId);
      count++;
    }
  }
  return count;
}

async function renderImport() {
  renderOwnAccounts();
  LookAfter.renderWatchedFolder();
  if (!$('im-bank-help').childNodes.length) $('im-bank-help').append(Welcome.bankHelp());
  $('im-file').onchange = (e) => {
    for (const f of e.target.files) previewFile(f);
    e.target.value = '';
  };
  const drop = $('im-drop');
  drop.ondragover = (e) => { e.preventDefault(); drop.classList.add('over'); };
  drop.ondragleave = () => drop.classList.remove('over');
  drop.ondrop = (e) => {
    e.preventDefault();
    drop.classList.remove('over');
    for (const f of e.dataTransfer.files) previewFile(f);
  };
  const { imports } = await api('/api/imports');
  if (!imports.length) emptyRow($('im-history'), 6, 'Nothing imported yet.');
  else {
    $('im-history').replaceChildren(...imports.map((b) => h('tr', {},
      cell(b.filename, 'desc'),
      cell(new Date(`${b.created_at}Z`).toLocaleDateString()),
      cell(accountName(b.account_id)),
      cell(b.first_date ? `${shortDate(b.first_date)} – ${shortDate(b.last_date)}` : '—'),
      cell(String(b.still_present), 'num'),
      h('td', { class: 'row-actions' }, h('button', { type: 'button', class: 'small ghost', onclick: async () => {
        const ok = await ask({ title: 'Undo this import?', text: `Removes ${plural(b.still_present, 'transaction')} added from "${b.filename}".${b.set_balance ? ' The balance it set is taken back too.' : ''}`, ok: 'Undo import', danger: true });
        if (!ok) return;
        try {
          const r = await api(`/api/imports/${b.id}/undo`, {});
          cache.clear();
          await loadMeta();
          showMessage(`Removed ${plural(r.removed, 'transaction')}${r.balance_restored ? ' and put the balance back' : ''}.`);
          await renderImport();
          ($('im-history').querySelector('button') || $('im-file'))?.focus();
        } catch (err) { showMessage(err.message, true); }
      } }, icon('undo'), 'Undo')))));
  }
}

/**
 * The balance part of an import preview: what the balance will be, where it
 * comes from, and a box to correct it. `b` is the preview's balance (null when
 * a bank link keeps this account's balance).
 */
function importBalance(b, typed, currency, onInput) {
  const none = { el: null, value: () => undefined, changes: () => false };
  if (!b) return none;
  if (!b.is_latest) {
    const current = b.previous_cents == null ? '' : ` It stays at ${money(b.previous_cents, currency)}, as of ${shortDate(b.previous_date)}.`;
    return { ...none, el: h('p', { class: 'muted', text: `This file does not change your current balance.${current}` }) };
  }
  const asText = (cents) => (cents == null ? '' : (cents / 100).toFixed(2));
  const input = h('input', { inputmode: 'decimal', autocomplete: 'off', placeholder: '0.00', value: typed ?? asText(b.amount_cents), oninput: () => onInput(input.value) });
  const help = {
    file: 'This balance is in the file. Change it if it looks wrong.',
    worked_out: `Your last balance of ${money(b.previous_cents, currency)} plus the new transactions. Does it match your bank? Fix it here if not.`,
    ask: `This file has no balance. Type ${b.owes ? 'what you owed' : 'it'} to include this account in your totals, or leave it blank.`,
  }[b.source];
  return {
    el: h('div', { class: 'import-balance' },
      h('label', {}, `${b.owes ? 'What you owe' : 'Balance'} after this file, as of ${shortDate(b.as_of)} (${currency === 'USD' ? '$' : currency})`, input),
      h('p', { class: 'muted', text: help }),
      b.source !== 'ask' && b.previous_cents != null ? h('p', { class: 'muted', text: 'Leave it blank to keep the balance you have now.' }) : null),
    value: () => input.value,
    changes: () => input.value.trim() !== '' && (b.as_of !== b.previous_date || input.value.replace(/[$,\s]/g, '') !== asText(b.previous_cents)),
  };
}

// `more` is set for the second and later accounts in one PDF statement.
async function previewFile(file, more = null) {
  let title = file.name;
  const box = h('div', { class: 'import-card' }, h('strong', { text: title }), h('div', { class: 'skel' }), h('div', { class: 'skel', style: 'width:60%' }));
  if (more) more.after.after(box);
  else $('im-previews').prepend(box);
  const removeBox = () => {
    delete box._refreshPreview;
    box.remove();
    ($('im-previews').querySelector('button:not(:disabled)') || $('im-file'))?.focus();
  };
  if (file.size > 12 * 1024 * 1024) {
    box.replaceChildren(
      h('strong', { text: file.name }),
      h('p', { class: 'error', text: 'That file is too big. Download a shorter date range.' }),
      h('div', { class: 'actions' }, h('button', { type: 'button', class: 'ghost', text: 'Remove', onclick: removeBox }))
    );
    return;
  }
  let content;
  try {
    content = more?.content ?? (await (Statements.isPdf(file) ? Statements.read(file) : file.text()));
  } catch (err) {
    box.replaceChildren(h('strong', { text: file.name }), h('p', { class: 'error', text: err.message }),
      h('div', {}, h('button', { type: 'button', class: 'ghost', text: 'Remove', onclick: removeBox })));
    return;
  }
  const pdf = Statements.isPdf(file) ? Statements.review(more?.part ?? 0) : null; // the checking step
  let currentAccountId = null;
  let includeSyncedOverlap = false;
  let inlineAddOpen = !meta.accounts.length; // First file: go straight to naming its account.
  let typedBalance = null; // what the person typed in the balance box, kept while the preview redraws

  const show = async (accountId) => {
    try {
      const p = await api('/api/import/preview', { filename: file.name, content, accountId, includeSyncedOverlap, statement: pdf?.fixes() });
      pdf?.see(p);
      if (p.statement?.parts > 1) {
        title = `${file.name} (account ${p.statement.part + 1} of ${p.statement.parts})`;
        if (!more) {
          more = { after: box };
          for (let part = p.statement.parts - 1; part > 0; part--) previewFile(file, { after: box, part, content });
        }
      }
      currentAccountId = p.account_id != null ? String(p.account_id) : null;
      const select = h('select', { 'aria-label': 'Account' },
        h('option', { value: '', text: 'Pick the account…' }),
        meta.accounts.map((a) => h('option', { value: String(a.id), text: a.display_name })));
      select.value = currentAccountId ?? '';
      select.onchange = () => {
        includeSyncedOverlap = false;
        typedBalance = null;
        show(select.value || null);
      };

      const addToggleBtn = h('button', {
        type: 'button',
        class: p.account_id == null ? 'small' : 'small ghost',
        onclick: () => {
          inlineAddOpen = !inlineAddOpen;
          show(select.value || null);
        },
      }, inlineAddOpen ? null : icon('plus'), inlineAddOpen ? 'Cancel' : 'Add account');

      let inlineAddForm = null;
      if (inlineAddOpen) {
        const kinds = meta.account_kinds ?? [];
        const kindName = p.is_card === true ? 'card' : p.is_card === false ? 'checking' : 'account';
        const nameIn = h('input', { name: 'name', required: true, maxlength: 60, value: p.bank ? `${p.bank} ${kindName}`.replace(/card card$/i, 'Card') : meta.accounts.length ? '' : `My ${kindName}`, placeholder: 'e.g. Everyday checking' });
        const bankIn = h('input', { name: 'institution', maxlength: 60, value: p.bank || '', placeholder: p.bank || 'e.g. Chase (optional)' });
        const kindSel = h('select', { name: 'kind' }, kinds.map((k) => h('option', { value: k.value, text: k.label })));
        if (p.is_card) kindSel.value = 'credit_card';
        const maskIn = h('input', { name: 'mask', maxlength: 4, value: p.account_last4 || '', inputmode: 'numeric', placeholder: 'Last 4 (optional)' });
        const saveBtn = h('button', { type: 'submit', class: 'primary small', text: 'Save account' });
        inlineAddForm = h('form', {
          class: 'import-inline-add',
          onsubmit: async (ev) => {
            ev.preventDefault();
            await busy(saveBtn, async () => {
              try {
                const created = await api('/api/accounts', Object.fromEntries(new FormData(ev.target)));
                inlineAddOpen = false;
                await loadMeta();
                renderOwnAccounts();
                showMessage('Account added.');
                await show(String(created.id));
                for (const other of $('im-previews').querySelectorAll('.import-card')) {
                  if (other !== box && typeof other._refreshPreview === 'function') other._refreshPreview(null);
                }
              } catch (err) {
                showMessage(err.message, true);
              }
            });
          },
        },
        h('div', { class: 'import-inline-add-grid' },
          h('label', {}, 'Account name', nameIn),
          h('label', {}, 'Bank', bankIn),
          h('label', {}, 'Type', kindSel),
          h('label', {}, 'Last 4 digits', maskIn)),
        h('div', { class: 'actions' }, saveBtn));
      }

      const lines = [];
      lines.push(`${FORMAT_NAMES[p.format] || p.format}${p.bank && ['ofx', 'pdf_statement'].includes(p.format) ? ` from ${p.bank}` : ''} · ${plural(p.rows_in_file, 'transaction')}` +
        (p.first_date ? ` from ${shortDate(p.first_date)} to ${shortDate(p.last_date)}` : ''));
      if (p.account_id != null && p.suggested_account_id === p.account_id) lines.push(`Matched to this account by ${p.suggestion_reason}.`);
      else if (p.account_id == null && !meta.accounts.length) lines.push('Your file is ready. First, check the name of the account it belongs to and click Save account.');
      else if (p.account_id == null) lines.push(`Which account is this? (${p.suggestion_reason}) Pick one or click Add account.`);

      const syncLabel = includeSyncedOverlap
        ? ` matched to existing bank-synced rows${p.plaid_history_starts ? ` (bank link starts ${shortDate(p.plaid_history_starts)})` : ''}`
        : ` inside the dates your bank link covers${p.plaid_history_starts ? ` (bank link starts ${shortDate(p.plaid_history_starts)})` : ''}`;
      const counts = p.account_id == null ? null : h('ul', { class: 'import-counts' },
        h('li', {}, h('strong', { text: String(p.new_count) }), ' new, will be added'),
        h('li', {}, h('strong', { text: String(p.already_synced) }), syncLabel),
        h('li', {}, h('strong', { text: String(p.already_imported) }), ' already imported before'));

      let overlapToggle = null;
      if (p.account_id != null && p.plaid_history_starts && (p.synced_range_unmatched > 0 || includeSyncedOverlap)) {
        const cb = h('input', {
          type: 'checkbox',
          checked: includeSyncedOverlap,
          onchange: () => {
            includeSyncedOverlap = cb.checked;
            show(select.value || null);
          },
        });
        overlapToggle = h('label', { class: 'switch import-overlap-opt' },
          cb,
          'Import anyway (adds rows inside the bank-link dates that are missing from synced history)');
      }

      const sample = pdf?.editing(p) ? null : p.sample?.length ? h('div', { class: `table-wrap${pdf ? ' st-rows' : ''}` }, h('table', { class: 'tx' },
        h('thead', {}, h('tr', {}, h('th', { text: 'Date' }), h('th', { text: 'Description' }), h('th', { text: 'Category' }), h('th', { text: '' }), h('th', { class: 'num', text: 'Amount' }))),
        h('tbody', {}, p.sample.map((r) => h('tr', {}, cell(shortDate(r.date)), cell(r.description, 'desc'),
          cell(r.category_detailed === 'BANK_FEES_INTEREST_CHARGE' ? 'Interest' : category(r.category_primary)), cell(''),
          cell(money(r.amount_cents), r.amount_cents > 0 ? 'num pos' : 'num')))))) : null;
      const accountCurrency = meta.accounts.find((a) => a.id === p.account_id)?.currency;
      const bal = importBalance(p.balance, typedBalance, accountCurrency, (value) => {
        typedBalance = value;
        updateGo();
      });
      const goLabel = () => (p.account_id == null
        ? 'Choose an account first'
        : pdf && !pdf.ready(p) ? 'Check the rows first'
        : p.new_count ? `Import ${plural(p.new_count, 'transaction')}` : bal.changes() ? 'Update balance' : 'Nothing new to import');
      const updateGo = () => {
        goBtn.textContent = goLabel();
        goBtn.disabled = blocked();
      };
      const blocked = () => p.account_id == null || (pdf && !pdf.ready(p)) || (!p.new_count && !bal.changes());
      const goBtn = h('button', { type: 'button', class: 'primary', text: goLabel(),
        disabled: blocked(),
        onclick: () => busy(goBtn, async () => {
          try {
            const r = await api('/api/import/commit', { filename: file.name, content, accountId: select.value, includeSyncedOverlap, balance: bal.value(), statement: pdf?.fixes() });
            cache.clear();
            await loadMeta();
            delete box._refreshPreview;
            box.replaceChildren(h('strong', { text: title }),
              h('p', { class: 'paid-off' }, icon('check'), `Added ${plural(r.added, 'transaction')} to ${accountName(r.account_id)}.` +
                (r.balance_saved && r.balance?.is_latest ? ` Balance is now ${money(r.balance_saved.balance_cents, accountCurrency)} as of ${shortDate(r.balance_saved.balance_date)}.` : '')),
              h('a', { href: '#/overview', class: 'link-arrow', text: 'See your overview' }));
            await renderImport();
            ($('im-previews').querySelector('button:not(:disabled)') || $('im-history').querySelector('button') || $('im-file'))?.focus();
          } catch (err) {
            showMessage(err.message, true);
          }
        }) });
      box.replaceChildren(...[
        h('strong', { text: title }),
        ...lines.map((t) => h('p', { class: 'muted', text: t })),
        h('div', { class: 'import-account-row' }, h('label', { class: 'picker' }, 'Account ', select), addToggleBtn),
        inlineAddForm,
        counts,
        overlapToggle,
        pdf?.panel(p, { currency: accountCurrency, update: updateGo, redraw: async () => {
          await show(select.value || null);
          box.querySelector('.st-edit input, .st-review input, .st-review button')?.focus();
        } }),
        bal.el,
        sample,
        p.skipped_lines?.length ? h('p', { class: 'muted', text: `Skipped unreadable lines: ${p.skipped_lines.join(', ')}` }) : null,
        h('div', { class: 'actions' }, goBtn, h('button', { type: 'button', class: 'ghost', text: 'Remove', onclick: removeBox })),
      ].filter(Boolean));
      if (inlineAddForm) inlineAddForm.querySelector('input[name="name"]')?.focus();
    } catch (err) {
      box.replaceChildren(h('strong', { text: file.name }), h('p', { class: 'error', text: err.message }),
        h('div', {}, h('button', { type: 'button', class: 'ghost', text: 'Remove', onclick: removeBox })));
    }
  };
  box._refreshPreview = (newAccountId) => {
    const target = currentAccountId || (newAccountId != null ? String(newAccountId) : null);
    show(target);
  };
  show(null);
}

// ---------------------------------------------------------------------------
// Banks & sync: Plaid setup wizard (PR-07), practice banner, connections list

let plaidSetupStatus = null;
const wizardUi = {
  sandboxChecks: null,
  sandboxHelp: null,
  sandboxInfo: null,
  productionHelp: null,
  productionInfo: null,
  sandboxClientId: '',
  productionClientId: '',
  plan: 'trial',
  backupChoice: null, // 'made' | 'skipped' | null
  backupFilename: null,
  understood: false,
  manageOpen: false,
  sbManageOpen: false,
  prManageOpen: false,
  advancedOpen: false,
  focusTargetId: null,
};

function safeHttpsLink(url, label) {
  if (typeof url !== 'string' || !url.startsWith('https://')) return null;
  return h('a', { href: url, target: '_blank', rel: 'noopener noreferrer', text: label });
}

function formatHelpMessage(err) {
  const help = err?.data?.help;
  if (help?.title && help?.action) return `${help.title} ${help.action}`;
  if (help?.title) return help.title;
  return err?.message || 'Something went wrong.';
}

function updatePracticeBanner() {
  const banner = $('practice-banner');
  if (!banner) return;
  const inPractice = Boolean(status && status.mode === 'sandbox');
  banner.hidden = !inPractice;
  const backBtn = $('practice-back-btn');
  if (backBtn) {
    const canSwitchBack = Boolean(status?.capabilities?.plaidSetup) && plaidSetupStatus?.managedBy !== 'environment';
    backBtn.hidden = !canSwitchBack;
  }
}

function updateSampleBanner() {
  // The public live demo has a banner of its own; `npm run demo` has nothing to go back to.
  $('sample-banner').hidden = status?.mode !== 'demo' || Boolean(window.__demo);
  $('sample-exit').hidden = !SampleData.active;
  $('sample-own-note').hidden = !SampleData.active;
}
$('sample-exit').onclick = () => SampleData.exit();

async function switchPlaidMode(mode) {
  try {
    await apiWithStepUp('/api/setup/plaid/mode', { mode });
    cache.clear();
    await loadStatus();
    await loadMeta();
    await route();
    showMessage(mode === 'sandbox' ? 'Switched to practice mode.' : 'Back to your real data.');
    return true;
  } catch (err) {
    wizardUi.focusTargetId = null;
    if (err?.cancelled) return false;
    showMessage(formatHelpMessage(err), true);
    return false;
  }
}

$('practice-back-btn')?.addEventListener('click', (e) => busy(e.currentTarget, async () => {
  const onSettings = location.hash.startsWith('#/settings');
  if (onSettings) {
    wizardUi.focusTargetId = ['wiz-done-try-practice', 'wiz-try-practice', 'wiz-done-heading'];
  }
  const ok = await switchPlaidMode('real');
  if (ok && !onSettings) {
    const heading = [...document.querySelectorAll('.view:not([hidden]) h1, .view:not([hidden]) h2')].find((el) => el.getClientRects().length) || $('nav')?.querySelector('a.active');
    if (heading) {
      if (!heading.hasAttribute('tabindex') && !heading.matches('a,button,input,select,textarea')) {
        heading.setAttribute('tabindex', '-1');
      }
      heading.focus();
    }
  }
}));

async function loadStatus() {
  cache.delete('/api/status');
  status = await api('/api/status');
  // Never show real data under the sample banner, whatever the server is.
  if (SampleData.active && status.mode !== 'demo') SampleData.exit();
  const isProd = status.environment === 'production';
  const inPractice = status.mode === 'sandbox';
  for (const badge of [$('env-badge'), $('env-badge-2')]) {
    badge.textContent = status.mode === 'demo'
      ? 'Sample data'
      : inPractice
      ? 'Practice mode'
      : !status.plaidEnabled
        ? status.connections?.some((c) => c.provider !== 'plaid') ? 'Real accounts' : 'Bank files only'
        : isProd
          ? 'Real accounts'
          : 'Sandbox · test data';
    badge.className = isProd && !inPractice ? 'badge production' : 'badge';
  }
  updatePracticeBanner();
  updateSampleBanner();
  $('env-note').textContent = inPractice || status.mode === 'demo' || !status.plaidEnabled
    ? ''
    : !isProd
      ? 'Sandbox mode. In Plaid Link pick any bank and log in with username user_good and password pass_good. Nothing here is real, and it does not count against any Plaid limit.'
      : status.connectionLimit && !status.capabilities?.plaidSetup
        ? `Plaid connections used: ${status.productionConnectionsUsed} of ${status.connectionLimit} (lifetime limit on Plaid's free plan; removing one does not give it back).`
        : '';
}

const CHECK_LABELS = {
  keys: 'Keys accepted by Plaid',
  transactions: 'Transactions turned on',
  liabilities: 'Credit card interest rates (Liabilities)',
  test_bank: 'Connected a pretend test bank',
  read_accounts: 'Read test accounts',
  clean_up: 'Cleaned up test bank',
};

function renderChecksList(checks) {
  if (!Array.isArray(checks) || !checks.length) return null;
  return h('ul', { class: 'wizard-checks' }, checks.map((c) => {
    const label = CHECK_LABELS[c.id] || c.id;
    const suffix = c.skipped ? ' (skipped — nothing to clean up)' : c.detail ? ` (${c.detail})` : '';
    return h('li', { class: `wizard-check ${c.ok ? 'ok' : 'fail'}` },
      icon(c.ok ? 'check' : 'alert'),
      h('span', { text: `${label}${suffix}` }));
  }));
}

function renderHelpBox(help, { isInfo = false, code = null, requestId = null, id = null } = {}) {
  if (!help) return null;
  const linkEl = safeHttpsLink(help.link, 'Open Plaid Dashboard');
  const parts = [];
  if (help.title) parts.push(h('strong', { text: help.title }));
  if (help.action) parts.push(h('span', { text: help.action }));
  if (code || requestId) {
    const metaText = [code ? `Code: ${code}` : null, requestId ? `Request ID: ${requestId}` : null].filter(Boolean).join(' · ');
    parts.push(h('span', { class: 'muted', text: metaText }));
  }
  if (linkEl) parts.push(linkEl);
  return h('div', {
    ...(id ? { id, tabindex: '-1' } : {}),
    class: `wizard-help${isInfo ? ' info' : ''}`,
    role: isInfo ? 'status' : 'alert',
  }, ...parts);
}

function renderWizardStep(num, title, state, bodyNodes) {
  const badgeText = state === 'done' ? 'Done' : state === 'current' ? 'Current' : state === 'optional' ? 'Optional' : 'Locked';
  return h('li', { class: 'wizard-step', 'data-step': String(num), 'data-state': state },
    h('div', { class: 'wizard-step-head' },
      h('span', { class: 'wizard-step-num', text: state === 'done' ? '✓' : String(num), 'aria-hidden': 'true' }),
      h('h3', { class: 'wizard-step-title', text: title }),
      h('span', { class: 'wizard-step-badge', text: badgeText })),
    bodyNodes.length ? h('div', { class: 'wizard-step-body' }, ...bodyNodes.filter(Boolean)) : null);
}

async function submitPlaidKeys({ clientId, secret, expect, formKind }) {
  if (formKind === 'sandbox') wizardUi.sandboxClientId = clientId || '';
  else wizardUi.productionClientId = clientId || '';

  const showCancelled = (action = 'Password confirmation was cancelled.') => {
    const notice = { title: 'Not saved', action };
    if (formKind === 'sandbox') {
      wizardUi.sandboxHelp = notice;
      wizardUi.sandboxInfo = null;
      wizardUi.focusTargetId = 'wiz-sb-help';
    } else {
      wizardUi.productionHelp = notice;
      wizardUi.productionInfo = null;
      wizardUi.focusTargetId = 'wiz-pr-help';
    }
    if (plaidSetupStatus) renderPlaidWizard(plaidSetupStatus);
  };

  const send = async (confirmValue) => {
    const payload = { secret, expect };
    if (clientId && clientId.trim()) payload.clientId = clientId;
    if (confirmValue) payload.confirm = confirmValue;
    return apiWithStepUp('/api/setup/plaid/keys', payload);
  };

  let res;
  try {
    res = await send(null);
  } catch (err) {
    if (err?.cancelled) {
      showCancelled();
      return null;
    }
    if (err?.status === 409 && err?.code === 'KEYS_BELONG_TO_ANOTHER_ACCOUNT') {
      const ok = await ask({
        title: 'Switch to a different Plaid account?',
        text: 'Existing real bank connections were made with a different Plaid account and will stop syncing until you put the original keys back or link those banks again. Switch accounts anyway?',
        ok: 'Switch Plaid account',
        danger: true,
      });
      if (!ok) {
        showCancelled('The Plaid account was not changed.');
        return null;
      }
      try {
        res = await send('REPLACE');
      } catch (err2) {
        if (err2?.cancelled) {
          showCancelled();
          return null;
        }
        return handleKeySubmitError(err2, formKind);
      }
    } else {
      return handleKeySubmitError(err, formKind);
    }
  }

  if (formKind === 'sandbox') {
    wizardUi.sandboxClientId = '';
    wizardUi.sandboxChecks = res.checks || null;
    wizardUi.sandboxHelp = null;
    wizardUi.sandboxInfo = res.help || null;
    wizardUi.sbManageOpen = false;
    if ($('wiz-sb-manage')) $('wiz-sb-manage').open = false;
    wizardUi.focusTargetId = 'wiz-sb-saved';
  } else {
    wizardUi.productionClientId = '';
    wizardUi.productionHelp = null;
    wizardUi.productionInfo = res.help || null;
    wizardUi.prManageOpen = false;
    if ($('wiz-pr-manage')) $('wiz-pr-manage').open = false;
    wizardUi.focusTargetId = 'wiz-pr-saved';
  }
  showMessage(expect === 'sandbox' ? 'Sandbox keys verified and saved.' : 'Production secret verified and saved.');
  await renderSettings();
  return res;
}

async function handleKeySubmitError(err, formKind) {
  const data = err?.data || {};
  const help = data.help || {
    title: data.error || err?.message || 'Could not check those keys.',
    action: data.retryAfterSeconds ? `Wait ${data.retryAfterSeconds} seconds and try again.` : '',
  };
  const extra = data.outcome === 'PLAID_ERROR' ? { code: data.code || null, requestId: data.request_id || null } : {};
  if (formKind === 'sandbox') {
    wizardUi.sandboxChecks = Array.isArray(data.checks) ? data.checks : null;
    wizardUi.sandboxHelp = { ...help, ...extra };
    wizardUi.sandboxInfo = null;
    wizardUi.focusTargetId = 'wiz-sb-help';
  } else {
    wizardUi.productionHelp = { ...help, ...extra };
    wizardUi.productionInfo = null;
    wizardUi.focusTargetId = 'wiz-pr-help';
  }
  await renderSettings();
  return null;
}

async function removeSavedPlaidKeys(which) {
  const label = which === 'all' ? 'all saved Plaid keys' : which === 'production' ? 'your Production secret' : 'your Sandbox secret';
  const text = which === 'sandbox'
    ? 'Your Practice mode test keys will be removed. Your real bank connections and automatic syncing keep working.'
    : 'Your linked bank data stays in your database. Automatic syncing stops until you save keys again.';
  const ok = await ask({
    title: `Remove ${label}?`,
    text,
    ok: 'Remove',
    danger: true,
  });
  if (!ok) return;
  try {
    await apiWithStepUp('/api/setup/plaid/remove', { which, confirm: true });
    wizardUi.sandboxChecks = null;
    wizardUi.sandboxHelp = null;
    wizardUi.sandboxInfo = null;
    wizardUi.productionHelp = null;
    wizardUi.productionInfo = null;
    wizardUi.sandboxClientId = '';
    wizardUi.productionClientId = '';
    wizardUi.sbManageOpen = false;
    wizardUi.prManageOpen = false;
    if ($('wiz-sb-manage')) $('wiz-sb-manage').open = false;
    if ($('wiz-pr-manage')) $('wiz-pr-manage').open = false;
    showMessage('Saved Plaid keys removed.');
    await loadMeta();
    await renderSettings();
  } catch (err) {
    if (err?.cancelled) {
      showMessage('Not removed.');
      return;
    }
    showMessage(formatHelpMessage(err), true);
  }
}

function renderPlaidWizard(setup) {
  const host = $('plaid-wizard');
  if (!host) return;
  const liveSbManage = host.querySelector('#wiz-sb-manage');
  if (liveSbManage) wizardUi.sbManageOpen = liveSbManage.open;
  const livePrManage = host.querySelector('#wiz-pr-manage');
  if (livePrManage) wizardUi.prManageOpen = livePrManage.open;
  const liveManage = host.querySelector('#wiz-manage-details');
  if (liveManage) wizardUi.manageOpen = liveManage.open;
  const liveAdvanced = host.querySelector('#wiz-advanced-details');
  if (liveAdvanced) wizardUi.advancedOpen = liveAdvanced.open;
  const prevFocusId = host.contains(document.activeElement) && document.activeElement?.id ? document.activeElement.id : null;
  const links = setup.links || {};

  const restoreFocus = () => {
    const rawTarget = wizardUi.focusTargetId || prevFocusId;
    wizardUi.focusTargetId = null;
    if (!rawTarget) return;
    const candidates = Array.isArray(rawTarget) ? rawTarget : [rawTarget];
    for (const targetId of candidates) {
      if (!targetId) continue;
      const target = document.getElementById(targetId);
      if (target && host.contains(target) && typeof target.focus === 'function') {
        target.focus();
        return;
      }
    }
  };

  // Advanced section (hosted-link.md H7): how Plaid opens + optional redirect address.
  const buildAdvancedSection = () => {
    const adv = setup.advanced || {};
    const linkMode = adv.linkMode || 'auto';
    const linkModeEnv = adv.linkModeManagedBy === 'environment';
    const redirectEnv = adv.redirectUriManagedBy === 'environment';
    const redirectToRegister = adv.redirectUriToRegister || null;
    const savedRedirect = adv.redirectUri || null;
    const redirectRejected = Boolean(adv.redirectUriRejected);

    const modeSelect = h('select', {
      id: 'wiz-link-mode',
      disabled: linkModeEnv,
      onchange: async () => {
        const nextMode = modeSelect.value;
        modeSelect.disabled = true;
        try {
          await api('/api/setup/plaid/advanced', { linkMode: nextMode });
          wizardUi.focusTargetId = 'wiz-link-mode';
          await renderSettings();
          showMessage('Saved how Plaid opens.');
        } catch (err) {
          modeSelect.disabled = linkModeEnv;
          modeSelect.value = linkMode;
          showMessage(formatHelpMessage(err), true);
        }
      },
    },
      h('option', { value: 'auto', text: 'Automatic (new tab on phones, in this page on desktop)' }),
      h('option', { value: 'hosted', text: 'Always open Plaid in a new tab' }),
      h('option', { value: 'embedded', text: 'Always open Plaid in this page' }));
    modeSelect.value = linkMode;

    const blocks = [
      h('div', { class: 'wizard-advanced-block' },
        h('h3', { text: 'How Plaid opens' }),
        h('p', { class: 'muted', text: 'By default, Plaid opens in a new tab on phones, tablets, in-app browsers and plain http addresses, and in this page on desktop.' }),
        h('label', { class: 'field' }, 'Open Plaid', modeSelect),
        linkModeEnv ? h('p', { class: 'muted', id: 'wiz-link-mode-env', text: 'Managed by PLAID_LINK_MODE in your environment.' }) : null),
    ];

    if (redirectToRegister || savedRedirect) {
      const displayUri = redirectToRegister || savedRedirect;
      const apiLink = safeHttpsLink(links.api || 'https://dashboard.plaid.com/developers/api', 'Plaid API settings');
      const copyBtn = h('button', {
        type: 'button',
        class: 'ghost small',
        id: 'wiz-redirect-copy',
        text: 'Copy',
        onclick: async () => {
          const ok = await copyText(displayUri);
          showMessage(ok ? 'Redirect address copied.' : 'Could not copy automatically.', !ok);
        },
      });
      const toggle = h('input', {
        type: 'checkbox',
        id: 'wiz-redirect-toggle',
        checked: Boolean(savedRedirect),
        disabled: redirectEnv,
        onchange: async () => {
          const wantOn = toggle.checked;
          toggle.disabled = true;
          try {
            await api('/api/setup/plaid/advanced', { redirectUri: wantOn ? displayUri : null });
            wizardUi.focusTargetId = 'wiz-redirect-toggle';
            await renderSettings();
            showMessage(wantOn ? 'Redirect address enabled.' : 'Redirect address turned off.');
          } catch (err) {
            toggle.disabled = redirectEnv;
            toggle.checked = Boolean(savedRedirect);
            showMessage(formatHelpMessage(err), true);
          }
        },
      });

      blocks.push(
        h('div', { class: 'wizard-advanced-block', id: 'wiz-redirect-block' },
          h('h3', { text: 'Redirect address (optional)' }),
          h('p', { class: 'muted' },
            'Not needed by default. Only add this under Allowed redirect URIs on your ',
            apiLink || 'Plaid API settings page',
            ' if you want in-page bank sign-in over https:'),
          h('div', { class: 'redirect-code-row' },
            h('code', { id: 'wiz-redirect-value', text: displayUri }),
            copyBtn),
          h('label', { class: 'wizard-checkbox' }, toggle, h('span', { text: 'I have added it' })),
          redirectEnv ? h('p', { class: 'muted', id: 'wiz-redirect-env', text: 'Managed by PLAID_REDIRECT_URI in your environment.' }) : null,
          redirectRejected
            ? renderHelpBox({
                title: 'Redirect address is not registered at Plaid',
                action: 'Plaid rejected this redirect address, so linking opened in a new tab instead. Add the exact address above under Allowed redirect URIs at Plaid, or turn off "I have added it".',
                link: links.api || 'https://dashboard.plaid.com/developers/api',
              }, { id: 'wiz-redirect-rejected' })
            : null)
      );
    }

    const advDetails = h('details', {
      class: 'disclosure wizard-advanced',
      id: 'wiz-advanced-details',
      open: (wizardUi.advancedOpen || redirectRejected) ? true : undefined,
    },
      h('summary', { text: 'Advanced' }),
      h('div', { class: 'wizard-advanced-body' }, ...blocks));
    advDetails.ontoggle = () => {
      wizardUi.advancedOpen = advDetails.open;
    };
    return advDetails;
  };

  // Environment-managed keys: read-only summary, zero input fields (D2).
  if (setup.managedBy === 'environment') {
    const prodStatus = (envObj) =>
      envObj?.liabilities === 'missing' ? 'Transactions on · Interest rates (Liabilities) off' : 'Transactions on';
    const items = [
      h('div', { class: 'wizard-head' },
        h('h2', { text: 'Plaid setup' }),
        h('span', { class: 'badge', text: 'Managed by environment' })),
      h('p', { class: 'note', id: 'plaid-env-locked', text: setup.lockedReason || 'Your keys are set in your environment.' }),
      h('p', {
        class: 'muted',
        text: `${setup.clientIdHint ? `client_id ending in ••••${setup.clientIdHint} · ` : ''}${setup.keys?.production?.saved ? 'Production' : 'Sandbox'} · ${prodStatus(setup.products?.[setup.keys?.production?.saved ? 'production' : 'sandbox'])}`,
      }),
      buildAdvancedSection(),
    ];
    host.replaceChildren(...items);
    restoreFocus();
    return;
  }

  const next = setup.nextStep || 'enter_keys';
  const sbDone = Boolean(setup.keys?.sandbox?.saved && setup.keys?.sandbox?.verifiedAt);
  const prodDone = Boolean(setup.keys?.production?.saved && setup.keys?.production?.verifiedAt);
  const isDone = next === 'done';

  // Sync Step 7 default plan with server value if saved.
  if (setup.plan === 'trial' || setup.plan === 'paid') wizardUi.plan = setup.plan;

  const buildSandboxForm = () => {
    const idInput = h('input', {
      id: 'wiz-sb-client-id',
      name: 'clientId',
      type: 'text',
      required: true,
      autocomplete: 'off',
      spellcheck: 'false',
      value: wizardUi.sandboxClientId,
      placeholder: setup.clientIdHint
        ? `Paste your client_id (required; saved ends in ••••${setup.clientIdHint})`
        : 'Paste your client_id',
      oninput: () => {
        wizardUi.sandboxClientId = idInput.value;
      },
    });
    const secretInput = h('input', {
      id: 'wiz-sb-secret',
      name: 'secret',
      type: 'password',
      required: true,
      autocomplete: 'off',
      placeholder: 'Paste your Sandbox secret',
    });
    const submitBtn = h('button', { type: 'submit', class: 'primary', id: 'wiz-sb-save', text: 'Check and save' });
    const form = h('form', { class: 'wizard-form', id: 'wiz-sb-form' },
      h('label', { class: 'field' }, 'Plaid client_id', idInput),
      h('label', { class: 'field' }, 'Sandbox secret', secretInput),
      h('div', { class: 'wizard-actions' }, submitBtn));
    form.onsubmit = (e) => {
      e.preventDefault();
      const clientId = idInput.value;
      if (!clientId.trim()) {
        wizardUi.sandboxClientId = '';
        idInput.value = '';
        const helpObj = { title: 'client_id is required', action: 'Paste your Plaid client_id before saving.' };
        wizardUi.sandboxHelp = helpObj;
        wizardUi.sandboxInfo = null;
        // Update help in place without rebuilding the form so any typed Sandbox secret stays intact.
        const helpBox = renderHelpBox(helpObj, { id: 'wiz-sb-help' });
        const existingHelp = $('wiz-sb-help');
        if (existingHelp) {
          existingHelp.replaceWith(helpBox);
        } else {
          form.insertAdjacentElement('afterend', helpBox);
        }
        $('wiz-sb-info')?.remove();
        idInput.focus();
        return;
      }
      const secret = secretInput.value;
      // Clear secret input immediately after reading so it never stays in the DOM.
      secretInput.value = '';
      busy(submitBtn, () => submitPlaidKeys({ clientId, secret, expect: 'sandbox', formKind: 'sandbox' }));
    };
    return form;
  };

  const buildProductionForm = () => {
    const secretInput = h('input', {
      id: 'wiz-pr-secret',
      name: 'secret',
      type: 'password',
      required: true,
      autocomplete: 'off',
      placeholder: 'Paste your Production secret',
    });
    const otherIdInput = h('input', {
      id: 'wiz-pr-client-id',
      name: 'clientId',
      type: 'text',
      autocomplete: 'off',
      spellcheck: 'false',
      value: wizardUi.productionClientId,
      placeholder: 'Leave blank to use your saved client_id',
      oninput: () => {
        wizardUi.productionClientId = otherIdInput.value;
      },
    });
    const submitBtn = h('button', { type: 'submit', class: 'primary', id: 'wiz-pr-save', text: 'Check and save' });
    const form = h('form', { class: 'wizard-form', id: 'wiz-pr-form' },
      h('label', { class: 'field' }, 'Production secret', secretInput),
      h('details', { class: 'disclosure', open: wizardUi.productionClientId ? true : undefined },
        h('summary', { id: 'wiz-pr-other-summary', text: 'Using a different Plaid account? (optional)' }),
        h('label', { class: 'field' }, 'Different client_id', otherIdInput)),
      h('div', { class: 'wizard-actions' }, submitBtn));
    form.onsubmit = (e) => {
      e.preventDefault();
      const clientId = otherIdInput.value;
      const secret = secretInput.value;
      secretInput.value = '';
      busy(submitBtn, () => submitPlaidKeys({ clientId, secret, expect: 'production', formKind: 'production' }));
    };
    return form;
  };

  // Step 1: What this is
  const step1 = renderWizardStep(1, 'What this is', sbDone ? 'done' : 'current', [
    h('p', { text: 'Automatic syncing is optional and uses Plaid with your own free account. It takes about ten minutes and never asks you to edit configuration files or restart the app.' }),
    h('p', { class: 'muted', text: "Real banks: Plaid's free Trial plan allows 10 real bank logins for life (removing one does not give the slot back). One bank login can cover checking, savings and cards together." }),
  ]);

  // Step 2: Create your Plaid account
  const step2 = renderWizardStep(2, 'Create your Plaid account', sbDone ? 'done' : 'current', [
    h('p', { text: 'Create a free Plaid Dashboard account. Verify your email, then come back.' }),
    links.signup ? h('div', { class: 'wizard-actions' },
      h('a', { href: links.signup, target: '_blank', rel: 'noopener noreferrer', class: 'button', text: 'Open Plaid sign-up' })) : null,
  ]);

  // Step 3: Paste your keys
  const step3Body = [];
  if (links.keys) {
    step3Body.push(h('p', {},
      'Copy your ', h('strong', { text: 'client_id' }), ' and ', h('strong', { text: 'Sandbox secret' }),
      ' from your ', safeHttpsLink(links.keys, 'Plaid keys page'), '.'));
  }
  if (sbDone) {
    const savedLine = setup.clientIdHint
      ? `Saved · client_id ending in ••••${setup.clientIdHint}`
      : 'Saved and verified';
    const retestBtn = h('button', {
      type: 'button',
      class: 'ghost small',
      id: 'wiz-retest-btn',
      text: 'Run self-test again',
      onclick: (e) => busy(e.currentTarget, async () => {
        try {
          const r = await api('/api/setup/plaid/self-test', {});
          wizardUi.sandboxChecks = r.checks || null;
          wizardUi.sandboxHelp = null;
          wizardUi.focusTargetId = 'wiz-retest-btn';
          showMessage('Sandbox self-test passed.');
          await renderSettings();
        } catch (err) {
          const d = err?.data || {};
          wizardUi.sandboxChecks = Array.isArray(d.checks) ? d.checks : null;
          wizardUi.sandboxHelp = d.help || { title: formatHelpMessage(err), action: '' };
          wizardUi.focusTargetId = 'wiz-sb-help';
          await renderSettings();
        }
      }),
    });
    const rmSbBtn = h('button', { type: 'button', class: 'ghost small', id: 'wiz-rm-sb', text: 'Remove Sandbox secret', onclick: () => removeSavedPlaidKeys('sandbox') });
    const rmAllBtn = h('button', { type: 'button', class: 'ghost small', id: 'wiz-rm-all', text: 'Remove all keys', onclick: () => removeSavedPlaidKeys('all') });
    const sbManageDetails = h('details', { class: 'disclosure', id: 'wiz-sb-manage', open: wizardUi.sbManageOpen ? true : undefined },
      h('summary', { id: 'wiz-sb-manage-summary', text: 'Replace or remove Sandbox keys' }),
      buildSandboxForm(),
      h('div', { class: 'wizard-actions', style: 'margin-top:10px' }, rmSbBtn, rmAllBtn));
    sbManageDetails.ontoggle = () => {
      wizardUi.sbManageOpen = sbManageDetails.open;
    };
    step3Body.push(
      h('p', { class: 'paid-off', id: 'wiz-sb-saved', tabindex: '-1' }, icon('check'), savedLine),
      h('div', { class: 'wizard-actions' }, retestBtn),
      renderChecksList(wizardUi.sandboxChecks),
      wizardUi.sandboxInfo ? renderHelpBox(wizardUi.sandboxInfo, { isInfo: true, id: 'wiz-sb-info' }) : null,
      wizardUi.sandboxHelp ? renderHelpBox(wizardUi.sandboxHelp, { code: wizardUi.sandboxHelp.code, requestId: wizardUi.sandboxHelp.requestId, id: 'wiz-sb-help' }) : null,
      sbManageDetails
    );
  } else {
    step3Body.push(
      buildSandboxForm(),
      setup.keys?.sandbox?.saved
        ? h('div', { class: 'wizard-actions' },
            h('button', {
              type: 'button',
              class: 'ghost small',
              id: 'wiz-retest-btn',
              text: 'Run self-test again',
              onclick: (e) => busy(e.currentTarget, async () => {
                try {
                  const r = await api('/api/setup/plaid/self-test', {});
                  wizardUi.sandboxChecks = r.checks || null;
                  wizardUi.sandboxHelp = null;
                  wizardUi.focusTargetId = 'wiz-sb-saved';
                  showMessage('Sandbox self-test passed.');
                  await renderSettings();
                } catch (err) {
                  const d = err?.data || {};
                  wizardUi.sandboxChecks = Array.isArray(d.checks) ? d.checks : null;
                  wizardUi.sandboxHelp = d.help || { title: formatHelpMessage(err), action: '' };
                  wizardUi.focusTargetId = 'wiz-sb-help';
                  await renderSettings();
                }
              }),
            }))
        : null,
      renderChecksList(wizardUi.sandboxChecks),
      wizardUi.sandboxInfo ? renderHelpBox(wizardUi.sandboxInfo, { isInfo: true, id: 'wiz-sb-info' }) : null,
      wizardUi.sandboxHelp ? renderHelpBox(wizardUi.sandboxHelp, { code: wizardUi.sandboxHelp.code, requestId: wizardUi.sandboxHelp.requestId, id: 'wiz-sb-help' }) : null
    );
  }
  const step3 = renderWizardStep(3, 'Paste your keys', sbDone ? 'done' : 'current', step3Body);

  // Step 4: Optional: try a pretend bank
  const step4State = sbDone ? 'optional' : 'locked';
  const step4Body = [];
  if (!sbDone) {
    step4Body.push(h('p', { class: 'muted', text: 'Finish step 3 first to try a pretend bank in Practice mode.' }));
  } else if (status.mode === 'sandbox') {
    step4Body.push(
      h('p', {}, 'You are in Practice mode. Pick any test bank and sign in with username ', h('code', { text: 'user_good' }), ' and password ', h('code', { text: 'pass_good' }), '. Nothing here touches your real data.'),
      h('div', { class: 'wizard-actions' },
        h('button', { type: 'button', class: 'primary small', text: 'Add pretend bank', onclick: () => openLink() }),
        h('button', { type: 'button', class: 'ghost small', id: 'wiz-exit-practice', text: 'Back to my real data', onclick: (e) => busy(e.currentTarget, () => { wizardUi.focusTargetId = 'wiz-try-practice'; return switchPlaidMode('real'); }) }))
    );
  } else {
    step4Body.push(
      h('p', {}, 'Optional: switch to Practice mode to try linking a pretend bank with ', h('code', { text: 'user_good' }), ' / ', h('code', { text: 'pass_good' }), '. Your real data stays untouched and comes right back when you leave Practice mode.'),
      h('div', { class: 'wizard-actions' },
        h('button', { type: 'button', class: 'ghost small', id: 'wiz-try-practice', text: 'Switch to practice mode', onclick: (e) => busy(e.currentTarget, () => { wizardUi.focusTargetId = 'wiz-exit-practice'; return switchPlaidMode('sandbox'); }) }))
    );
  }
  const step4 = renderWizardStep(4, 'Optional: try a pretend bank', step4State, step4Body);

  // Step 5: Get approved for real banks
  const step5State = prodDone ? 'done' : sbDone ? 'current' : 'locked';
  const step5Body = [
    h('p', { text: 'Apply for Plaid’s free Trial plan for your own personal finances. Ask for Transactions and Liabilities. When Plaid approves it, a Production secret appears on your keys page.' }),
    links.trial ? h('div', { class: 'wizard-actions' },
      h('a', { href: links.trial, target: '_blank', rel: 'noopener noreferrer', class: 'button', text: 'Open Plaid Trial application' })) : null,
    h('details', { class: 'disclosure', id: 'wiz-paid-details' },
      h('summary', { id: 'wiz-paid-details-summary', text: 'I am on a paid plan' }),
      h('ol', { class: 'wizard-paid-list' },
        h('li', { text: 'In Plaid’s dashboard, request Production access and name both Transactions and Liabilities in the form; access is kept only for the products you ask for.' }),
        h('li', {}, 'Complete the ', safeHttpsLink(links.compliance, 'compliance centre') || 'compliance centre', ': application display information, company information, the Master Services Agreement, and the security questionnaire. Submit the questionnaire early; review takes time.'),
        h('li', { text: 'Add billing details. Transactions and Liabilities are charged per linked bank login from then on.' }),
        h('li', {}, 'Most banks become available within hours; some (Plaid names Fidelity and Charles Schwab) take longer. Check the ', safeHttpsLink(links.oauthStatus, 'bank access status page') || 'bank access status page', '.'),
        h('li', { text: 'Your keys do not change. Choose "Paid plan" in step 7 so the dashboard stops counting toward 10.' }))),
  ];
  const step5 = renderWizardStep(5, 'Get approved for real banks', step5State, step5Body);

  // Step 6: Paste your Production secret
  const step6State = prodDone ? 'done' : sbDone ? 'current' : 'locked';
  const step6Body = [];
  if (!sbDone && !prodDone) {
    step6Body.push(h('p', { class: 'muted', text: 'Finish step 3 first, then paste your Production secret once Plaid approves your account.' }));
  } else if (prodDone) {
    const rmProdBtn = h('button', { type: 'button', class: 'ghost small', id: 'wiz-rm-pr', text: 'Remove Production secret', onclick: () => removeSavedPlaidKeys('production') });
    const prManageDetails = h('details', { class: 'disclosure', id: 'wiz-pr-manage', open: wizardUi.prManageOpen ? true : undefined },
      h('summary', { id: 'wiz-pr-manage-summary', text: 'Replace or remove Production secret' }),
      buildProductionForm(),
      h('div', { class: 'wizard-actions', style: 'margin-top:10px' }, rmProdBtn));
    prManageDetails.ontoggle = () => {
      wizardUi.prManageOpen = prManageDetails.open;
    };
    step6Body.push(
      h('p', { class: 'paid-off', id: 'wiz-pr-saved', tabindex: '-1' }, icon('check'), 'Production secret verified and saved.'),
      setup.products?.production?.liabilities === 'missing'
        ? renderHelpBox({
            title: 'Saved without credit card details (Liabilities)',
            action: 'Interest rates and due dates will be missing until you turn on Liabilities in your Plaid Dashboard.',
            link: links.overview,
          }, { isInfo: true })
        : null,
      wizardUi.productionInfo ? renderHelpBox(wizardUi.productionInfo, { isInfo: true, id: 'wiz-pr-info' }) : null,
      wizardUi.productionHelp ? renderHelpBox(wizardUi.productionHelp, { code: wizardUi.productionHelp.code, requestId: wizardUi.productionHelp.requestId, id: 'wiz-pr-help' }) : null,
      prManageDetails
    );
  } else {
    step6Body.push(
      links.keys
        ? h('p', {}, 'Copy your ', h('strong', { text: 'Production secret' }), ' from your ', safeHttpsLink(links.keys, 'Plaid keys page'), '. It is checked against Plaid before saving.')
        : null,
      buildProductionForm(),
      wizardUi.productionInfo ? renderHelpBox(wizardUi.productionInfo, { isInfo: true, id: 'wiz-pr-info' }) : null,
      wizardUi.productionHelp ? renderHelpBox(wizardUi.productionHelp, { code: wizardUi.productionHelp.code, requestId: wizardUi.productionHelp.requestId, id: 'wiz-pr-help' }) : null
    );
  }
  const step6 = renderWizardStep(6, 'Paste your Production secret', step6State, step6Body);

  // Step 7: Turn on real banks
  const step7State = isDone ? 'done' : prodDone ? 'current' : 'locked';
  const step7Body = [];
  if (!prodDone && !isDone) {
    step7Body.push(h('p', { class: 'muted', text: 'Finish step 6 first to turn on real banks.' }));
  } else if (isDone) {
    const planLabel = setup.plan === 'paid' ? 'Paid plan (no app limit)' : 'Trial plan (10 lifetime connections)';
    const switchPlanTo = setup.plan === 'paid' ? 'trial' : 'paid';
    const switchPlanBtn = h('button', {
      type: 'button',
      class: 'ghost small',
      id: 'wiz-switch-plan',
      text: switchPlanTo === 'paid' ? 'Switch to paid plan' : 'Switch to Trial plan',
      onclick: (e) => busy(e.currentTarget, async () => {
        try {
          await apiWithStepUp('/api/setup/plaid/plan', { plan: switchPlanTo });
          wizardUi.focusTargetId = 'wiz-switch-plan';
          showMessage(switchPlanTo === 'paid' ? 'Plan set to Paid.' : 'Plan set to Trial (10 lifetime connections).');
          await renderSettings();
        } catch (err) {
          if (err?.cancelled) return;
          showMessage(formatHelpMessage(err), true);
        }
      }),
    });
    step7Body.push(
      h('p', { class: 'paid-off' }, icon('check'), `Real banks are turned on · ${planLabel}.`),
      h('div', { class: 'wizard-actions' }, switchPlanBtn)
    );
  } else {
    const trialRadio = h('input', {
      type: 'radio',
      name: 'wiz-plan',
      value: 'trial',
      id: 'wiz-plan-trial',
      checked: wizardUi.plan === 'trial',
      onchange: () => {
        wizardUi.plan = 'trial';
        wizardUi.focusTargetId = 'wiz-plan-trial';
        renderPlaidWizard(setup);
      },
    });
    const paidRadio = h('input', {
      type: 'radio',
      name: 'wiz-plan',
      value: 'paid',
      id: 'wiz-plan-paid',
      checked: wizardUi.plan === 'paid',
      onchange: () => {
        wizardUi.plan = 'paid';
        wizardUi.focusTargetId = 'wiz-plan-paid';
        renderPlaidWizard(setup);
      },
    });
    const backupBtn = h('button', {
      type: 'button',
      class: wizardUi.backupChoice === 'made' ? 'ghost small' : 'primary small',
      id: 'wiz-backup-btn',
      text: wizardUi.backupChoice === 'made' ? 'Make another backup' : 'Make a backup now',
      onclick: (e) => busy(e.currentTarget, async () => {
        try {
          const r = await api('/api/backups', {});
          wizardUi.backupChoice = 'made';
          wizardUi.backupFilename = r.filename || 'backup saved';
          wizardUi.focusTargetId = 'wiz-backup-btn';
          showMessage(`Backup saved: ${wizardUi.backupFilename}`);
          renderPlaidWizard(setup);
        } catch (err) {
          showMessage(formatHelpMessage(err), true);
        }
      }),
    });
    const skipBackupBtn = h('button', {
      type: 'button',
      class: 'ghost small',
      id: 'wiz-skip-backup-btn',
      text: wizardUi.backupChoice === 'skipped' ? 'Backup skipped ✓' : 'Skip backup for now',
      onclick: () => {
        wizardUi.backupChoice = 'skipped';
        wizardUi.backupFilename = null;
        wizardUi.focusTargetId = 'wiz-skip-backup-btn';
        renderPlaidWizard(setup);
      },
    });
    const backupStatusText =
      wizardUi.backupChoice === 'made'
        ? `Backup saved (${wizardUi.backupFilename}).`
        : wizardUi.backupChoice === 'skipped'
          ? 'Backup skipped for now.'
          : 'Choose whether to save a backup of your real data before turning on real banks.';

    const ackInput = h('input', {
      type: 'checkbox',
      id: 'wiz-ack-limit',
      checked: wizardUi.understood,
      onchange: () => {
        wizardUi.understood = ackInput.checked;
        goLiveBtn.disabled = !canGoLive();
      },
    });
    const canGoLive = () => Boolean(wizardUi.backupChoice) && (wizardUi.plan !== 'trial' || wizardUi.understood);
    const goLiveBtn = h('button', {
      type: 'button',
      class: 'primary',
      id: 'wiz-go-live-btn',
      text: 'Turn on real banks',
      disabled: !canGoLive(),
      onclick: (e) => busy(e.currentTarget, async () => {
        try {
          await apiWithStepUp('/api/setup/plaid/go-live', {
            plan: wizardUi.plan,
            backup: wizardUi.backupChoice,
            understoodLifetimeLimit: wizardUi.plan === 'trial' ? Boolean(wizardUi.understood) : true,
          });
          wizardUi.manageOpen = false;
          wizardUi.focusTargetId = 'wiz-done-heading';
          showMessage('Real banks are turned on. You can link your first bank now.');
          cache.clear();
          await loadMeta();
          await renderSettings();
        } catch (err) {
          if (err?.cancelled) return;
          showMessage(formatHelpMessage(err), true);
        }
      }),
    });

    step7Body.push(
      h('div', { class: 'wizard-radio-group', role: 'radiogroup', 'aria-label': 'Plaid plan' },
        h('label', { class: 'wizard-radio' }, trialRadio, h('span', {}, h('strong', { text: 'Trial plan (free)' }), ' — 10 lifetime real bank logins.')),
        h('label', { class: 'wizard-radio' }, paidRadio, h('span', {}, h('strong', { text: 'Paid plan' }), ' — no connection limit in this app.'))),
      h('div', { class: 'wizard-actions' }, backupBtn, skipBackupBtn),
      h('p', { class: wizardUi.backupChoice === 'made' ? 'paid-off' : 'muted', id: 'wiz-backup-status', text: backupStatusText }),
      wizardUi.plan === 'trial'
        ? h('label', { class: 'wizard-checkbox' },
            ackInput,
            h('span', { text: 'I understand each real bank login uses 1 of 10 lifetime connections on Plaid’s Trial plan, removing one does not give it back, and one login can cover several accounts so I should select every account I want.' }))
        : null,
      h('div', { class: 'wizard-actions' }, goLiveBtn)
    );
  }
  const step7 = renderWizardStep(7, 'Turn on real banks', step7State, step7Body);

  const stepsList = h('ol', { class: 'wizard-steps' }, step1, step2, step3, step4, step5, step6, step7);

  if (isDone) {
    const details = h('details', { class: 'disclosure', id: 'wiz-manage-details', open: wizardUi.manageOpen ? true : undefined },
      h('summary', { id: 'wiz-manage-details-summary', text: 'Manage Plaid keys & setup steps' }),
      stepsList);
    details.ontoggle = () => {
      wizardUi.manageOpen = details.open;
    };
    const planText = setup.plan === 'paid' ? 'Paid plan' : 'Trial plan';
    const summaryText = setup.clientIdHint
      ? `Plaid is connected (client_id ending in ••••${setup.clientIdHint}) · ${planText}`
      : `Plaid is connected · ${planText}`;
    host.replaceChildren(
      h('div', { class: 'wizard-done-bar' },
        h('div', {},
          h('h2', { id: 'wiz-done-heading', tabindex: '-1', style: 'margin:0 0 4px', text: 'Plaid setup' }),
          h('p', { class: 'muted', style: 'margin:0', text: summaryText })),
        status.mode === 'sandbox'
          ? h('button', { type: 'button', class: 'primary small', id: 'wiz-done-exit-practice', text: 'Back to my real data', onclick: (e) => busy(e.currentTarget, () => { wizardUi.focusTargetId = 'wiz-done-try-practice'; return switchPlaidMode('real'); }) })
          : h('button', { type: 'button', class: 'ghost small', id: 'wiz-done-try-practice', text: 'Try practice mode', onclick: (e) => busy(e.currentTarget, () => { wizardUi.focusTargetId = 'wiz-done-exit-practice'; return switchPlaidMode('sandbox'); }) })),
      details,
      buildAdvancedSection()
    );
  } else {
    host.replaceChildren(
      h('div', { class: 'wizard-head' },
        h('h2', { text: 'Set up automatic bank syncing (Plaid)' }),
        h('span', { class: 'muted', text: 'Optional · works alongside bank files' })),
      stepsList,
      buildAdvancedSection()
    );
  }
  restoreFocus();
}

async function renderSettings(params) {
  await loadStatus();
  const hasWizard = Boolean(status.capabilities?.plaidSetup);
  plaidSetupStatus = null;
  if (hasWizard) {
    try {
      cache.delete('/api/setup/plaid');
      plaidSetupStatus = await api('/api/setup/plaid');
    } catch {
      plaidSetupStatus = null;
    }
  }
  await BankFeeds.refresh(); // fetch everything first, so the page below appears all at once
  updatePracticeBanner();

  const wizardSection = $('plaid-wizard-section');
  if (wizardSection) {
    wizardSection.hidden = !plaidSetupStatus;
    if (plaidSetupStatus) renderPlaidWizard(plaidSetupStatus);
  }

  // Usage line for real accounts on Trial plan (plaid-wizard.md).
  const usageEl = $('plaid-usage');
  if (usageEl) {
    const showUsage = Boolean(
      status.plaidEnabled &&
      status.environment === 'production' &&
      status.mode !== 'sandbox' &&
      status.connectionLimit > 0
    );
    usageEl.hidden = !showUsage;
    if (showUsage) {
      const overviewUrl = plaidSetupStatus?.links?.overview || 'https://dashboard.plaid.com/overview';
      usageEl.replaceChildren(
        `This dashboard has used ${status.productionConnectionsUsed} of ${status.connectionLimit}. Plaid’s own count is on your `,
        safeHttpsLink(overviewUrl, 'Plaid homepage') || 'Plaid homepage',
        '; it can be higher if you linked banks from another app or an earlier copy of this one.'
      );
    }
  }

  const syncedText = (c) => `${plural(c.account_count, 'account')} · synced ${c.last_synced_at ? new Date(`${c.last_synced_at}Z`).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) : 'never'}`;
  $('plaid-off').hidden = status.plaidEnabled || Boolean(plaidSetupStatus);
  $('link-btn').hidden = !status.plaidEnabled;
  $('sync-btn').hidden = !status.plaidEnabled && !status.connections.length;
  const plaidConnections = status.connections.filter((c) => c.provider === 'plaid');
  $('apr-section').hidden = !plaidConnections.length;
  if (!status.connections.length && !status.plaidEnabled) {
    $('connections').replaceChildren(h('li', { class: 'empty' },
      h('strong', { text: 'No banks linked.' }),
      h('span', { text: 'Use one of the ways above, or add transactions from files your bank lets you download.' }),
      h('button', { type: 'button', class: 'primary', onclick: () => go('import') }, icon('file'), 'Import bank files')));
  } else if (!status.connections.length) {
    $('connections').replaceChildren(h('li', { class: 'empty' },
      h('strong', { text: 'No banks linked yet.' }),
      h('span', { text: 'Add your first account to see balances, spending and interest here.' }),
      h('button', { type: 'button', class: 'primary', onclick: () => openLink() }, icon('plus'), 'Add account')));
  } else {
    $('connections').replaceChildren(...status.connections.map((c) => {
      if (c.provider !== 'plaid') return BankFeeds.connectionRow(c, syncedText(c));
      const connName = c.display_name || c.institution_name || 'Unknown bank';
      const right = h('div', { class: 'conn-right' });
      const subtitle = c.nickname && c.institution_name && c.nickname !== c.institution_name
        ? `${c.institution_name} · ${syncedText(c)}`
        : syncedText(c);
      const leftChildren = [
        h('strong', { text: connName }),
        h('div', { class: 'muted', style: 'font-size:13px', text: subtitle }),
      ];
      if (c.status !== 'active') {
        const pillText = c.status_text || (c.status === 'needs_reauth' ? 'The bank needs you to sign in again' : 'Bank connection error');
        right.append(h('span', { class: 'status-pill bad', text: pillText }));
        if (c.status === 'needs_reauth') right.append(h('button', { type: 'button', class: 'small', text: 'Reconnect', onclick: () => openLink(c.id) }));
        if (c.error_help?.action) {
          const helpLink = safeHttpsLink(c.error_help.link, 'Open Plaid Dashboard');
          leftChildren.push(h('div', { class: 'conn-help' }, h('span', { text: c.error_help.action }), helpLink));
        }
      } else {
        right.append(h('span', { class: 'status-pill', text: 'Working' }));
      }
      if (status.plaidEnabled) {
        right.append(h('button', {
          type: 'button',
          class: 'small ghost',
          'data-focus-key': `history-conn-${c.id}`,
          'aria-label': `Pull full history for ${connName}`,
          text: 'Pull history',
          onclick: (e) => pullFullHistory(e.currentTarget, { connectionId: c.id, name: connName }),
        }));
      }
      right.append(h('button', {
        type: 'button',
        class: 'small ghost',
        'data-focus-key': `rename-conn-${c.id}`,
        'aria-label': `Rename ${connName}`,
        text: 'Rename',
        onclick: async () => {
          const v = await ask({
            title: `Rename ${connName}`,
            text: c.institution_name
              ? `Shown wherever this bank connection appears. Leave blank to use "${c.institution_name}".`
              : 'Shown wherever this bank connection appears. Leave blank to clear.',
            fields: [{
              name: 'nickname',
              label: 'Connection name',
              value: c.nickname || '',
              placeholder: c.institution_name || 'e.g. Chase — Business',
              maxlength: 60,
              required: false,
            }],
            ok: 'Save',
          });
          if (!v) return;
          try {
            await api(`/api/connections/${c.id}/nickname`, { nickname: v.nickname });
            cache.clear();
            await loadMeta();
            await renderSettings();
            showMessage(v.nickname.trim() ? 'Connection renamed.' : 'Connection name reset.');
            document.querySelector(`#connections button[data-focus-key="rename-conn-${c.id}"]`)?.focus();
          } catch (err) {
            showMessage(err.message, true);
          }
        },
      }));
      right.append(h('button', {
        type: 'button',
        class: 'small ghost danger',
        'data-focus-key': `remove-conn-${c.id}`,
        'aria-label': `Remove ${connName}`,
        text: 'Remove',
        onclick: async () => {
          const isTrial = Boolean(status.environment === 'production' && status.connectionLimit > 0);
          const v = await ask({
            title: `Remove ${connName}?`,
            text: `This stops syncing ${connName} and tells Plaid to forget this bank connection.`,
            warning: isTrial ? 'On a Plaid Trial plan, removing a bank does not restore a connection slot.' : '',
            fields: [{
              name: 'history',
              type: 'radio',
              label: 'What should happen to past transactions and balances?',
              value: 'keep',
              options: [
                {
                  value: 'keep',
                  label: 'Keep history (recommended)',
                  desc: `${plural(c.account_count, 'account')} stay as ordinary, file-fed accounts with all past transactions and balances.`,
                },
                {
                  value: 'delete',
                  label: 'Delete history',
                  desc: `Permanently deletes ${plural(c.account_count, 'account')} and all transactions and balances from this bank.`,
                },
              ],
            }],
            ok: 'Remove bank',
            danger: true,
          });
          if (!v) return;
          const keepHistory = v.history !== 'delete';
          const runRemove = async (forceLocal = false) => {
            const res = await apiWithStepUp(`/api/connections/${c.id}/remove`, { keepHistory, forceLocal });
            cache.clear();
            await loadMeta();
            await renderSettings();
            const historyMsg = keepHistory
              ? 'Past accounts and history were kept as file-fed accounts.'
              : `Deleted ${plural(res.accounts_deleted, 'account')} and their history.`;
            const plaidMsg = res.plaid_revoked === false && status.plaidEnabled
              ? ' Remember to also remove it in your Plaid Dashboard.'
              : '';
            showMessage(`Removed ${connName}. ${historyMsg}${plaidMsg}`);
            (document.querySelector('#connections button') || $('link-btn') || $('main'))?.focus();
          };
          try {
            await runRemove(false);
          } catch (err) {
            if (err?.cancelled) return;
            if (err?.data?.can_force_local) {
              const force = await ask({
                title: 'Could not reach Plaid to revoke access',
                text: `${err.message} Do you want to remove ${connName} from this dashboard anyway?`,
                warning: 'If you remove it locally without reaching Plaid, sign in to your Plaid Dashboard later to finish revoking access.',
                ok: 'Remove from this dashboard anyway',
                danger: true,
              });
              if (!force) return;
              try {
                await runRemove(true);
              } catch (err2) {
                if (!err2?.cancelled) showMessage(err2.message, true);
              }
              return;
            }
            showMessage(err.message, true);
          }
        },
      }));
      return h('li', {}, h('div', {}, ...leftChildren), right);
    }));
  }
  $('sync-btn').disabled = status.connections.length === 0;

  $('apr-connections').replaceChildren(...(plaidConnections.length ? plaidConnections.map((c) => {
    const right = h('div', { class: 'conn-right' });
    if (c.liabilities_status === 'ok') right.append(h('span', { class: 'status-pill', text: 'On' }));
    else if (c.liabilities_status === 'unavailable' || c.liabilities_status === 'not_enabled') right.append(h('span', { class: 'status-pill off', text: 'Not available' }));
    else {
      right.append(h('button', { type: 'button', class: 'primary small', text: 'Turn on interest rates',
        onclick: () => openLink(c.id, { addProducts: ['liabilities'] }) }));
    }
    return h('li', {}, h('div', {}, h('strong', { text: c.display_name || c.institution_name || 'Unknown bank' }),
      h('div', { class: 'muted', style: 'font-size:13px', text: c.liabilities_status_text || 'Not checked yet. It is checked on the next sync.' })), right);
  }) : [h('li', { class: 'muted', text: 'Link a bank first.' })]));

  const pwSection = $('password-section');
  if (pwSection) {
    let pwStatus = null;
    if (status.capabilities?.password) {
      try {
        cache.delete('/api/setup/password');
        pwStatus = await api('/api/setup/password');
      } catch {
        pwStatus = null;
      }
    }
    passwordSetupStatus = pwStatus;
    pwSection.hidden = !pwStatus;
    if (pwStatus) renderPasswordSection(pwStatus);
  }

  const mcpSection = $('mcp-section');
  if (mcpSection) {
    let mcpStatus = null;
    if (status.capabilities?.mcpSetup) {
      try {
        cache.delete('/api/mcp/status');
        mcpStatus = await api('/api/mcp/status');
      } catch {
        mcpStatus = null;
      }
    }
    mcpSetupStatus = mcpStatus;
    mcpSection.hidden = !mcpStatus;
    if (mcpStatus) renderMcpSection(mcpStatus);
  }

  const bkpSection = $('backups-section');
  if (bkpSection) {
    let bkpList = null;
    if (status.capabilities?.backups) {
      try {
        cache.delete('/api/backups');
        bkpList = await api('/api/backups');
      } catch {
        bkpList = null;
      }
    }
    backupsListState = bkpList;
    bkpSection.hidden = !bkpList;
    if (bkpList) renderBackupsSection(bkpList);
  }
  await LookAfter.renderAutoBackup();

  const rcSection = $('rentcast-section');
  if (rcSection) {
    let rcStatus = null;
    if (status.capabilities?.realEstateSetup) {
      try {
        cache.delete('/api/setup/rentcast');
        const res = await api('/api/setup/rentcast');
        rcStatus = res?.rentcast ?? null;
      } catch {
        rcStatus = null;
      }
    }
    rcSection.hidden = !rcStatus;
    if (rcStatus) renderRentCastSection(rcStatus);
  }

  const updSection = $('updates-section');
  if (updSection) {
    let updStatus = null;
    if (status.capabilities?.inAppUpdates) {
      try {
        cache.delete('/api/updates/status');
        const res = await api('/api/updates/status');
        updStatus = res?.updates ?? null;
      } catch {
        updStatus = null;
      }
    }
    updateActionStatus = updStatus;
    updSection.hidden = !updStatus;
    if (updStatus) {
      renderUpdatesSection(updStatus);
      if (versionInfo) applyVersionInfo(versionInfo);
    }
  }

  const diagSection = $('diagnostics-section');
  if (diagSection) diagSection.hidden = !status.capabilities?.diagnostics;

  // Opened from an alert about the weekly backup.
  if (params?.get('show') === 'backups' && !$('auto-backup-section').hidden) {
    $('auto-backup-section').scrollIntoView();
    $('ab-title').focus({ preventScroll: true });
  }
}

// ---------------------------------------------------------------------------
// In-app sign-in password settings (Issue #6, PR-10)

let passwordSetupStatus = null;
const passwordUi = {
  error: null,
  notice: null,
  busy: false,
  focusTargetId: null,
};

function renderPasswordSection(pwStatus) {
  const host = $('password-panel');
  if (!host) return;
  const wrap = h('div', { class: 'pw-panel' });
  wrap.append(h('h2', { text: 'Sign-in password' }));

  if (pwStatus.managedBy === 'environment') {
    wrap.append(
      h('p', {
        id: 'pw-env-locked',
        class: 'note pw-note',
        role: 'status',
        text:
          pwStatus.lockedReason ||
          'Your password is set by APP_PASSWORD in .env (or your host environment). Change it there and restart the app.',
      })
    );
    host.replaceChildren(wrap);
    return;
  }

  if (pwStatus.managedBy === 'none' && !pwStatus.canCreate) {
    wrap.append(
      h('p', {
        id: 'pw-local-only',
        class: 'note pw-note',
        text: 'No sign-in password is set yet. For safety, the first password can only be created from the computer running the dashboard.',
      })
    );
    host.replaceChildren(wrap);
    return;
  }

  const isCreate = pwStatus.managedBy === 'none';
  if (isCreate) {
    wrap.append(
      h('p', {
        class: 'muted lead',
        text: 'Set a password (at least 12 characters) to protect the dashboard when accessed from other devices or connected to an AI app.',
      })
    );
  } else if (pwStatus.needsCurrentPassword) {
    wrap.append(
      h('p', {
        class: 'muted lead',
        text: 'Change your sign-in password. Every other signed-in browser and every AI app approved through sign-in will be disconnected immediately; this browser stays signed in.',
      })
    );
  } else {
    wrap.append(
      h('p', {
        class: 'muted lead',
        text: 'Change or reset your sign-in password. Because you are on the computer running the dashboard, you do not need the current password. Every other signed-in browser and AI app approved through sign-in will be disconnected immediately.',
      })
    );
  }

  if (passwordUi.notice) {
    wrap.append(
      h('p', {
        id: 'pw-saved',
        class: 'note ok pw-note',
        role: 'status',
        tabindex: '-1',
        text: passwordUi.notice,
      })
    );
  }

  const form = h('form', { id: 'pw-form', class: 'wizard-form', novalidate: '' });

  if (pwStatus.needsCurrentPassword) {
    form.append(
      h(
        'label',
        { class: 'field' },
        h('span', { text: 'Current password' }),
        h('input', {
          id: 'pw-current',
          name: 'currentPassword',
          type: 'password',
          autocomplete: 'current-password',
          required: '',
          disabled: passwordUi.busy ? '' : null,
        })
      )
    );
  }

  form.append(
    h(
      'label',
      { class: 'field' },
      h('span', { text: isCreate ? 'Password (12 or more characters)' : 'New password (12 or more characters)' }),
      h('input', {
        id: 'pw-new',
        name: 'newPassword',
        type: 'password',
        autocomplete: 'new-password',
        minlength: '12',
        required: '',
        disabled: passwordUi.busy ? '' : null,
      })
    ),
    h(
      'label',
      { class: 'field' },
      h('span', { text: isCreate ? 'Confirm password' : 'Confirm new password' }),
      h('input', {
        id: 'pw-confirm',
        name: 'confirmPassword',
        type: 'password',
        autocomplete: 'new-password',
        minlength: '12',
        required: '',
        disabled: passwordUi.busy ? '' : null,
      })
    )
  );

  if (passwordUi.error) {
    form.append(
      h('p', {
        id: 'pw-error',
        class: 'note warn pw-note',
        role: 'alert',
        tabindex: '-1',
        text: passwordUi.error,
      })
    );
  }

  form.append(
    h(
      'div',
      { class: 'wizard-actions' },
      h('button', {
        id: 'pw-submit',
        type: 'submit',
        class: 'primary',
        disabled: passwordUi.busy ? '' : null,
        text: passwordUi.busy ? 'Saving…' : isCreate ? 'Set password' : 'Change password',
      })
    )
  );

  form.addEventListener('submit', (e) => {
    e.preventDefault();
    submitPasswordForm(pwStatus);
  });

  wrap.append(form);

  if (!isCreate) {
    wrap.append(
      h('p', {
        id: 'pw-mcp-token-note',
        class: 'muted pw-note',
        text: 'Note: A fixed AI token set in .env (MCP_API_TOKEN) is not changed by a new password. To change or remove it, edit MCP_API_TOKEN in .env and restart the app.',
      })
    );
  }

  host.replaceChildren(wrap);

  if (passwordUi.focusTargetId) {
    const target = $(passwordUi.focusTargetId);
    passwordUi.focusTargetId = null;
    if (target) target.focus();
  }
}

async function submitPasswordForm(pwStatus) {
  if (passwordUi.busy) return;
  const currentEl = $('pw-current');
  const newEl = $('pw-new');
  const confirmEl = $('pw-confirm');
  const currentPassword = currentEl ? currentEl.value : '';
  const newPassword = newEl ? newEl.value : '';
  const confirmPassword = confirmEl ? confirmEl.value : '';
  const isCreate = pwStatus.managedBy === 'none';

  passwordUi.error = null;
  passwordUi.notice = null;

  if (pwStatus.needsCurrentPassword && !currentPassword.trim()) {
    passwordUi.error = 'Enter your current password.';
    passwordUi.focusTargetId = 'pw-error';
    renderPasswordSection(pwStatus);
    return;
  }
  if (newPassword.trim().length < 12) {
    passwordUi.error = 'Password must be at least 12 characters.';
    passwordUi.focusTargetId = 'pw-error';
    renderPasswordSection(pwStatus);
    return;
  }
  if (newPassword.trim() !== confirmPassword.trim()) {
    passwordUi.error = 'New passwords do not match.';
    passwordUi.focusTargetId = 'pw-error';
    renderPasswordSection(pwStatus);
    return;
  }

  // Clear password inputs immediately so values never linger in the DOM.
  if (currentEl) currentEl.value = '';
  if (newEl) newEl.value = '';
  if (confirmEl) confirmEl.value = '';

  const payload = { newPassword };
  if (pwStatus.needsCurrentPassword) payload.currentPassword = currentPassword;

  passwordUi.busy = true;
  renderPasswordSection(pwStatus);
  try {
    await apiWithStepUp('/api/setup/password', payload);
    passwordUi.busy = false;
    passwordUi.error = null;
    passwordUi.notice = isCreate
      ? 'Password saved.'
      : 'Password changed. Other signed-in browsers and AI apps approved through sign-in have been disconnected.';
    passwordUi.focusTargetId = 'pw-saved';
    await renderSettings();
    showMessage(isCreate ? 'Password saved.' : 'Password changed.');
  } catch (err) {
    passwordUi.busy = false;
    passwordUi.notice = null;
    if (err?.cancelled) {
      passwordUi.error = 'Password was not changed.';
    } else {
      passwordUi.error = err?.message || 'Could not save the password.';
    }
    passwordUi.focusTargetId = 'pw-error';
    await renderSettings();
  }
}

// ---------------------------------------------------------------------------
// AI Agent (MCP) setup & connected apps (Issue #26, Issue #76)

let mcpSetupStatus = null;
const mcpUi = {
  tab: 'claude', // 'claude' | 'chatgpt' | 'cli' | 'stdio' | 'token'
  busy: false,
  error: null,
  notice: null,
  newToken: null, // { id, name, token, createdAt } — shown once, never persisted
  tokenNameDraft: '',
  publicUrlDraft: null,
  focusTargetId: null,
  moreOpen: false,
};

function formatMcpDate(value) {
  if (!value) return 'Unknown date';
  const iso = typeof value === 'string' && !value.includes('T') ? `${value.replace(' ', 'T')}Z` : value;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(value);
  return d.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}

function makeMcpCopyButton(label, getText, id) {
  return h('button', {
    id: id || null,
    type: 'button',
    class: 'small',
    onclick: async () => {
      const ok = await copyText(getText());
      showMessage(ok ? 'Copied to clipboard.' : 'Could not copy. Select the text and copy it manually.', !ok);
    },
  }, icon('copy'), h('span', { text: label }));
}

function renderMcpSection(mcpStatus) {
  const host = $('mcp-panel');
  if (!host) return;
  const wrap = h('div', { class: 'mcp-panel' });

  // Header + status badge + Enable/Disable toggle
  const head = h('div', { class: 'mcp-head' });
  const titleWrap = h('div', { class: 'mcp-head-title' }, h('h2', { text: 'Connect an AI app' }));
  titleWrap.append(
    h('span', {
      id: 'mcp-state-badge',
      class: `mcp-state-badge${mcpStatus.enabled ? ' on' : ''}`,
      text: mcpStatus.enabled ? 'On' : 'Off',
    })
  );
  if (mcpStatus.enabledManagedBy === 'environment') {
    titleWrap.append(
      h('span', {
        id: 'mcp-env-locked',
        class: 'mcp-state-badge locked',
        text: 'Managed by .env',
      })
    );
  }
  head.append(titleWrap);

  const toggleBtn = h('button', {
    id: 'mcp-toggle',
    type: 'button',
    class: 'ghost',
    disabled: mcpUi.busy || mcpStatus.enabledManagedBy === 'environment' ? '' : null,
    'aria-pressed': mcpStatus.enabled ? 'true' : 'false',
    text: mcpUi.busy ? 'Saving…' : mcpStatus.enabled ? 'Turn off' : 'Turn on AI access',
    onclick: () => toggleMcpEnabled(mcpStatus),
  });
  head.append(toggleBtn);
  wrap.append(head);

  wrap.append(
    h('p', {
      class: 'muted lead',
      style: 'margin:0',
      text: 'Ask Claude or ChatGPT about your money in plain words. AI apps cannot move money, change your data, or see your bank sign-ins or password. What an AI app reads is sent to the company that runs it.',
    })
  );

  if (mcpUi.error) {
    wrap.append(h('p', { id: 'mcp-error', class: 'note error', role: 'alert', tabindex: '-1', text: mcpUi.error }));
  }
  if (mcpUi.notice) {
    wrap.append(h('p', { id: 'mcp-notice', class: 'note', role: 'status', tabindex: '-1', text: mcpUi.notice }));
  }

  if (mcpStatus.lockedReason) {
    wrap.append(h('p', { class: 'note mcp-note-warn', text: mcpStatus.lockedReason }));
  }

  if (!mcpStatus.hasPassword) {
    wrap.append(
      h(
        'p',
        { id: 'mcp-password-required', class: 'note mcp-note-warn' },
        h('strong', { text: 'Password required first. ' }),
        'Set a dashboard password above (or APP_PASSWORD in your environment) before turning on remote AI agent access. Local desktop stdio setup below works without a password.'
      )
    );
  }

  wrap.append(renderClaudeConnect(mcpStatus));
  wrap.append(renderSuggestionSwitch(mcpStatus));
  const promptsBlock = renderAiPrompts(mcpStatus.prompts);
  if (promptsBlock) wrap.append(promptsBlock);

  // Everything below is for other AI apps and for setting things up by hand.
  const more = h('details', { id: 'mcp-more', class: 'bkp-details mcp-block' },
    h('summary', { text: 'Other AI apps and manual setup' }));
  more.open = mcpUi.moreOpen;
  more.addEventListener('toggle', () => { mcpUi.moreOpen = more.open; });

  // Connector URL & optional public HTTPS URL config
  const urlBlock = h('div', { class: 'mcp-block' });
  urlBlock.append(h('h3', { text: 'Connector URL' }));
  const urlRow = h(
    'div',
    { class: 'mcp-url-row' },
    h('code', { id: 'mcp-connector-url', class: 'mcp-url-code', text: mcpStatus.connectorUrl }),
    makeMcpCopyButton('Copy URL', () => mcpStatus.connectorUrl, 'mcp-copy-url')
  );
  urlBlock.append(urlRow);
  urlBlock.append(
    h('p', {
      class: 'muted',
      style: 'font-size:13px',
      text: mcpStatus.isPublicUrl
        ? 'Cloud AI apps (Claude, ChatGPT, Claude Code) connect directly to this HTTPS address and ask for your dashboard password once.'
        : 'No public HTTPS address is set yet, so this URL only works on this computer. Use the Local desktop tab below, or add your https:// address below to connect from your phone or cloud AI apps.',
    })
  );
  if (mcpStatus.standalonePort) {
    urlBlock.append(
      h('p', {
        class: 'muted',
        style: 'font-size:12.5px',
        text: `Standalone port ${mcpStatus.standalonePort} is also active for older setups; new connections can use the main /mcp address above.`,
      })
    );
  }

  if (mcpStatus.publicUrlManagedBy !== 'environment') {
    const draftVal = mcpUi.publicUrlDraft !== null ? mcpUi.publicUrlDraft : (mcpStatus.publicUrl || '');
    const publicInput = h('input', {
      id: 'mcp-public-url-input',
      type: 'text',
      value: draftVal,
      placeholder: 'https://finance.example.com (optional)',
      autocomplete: 'off',
      spellcheck: 'false',
      oninput: (e) => {
        mcpUi.publicUrlDraft = e.target.value;
      },
    });
    const publicForm = h(
      'form',
      {
        class: 'mcp-public-form',
        onsubmit: (e) => {
          e.preventDefault();
          saveMcpPublicUrl(mcpStatus, publicInput.value);
        },
      },
      h('label', {}, h('span', { text: 'Public HTTPS address override (optional)' }), publicInput),
      h('button', {
        id: 'mcp-save-url',
        type: 'submit',
        class: 'small',
        disabled: mcpUi.busy ? '' : null,
        text: 'Save address',
      })
    );
    urlBlock.append(publicForm);
  }
  more.append(urlBlock);

  // Tabbed setup guides
  const guidesBlock = h('div', { class: 'mcp-block' });
  guidesBlock.append(h('h3', { text: 'Connect an AI agent' }));

  const tabDefs = [
    { id: 'claude', label: 'Claude' },
    { id: 'chatgpt', label: 'ChatGPT' },
    { id: 'cli', label: 'Claude Code / CLI' },
    { id: 'stdio', label: 'Local desktop (stdio)' },
    { id: 'token', label: 'Static Bearer token' },
  ];

  const tablist = h('div', { class: 'mcp-tabs', role: 'tablist', 'aria-label': 'AI agent setup guides' });
  for (const t of tabDefs) {
    const selected = mcpUi.tab === t.id;
    tablist.append(
      h('button', {
        id: `mcp-tab-${t.id}`,
        type: 'button',
        role: 'tab',
        class: 'mcp-tab',
        'aria-selected': selected ? 'true' : 'false',
        'aria-controls': `mcp-tabpanel-${t.id}`,
        tabindex: selected ? '0' : '-1',
        text: t.label,
        onclick: () => {
          mcpUi.tab = t.id;
          renderMcpSection(mcpStatus);
        },
        onkeydown: (e) => {
          const idx = tabDefs.findIndex((x) => x.id === t.id);
          let nextIdx = idx;
          if (e.key === 'ArrowRight') nextIdx = (idx + 1) % tabDefs.length;
          else if (e.key === 'ArrowLeft') nextIdx = (idx - 1 + tabDefs.length) % tabDefs.length;
          else return;
          e.preventDefault();
          mcpUi.tab = tabDefs[nextIdx].id;
          mcpUi.focusTargetId = `mcp-tab-${mcpUi.tab}`;
          renderMcpSection(mcpStatus);
        },
      })
    );
  }
  guidesBlock.append(tablist);

  const panel = h('div', {
    id: `mcp-tabpanel-${mcpUi.tab}`,
    class: 'mcp-tabpanel',
    role: 'tabpanel',
    'aria-labelledby': `mcp-tab-${mcpUi.tab}`,
  });

  if (mcpUi.tab === 'claude') {
    panel.append(
      h('p', { class: 'muted', style: 'font-size:13.5px', text: 'Works in Claude web, desktop, and mobile.' }),
      h(
        'ol',
        {},
        h('li', {}, 'Open ', h('strong', { text: 'Settings → Connectors' }), ' and add a custom connector.'),
        h('li', {}, 'Name it ', h('strong', { text: 'Finances' }), ' and paste your Connector URL below.'),
        h('li', {}, 'When Claude connects, enter your dashboard password on the approval page and click ', h('strong', { text: 'Allow' }), '.')
      ),
      h(
        'div',
        { class: 'mcp-url-row' },
        h('code', { class: 'mcp-url-code', text: mcpStatus.connectorUrl }),
        makeMcpCopyButton('Copy Connector URL', () => mcpStatus.connectorUrl, 'mcp-copy-claude')
      ),
      h('p', {
        class: 'muted',
        style: 'font-size:13px',
        text: 'Try asking: "Show my finance dashboard", "Compare my restaurant spending this month vs last month", or "Which bank needs attention?"',
      })
    );
  } else if (mcpUi.tab === 'chatgpt') {
    panel.append(
      h('p', { class: 'muted', style: 'font-size:13.5px', text: 'Some ChatGPT plans require developer mode to add a custom MCP connector.' }),
      h(
        'ol',
        {},
        h('li', {}, 'Add a new custom MCP connector using the Connector URL below.'),
        h('li', {}, 'Select ', h('strong', { text: 'OAuth' }), ' sign-in (leave client ID/secret empty for dynamic registration).'),
        h('li', {}, 'Enter your dashboard password on the approval page and press Allow.')
      ),
      h(
        'div',
        { class: 'mcp-url-row' },
        h('code', { class: 'mcp-url-code', text: mcpStatus.connectorUrl }),
        makeMcpCopyButton('Copy Connector URL', () => mcpStatus.connectorUrl, 'mcp-copy-chatgpt')
      )
    );
  } else if (mcpUi.tab === 'cli') {
    const cliCmd = `claude mcp add --transport http finances ${mcpStatus.connectorUrl}`;
    panel.append(
      h('p', { class: 'muted', style: 'font-size:13.5px', text: 'Run this command in your terminal to connect Claude Code via OAuth:' }),
      h(
        'div',
        { class: 'mcp-code-wrap' },
        h('pre', { id: 'mcp-cli-code', class: 'mcp-pre', text: cliCmd }),
        h('div', {}, makeMcpCopyButton('Copy command', () => cliCmd, 'mcp-copy-cli'))
      ),
      h('p', {
        class: 'muted',
        style: 'font-size:13px',
        text: 'You can also pass a static Bearer token header from the next tab for headless scripts or clients without OAuth.',
      })
    );
  } else if (mcpUi.tab === 'stdio') {
    const stdioJson = JSON.stringify(
      {
        mcpServers: {
          finances: {
            command: 'node',
            args: [mcpStatus.localStdioPath],
          },
        },
      },
      null,
      2
    );
    panel.append(
      h('p', {
        class: 'muted',
        style: 'font-size:13.5px',
        text: 'For desktop agents on this same computer (Claude Desktop, Cursor, Windsurf, Antigravity). No internet exposure or password required.',
      }),
      h(
        'div',
        { class: 'mcp-code-wrap' },
        h('pre', { id: 'mcp-stdio-code', class: 'mcp-pre', text: stdioJson }),
        h('div', {}, makeMcpCopyButton('Copy JSON config', () => stdioJson, 'mcp-copy-stdio'))
      )
    );
  } else if (mcpUi.tab === 'token') {
    panel.append(
      h('p', {
        class: 'muted',
        style: 'font-size:13.5px',
        text: 'For clients or scripts that only accept an Authorization: Bearer <token> header. Tokens are shown once when created and stored hashed only.',
      }),
      h('p', {
        class: 'muted',
        style: 'font-size:13px',
        text: 'Changing your dashboard password disconnects OAuth apps immediately, but named static tokens (and MCP_API_TOKEN in .env) stay active until you revoke them below.',
      })
    );

    if (mcpUi.newToken) {
      const box = h(
        'div',
        { id: 'mcp-new-token-box', class: 'mcp-token-once', role: 'alert', tabindex: '-1' },
        h('strong', { text: `Copy your new token for "${mcpUi.newToken.name}" now` }),
        h('p', { style: 'font-size:13px', text: 'For your safety, this token is only shown once and cannot be retrieved again.' }),
        h('code', { id: 'mcp-new-token-value', text: mcpUi.newToken.token }),
        h(
          'div',
          { class: 'wizard-actions' },
          makeMcpCopyButton('Copy token', () => mcpUi.newToken?.token || '', 'mcp-copy-new-token'),
          h('button', {
            id: 'mcp-dismiss-new-token',
            type: 'button',
            class: 'ghost small',
            text: 'Dismiss',
            onclick: () => {
              mcpUi.newToken = null;
              renderMcpSection(mcpStatus);
            },
          })
        )
      );
      panel.append(box);
    }

    const nameInput = h('input', {
      id: 'mcp-token-name',
      type: 'text',
      value: mcpUi.tokenNameDraft,
      placeholder: 'Claude Code laptop',
      maxlength: '60',
      required: '',
      autocomplete: 'off',
      oninput: (e) => {
        mcpUi.tokenNameDraft = e.target.value;
      },
    });
    panel.append(
      h(
        'form',
        {
          id: 'mcp-token-form',
          class: 'mcp-token-form',
          onsubmit: (e) => {
            e.preventDefault();
            createMcpToken(mcpStatus, nameInput.value);
          },
        },
        h('label', {}, h('span', { text: 'Token name' }), nameInput),
        h('button', {
          id: 'mcp-create-token',
          type: 'submit',
          class: 'primary small',
          disabled: mcpUi.busy ? '' : null,
          text: 'Create token',
        })
      )
    );
  }

  guidesBlock.append(panel);
  more.append(guidesBlock);

  // Connected AI apps & static tokens manager
  const appsBlock = h('div', { class: 'mcp-block' });
  const totalConnected = mcpStatus.clients.length + mcpStatus.tokens.length;
  const appsHead = h(
    'div',
    { class: 'mcp-head' },
    h('h3', { text: 'Connected AI apps' })
  );
  if (totalConnected > 0) {
    appsHead.append(
      h('button', {
        id: 'mcp-revoke-all',
        type: 'button',
        class: 'danger small',
        disabled: mcpUi.busy ? '' : null,
        text: 'Disconnect all',
        onclick: () => revokeAllMcpAccess(mcpStatus),
      })
    );
  }
  appsBlock.append(appsHead);

  if (!totalConnected && !mcpStatus.envTokenSet) {
    appsBlock.append(h('p', { class: 'muted', style: 'font-size:13.5px', text: 'No AI apps or static tokens are connected yet.' }));
  } else {
    const list = h('ul', { id: 'mcp-connected-list', class: 'mcp-list' });
    for (const c of mcpStatus.clients) {
      list.append(
        h(
          'li',
          { 'data-client-id': c.clientId },
          h(
            'div',
            { class: 'mcp-list-meta' },
            h('strong', { text: c.name || 'Unnamed app' }),
            h('span', {
              class: 'mcp-list-sub',
              text: `OAuth app · Added ${formatMcpDate(c.createdAt)} · ${c.liveTokens > 0 ? 'Active' : 'No active session'}`,
            })
          ),
          h('button', {
            type: 'button',
            class: 'danger small',
            disabled: mcpUi.busy ? '' : null,
            text: 'Disconnect',
            onclick: () => revokeMcpClient(mcpStatus, c),
          })
        )
      );
    }
    for (const t of mcpStatus.tokens) {
      list.append(
        h(
          'li',
          { 'data-token-id': t.id },
          h(
            'div',
            { class: 'mcp-list-meta' },
            h('strong', { text: t.name }),
            h('span', {
              class: 'mcp-list-sub',
              text: `Static token · Created ${formatMcpDate(t.createdAt)} · ${t.lastUsedAt ? `Last used ${formatMcpDate(t.lastUsedAt)}` : 'Never used'}`,
            })
          ),
          h('button', {
            type: 'button',
            class: 'danger small',
            disabled: mcpUi.busy ? '' : null,
            text: 'Disconnect',
            onclick: () => revokeMcpToken(mcpStatus, t),
          })
        )
      );
    }
    if (mcpStatus.envTokenSet) {
      list.append(
        h(
          'li',
          { id: 'mcp-env-token-row' },
          h(
            'div',
            { class: 'mcp-list-meta' },
            h('strong', { text: 'Static token set in .env' }),
            h('span', {
              class: 'mcp-list-sub',
              text: 'Managed by MCP_API_TOKEN. Edit your environment settings and restart the app to change or remove it.',
            })
          ),
          h('span', { class: 'mcp-state-badge locked', text: 'Environment' })
        )
      );
    }
    appsBlock.append(list);
  }
  wrap.append(appsBlock);
  wrap.append(more);

  // Plain-language catalog of what AI agents can read
  const tools = Array.isArray(mcpStatus.tools) ? mcpStatus.tools : [];
  const toolsBlock = h('div', { class: 'mcp-block' });
  const details = h(
    'details',
    { class: 'bkp-details' },
    h('summary', { text: mcpStatus.suggestions ? `What AI agents can read and suggest (${tools.length} tools)` : `What AI agents can read (${tools.length} read-only tools)` }),
    h('p', {
      class: 'muted',
      style: 'font-size:13px',
      text: 'Never exposed: Plaid client ID or secrets, bank access tokens, your dashboard password, password hashes, or static Bearer tokens. Agents cannot add, edit, or delete data' + (mcpStatus.suggestions ? ' themselves: a suggestion does nothing until you approve it on the Categories page.' : '.'),
    }),
    h(
      'ul',
      { class: 'mcp-tools-list' },
      ...tools.map((tool) => h('li', {}, h('code', { text: tool.name }), ' — ', tool.summary))
    )
  );
  toolsBlock.append(details);
  wrap.append(toolsBlock);

  host.replaceChildren(wrap);

  if (mcpUi.focusTargetId) {
    const target = $(mcpUi.focusTargetId);
    mcpUi.focusTargetId = null;
    if (target) target.focus();
  }
}

async function toggleMcpEnabled(mcpStatus) {
  if (mcpUi.busy) return;
  const next = !mcpStatus.enabled;
  if (next && !mcpStatus.hasPassword) {
    mcpUi.error = 'Set a dashboard password first before turning on AI agent access.';
    mcpUi.notice = null;
    mcpUi.focusTargetId = 'mcp-error';
    renderMcpSection(mcpStatus);
    return;
  }
  mcpUi.busy = true;
  mcpUi.error = null;
  mcpUi.notice = null;
  renderMcpSection(mcpStatus);
  try {
    const res = await apiWithStepUp('/api/mcp/settings', { enabled: next }, { actionPhrase: 'to change AI agent access' });
    mcpUi.busy = false;
    mcpUi.notice = next ? 'AI agent access is now on.' : 'AI agent access is now off.';
    mcpUi.focusTargetId = 'mcp-notice';
    if (res?.status) {
      mcpSetupStatus = res.status;
      renderMcpSection(res.status);
    } else {
      await renderSettings();
    }
    showMessage(mcpUi.notice);
  } catch (err) {
    mcpUi.busy = false;
    mcpUi.error = err?.cancelled ? 'No changes were made.' : (err?.message || 'Could not update AI agent settings.');
    mcpUi.focusTargetId = 'mcp-error';
    renderMcpSection(mcpStatus);
  }
}

async function saveMcpPublicUrl(mcpStatus, rawUrl) {
  if (mcpUi.busy) return;
  mcpUi.busy = true;
  mcpUi.error = null;
  mcpUi.notice = null;
  renderMcpSection(mcpStatus);
  try {
    const res = await apiWithStepUp(
      '/api/mcp/settings',
      { publicUrl: rawUrl.trim() || null },
      { actionPhrase: 'to update the AI agent address' }
    );
    mcpUi.busy = false;
    mcpUi.publicUrlDraft = null;
    mcpUi.notice = rawUrl.trim() ? 'Public HTTPS address saved.' : 'Public HTTPS address cleared.';
    mcpUi.focusTargetId = 'mcp-notice';
    if (res?.status) {
      mcpSetupStatus = res.status;
      renderMcpSection(res.status);
    } else {
      await renderSettings();
    }
    showMessage(mcpUi.notice);
  } catch (err) {
    mcpUi.busy = false;
    mcpUi.error = err?.cancelled ? 'No changes were made.' : (err?.message || 'Could not save that address.');
    mcpUi.focusTargetId = 'mcp-error';
    renderMcpSection(mcpStatus);
  }
}

async function createMcpToken(mcpStatus, rawName) {
  if (mcpUi.busy) return;
  const name = rawName.trim();
  if (!name) {
    mcpUi.error = 'Give this token a short name, like "Claude Code laptop".';
    mcpUi.focusTargetId = 'mcp-error';
    renderMcpSection(mcpStatus);
    return;
  }
  mcpUi.busy = true;
  mcpUi.error = null;
  mcpUi.notice = null;
  renderMcpSection(mcpStatus);
  try {
    const res = await apiWithStepUp('/api/mcp/tokens', { name }, { actionPhrase: 'to create an AI access token' });
    mcpUi.busy = false;
    mcpUi.moreOpen = true;
    mcpUi.tokenNameDraft = '';
    mcpUi.tab = 'token';
    mcpUi.newToken = { id: res.id, name: res.name, token: res.token, createdAt: res.createdAt };
    mcpUi.focusTargetId = 'mcp-new-token-box';
    cache.delete('/api/mcp/status');
    const fresh = await api('/api/mcp/status');
    mcpSetupStatus = fresh;
    renderMcpSection(fresh);
    showMessage('Token created. Copy it now.');
  } catch (err) {
    mcpUi.busy = false;
    mcpUi.error = err?.cancelled ? 'Token was not created.' : (err?.message || 'Could not create token.');
    mcpUi.focusTargetId = 'mcp-error';
    renderMcpSection(mcpStatus);
  }
}

async function revokeMcpToken(mcpStatus, token) {
  if (mcpUi.busy) return;
  const ok = await ask({
    title: 'Disconnect static token?',
    text: `"${token.name}" will stop working immediately.`,
    ok: 'Disconnect',
    danger: true,
  });
  if (!ok) return;
  mcpUi.busy = true;
  mcpUi.error = null;
  mcpUi.notice = null;
  renderMcpSection(mcpStatus);
  try {
    const res = await apiWithStepUp(
      `/api/mcp/tokens/${encodeURIComponent(token.id)}/revoke`,
      {},
      { actionPhrase: 'to disconnect this token' }
    );
    mcpUi.busy = false;
    if (mcpUi.newToken?.id === token.id) mcpUi.newToken = null;
    mcpUi.notice = `Disconnected "${token.name}".`;
    mcpUi.focusTargetId = 'mcp-notice';
    if (res?.status) {
      mcpSetupStatus = res.status;
      renderMcpSection(res.status);
    }
    showMessage(mcpUi.notice);
  } catch (err) {
    mcpUi.busy = false;
    mcpUi.error = err?.cancelled ? 'No changes were made.' : (err?.message || 'Could not disconnect token.');
    mcpUi.focusTargetId = 'mcp-error';
    renderMcpSection(mcpStatus);
  }
}

async function revokeMcpClient(mcpStatus, client) {
  if (mcpUi.busy) return;
  const ok = await ask({
    title: 'Disconnect AI app?',
    text: `"${client.name || 'Unnamed app'}" will lose access immediately and will need to sign in again.`,
    ok: 'Disconnect',
    danger: true,
  });
  if (!ok) return;
  mcpUi.busy = true;
  mcpUi.error = null;
  mcpUi.notice = null;
  renderMcpSection(mcpStatus);
  try {
    const res = await apiWithStepUp(
      `/api/mcp/clients/${encodeURIComponent(client.clientId)}/revoke`,
      {},
      { actionPhrase: 'to disconnect this AI app' }
    );
    mcpUi.busy = false;
    mcpUi.notice = `Disconnected "${client.name || 'Unnamed app'}".`;
    mcpUi.focusTargetId = 'mcp-notice';
    if (res?.status) {
      mcpSetupStatus = res.status;
      renderMcpSection(res.status);
    }
    showMessage(mcpUi.notice);
  } catch (err) {
    mcpUi.busy = false;
    mcpUi.error = err?.cancelled ? 'No changes were made.' : (err?.message || 'Could not disconnect AI app.');
    mcpUi.focusTargetId = 'mcp-error';
    renderMcpSection(mcpStatus);
  }
}

async function revokeAllMcpAccess(mcpStatus) {
  if (mcpUi.busy) return;
  const ok = await ask({
    title: 'Disconnect all AI apps and tokens?',
    text: 'Every OAuth AI app and every named static token created here will lose access immediately. If MCP_API_TOKEN is set in .env, remove it there to disable it.',
    ok: 'Disconnect all',
    danger: true,
  });
  if (!ok) return;
  mcpUi.busy = true;
  mcpUi.error = null;
  mcpUi.notice = null;
  renderMcpSection(mcpStatus);
  try {
    const res = await apiWithStepUp(
      '/api/mcp/clients/revoke-all',
      { includeTokens: true },
      { actionPhrase: 'to disconnect all AI apps and tokens' }
    );
    mcpUi.busy = false;
    mcpUi.newToken = null;
    mcpUi.notice = 'Disconnected all AI apps and named static tokens.';
    mcpUi.focusTargetId = 'mcp-notice';
    if (res?.status) {
      mcpSetupStatus = res.status;
      renderMcpSection(res.status);
    }
    showMessage(mcpUi.notice);
  } catch (err) {
    mcpUi.busy = false;
    mcpUi.error = err?.cancelled ? 'No changes were made.' : (err?.message || 'Could not disconnect all AI apps.');
    mcpUi.focusTargetId = 'mcp-error';
    renderMcpSection(mcpStatus);
  }
}

// ---------------------------------------------------------------------------
// Backups & restore (Issue #6, PR-12)

let backupsListState = null;
const backupsUi = {
  busy: false,
  error: null,
  notice: null,
  portable: false,
  unencAck: false,
  unencOpen: false,
  preview: null,
  pendingSource: null, // { localFilename } | { dataBase64, filename, passphrase }
  selectedFile: null, // { name, dataBase64 }
  focusTargetId: null,
};

function formatBytes(n) {
  const num = Number(n) || 0;
  if (num < 1024) return `${num} B`;
  if (num < 1024 * 1024) return `${(num / 1024).toFixed(1)} KB`;
  return `${(num / (1024 * 1024)).toFixed(1)} MB`;
}

function arrayBufferToBase64(buf) {
  const bytes = new Uint8Array(buf);
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function bytesToBase64Url(bytes) {
  return arrayBufferToBase64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64UrlToBytes(b64u) {
  const padded = String(b64u).replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((String(b64u).length + 3) % 4);
  const bin = atob(padded);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
  return out;
}

const PFDBKP_MAGIC_BYTES = new Uint8Array([0x50, 0x46, 0x44, 0x42, 0x4b, 0x50, 0x30, 0x31]); // 'PFDBKP01'
const PFDBKP_TAG_BYTES = 16;
const PFDBKP_PBKDF2_ITERATIONS = 600_000;

function parsePfdbkpHeader(bytes) {
  if (!bytes || bytes.byteLength < 12 + PFDBKP_TAG_BYTES) return null;
  for (let i = 0; i < PFDBKP_MAGIC_BYTES.length; i += 1) {
    if (bytes[i] !== PFDBKP_MAGIC_BYTES[i]) return null;
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const headerLen = view.getUint32(PFDBKP_MAGIC_BYTES.length, false);
  const headerStart = PFDBKP_MAGIC_BYTES.length + 4;
  const tagStart = headerStart + headerLen;
  const dataStart = tagStart + PFDBKP_TAG_BYTES;
  if (headerLen === 0 || headerLen > 65536 || bytes.byteLength <= dataStart) return null;
  try {
    const header = JSON.parse(new TextDecoder().decode(bytes.subarray(headerStart, tagStart)));
    return { header, tagStart, dataStart };
  } catch {
    return null;
  }
}

async function encryptPortableBackupInBrowser(gzipBytes, passphrase, { appVersion = null, createdAt = null, mode = null } = {}) {
  const cleanPass = String(passphrase || '').trim();
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const baseKey = await crypto.subtle.importKey('raw', new TextEncoder().encode(cleanPass), 'PBKDF2', false, ['deriveKey']);
  const aesKey = await crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations: PFDBKP_PBKDF2_ITERATIONS, hash: 'SHA-256' },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt']
  );
  const header = {
    format: 'pfd-backup-json-v2',
    cipher: 'aes-256-gcm',
    kdf: 'pbkdf2-sha256',
    iterations: PFDBKP_PBKDF2_ITERATIONS,
    salt: bytesToBase64Url(salt),
    iv: bytesToBase64Url(iv),
    appVersion: appVersion || null,
    createdAt: createdAt || new Date().toISOString(),
    compression: 'gzip',
    ...(mode === 'real' || mode === 'sandbox' ? { mode } : {}),
  };
  const headerBytes = new TextEncoder().encode(JSON.stringify(header));
  const aad = new Uint8Array(PFDBKP_MAGIC_BYTES.length + 4 + headerBytes.length);
  aad.set(PFDBKP_MAGIC_BYTES, 0);
  new DataView(aad.buffer).setUint32(PFDBKP_MAGIC_BYTES.length, headerBytes.length, false);
  aad.set(headerBytes, PFDBKP_MAGIC_BYTES.length + 4);
  const encrypted = new Uint8Array(
    await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad, tagLength: 128 }, aesKey, gzipBytes)
  );
  // WebCrypto returns ciphertext || tag; PFDBKP01 stores aad || tag || ciphertext.
  const ctLen = encrypted.byteLength - PFDBKP_TAG_BYTES;
  const out = new Uint8Array(aad.byteLength + encrypted.byteLength);
  out.set(aad, 0);
  out.set(encrypted.subarray(ctLen), aad.byteLength);
  out.set(encrypted.subarray(0, ctLen), aad.byteLength + PFDBKP_TAG_BYTES);
  return out;
}

async function decryptPortableBackupInBrowser(rawBytes, passphrase) {
  const parsed = parsePfdbkpHeader(rawBytes);
  if (!parsed || parsed.header?.format !== 'pfd-backup-json-v2' || parsed.header?.kdf !== 'pbkdf2-sha256') {
    return null;
  }
  const { header, tagStart, dataStart } = parsed;
  const iter = Number(header.iterations);
  if (
    header.cipher !== 'aes-256-gcm' ||
    header.compression !== 'gzip' ||
    !Number.isInteger(iter) ||
    iter < 100_000 ||
    iter > 2_000_000 ||
    typeof header.salt !== 'string' ||
    typeof header.iv !== 'string'
  ) {
    throw new Error('This encrypted backup file is damaged.');
  }
  const cleanPass = String(passphrase || '').trim();
  if (!cleanPass) {
    throw new Error('This backup is encrypted. Enter its passphrase to open it.');
  }
  let salt;
  let iv;
  try {
    salt = base64UrlToBytes(header.salt);
    iv = base64UrlToBytes(header.iv);
  } catch {
    throw new Error('This encrypted backup file is damaged.');
  }
  if (salt.byteLength !== 16 || iv.byteLength !== 12) {
    throw new Error('This encrypted backup file is damaged.');
  }
  const aad = rawBytes.subarray(0, tagStart);
  const tag = rawBytes.subarray(tagStart, dataStart);
  const ct = rawBytes.subarray(dataStart);
  const combined = new Uint8Array(ct.byteLength + tag.byteLength);
  combined.set(ct, 0);
  combined.set(tag, ct.byteLength);
  try {
    const baseKey = await crypto.subtle.importKey('raw', new TextEncoder().encode(cleanPass), 'PBKDF2', false, ['deriveKey']);
    const aesKey = await crypto.subtle.deriveKey(
      { name: 'PBKDF2', salt, iterations: iter, hash: 'SHA-256' },
      baseKey,
      { name: 'AES-GCM', length: 256 },
      false,
      ['decrypt']
    );
    return new Uint8Array(
      await crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData: aad, tagLength: 128 }, aesKey, combined)
    );
  } catch {
    throw new Error('Wrong passphrase, or the backup file is damaged.');
  }
}

async function fetchBinaryWithStepUp(path, body, { actionPhrase = 'to download this backup' } = {}) {
  const attempt = async () => {
    const res = await fetch(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (res.status === 401) {
      location.href = '/login.html';
      const e = new Error('Please sign in again.');
      e.status = 401;
      throw e;
    }
    if (!res.ok) {
      let data = null;
      try {
        data = await res.json();
      } catch {
        data = null;
      }
      const err = new Error(data?.error || `Request failed (${res.status}).`);
      err.status = res.status;
      err.code = data?.code;
      err.data = data;
      throw err;
    }
    const blob = await res.blob();
    const disp = res.headers.get('content-disposition') || '';
    const match = disp.match(/filename="([^"]+)"/);
    return { blob, filename: match ? match[1] : 'finance-backup.pfdbak', headers: res.headers };
  };

  try {
    return await attempt();
  } catch (err) {
    if (err?.status === 403 && err?.code === 'REAUTH_REQUIRED') {
      const ok = await promptStepUp(actionPhrase);
      if (!ok) {
        const cancelErr = new Error('Cancelled.');
        cancelErr.cancelled = true;
        throw cancelErr;
      }
      return attempt();
    }
    throw err;
  }
}

const MOVE_PARTS = {
  plaid: 'Plaid keys',
  simplefin: 'SimpleFIN connection',
  rentcast: 'home value key',
  password: 'sign-in password',
};
const listWords = (items) => (items.length < 2 ? items.join('') : `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`);

/** Says which keys a backup from a move brings, and which stay as they are here. */
function moveSetupLines(setup, done = false) {
  if (!setup) return [];
  const names = (parts) => listWords(parts.map((p) => MOVE_PARTS[p]).filter(Boolean));
  const lines = [];
  if (setup.take.length) lines.push(`${done ? 'Also moved' : 'Also brings'} your ${names(setup.take)}.`);
  if (setup.keep.length) lines.push(`This copy ${done ? 'kept' : 'keeps'} its own ${names(setup.keep)}.`);
  if (done && setup.take.length) lines.push('Delete the file, and stop the old copy once everything looks right.');
  return lines;
}

function renderBackupsSection(data) {
  const host = $('backups-panel');
  if (!host) return;
  const wrap = h('div', { class: 'bkp-panel' });

  wrap.append(
    h('h2', { text: 'Backups & restore' }),
    h('p', {
      class: 'muted lead',
      text: 'Download an encrypted backup of your accounts, transactions and bank connections, or restore from a backup file or local copy. Bank keys and your sign-in password are left out, unless you are moving to another copy.',
    })
  );

  if (backupsUi.notice) {
    wrap.append(
      h('p', {
        id: 'bkp-notice',
        class: 'note',
        role: 'status',
        tabindex: '-1',
        text: backupsUi.notice,
      })
    );
  }
  if (backupsUi.error) {
    wrap.append(
      h('p', {
        id: 'bkp-error',
        class: 'note warn',
        role: 'alert',
        tabindex: '-1',
        text: backupsUi.error,
      })
    );
  }

  // 1. Download encrypted backup
  const dlBlock = h('div', { class: 'bkp-block' }, h('h3', { text: 'Download encrypted backup' }));
  const dlForm = h('form', { id: 'bkp-download-form', class: 'wizard-form', novalidate: '' });
  dlForm.append(
    h(
      'label',
      { class: 'field' },
      h('span', { text: 'Backup passphrase (12 or more characters)' }),
      h('input', {
        id: 'bkp-dl-pass',
        type: 'password',
        autocomplete: 'new-password',
        minlength: '12',
        required: '',
        disabled: backupsUi.busy ? '' : null,
      })
    ),
    h(
      'label',
      { class: 'field' },
      h('span', { text: 'Confirm passphrase' }),
      h('input', {
        id: 'bkp-dl-confirm',
        type: 'password',
        autocomplete: 'new-password',
        minlength: '12',
        required: '',
        disabled: backupsUi.busy ? '' : null,
      })
    )
  );
  if (data.portableOnly) {
    dlForm.append(
      h('p', {
        class: 'muted',
        style: 'margin:0',
        text: 'Downloads a cross-platform portable encrypted backup (.pfdbak) that can be restored on Cloudflare Workers or any local install.',
      })
    );
  } else if (data.supportsPortable) {
    dlForm.append(
      h(
        'label',
        { class: 'wizard-checkbox' },
        h('input', {
          id: 'bkp-dl-portable',
          type: 'checkbox',
          checked: Boolean(backupsUi.portable),
          disabled: backupsUi.busy ? '' : null,
          onchange: (e) => {
            backupsUi.portable = Boolean(e.target.checked);
          },
        }),
        h('span', { text: 'Portable format (for Cloudflare Workers & moving between devices)' })
      )
    );
  }
  if (data.canMove) {
    dlForm.append(
      h(
        'label',
        { class: 'wizard-checkbox' },
        h('input', {
          id: 'bkp-dl-move',
          type: 'checkbox',
          'aria-describedby': 'bkp-dl-move-note',
          checked: Boolean(backupsUi.moving),
          disabled: backupsUi.busy ? '' : null,
          onchange: (e) => {
            backupsUi.moving = Boolean(e.target.checked);
            $('bkp-dl-move-note').hidden = !backupsUi.moving;
          },
        }),
        h('span', {
          text: data.portableOnly
            ? 'I’m moving to another copy: include my bank keys'
            : 'I’m moving to another copy: include my bank keys and password',
        })
      ),
      h('p', {
        id: 'bkp-dl-move-note',
        class: 'note',
        hidden: backupsUi.moving ? null : '',
        text: 'Restore this file in the other copy and your banks keep working there, with no keys to enter again. Anyone with the file and its passphrase could read your bank data, so delete the file once you have moved. Then stop this copy, so two copies don’t both ask your banks for updates.',
      })
    );
  }
  dlForm.append(
    h(
      'div',
      { class: 'wizard-actions' },
      h('button', {
        id: 'bkp-dl-btn',
        type: 'submit',
        class: 'primary',
        disabled: backupsUi.busy || !data.canBackup ? '' : null,
        text: backupsUi.busy ? 'Working…' : 'Download encrypted backup',
      })
    )
  );
  dlForm.addEventListener('submit', (e) => {
    e.preventDefault();
    submitEncryptedDownload(data);
  });
  dlBlock.append(dlForm);

  // Unencrypted download behind explicit disclosure + warning checkbox (local Node only)
  if (!data.portableOnly) {
    const unencDetails = h('details', { id: 'bkp-unenc-details', class: 'bkp-details', open: backupsUi.unencOpen ? '' : null });
    unencDetails.addEventListener('toggle', () => {
      backupsUi.unencOpen = unencDetails.open;
    });
    const unencBtn = h('button', {
      id: 'bkp-unenc-btn',
      type: 'button',
      class: 'ghost',
      disabled: backupsUi.busy || !backupsUi.unencAck || !data.canBackup ? '' : null,
      text: 'Download unencrypted backup',
      onclick: () => submitUnencryptedDownload(data),
    });
    const unencCheck = h('input', {
      id: 'bkp-unenc-ack',
      type: 'checkbox',
      checked: backupsUi.unencAck,
      disabled: backupsUi.busy ? '' : null,
      onchange: (e) => {
        backupsUi.unencAck = Boolean(e.target.checked);
        unencBtn.disabled = backupsUi.busy || !backupsUi.unencAck || !data.canBackup;
      },
    });
    unencDetails.append(
      h('summary', { text: 'Need an unencrypted SQLite file instead?' }),
      h('p', {
        class: 'note warn',
        text: 'Warning: an unencrypted backup holds your bank access tokens in plain text. Anyone who reads the file can access your linked banks. Only store it somewhere private, never in a synced cloud folder.',
      }),
      h(
        'label',
        { class: 'wizard-checkbox' },
        unencCheck,
        h('span', { text: 'I understand this file holds bank access tokens without encryption.' })
      ),
      h('div', { class: 'wizard-actions' }, unencBtn)
    );
    dlBlock.append(unencDetails);
  }
  wrap.append(dlBlock);

  // 2. Restore from a backup file
  const MAX_CLIENT_BACKUP_BYTES = 35 * 1024 * 1024;
  const countWord = (n, singular, plural) => `${n} ${n === 1 ? singular : plural}`;
  const modeLabel = (m) => (m === 'sandbox' ? 'Practice mode (Sandbox)' : m === 'real' ? 'Real accounts' : null);

  const restoreBlock = h('div', { class: 'bkp-block' }, h('h3', { text: 'Restore from a backup file' }));
  const restoreForm = h('form', { id: 'bkp-restore-form', class: 'wizard-form', novalidate: '' });
  const fileInput = h('input', {
    id: 'bkp-file',
    type: 'file',
    accept: data.portableOnly ? '.pfdbak,application/octet-stream' : '.pfdbak,.db,application/octet-stream',
    disabled: backupsUi.busy ? '' : null,
    onchange: async (e) => {
      const f = e.target.files?.[0];
      if (!f) {
        backupsUi.selectedFile = null;
        return;
      }
      if (f.size > MAX_CLIENT_BACKUP_BYTES) {
        backupsUi.selectedFile = null;
        backupsUi.preview = null;
        backupsUi.pendingSource = null;
        backupsUi.error = 'This backup file is too large to upload here (maximum 35 MB).';
        backupsUi.focusTargetId = 'bkp-error';
        renderBackupsSection(data);
        return;
      }
      const buf = await f.arrayBuffer();
      const rawBytes = new Uint8Array(buf);
      backupsUi.selectedFile = { name: f.name, bytes: rawBytes, dataBase64: arrayBufferToBase64(rawBytes) };
      backupsUi.preview = null;
      backupsUi.pendingSource = null;
      backupsUi.modeMismatchAck = false;
    },
  });
  restoreForm.append(
    h(
      'label',
      { class: 'field' },
      h('span', { text: data.portableOnly ? 'Portable encrypted backup (.pfdbak)' : 'Backup file (.pfdbak or .db)' }),
      fileInput
    ),
    h(
      'label',
      { class: 'field' },
      h('span', { text: 'Passphrase (required for encrypted backups)' }),
      h('input', {
        id: 'bkp-restore-pass',
        type: 'password',
        autocomplete: 'off',
        disabled: backupsUi.busy ? '' : null,
      })
    ),
    h(
      'div',
      { class: 'wizard-actions' },
      h('button', {
        id: 'bkp-inspect-btn',
        type: 'submit',
        class: 'ghost',
        disabled: backupsUi.busy ? '' : null,
        text: 'Preview backup',
      })
    )
  );
  restoreForm.addEventListener('submit', (e) => {
    e.preventDefault();
    submitBackupInspect(data);
  });
  restoreBlock.append(restoreForm);

  // Preview & confirm card (shared by uploaded file and local backup list)
  if (backupsUi.preview && backupsUi.pendingSource) {
    const p = backupsUi.preview;
    const when = p.createdAt ? new Date(p.createdAt).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) : 'Unknown date';
    const range = p.firstDate && p.lastDate ? ` (${p.firstDate} to ${p.lastDate})` : '';
    const backupModeText = modeLabel(p.backupMode);
    const confirmDisabled = Boolean(backupsUi.busy || (p.modeMismatch && !backupsUi.modeMismatchAck));
    const confirmBtn = h('button', {
      id: 'bkp-confirm-restore-btn',
      type: 'button',
      class: 'primary',
      disabled: confirmDisabled ? '' : null,
      text: backupsUi.busy ? 'Restoring…' : 'Restore this backup',
      onclick: () => confirmBackupRestore(),
    });
    const mismatchBlock = p.modeMismatch
      ? h(
          'div',
          { id: 'bkp-mode-mismatch', class: 'note warn bkp-note', role: 'alert' },
          h('p', {
            text: `Different mode: this backup is from ${modeLabel(p.backupMode)}, while you are currently viewing ${modeLabel(p.currentMode)}.`,
          }),
          h(
            'label',
            { class: 'check-line' },
            h('input', {
              id: 'bkp-mismatch-ack',
              type: 'checkbox',
              checked: backupsUi.modeMismatchAck ? '' : null,
              disabled: backupsUi.busy ? '' : null,
              onchange: (e) => {
                backupsUi.modeMismatchAck = Boolean(e.target.checked);
                confirmBtn.disabled = Boolean(backupsUi.busy || !backupsUi.modeMismatchAck);
              },
            }),
            h('span', { text: 'I understand and want to replace this mode’s data with that backup.' })
          )
        )
      : null;

    const previewCard = h('div', { id: 'bkp-preview', class: 'bkp-preview', tabindex: '-1' },
      h('strong', { text: backupsUi.pendingSource.localFilename ? `Ready to restore local copy: ${backupsUi.pendingSource.localFilename}` : `Ready to restore: ${backupsUi.pendingSource.filename || 'backup file'}` }),
      h('p', { text: `Backup date: ${when}${p.encrypted ? ' · Encrypted' : ' · Unencrypted'}${backupModeText ? ` · ${backupModeText}` : ''}` }),
      h('p', {
        text: `Contains: ${countWord(p.accountsCount, 'account', 'accounts')}, ${countWord(p.transactionsCount, 'transaction', 'transactions')}${range}, ${countWord(p.connectionsCount, 'bank connection', 'bank connections')}, ${countWord(p.manualEntriesCount, 'manual entry', 'manual entries')}.`,
      }),
      p.preservedConnectionsCount > 0
        ? h('p', { text: `Banks linked since this backup (${p.preservedConnectionsCount}: ${p.preservedConnectionNames.join(', ')}) will be kept and re-synced automatically.` })
        : null,
      ...moveSetupLines(p.setup).map((text) => h('p', { class: 'bkp-setup', text })),
      mismatchBlock,
      h('p', {
        class: 'muted',
        text: data.portableOnly
          ? 'You stay signed in, and the password here stays the same.'
          : 'An automatic backup of your current database will be saved first. Your current sign-in session stays signed in.',
      }),
      h(
        'div',
        { class: 'wizard-actions' },
        confirmBtn,
        h('button', {
          id: 'bkp-cancel-restore-btn',
          type: 'button',
          class: 'ghost',
          disabled: backupsUi.busy ? '' : null,
          text: 'Cancel',
          onclick: () => {
            backupsUi.preview = null;
            backupsUi.pendingSource = null;
            backupsUi.modeMismatchAck = false;
            backupsUi.focusTargetId = 'bkp-file';
            renderBackupsSection(data);
          },
        })
      )
    );
    restoreBlock.append(previewCard);
  }
  wrap.append(restoreBlock);

  // 3. Automatic & manual local copies in data/backups/ (or Cloudflare durability note)
  if (data.portableOnly) {
    wrap.append(
      h('div', { class: 'bkp-block' },
        h('h3', { text: 'Server-side durability' }),
        h('p', { class: 'muted', text: 'Cloudflare Durable Objects manage server-side SQLite durability automatically. Download an encrypted portable backup above whenever you want an offline copy or want to move to another device.' })
      )
    );
  } else {
    const localBlock = h('div', { class: 'bkp-block' },
      h('h3', { text: 'Saved local copies (data/backups/)' }),
      h('p', { class: 'muted', text: 'Automatic copies taken before updates or restores, and manual copies saved on this computer.' })
    );
    const listEl = h('ul', { id: 'bkp-local-list', class: 'connections' });
    if (!data.backups || !data.backups.length) {
      listEl.append(h('li', { class: 'muted', text: 'No local backup copies yet.' }));
    } else {
      for (const item of data.backups) {
        const when = item.createdAt ? new Date(item.createdAt).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) : '';
        listEl.append(
          h(
            'li',
            {},
            h(
              'div',
              {},
              h('strong', { text: item.filename }),
              h('div', { class: 'muted', style: 'font-size:13px', text: `${item.kind === 'manual' ? 'Manual' : 'Automatic'} · ${formatBytes(item.sizeBytes)}${when ? ` · ${when}` : ''}` })
            ),
            h(
              'div',
              { class: 'conn-right' },
              h('button', {
                type: 'button',
                class: 'small',
                'data-local-backup': item.filename,
                disabled: backupsUi.busy ? '' : null,
                text: 'Preview & restore',
                onclick: () => inspectLocalBackup(item.filename, data),
              })
            )
          )
        );
      }
    }
    localBlock.append(listEl);
    wrap.append(localBlock);
  }

  host.replaceChildren(wrap);

  if (backupsUi.focusTargetId) {
    const target = $(backupsUi.focusTargetId);
    backupsUi.focusTargetId = null;
    if (target) target.focus();
  }
}

function triggerBlobDownload(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function submitEncryptedDownload(data) {
  if (backupsUi.busy) return;
  const passEl = $('bkp-dl-pass');
  const confirmEl = $('bkp-dl-confirm');
  const portableEl = $('bkp-dl-portable');
  const passphrase = passEl ? passEl.value : '';
  const confirmPass = confirmEl ? confirmEl.value : '';
  const moving = Boolean(data.canMove && backupsUi.moving);
  const wantPortable = Boolean(moving || data.portableOnly || portableEl?.checked || backupsUi.portable);
  backupsUi.error = null;
  backupsUi.notice = null;

  if (passphrase.trim().length < 12) {
    backupsUi.error = 'Choose a passphrase of at least 12 characters.';
    backupsUi.focusTargetId = 'bkp-error';
    renderBackupsSection(data);
    return;
  }
  if (passphrase.trim() !== confirmPass.trim()) {
    backupsUi.error = 'Passphrases do not match.';
    backupsUi.focusTargetId = 'bkp-error';
    renderBackupsSection(data);
    return;
  }
  if (passEl) passEl.value = '';
  if (confirmEl) confirmEl.value = '';

  backupsUi.busy = true;
  renderBackupsSection(data);
  try {
    const useClientCrypto = Boolean(data.portableOnly && globalThis.crypto?.subtle);
    let dlBlob;
    let filename;
    if (useClientCrypto) {
      const res = await fetchBinaryWithStepUp('/api/backups/download', { clientEncrypt: true, ...(moving ? { includeSetup: true } : {}) });
      filename = res.filename;
      if (res.headers?.get('x-backup-client-encrypt') === 'true') {
        const rawGzip = new Uint8Array(await res.blob.arrayBuffer());
        const encryptedBytes = await encryptPortableBackupInBrowser(rawGzip, passphrase, {
          appVersion: res.headers.get('x-backup-app-version') || null,
          createdAt: res.headers.get('x-backup-created-at') || null,
          mode: res.headers.get('x-backup-mode') || null,
        });
        dlBlob = new Blob([encryptedBytes], { type: 'application/octet-stream' });
      } else {
        dlBlob = res.blob;
      }
    } else {
      const payload = { passphrase, ...(wantPortable && !data.portableOnly ? { format: 'portable' } : {}), ...(moving ? { includeSetup: true } : {}) };
      const res = await fetchBinaryWithStepUp('/api/backups/download', payload);
      dlBlob = res.blob;
      filename = res.filename;
    }
    triggerBlobDownload(dlBlob, filename);
    backupsUi.busy = false;
    backupsUi.moving = false;
    backupsUi.notice = moving
      ? `Ready to move (${filename}). In the other copy, open Banks & sync, go to “Restore from a backup file” and choose this file.`
      : `Encrypted backup downloaded (${filename}). Keep your passphrase in your password manager.`;
    backupsUi.focusTargetId = 'bkp-notice';
    renderBackupsSection(data);
    showMessage('Encrypted backup downloaded.');
  } catch (err) {
    backupsUi.busy = false;
    backupsUi.error = err?.cancelled ? 'Backup download cancelled.' : err?.message || 'Could not download backup.';
    backupsUi.focusTargetId = 'bkp-error';
    renderBackupsSection(data);
  }
}

async function submitUnencryptedDownload(data) {
  if (backupsUi.busy || !backupsUi.unencAck) return;
  backupsUi.error = null;
  backupsUi.notice = null;
  backupsUi.busy = true;
  renderBackupsSection(data);
  try {
    const { blob, filename } = await fetchBinaryWithStepUp('/api/backups/download', {
      unencrypted: true,
      acknowledgedWarning: true,
    });
    triggerBlobDownload(blob, filename);
    backupsUi.busy = false;
    backupsUi.unencAck = false;
    backupsUi.unencOpen = false;
    backupsUi.notice = `Unencrypted backup downloaded (${filename}). Store it somewhere private.`;
    backupsUi.focusTargetId = 'bkp-notice';
    renderBackupsSection(data);
    showMessage('Unencrypted backup downloaded.');
  } catch (err) {
    backupsUi.busy = false;
    backupsUi.error = err?.cancelled ? 'Backup download cancelled.' : err?.message || 'Could not download backup.';
    backupsUi.focusTargetId = 'bkp-error';
    renderBackupsSection(data);
  }
}

async function submitBackupInspect(data) {
  if (backupsUi.busy) return;
  const passEl = $('bkp-restore-pass');
  const passphrase = passEl ? passEl.value : '';
  backupsUi.error = null;
  backupsUi.notice = null;

  if (!backupsUi.selectedFile) {
    backupsUi.error = 'Choose a backup file first.';
    backupsUi.focusTargetId = 'bkp-error';
    renderBackupsSection(data);
    return;
  }
  if (passEl) passEl.value = '';

  const selected = backupsUi.selectedFile;
  backupsUi.busy = true;
  renderBackupsSection(data);
  try {
    let source = {
      filename: selected.name,
      dataBase64: selected.dataBase64,
      passphrase,
    };
    if (data.portableOnly && globalThis.crypto?.subtle && selected.bytes) {
      const decryptedGzip = await decryptPortableBackupInBrowser(selected.bytes, passphrase);
      if (decryptedGzip) {
        source = {
          filename: selected.name,
          portableGzipBase64: arrayBufferToBase64(decryptedGzip),
          encrypted: true,
        };
      }
    }
    const res = await api('/api/backups/inspect', source);
    backupsUi.busy = false;
    backupsUi.preview = res.preview;
    backupsUi.pendingSource = source;
    backupsUi.modeMismatchAck = false;
    backupsUi.focusTargetId = 'bkp-preview';
    renderBackupsSection(data);
  } catch (err) {
    backupsUi.busy = false;
    backupsUi.preview = null;
    backupsUi.pendingSource = null;
    backupsUi.selectedFile = null;
    backupsUi.modeMismatchAck = false;
    backupsUi.error = err?.message || 'Could not open that backup file.';
    backupsUi.focusTargetId = 'bkp-error';
    renderBackupsSection(data);
  }
}

async function inspectLocalBackup(filename, data) {
  if (backupsUi.busy) return;
  backupsUi.error = null;
  backupsUi.notice = null;
  backupsUi.busy = true;
  renderBackupsSection(data);
  try {
    const source = { localFilename: filename };
    const res = await api('/api/backups/inspect', source);
    backupsUi.busy = false;
    backupsUi.preview = res.preview;
    backupsUi.pendingSource = source;
    backupsUi.modeMismatchAck = false;
    backupsUi.focusTargetId = 'bkp-preview';
    renderBackupsSection(data);
  } catch (err) {
    backupsUi.busy = false;
    backupsUi.preview = null;
    backupsUi.pendingSource = null;
    backupsUi.modeMismatchAck = false;
    backupsUi.error = err?.message || 'Could not open that local backup.';
    backupsUi.focusTargetId = 'bkp-error';
    renderBackupsSection(data);
  }
}

async function confirmBackupRestore() {
  if (backupsUi.busy || !backupsUi.pendingSource) return;
  const source = backupsUi.pendingSource;
  const confirmModeMismatch = Boolean(backupsUi.preview?.modeMismatch && backupsUi.modeMismatchAck);
  backupsUi.error = null;
  backupsUi.notice = null;
  backupsUi.busy = true;
  if (backupsListState) renderBackupsSection(backupsListState);
  try {
    const res = await apiWithStepUp(
      '/api/backups/restore',
      {
        ...source,
        confirm: true,
        ...(confirmModeMismatch ? { confirmModeMismatch: true } : {}),
      },
      { actionPhrase: 'to restore this backup' }
    );
    backupsUi.busy = false;
    backupsUi.preview = null;
    backupsUi.pendingSource = null;
    backupsUi.selectedFile = null;
    backupsUi.modeMismatchAck = false;
    const ac = res.restored?.accountsCount ?? 0;
    const tc = res.restored?.transactionsCount ?? 0;
    const kc = res.restored?.preservedConnectionsCount ?? 0;
    const keptText = kc
      ? ` Kept ${kc} bank ${kc === 1 ? 'connection' : 'connections'} added since that backup.`
      : '';
    const safetyText = res.safetyBackupFilename ? ` Previous database saved as ${res.safetyBackupFilename}.` : '';
    backupsUi.notice = `Backup restored (${ac} ${ac === 1 ? 'account' : 'accounts'}, ${tc} ${tc === 1 ? 'transaction' : 'transactions'}).${keptText}${safetyText}${moveSetupLines(res.setup, true).map((line) => ` ${line}`).join('')}`;
    backupsUi.focusTargetId = 'bkp-notice';
    cache.clear();
    await loadStatus();
    await loadMeta();
    await renderSettings();
    showMessage('Backup restored.');
  } catch (err) {
    backupsUi.busy = false;
    backupsUi.error = err?.cancelled ? 'Restore cancelled.' : err?.message || 'Could not restore the backup.';
    backupsUi.focusTargetId = 'bkp-error';
    if (backupsListState) renderBackupsSection(backupsListState);
  }
}

// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Diagnostics & safe support bundle (Issue #6, PR-11)

let currentDiagnosticsBundle = '';

function fillDiagList(el, rows) {
  el.replaceChildren(...rows.map(([label, value]) => h('div', { class: 'diag-row' },
    h('dt', { text: label }),
    h('dd', { text: String(value) }))));
}

function setDiagnosticsButtonsEnabled(enabled) {
  $('dg-copy').disabled = !enabled;
  $('dg-download').disabled = !enabled;
}

const DIAGNOSTICS_LOAD_ERROR = 'Could not load diagnostics right now. Try refreshing in a moment.';

function isValidDiagnosticsPayload(d) {
  return Boolean(
    d &&
      typeof d === 'object' &&
      typeof d.version === 'string' &&
      d.runtime &&
      typeof d.runtime === 'object' &&
      d.database &&
      typeof d.database === 'object' &&
      d.sources &&
      typeof d.sources === 'object' &&
      d.keys &&
      typeof d.keys === 'object' &&
      d.connections &&
      typeof d.connections === 'object' &&
      d.sync &&
      typeof d.sync === 'object' &&
      typeof d.bundleText === 'string'
  );
}

function showDiagnosticsError(message) {
  currentDiagnosticsBundle = '';
  setDiagnosticsButtonsEnabled(false);
  $('dg-content').hidden = true;
  $('dg-bundle').textContent = '';
  const errEl = $('dg-error');
  errEl.textContent = message;
  errEl.hidden = false;
}

async function renderDiagnostics() {
  cache.delete('/api/diagnostics');
  let d;
  try {
    d = await api('/api/diagnostics');
  } catch (err) {
    const rawMsg = typeof err?.message === 'string' ? err.message : '';
    const isNetworkError =
      err instanceof TypeError || /failed to fetch|networkerror|load failed/i.test(rawMsg);
    showDiagnosticsError(!isNetworkError && rawMsg ? rawMsg : DIAGNOSTICS_LOAD_ERROR);
    return;
  }
  if (!isValidDiagnosticsPayload(d)) {
    showDiagnosticsError(DIAGNOSTICS_LOAD_ERROR);
    return;
  }
  currentDiagnosticsBundle = d.bundleText || '';
  $('dg-error').hidden = true;
  $('dg-error').textContent = '';
  $('dg-content').hidden = false;
  setDiagnosticsButtonsEnabled(Boolean(currentDiagnosticsBundle));

  const yesNo = (v) => (v ? 'Yes' : 'No');
  const srcText = (v) => (v === 'environment' ? 'Environment' : 'App settings');
  const runDetail = d.runtime.cloudHost
    ? `${d.runtime.cloudHost}${d.runtime.inDocker ? ' (Docker)' : ''}`
    : d.runtime.inDocker
      ? 'Docker'
      : 'Node';
  const modeLabels = { real: 'Real accounts', sandbox: 'Practice (Sandbox)' };
  const envLabels = { production: 'Production', sandbox: 'Sandbox' };
  const linkModeLabels = { auto: 'Automatic', hosted: 'Hosted Link', embedded: 'Embedded' };
  const planLabels = { trial: 'Trial', paid: 'Paid' };
  const resultLabels = { ok: 'Succeeded', error: 'Failed', running: 'Running', never: 'Never', unreadable: 'Could not read database' };
  const dbReadable = d.database.readable !== false;

  fillDiagList($('dg-summary'), [
    ['Version', d.version],
    ['How it is run', runDetail],
    ['System', d.runtime.platform],
    ['Node version', d.runtime.nodeVersion],
    ['Database location', d.database.locationLabel],
    ['Database status', dbReadable ? 'Readable' : 'Could not read database'],
    ['Custom database path set', yesNo(d.database.customPath)],
    ['Mode', modeLabels[d.mode] ?? 'Real accounts'],
    ['Plaid environment', envLabels[d.environment] ?? 'Production'],
    ['Plaid turned on', yesNo(d.plaidEnabled)],
    ['How Plaid opens', linkModeLabels[d.linkMode] ?? 'Automatic'],
    ['Plan', d.plan ? (planLabels[d.plan] ?? 'Not set') : 'Not set'],
  ]);

  fillDiagList($('dg-sources'), [
    ['Plaid keys', srcText(d.sources.plaid)],
    ['Password', srcText(d.sources.password)],
    ['Public web address', srcText(d.sources.publicUrl)],
    ['Redirect address', srcText(d.sources.redirectUri)],
    ['Plaid link setting', srcText(d.sources.linkMode)],
  ]);

  fillDiagList($('dg-keys'), [
    ['Plaid client ID saved', yesNo(d.keys.clientIdSaved)],
    ['Sandbox key saved', yesNo(d.keys.sandboxSaved)],
    ['Sandbox key verified', yesNo(d.keys.sandboxVerified)],
    ['Production key saved', yesNo(d.keys.productionSaved)],
    ['Production key verified', yesNo(d.keys.productionVerified)],
    ['Real banks turned on', yesNo(d.keys.realBanksActive)],
    ['Password set', yesNo(d.passwordSet)],
    ['Remote access set up', yesNo(d.remoteAccessConfigured)],
    ['Redirect address set', yesNo(d.redirectUriConfigured)],
    ['AI apps turned on', yesNo(d.mcpEnabled)],
  ]);

  fillDiagList($('dg-connections'), dbReadable
    ? [
        ['Total', d.connections.total],
        ['Working', d.connections.active],
        ['Needs sign-in', d.connections.needsReauth],
        ['Failed', d.connections.error],
      ]
    : [['Status', 'Could not read database']]);

  fillDiagList($('dg-sync'), dbReadable
    ? [
        ['Time (UTC)', d.sync.lastSyncAt ?? 'Never'],
        ['Result', resultLabels[d.sync.lastSyncResult] ?? 'Failed'],
        ['Last error code', d.sync.lastErrorCode ?? 'None'],
      ]
    : [['Status', 'Could not read database']]);

  $('dg-bundle').textContent = currentDiagnosticsBundle;
}

async function copyText(text) {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch { /* fall back to textarea */ }
  }
  const ta = h('textarea', { value: text });
  ta.style.position = 'fixed';
  ta.style.opacity = '0';
  document.body.append(ta);
  ta.select();
  let ok = false;
  try { ok = document.execCommand('copy'); } catch { ok = false; }
  ta.remove();
  return ok;
}

$('dg-copy').onclick = async () => {
  if (!currentDiagnosticsBundle) return;
  const ok = await copyText(currentDiagnosticsBundle);
  showMessage(ok ? 'Support bundle copied.' : 'Could not copy automatically. Select the text below and copy it.', !ok);
};

$('dg-download').onclick = () => {
  if (!currentDiagnosticsBundle) return;
  const blob = new Blob([currentDiagnosticsBundle], { type: 'text/plain;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = h('a', { href: url, download: 'finance-dashboard-diagnostics.txt' });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
};

$('dg-refresh').onclick = (e) => busy(e.currentTarget, renderDiagnostics);

async function syncNow(button) {
  const run = async () => {
    try {
      const { results } = await api('/api/sync', {});
      const failed = results.filter((r) => !r.ok);
      const added = results.reduce((n, r) => n + (r.added || 0), 0);
      showMessage(failed.length
        ? `${plural(failed.length, 'connection')} had a problem; see Banks & sync.`
        : [`Synced. ${plural(added, 'new transaction')}.`, ...results.map((r) => r.note).filter(Boolean)].join(' '), failed.length > 0);
    } catch (err) {
      showMessage(err.message, true);
    } finally {
      cache.clear();
      await loadMeta();
      route();
    }
  };
  return button ? busy(button, run) : run();
}

async function pullFullHistory(button, { connectionId, name } = {}) {
  const run = async () => {
    try {
      const payload = { fullHistory: true };
      if (connectionId != null) payload.connectionId = connectionId;
      const { results } = await api('/api/sync', payload);
      const failed = results.filter((r) => !r.ok);
      const synced = results.reduce((n, r) => n + (r.added || 0) + (r.modified || 0), 0);
      const pendingHistory = results.some((r) => r.ok && r.updateStatus && r.updateStatus !== 'HISTORICAL_UPDATE_COMPLETE');
      const target = name ? ` for ${name}` : '';
      if (failed.length) {
        showMessage(`History sync${target} had a problem on ${plural(failed.length, 'connection')}; check Banks & sync.`, true);
      } else if (pendingHistory) {
        showMessage(`Pulled ${plural(synced, 'transaction')}${target}. Your bank is still preparing older history — try again in a few minutes.`);
      } else {
        showMessage(`Full history synced${target} (${plural(synced, 'transaction')} checked).`);
      }
    } catch (err) {
      showMessage(err.message, true);
    } finally {
      cache.clear();
      await loadMeta();
      route();
    }
  };
  return button ? busy(button, run) : run();
}
$('sync-btn').onclick = (e) => syncNow(e.currentTarget);
$('link-btn').onclick = () => openLink();

async function triggerAddAccount() {
  if (!status) {
    try { await loadStatus(); } catch { /* ignore */ }
  }
  if (status?.plaidEnabled) return openLink();
  go('settings');
}
for (const btn of document.querySelectorAll('[data-add-account]')) {
  btn.onclick = () => triggerAddAccount();
}

// ---------------------------------------------------------------------------
// Linking banks via link sessions and Hosted Link (hosted-link.md H2, H3, H4, H7)

const PENDING_COMPLETE_KEY = 'pfdPendingLinkComplete';
const LINK_RETRY_DELAYS_MS = [2000, 4000, 8000, 15000];
const LINK_POLL_INTERVAL_MS = 3000;

function isLoopbackHost(hostname) {
  const host = String(hostname || '').toLowerCase();
  return host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host === '::1';
}

function isKnownInAppBrowser(ua) {
  return /\b(FBAN|FBAV|FB_IAB|Instagram|Line\/|MicroMessenger|LinkedInApp|Twitter|BytedanceWebview|Musical_ly|Snapchat|Slack|GSA\/|CriOS.*WebView)\b|;\s*wv\)/i.test(ua);
}

function isMobileOrTablet(ua, nav, win) {
  if (nav?.userAgentData?.mobile === true) return true;
  if (/Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini|Mobile/i.test(ua)) return true;
  if (/Macintosh/i.test(ua) && (nav?.maxTouchPoints || 0) > 1) return true;
  if (typeof win?.matchMedia === 'function' && win.matchMedia('(pointer: coarse)').matches && (win.innerWidth || 1024) <= 1024) {
    return true;
  }
  return false;
}

function isStandaloneDisplay(nav, win) {
  if (nav?.standalone === true) return true;
  if (typeof win?.matchMedia === 'function') {
    if (win.matchMedia('(display-mode: standalone)').matches) return true;
    if (win.matchMedia('(display-mode: fullscreen)').matches) return true;
  }
  return false;
}

/**
 * Decides whether to open Plaid in a new tab ('hosted') or in this page
 * ('embedded') according to hosted-link.md H3.
 */
function chooseLinkWay({
  linkMode = plaidSetupStatus?.advanced?.linkMode || status?.linkMode || 'auto',
  loc = location,
  nav = navigator,
  win = window,
} = {}) {
  if (linkMode === 'hosted') return 'hosted';
  if (linkMode === 'embedded') return 'embedded';
  const ua = String(nav?.userAgent || '');
  if (isMobileOrTablet(ua, nav, win)) return 'hosted';
  if (isStandaloneDisplay(nav, win)) return 'hosted';
  if (isKnownInAppBrowser(ua)) return 'hosted';
  if (loc?.protocol === 'http:' && !isLoopbackHost(loc.hostname)) return 'hosted';
  return 'embedded';
}

function safeHostedUrl(url) {
  if (typeof url !== 'string') return null;
  return /^https?:\/\//i.test(url) ? url : null;
}

function readPendingComplete() {
  try {
    const raw = sessionStorage.getItem(PENDING_COMPLETE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed.sessionId !== 'string' || !parsed.sessionId) return null;
    return parsed;
  } catch {
    return null;
  }
}

function writePendingComplete(entry) {
  try {
    sessionStorage.setItem(PENDING_COMPLETE_KEY, JSON.stringify(entry));
  } catch {
    // Private browsing or disabled storage: in-memory retry loop still runs.
  }
}

function clearPendingComplete() {
  try {
    sessionStorage.removeItem(PENDING_COMPLETE_KEY);
  } catch {
    // Ignore storage errors.
  }
}

function formatLinkSuccessMessage(res) {
  const s = res?.sync;
  if (s) {
    const apr = s.liabilities?.status === 'ok' ? ' Interest rates are on.' : '';
    return s.ok
      ? `Linked: ${plural(s.accounts, 'account')}, ${plural(s.added, 'new transaction')}.${apr} Older history can take a few minutes; it syncs again on its own.`
      : `Linked, but the sync failed: ${s.error || 'Try Sync now.'}`;
  }
  return res?.status === 'repaired' ? 'Bank reconnected.' : 'Bank linked.';
}

function formatSessionFailureMessage(res) {
  if (res?.help?.title && res?.help?.action) return `${res.help.title} ${res.help.action}`;
  if (res?.help?.title) return res.help.title;
  if (res?.status === 'expired') return 'This link session expired before finishing.';
  return res?.error || 'Could not finish linking your bank.';
}

function formatLastExitMessage(lastExit) {
  if (!lastExit) return 'You left Plaid before finishing. Use Open Plaid again to try again.';
  if (lastExit.help?.title && lastExit.help?.action) return `${lastExit.help.title} ${lastExit.help.action}`;
  if (lastExit.help?.title) return lastExit.help.title;
  return 'You left Plaid before finishing. Use Open Plaid again to try again.';
}

// Active link dialog state & clean-up helpers.
let activeLinkCleanup = null;
let linkDialogOpener = null;

function stopActiveLinkUi() {
  if (activeLinkCleanup) {
    const fn = activeLinkCleanup;
    activeLinkCleanup = null;
    fn();
  }
}

function closeLinkDialog({ restoreFocus = true, keepOpener = false } = {}) {
  stopActiveLinkUi();
  const dlg = $('link-dlg');
  if (!dlg) return;
  const opener = linkDialogOpener;
  if (!keepOpener) linkDialogOpener = null;
  if (dlg.open) dlg.close();
  if (
    restoreFocus &&
    opener &&
    opener.isConnected &&
    typeof opener.focus === 'function' &&
    (!document.activeElement || document.activeElement === document.body || dlg.contains(document.activeElement))
  ) {
    opener.focus();
  }
}

function renderLinkDialog({ title, bodyNodes = [], actionNodes = [], onCancel = null, focusId = null }) {
  const dlg = $('link-dlg');
  if (!dlg) return;
  if (!dlg.open && (!linkDialogOpener || !linkDialogOpener.isConnected)) {
    linkDialogOpener = document.activeElement;
  }
  $('link-dlg-title').textContent = title;
  $('link-dlg-body').replaceChildren(...bodyNodes.filter(Boolean));
  $('link-dlg-actions').replaceChildren(...actionNodes.filter(Boolean));

  const onDialogCancel = (e) => {
    e.preventDefault();
    if (onCancel) onCancel();
    else closeLinkDialog();
  };
  dlg.oncancel = onDialogCancel;

  if (!dlg.open) dlg.showModal();

  const focusTarget = (focusId && document.getElementById(focusId)) || dlg.querySelector('a, button:not(:disabled)');
  focusTarget?.focus();
}

function sendSessionCancel(sessionId) {
  if (!sessionId) return;
  fetch(`/api/link/sessions/${encodeURIComponent(sessionId)}/cancel`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  }).catch(() => {});
}

async function finishLinkAndRefresh(sessionStatus) {
  cache.clear();
  try {
    await loadStatus();
    await loadMeta();
    await route();
  } catch {
    // Best-effort refresh; still show outcome message.
  }
  if (sessionStatus?.status === 'linked' || sessionStatus?.status === 'repaired') {
    showMessage(formatLinkSuccessMessage(sessionStatus), sessionStatus.sync?.ok === false);
  } else {
    showMessage(formatSessionFailureMessage(sessionStatus), true);
  }
}

/**
 * Shows the Waiting state for a Hosted Link session, polling every 3s while
 * visible and immediately when the tab becomes visible again (H4).
 */
function showHostedWaitingStep(session) {
  stopActiveLinkUi();
  const safeUrl = safeHostedUrl(session.url);
  const statusEl = h('p', { id: 'link-wait-status', text: 'Finish in the Plaid tab. This page updates by itself.' });
  const noteEl = h('div', { id: 'link-wait-note', hidden: true });

  let stopped = false;
  let pollTimer = null;
  let pollInFlight = false;

  const stopPolling = () => {
    stopped = true;
    if (pollTimer != null) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
    document.removeEventListener('visibilitychange', onVisibility);
  };

  const applyStatus = async (data) => {
    if (stopped || !data || typeof data !== 'object') return;
    if (data.status === 'linked' || data.status === 'repaired') {
      closeLinkDialog();
      localStorage.removeItem('plaidLink');
      await finishLinkAndRefresh(data);
      return;
    }
    if (data.status === 'failed' || data.status === 'expired') {
      closeLinkDialog();
      localStorage.removeItem('plaidLink');
      await finishLinkAndRefresh(data);
      return;
    }
    if (data.status === 'exchanging' || data.saving === true) {
      statusEl.textContent = 'Saving your bank…';
      noteEl.hidden = true;
      noteEl.replaceChildren();
      return;
    }
    if (data.status === 'pending' && data.sync?.ok === false) {
      statusEl.textContent = 'Finish in the Plaid tab. This page updates by itself.';
      const syncHelp = data.sync.help || null;
      const syncDetail = syncHelp?.action || data.sync.error || 'Try signing in again in the Plaid tab, or click Open Plaid again.';
      const nodes = [
        h('strong', { text: syncHelp?.title || 'The bank still needs you to sign in again' }),
        h('span', { text: syncDetail }),
      ];
      if (typeof syncHelp?.link === 'string' && syncHelp.link.startsWith('https://')) {
        nodes.push(h('a', { href: syncHelp.link, target: '_blank', rel: 'noopener noreferrer', text: 'Open Plaid Dashboard' }));
      }
      noteEl.hidden = false;
      noteEl.replaceChildren(h('div', { class: 'wizard-help', role: 'alert' }, ...nodes));
      return;
    }
    if (data.status === 'pending' && data.lastExit) {
      statusEl.textContent = 'Finish in the Plaid tab. This page updates by itself.';
      noteEl.hidden = false;
      noteEl.replaceChildren(
        h('div', { class: 'wizard-help info', role: 'status' },
          h('strong', { text: data.lastExit.help?.title || 'Not finished yet' }),
          h('span', { text: formatLastExitMessage(data.lastExit) }))
      );
    }
  };

  const schedulePoll = () => {
    if (stopped) return;
    if (pollTimer != null) clearTimeout(pollTimer);
    pollTimer = setTimeout(() => {
      pollTimer = null;
      if (!stopped && document.visibilityState === 'visible') {
        pollOnce();
      } else {
        schedulePoll();
      }
    }, LINK_POLL_INTERVAL_MS);
  };

  const pollOnce = async () => {
    if (stopped || pollInFlight) return;
    pollInFlight = true;
    try {
      const data = await request(`/api/link/sessions/${encodeURIComponent(session.sessionId)}`);
      await applyStatus(data);
    } catch {
      // Transient error: keep waiting and retry on next poll.
    } finally {
      pollInFlight = false;
      if (!stopped) schedulePoll();
    }
  };

  const onVisibility = () => {
    if (!stopped && document.visibilityState === 'visible') {
      pollOnce();
    }
  };

  const cancelWaiting = () => {
    stopPolling();
    sendSessionCancel(session.sessionId);
    closeLinkDialog();
    showMessage('Stopped waiting. If you finish in the Plaid tab anyway, your bank will still be saved.');
  };

  const checkBtn = h('button', {
    type: 'button',
    id: 'link-check-btn',
    class: 'primary',
    text: 'Check now',
    onclick: () => busy(checkBtn, async () => {
      try {
        const data = await request(`/api/link/sessions/${encodeURIComponent(session.sessionId)}/check`, {});
        await applyStatus(data);
      } catch (err) {
        showMessage(formatHelpMessage(err), true);
      }
    }),
  });
  const cancelBtn = h('button', {
    type: 'button',
    id: 'link-cancel-btn',
    class: 'ghost',
    text: 'Cancel',
    onclick: cancelWaiting,
  });

  const bodyNodes = [
    statusEl,
    noteEl,
    safeUrl
      ? h('div', { class: 'link-dlg-actions-col' },
          h('a', { id: 'link-reopen-tab', class: 'button ghost small', href: safeUrl, target: '_blank', rel: 'noopener', text: 'Open Plaid again' }))
      : null,
  ];

  renderLinkDialog({
    title: session.connectionId != null ? 'Waiting for bank sign-in' : 'Waiting for Plaid',
    bodyNodes,
    actionNodes: [cancelBtn, checkBtn],
    onCancel: cancelWaiting,
    focusId: 'link-check-btn',
  });

  activeLinkCleanup = stopPolling;
  document.addEventListener('visibilitychange', onVisibility);
  schedulePoll();
}

/**
 * Step 3 (hosted): shows a single real `<a target="_blank" rel="noopener">`
 * button (never `window.open` after an await, H4). Clicking it opens Plaid in
 * a new tab and immediately moves the dialog into the Waiting state.
 */
function showHostedOpenStep(session, { title, message, linkLabel = 'Open Plaid', allowTryInPage = false, note = null } = {}) {
  stopActiveLinkUi();
  const safeUrl = safeHostedUrl(session.url);
  if (!safeUrl) {
    showMessage('Could not get a Hosted Link address from Plaid. Try again.', true);
    return;
  }

  const openLinkEl = h('a', {
    id: 'link-open-tab',
    class: 'button primary',
    href: safeUrl,
    target: '_blank',
    rel: 'noopener',
    text: linkLabel,
    onclick: () => {
      // Let the native <a target="_blank" rel="noopener"> open without pop-up
      // blocking, then switch this dialog to the waiting & polling step.
      setTimeout(() => showHostedWaitingStep(session), 0);
    },
  });

  const cancelStep = () => {
    sendSessionCancel(session.sessionId);
    closeLinkDialog();
  };

  const actionNodes = [
    h('button', { type: 'button', id: 'link-cancel-btn', class: 'ghost', text: 'Cancel', onclick: cancelStep }),
  ];
  if (allowTryInPage) {
    actionNodes.push(
      h('button', {
        type: 'button',
        id: 'link-try-again-btn',
        class: 'ghost',
        text: 'Try again in this page',
        onclick: () => {
          closeLinkDialog({ restoreFocus: false, keepOpener: true });
          startEmbeddedLink(session);
        },
      })
    );
  }
  actionNodes.push(openLinkEl);

  const bodyNodes = [
    note ? renderHelpBox(note, { isInfo: true, id: 'link-open-note' }) : null,
    h('p', { id: 'link-open-message', text: message || 'Click below to sign in at your bank in a new tab. Come back here when you finish.' }),
  ];

  renderLinkDialog({
    title: title || (session.connectionId != null ? 'Reconnect in a new tab' : 'Open Plaid in a new tab'),
    bodyNodes,
    actionNodes,
    onCancel: cancelStep,
    focusId: 'link-open-tab',
  });
}

/**
 * Polls a session (or further-result row) that is still being saved on the
 * server after `.../complete` answered with `saving: true` or `exchanging` (H2).
 */
async function followSavingSession(sessionId) {
  showMessage('Saving your bank…');
  for (;;) {
    await new Promise((resolve) => setTimeout(resolve, LINK_POLL_INTERVAL_MS));
    try {
      const data = await request(`/api/link/sessions/${encodeURIComponent(sessionId)}`);
      if (data.status === 'linked' || data.status === 'repaired' || data.status === 'failed' || data.status === 'expired') {
        await finishLinkAndRefresh(data);
        return;
      }
    } catch (err) {
      if (err?.status === 401 || err?.status === 404) return;
      // Network error while server is saving: keep polling while page is open.
    }
  }
}

let activeCompleteDelivery = null;

/**
 * Sturdy in-page completion delivery (hosted-link.md H2):
 * - Keeps { sessionId, kind, publicToken, attemptId } in sessionStorage and
 *   memory until the server answers.
 * - Retries with growing waits (2, 4, 8 seconds, then every 15s) for as long
 *   as the page is open.
 * - On 401, preserves sessionStorage and sends the user to sign in so `boot()`
 *   resumes delivery automatically after sign-in.
 */
async function deliverPendingLinkComplete(entry) {
  if (!entry || !entry.sessionId) return;
  writePendingComplete(entry);

  // Deduplicate concurrent delivery attempts for the same session/attempt.
  const deliveryKey = `${entry.sessionId}:${entry.attemptId || entry.kind || ''}`;
  if (activeCompleteDelivery === deliveryKey) return;
  activeCompleteDelivery = deliveryKey;

  showMessage('Done in Plaid. Saving your bank…');

  let attempt = 0;
  try {
    for (;;) {
      let res;
      try {
        res = await fetch(`/api/link/sessions/${encodeURIComponent(entry.sessionId)}/complete`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(
            entry.kind === 'new'
              ? { publicToken: entry.publicToken, attemptId: entry.attemptId }
              : {}
          ),
        });
      } catch {
        // Network unreachable: keep entry in sessionStorage and retry with growing waits.
        const waitMs = LINK_RETRY_DELAYS_MS[Math.min(attempt, LINK_RETRY_DELAYS_MS.length - 1)];
        attempt += 1;
        await new Promise((resolve) => setTimeout(resolve, waitMs));
        continue;
      }

      if (res.status === 401) {
        // Keep entry in sessionStorage so boot() resumes right after sign-in!
        location.replace('/login.html');
        return;
      }

      if (res.status >= 500) {
        // Temporary server error or reload: keep entry in sessionStorage and retry.
        const waitMs = LINK_RETRY_DELAYS_MS[Math.min(attempt, LINK_RETRY_DELAYS_MS.length - 1)];
        attempt += 1;
        await new Promise((resolve) => setTimeout(resolve, waitMs));
        continue;
      }

      // Server gave a definitive answer: remove from sessionStorage immediately.
      clearPendingComplete();
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        showMessage(formatHelpMessage({ data, message: data.error }), true);
        await loadMeta().catch(() => {});
        route();
        return;
      }

      const followId = data.sessionId || entry.sessionId;
      if (data.status === 'linked' || data.status === 'repaired') {
        await finishLinkAndRefresh(data);
        return;
      }
      if (data.status === 'exchanging' || data.saving === true) {
        await followSavingSession(followId);
        return;
      }
      if (data.status === 'failed' || data.status === 'expired') {
        await finishLinkAndRefresh(data);
        return;
      }
      // Update session still pending (e.g. bank still needs sign-in after sync):
      await loadStatus().catch(() => {});
      await loadMeta().catch(() => {});
      route();
      const syncHelp = data.sync?.help;
      const syncMsg = syncHelp?.title
        ? (syncHelp.action ? `${syncHelp.title} ${syncHelp.action}` : syncHelp.title)
        : (data.sync?.error || 'The bank still needs you to sign in again.');
      showMessage(syncMsg, true);
      return;
    }
  } finally {
    if (activeCompleteDelivery === deliveryKey) activeCompleteDelivery = null;
  }
}

/**
 * Agreement dialog for a new real bank (hosted-link.md H4):
 * - Fetches recent failed sessions from the last 24h and shows them.
 * - Offers Reconnect first if any connection needs sign-in.
 * - Shows lifetime connection count warning.
 * - Offers the H3-chosen main button AND the smaller alternative; both send
 *   `acknowledgedSlot: true`. Nothing is created at Plaid until agreed.
 */
async function showRealBankAgreementDialog() {
  let recent = [];
  if (status?.capabilities?.linkSessions) {
    try {
      const r = await request('/api/link/sessions');
      if (Array.isArray(r?.recent)) recent = r.recent;
    } catch {
      recent = [];
    }
  }

  const preferredWay = chooseLinkWay();
  const altWay = preferredWay === 'hosted' ? 'embedded' : 'hosted';
  const needsReauth = (status.connections || []).filter((c) => c.provider === 'plaid' && c.status === 'needs_reauth');
  const linked = (status.connections || []).filter((c) => c.provider === 'plaid').map((c) => c.display_name || c.institution_name).filter(Boolean);

  return new Promise((resolve) => {
    let settled = false;
    const finish = (choice) => {
      if (settled) return;
      settled = true;
      closeLinkDialog({ restoreFocus: !choice, keepOpener: Boolean(choice) });
      resolve(choice);
    };

    const bodyNodes = [];

    if (recent.length > 0) {
      bodyNodes.push(
        h('div', { class: 'wizard-help link-dlg-recent', id: 'link-recent-failures', role: 'alert' },
          h('strong', { text: recent.length === 1 ? 'A recent bank link did not finish' : 'Recent bank links did not finish' }),
          h('ul', {}, recent.map((item) => {
            const title = item.help?.title || item.code || 'Link failed';
            const action = item.help?.action ? ` — ${item.help.action}` : '';
            return h('li', { text: `${title}${action}` });
          })))
      );
    }

    if (needsReauth.length > 0) {
      bodyNodes.push(
        h('div', { class: 'link-dlg-offer', id: 'link-reconnect-offer' },
          h('strong', { text: 'Need to sign in to an existing bank again?' }),
          h('p', { text: 'Adding the same bank again would use a new lifetime connection. Reconnect instead — it does not use a new connection.' }),
          h('div', { class: 'link-dlg-actions-col' }, needsReauth.map((conn) =>
            h('button', {
              type: 'button',
              class: 'primary small',
              'data-reconnect-id': String(conn.id),
              text: `Reconnect ${conn.display_name || conn.institution_name || 'bank'}`,
              onclick: () => finish({ action: 'reconnect', connectionId: conn.id }),
            })
          )))
      );
    }

    const used = status.productionConnectionsUsed || 0;
    const limit = status.connectionLimit || 0;
    const atLimit = limit > 0 && used >= limit;
    const nextSlot = used + 1;
    const countText = atLimit
      ? `You have used all ${limit} lifetime bank connections on Plaid's Trial plan (${used} used so far). Removing a connection does not give a slot back. If you upgraded at Plaid, switch your plan under Manage Plaid keys & setup steps.`
      : limit > 0
        ? `This will use ${nextSlot} of your ${limit} lifetime connections (${used} used so far). Removing a connection does not give the slot back.`
        : 'Depending on your Plaid plan, each linked bank may count toward a limit or a fee.';
    bodyNodes.push(
      h('p', {
        id: 'link-slot-warning',
        class: atLimit ? 'wizard-help' : undefined,
        role: atLimit ? 'alert' : undefined,
        text: countText,
      })
    );
    if (linked.length) {
      bodyNodes.push(h('p', { class: 'muted', text: `Already linked: ${linked.join(', ')}.` }));
    }
    if (!atLimit) {
      bodyNodes.push(h('p', { class: 'muted', text: 'One login can include several accounts, like checking and a credit card at the same bank.' }));
    }

    const cancelBtn = h('button', {
      type: 'button',
      id: 'link-cancel-btn',
      class: 'ghost',
      text: 'Cancel',
      onclick: () => finish(null),
    });
    const altBtn = h('button', {
      type: 'button',
      id: 'link-alt-btn',
      class: 'ghost small',
      text: altWay === 'hosted' ? 'Open Plaid in a new tab instead' : 'Open Plaid in this page instead',
      onclick: () => finish({ action: 'link', way: altWay }),
    });
    const mainBtn = h('button', {
      type: 'button',
      id: 'link-go-btn',
      class: 'primary',
      text: preferredWay === 'hosted' ? 'Continue (opens in a new tab)' : 'Continue to Plaid',
      onclick: () => finish({ action: 'link', way: preferredWay }),
    });

    renderLinkDialog({
      title: atLimit ? 'Bank connection limit reached' : 'Link a real bank login?',
      bodyNodes,
      actionNodes: atLimit ? [cancelBtn] : [cancelBtn, altBtn, mainBtn],
      onCancel: () => finish(null),
      focusId: needsReauth.length ? null : (atLimit ? 'link-cancel-btn' : 'link-go-btn'),
    });
  });
}

// Opens Plaid Link. With connectionId it repairs that connection (or, with
// addProducts, asks it for an extra permission) instead of adding one.
async function openLink(connectionId, { addProducts } = {}) {
  const dlg = $('link-dlg');
  if (document.activeElement && document.activeElement !== document.body && (!dlg || !dlg.contains(document.activeElement))) {
    linkDialogOpener = document.activeElement;
  }
  const repairing = connectionId != null;
  const isRealNew = !repairing && status.environment === 'production' && status.mode !== 'sandbox';
  let chosenWay = chooseLinkWay();
  let acknowledgedSlot = false;

  if (isRealNew) {
    const choice = await showRealBankAgreementDialog();
    if (!choice) return;
    if (choice.action === 'reconnect') {
      return openLink(choice.connectionId);
    }
    chosenWay = choice.way;
    acknowledgedSlot = true;
  }

  try {
    showMessage('Preparing Plaid…');
    const body = repairing
      ? { connectionId, ...(addProducts ? { addProducts } : {}) }
      : (acknowledgedSlot ? { acknowledgedSlot: true } : {});
    const created = await api('/api/link/sessions', body);
    const session = {
      sessionId: created.sessionId,
      expiresAt: created.expiresAt,
      linkToken: created.linkToken,
      url: created.url,
      connectionId: connectionId ?? null,
      redirectUriRejected: Boolean(created.redirectUriRejected),
    };

    // H7: if Plaid rejected the saved redirect address, force new-tab Hosted Link
    // and refresh the wizard so the rejection warning appears immediately.
    if (session.redirectUriRejected) {
      chosenWay = 'hosted';
      cache.delete('/api/setup/plaid');
      if (parseHash().view === 'settings') {
        renderSettings().catch(() => {});
      }
    }

    if (chosenWay === 'hosted') {
      showHostedOpenStep(session, {
        note: session.redirectUriRejected
          ? {
              title: 'Redirect address is not registered at Plaid',
              action: 'Plaid rejected your saved redirect address, so this link will open in a new tab instead.',
            }
          : null,
      });
      return;
    }

    localStorage.setItem('plaidLink', JSON.stringify({
      sessionId: session.sessionId,
      linkToken: session.linkToken,
      connectionId: session.connectionId,
    }));
    await startEmbeddedLink(session);
  } catch (err) {
    if (err?.data?.code === 'TRIAL_CONNECTION_LIMIT') {
      loadStatus().catch(() => {});
    }
    showMessage(formatHelpMessage(err), true);
  }
}

// Plaid Link is loaded from Plaid's own site, and only when it is needed, so
// people who only import bank files never contact Plaid.
let plaidScript;
function loadPlaidScript() {
  plaidScript ??= new Promise((resolve, reject) => {
    if (window.Plaid) return resolve();
    const s = h('script', { src: 'https://cdn.plaid.com/link/v2/stable/link-initialize.js' });
    s.onload = resolve;
    s.onerror = () => {
      plaidScript = undefined;
      reject(new Error('Could not load Plaid. Check the internet connection and any ad blocker, then try again.'));
    };
    document.head.append(s);
  });
  return plaidScript;
}

async function startEmbeddedLink(session, { receivedRedirectUri } = {}) {
  try {
    await loadPlaidScript();
  } catch (err) {
    // H3: script load failed -> offer the same session in a new tab.
    if (safeHostedUrl(session.url)) {
      showHostedOpenStep(session, {
        title: 'Could not load Plaid in this page',
        message: 'Check your internet connection or ad blocker, or open Plaid in a new tab instead.',
        linkLabel: 'Open Plaid in a new tab instead',
      });
    } else {
      showMessage(err.message, true);
    }
    return;
  }

  let openedOauth = false;
  let oauthFailed = false;
  let succeeded = false;
  let fallbackShown = false;

  const offerFallback = ({ title, message, allowTryInPage = false }) => {
    if (fallbackShown || succeeded) return;
    fallbackShown = true;
    if (safeHostedUrl(session.url)) {
      showHostedOpenStep(session, {
        title,
        message,
        linkLabel: 'Open Plaid in a new tab instead',
        allowTryInPage,
      });
    } else {
      showMessage(message, true);
    }
  };

  const handler = Plaid.create({
    token: session.linkToken,
    receivedRedirectUri,
    onEvent: (eventName) => {
      if (eventName === 'OPEN_OAUTH') openedOauth = true;
      if (eventName === 'HANDOFF') succeeded = true;
      if (eventName === 'FAIL_OAUTH') {
        oauthFailed = true;
        offerFallback({
          title: 'Bank sign-in window could not open',
          message: "Your browser may have blocked the bank's sign-in window.",
        });
      }
      if (eventName === 'CLOSE_OAUTH' && openedOauth && !succeeded) {
        oauthFailed = true;
      }
    },
    onSuccess: (publicToken, metadata) => {
      succeeded = true;
      localStorage.removeItem('plaidLink');
      if (receivedRedirectUri) history.replaceState(null, '', '/#/settings');
      if (session.connectionId != null) {
        deliverPendingLinkComplete({ sessionId: session.sessionId, kind: 'update' });
      } else {
        const attemptId = metadata?.link_session_id || '';
        deliverPendingLinkComplete({
          sessionId: session.sessionId,
          kind: 'new',
          publicToken,
          attemptId,
        });
      }
    },
    onExit: (err) => {
      localStorage.removeItem('plaidLink');
      if (succeeded) return;
      if (oauthFailed || openedOauth) {
        offerFallback({
          title: 'Bank sign-in window could not open',
          message: "Your browser may have blocked the bank's sign-in window.",
        });
        return;
      }
      if (err) {
        const detail = err.display_message || err.error_message || err.error_code || 'Plaid closed before finishing.';
        offerFallback({
          title: 'Plaid closed before finishing',
          message: `${detail} You can open Plaid in a new tab instead using the same link session.`,
          allowTryInPage: true,
        });
        return;
      }
      // Nothing fails silently (H3): leaving Plaid cleanly still offers clear next steps.
      offerFallback({
        title: 'You left Plaid before finishing',
        message: 'No bank was linked yet. You can try again in this page or open Plaid in a new tab.',
        allowTryInPage: true,
      });
    },
  });
  handler.open();
}

// ---------------------------------------------------------------------------
// Jump-to palette (⌘K / Ctrl+K, or "/")

const palette = $('palette');
let paletteItems = [];
let paletteIndex = 0;
let paletteSearchTimer = null;
let paletteSearchSeq = 0;
let paletteTxResults = { query: '', transactions: [], total: 0 };

const VIEW_KEYWORDS = {
  overview: 'home dashboard summary balance net worth',
  transactions: 'search history filter spending find purchase activity list',
  reports: 'history filter spending export csv download',
  calendar: 'upcoming payments bills due dates subscriptions recurring payday schedule',
  payday: 'ok until payday free to spend afford forecast cash flow next 30 days paycheck balance low',
  goals: 'savings goal save target emergency fund cushion rainy day months cover trip weekly amount',
  budget: 'monthly plan limit spending category over on pace left to spend',
  briefing: 'week summary what changed due this week next step read aloud',
  categories: 'fix correct wrong category rules rename merchant notes check',
  interest: 'apr fees charges finance credit card',
  cards: 'accounts groups nickname limits credit cards',
  assets: 'home real estate house property equity valuation',
  credit: 'score fico utilization bureau report',
  loans: 'mortgage car student loan payoff interest gifts debt owed family repayments',
  investments: 'stocks funds bonds etf holdings portfolio shares retirement 401k ira brokerage gain fees expense ratio',
  import: 'csv qfx ofx pdf upload file statement',
  settings: 'settings banks sync plaid password backup restore mcp ai connect',
  diagnostics: 'health logs support debug',
};

function triggerCsvDownload() {
  const url = currentView === 'reports' && $('rp-csv')?.getAttribute('href')?.startsWith('/api/report.csv')
    ? $('rp-csv').getAttribute('href')
    : Household.url('/api/report.csv');
  const a = h('a', { href: url, download: 'finances-report.csv', hidden: true });
  document.body.append(a);
  a.click();
  a.remove();
}

function paletteSource() {
  const items = [];
  const add = (group, label, iconName, run, extra = {}) => items.push({ group, label, icon: iconName, run, ...extra });
  for (const [view, title] of Object.entries(VIEW_TITLES)) {
    if (view === 'diagnostics' && !status?.capabilities?.diagnostics) continue;
    add('Go to', title, { overview: 'overview', transactions: 'list', reports: 'reports', calendar: 'calendar', payday: 'check', budget: 'budget', goals: 'goal', briefing: 'file', categories: 'edit', interest: 'interest', accounts: 'cards', cards: 'edit', assets: 'home', credit: 'credit', loans: 'loans', investments: 'mark', import: 'import', settings: 'settings', diagnostics: 'info' }[view] || 'overview',
      () => go(view), { keywords: VIEW_KEYWORDS[view] || '', warm: view === 'overview' ? overviewUrl('all') : view === 'credit' ? '/api/credit-profile' : null });
  }
  for (const g of meta.groups) add('Accounts', g.name, 'cards', () => go('overview', { scope: `group:${g.id}` }), { hint: 'Group', warm: overviewUrl(`group:${g.id}`) });
  for (const a of meta.accounts) {
    add('Accounts', a.display_name, a.is_card ? 'cards' : 'overview', () => go('account', { id: a.id }),
      { hint: a.institution, keywords: `${a.name} ${a.mask ?? ''}`, warm: overviewUrl(`acct:${a.id}`) });
  }
  for (let i = 0; i < 12; i++) {
    const m = shiftMonth(today().slice(0, 7), -i);
    const params = i === 0
      ? { range: 'this_month' }
      : i === 1
        ? { range: 'last_month' }
        : { range: 'custom', from: `${m}-01`, to: monthEnd(m) };
    add('Months', monthLabel(m, true), 'calendar', () => go('reports', params), {
      hint: i === 0 ? 'This month' : null,
      warm: reportUrl(new URLSearchParams(params)),
    });
  }
  const report = (label, params, extra = {}) => add('Reports', label, 'reports', () => go('reports', params), { warm: reportUrl(new URLSearchParams(params)), ...extra });
  report('Monthly spending breakdown', { range: 'this_month', type: 'spending' }, { keywords: 'budget spending categories breakdown' });
  report('Spending last month', { range: 'last_month', type: 'spending' }, { keywords: 'budget' });
  report('Spending this year', { range: 'ytd', type: 'spending' }, { keywords: 'budget' });
  report('Last 12 months', { range: 'last_12m' });
  report('Every interest charge and fee', { range: 'last_12m', type: 'interest_fees' });
  report('Income this year', { range: 'ytd', type: 'income' });
  if (status?.connections?.some((c) => status.plaidEnabled || c.provider !== 'plaid')) {
    add('Actions', 'Sync now', 'sync', () => syncNow());
    add('Actions', 'Pull full bank history', 'sync', () => pullFullHistory(), { keywords: 'backfill timeline transactions plaid history' });
  }
  add('Actions', Privacy.on ? 'Show amounts' : 'Hide amounts', Privacy.on ? 'eye' : 'eye-off', () => Privacy.toggle(), { keywords: 'privacy blur money private screen' });
  if (SampleData.active) add('Actions', 'Exit sample data', 'x', () => SampleData.exit(), { keywords: 'demo leave real' });
  else if (status?.capabilities?.sampleData) {
    add('Actions', 'Look around with sample data', 'search', () => SampleData.enter().catch((err) => showMessage(err.message, true)), { keywords: 'demo example try' });
  }
  add('Actions', 'Export transactions (CSV)', 'download', () => triggerCsvDownload(), { keywords: 'export csv download spreadsheet transactions report' });
  add('Actions', 'Add a transaction by hand', 'plus', () => openTypedTransaction(), { keywords: 'cash manual spent expense' });
  for (const p of Household.options()) add('Actions', p.key ? `Show ${p.name}` : 'Show everyone', 'loans', () => Household.pick(p.key), { keywords: 'yours mine ours person household filter whose' });
  add('Actions', 'Label accounts by person', 'cards', () => { go('cards'); setTimeout(() => $('cd-people-section').scrollIntoView(), 50); }, { keywords: 'yours mine ours partner spouse joint shared household' });
  add('Actions', 'Add account', 'plus', () => triggerAddAccount(), { keywords: 'bank link plaid simplefin connect' });
  if (versionInfo?.checking) add('Actions', 'Check for updates', 'info', () => checkForUpdatesNow(), { keywords: 'version release upgrade' });
  add('Actions', 'Log a credit score', 'credit', () => { go('credit'); setTimeout(() => { resetCreditScoreForm(); $('cr-score-wrap').open = true; $('cr-score-form').score.focus(); }, 50); });
  add('Actions', 'Add a bill or payment', 'calendar', () => { go('calendar'); setTimeout(() => editScheduled(), 50); }, { keywords: 'upcoming due recurring subscription' });
  add('Actions', 'Add a mortgage, car or student loan', 'loans', () => { go('loans'); setTimeout(() => addLoanDialog(), 50); }, { keywords: 'payoff debt' });
  add('Actions', 'Add an investment', 'mark', () => { go('investments'); setTimeout(() => $('inv-add').click(), 400); }, { keywords: 'holding stock fund shares' });
  add('Actions', 'Add a loan or gift', 'loans', () => { go('loans'); setTimeout(() => { $('me-form-wrap').open = true; }, 50); });
  add('Actions', 'Customize the overview', 'edit', () => { go('overview'); setTimeout(() => setEditing(true), 50); });
  add('Actions', 'Switch to Simple view', 'overview', () => setExperienceMode('simple', { announce: true }),
    { hint: experienceMode === 'simple' ? 'Current' : 'Shift+E' });
  add('Actions', 'Switch to Advanced view', 'reports', () => setExperienceMode('advanced', { announce: true }),
    { hint: experienceMode === 'advanced' ? 'Current' : 'Shift+E' });
  add('Actions', 'Light theme', 'sun', () => setTheme('light'));
  add('Actions', 'Dark theme', 'moon', () => setTheme('dark'));
  add('Actions', 'Match device theme', 'system', () => setTheme('system'));
  return items;
}

function schedulePaletteTxSearch(rawQuery) {
  clearTimeout(paletteSearchTimer);
  const q = rawQuery.trim();
  const qLower = q.toLowerCase();
  if (q.length < 2) {
    paletteTxResults = { query: '', transactions: [], total: 0 };
    return;
  }
  if (paletteTxResults.query === qLower) return;
  const seq = ++paletteSearchSeq;
  paletteSearchTimer = setTimeout(async () => {
    try {
      const r = await api(`/api/report?${new URLSearchParams({ text: q, limit: '5' })}`);
      if (seq !== paletteSearchSeq || !palette.open) return;
      if ($('palette-q').value.trim().toLowerCase() !== qLower) return;
      paletteTxResults = { query: qLower, transactions: r.transactions || [], total: r.page?.total || 0 };
      renderPalette({ skipFetch: true });
    } catch {
      // Non-fatal: static navigation items still work.
    }
  }, 140);
}

function renderPalette({ skipFetch = false } = {}) {
  const raw = $('palette-q').value.trim();
  const q = raw.toLowerCase();
  const words = q.split(/\s+/).filter(Boolean);
  const all = paletteSource();
  paletteItems = all.filter((it) => {
    const hay = `${it.label} ${it.group} ${it.hint ?? ''} ${it.keywords ?? ''}`.toLowerCase();
    return words.every((w) => hay.includes(w));
  });
  if (!q) paletteItems = paletteItems.filter((it) => it.group !== 'Months' || it.hint).slice(0, 40);

  if (q.length >= 2 && paletteTxResults.query === q) {
    for (const tx of paletteTxResults.transactions) {
      const isIn = tx.amount_cents > 0;
      paletteItems.push({
        group: 'Transactions',
        label: tx.merchant_name || tx.description,
        icon: 'reports',
        hint: `${shortDate(tx.date)} · ${tx.account_name}`,
        amount: `${isIn ? '+' : ''}${money(tx.amount_cents, tx.currency)}`,
        amountClass: isIn ? 'palette-tx-amt pos' : 'palette-tx-amt',
        run: () => openTransactionSheet(tx),
      });
    }
    if (paletteTxResults.total > 0) {
      paletteItems.push({
        group: 'Transactions',
        label: `See all ${plural(paletteTxResults.total, 'matching transaction')}`,
        icon: 'search',
        run: () => go('transactions', { text: raw }),
      });
    }
  } else if (q.length >= 2 && !skipFetch) {
    schedulePaletteTxSearch(raw);
  }

  paletteIndex = Math.min(paletteIndex, Math.max(0, paletteItems.length - 1));
  const list = $('palette-list');
  const out = [];
  let group = null;
  paletteItems.forEach((it, i) => {
    if (it.group !== group) {
      group = it.group;
      out.push(h('li', { class: 'group', role: 'presentation', text: group }));
    }
    const li = h('li', { role: 'option', id: `pal-${i}`, 'aria-selected': String(i === paletteIndex) },
      icon(it.icon),
      h('span', { text: it.label }),
      it.hint ? h('small', { text: it.hint }) : null,
      it.amount ? h('span', { class: it.amountClass || 'palette-tx-amt', text: it.amount }) : null);
    li.onclick = () => runPalette(i);
    li.onpointermove = () => { if (paletteIndex !== i) { paletteIndex = i; highlight(); } };
    out.push(li);
  });
  if (!paletteItems.length) out.push(h('li', { class: 'none', text: `Nothing matches "${raw}".` }));
  list.replaceChildren(...out);
  highlight();
}

function highlight() {
  for (const li of $('palette-list').querySelectorAll('[role=option]')) li.setAttribute('aria-selected', String(li.id === `pal-${paletteIndex}`));
  const active = $(`pal-${paletteIndex}`);
  $('palette-q').setAttribute('aria-activedescendant', active ? active.id : '');
  active?.scrollIntoView({ block: 'nearest' });
  // Start loading what you're about to open.
  const warm = paletteItems[paletteIndex]?.warm;
  if (warm) prefetch(warm);
}

function runPalette(i) {
  const it = paletteItems[i];
  if (!it) return;
  palette.close();
  it.run();
}

function openPalette() {
  if (palette.open) return;
  clearTimeout(paletteSearchTimer);
  paletteSearchSeq++;
  paletteTxResults = { query: '', transactions: [], total: 0 };
  $('palette-q').value = '';
  paletteIndex = 0;
  renderPalette();
  palette.showModal();
  $('palette-q').focus();
}

$('palette-q').oninput = () => { paletteIndex = 0; renderPalette(); };
$('palette-q').onkeydown = (e) => {
  if (e.key === 'ArrowDown') { e.preventDefault(); paletteIndex = Math.min(paletteItems.length - 1, paletteIndex + 1); highlight(); }
  if (e.key === 'ArrowUp') { e.preventDefault(); paletteIndex = Math.max(0, paletteIndex - 1); highlight(); }
  if (e.key === 'Enter') { e.preventDefault(); runPalette(paletteIndex); }
};
palette.addEventListener('click', (e) => { if (e.target === palette) palette.close(); });
for (const b of document.querySelectorAll('[data-open-palette]')) b.onclick = openPalette;
const isMac = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
for (const k of document.querySelectorAll('[data-kbd]')) k.textContent = isMac ? '⌘K' : 'Ctrl K';
document.addEventListener('keydown', (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
    e.preventDefault();
    if (palette.open) palette.close();
    else openPalette();
    return;
  }
  const typing = /^(INPUT|SELECT|TEXTAREA)$/.test(document.activeElement?.tagName);
  if (typing || e.metaKey || e.ctrlKey || e.altKey || document.querySelector('dialog[open]')) return;
  if (e.key === '/') { e.preventDefault(); openPalette(); }
  if (e.shiftKey && e.key.toLowerCase() === 'e') {
    e.preventDefault();
    setExperienceMode(experienceMode === 'simple' ? 'advanced' : 'simple', { announce: true });
    return;
  }
  if (e.key === 'Escape' && editing) setEditing(false);
  // On Reports, [ and ] step through periods.
  if (currentView === 'reports' && (e.key === '[' || e.key === ']')) {
    const btn = e.key === '[' ? $('rp-prev') : $('rp-next');
    if (btn && !btn.disabled) btn.click();
  }
});

// Hovering a menu item starts loading that page.
for (const a of document.querySelectorAll('a[data-section]')) {
  a.addEventListener('pointerenter', () => {
    if (a.dataset.section === 'home') prefetch(overviewUrl('all'));
    if (a.dataset.section === 'reports') prefetch(reportUrl(new URLSearchParams()));
    if (a.dataset.section === 'upcoming') prefetch(`/api/upcoming?month=${today().slice(0, 7)}`);
  });
}
Nav.setUpAddMenu();
for (const a of $('more-sheet').querySelectorAll('a')) a.addEventListener('click', () => $('more-sheet').hidePopover());

// ---------------------------------------------------------------------------
// Net worth & account timeline (#20 + full transaction reconstruction)

const nwState = {
  days: 'all',
  accountId: '',
  showBreakdown: true,
};
let nwBound = false;

function bindNetWorthControls() {
  if (nwBound) return;
  nwBound = true;
  const ranges = $('nw-ranges');
  if (ranges) {
    for (const b of ranges.querySelectorAll('button[data-days]')) {
      const isAct = b.dataset.days === nwState.days;
      b.classList.toggle('active', isAct);
      b.setAttribute('aria-pressed', String(isAct));
    }
    ranges.addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-days]');
      if (!btn) return;
      nwState.days = btn.dataset.days;
      for (const b of ranges.querySelectorAll('button[data-days]')) {
        b.classList.toggle('active', b === btn);
        b.setAttribute('aria-pressed', String(b === btn));
      }
      renderNetWorthChart().catch((err) => showMessage(err.message, true));
    });
  }
  const acctSel = $('nw-account');
  if (acctSel) {
    acctSel.addEventListener('change', () => {
      nwState.accountId = acctSel.value;
      renderNetWorthChart().catch((err) => showMessage(err.message, true));
    });
  }
  const brk = $('nw-breakdown');
  if (brk) {
    brk.checked = nwState.showBreakdown;
    brk.addEventListener('change', () => {
      nwState.showBreakdown = brk.checked;
      renderNetWorthChart().catch((err) => showMessage(err.message, true));
    });
  }
  const pullBtn = $('nw-pull-history');
  if (pullBtn) {
    pullBtn.addEventListener('click', () => pullFullHistory(pullBtn));
  }
}

async function renderNetWorthChart() {
  bindNetWorthControls();
  const host = $('ov-networth');
  if (!host) return;
  const q = new URLSearchParams({ days: nwState.days });
  if (nwState.accountId) q.set('accountId', nwState.accountId);
  const url = `/api/balance-history?${q}`;
  cache.delete(url);
  const data = await api(url);
  const points = data.points || [];

  // Populate account dropdown (preserve current selection)
  const acctSel = $('nw-account');
  if (acctSel && Array.isArray(data.accounts)) {
    const allAccounts = nwState.accountId ? null : data.accounts;
    if (allAccounts) {
      acctSel.replaceChildren(
        h('option', { value: '', text: 'All accounts' }),
        ...allAccounts.map((a) => h('option', { value: String(a.id), text: a.name }))
      );
      acctSel.value = nwState.accountId;
    }
  }

  const title = $('nw-title');
  const metaEl = $('nw-meta');
  const deltaEl = $('nw-delta');
  const selectedAcct = (data.accounts || []).find((a) => String(a.id) === String(nwState.accountId));
  const isSingleAccount = Boolean(nwState.accountId);
  const isLiab = Boolean(selectedAcct?.kind === 'liability');

  if (title) {
    title.textContent = isSingleAccount && selectedAcct
      ? `${selectedAcct.name} timeline`
      : 'Net worth over time';
  }

  const metricOf = (p) =>
    isSingleAccount && selectedAcct
      ? (isLiab ? p.total_debt_cents : p.total_assets_cents)
      : p.net_worth_cents;

  // Period change pill for the displayed chart window (exclude mid-window new-account step jumps)
  if (deltaEl) {
    if (points.length >= 2) {
      const startVal = metricOf(points[0]);
      const endVal = metricOf(points[points.length - 1]);
      const rawDiff = endVal - startVal;
      const stepDelta = !isSingleAccount
        ? (data.events || []).reduce((sum, ev) => sum + (ev.date > points[0].date ? (ev.delta_cents || 0) : 0), 0)
        : 0;
      const diff = rawDiff - stepDelta;
      const pctNum = Math.abs(startVal) >= 100 ? (diff / Math.abs(startVal)) * 100 : null;
      const pctStr = pctNum != null && Math.abs(pctNum) < 300 && stepDelta === 0
        ? ` (${diff >= 0 ? '+' : '−'}${Math.abs(pctNum).toFixed(1)}%)`
        : '';
      const rangeWord = nwState.days === 'all' ? 'all time' : nwState.days === '365' ? '1y' : `${nwState.days}d`;
      const good = isLiab ? diff < 0 : diff > 0;
      const bad = isLiab ? diff > 0 : diff < 0;
      deltaEl.hidden = false;
      deltaEl.className = `delta ${diff === 0 ? 'muted' : good ? 'good' : bad ? 'bad' : 'muted'}`;
      deltaEl.textContent = diff === 0 ? `Unchanged (${rangeWord})` : `${signedMoney0(diff)}${pctStr} · ${rangeWord}`;
    } else {
      deltaEl.hidden = true;
    }
  }

  if (metaEl) {
    const firstPoint = points[0];
    const latestPoint = points.at(-1);
    const pieces = [];
    if (firstPoint && latestPoint) {
      const span = spanLabel(firstPoint.date, latestPoint.date);
      pieces.push(`History starts ${shortDate(firstPoint.date)}${span ? ` (${span})` : ''}`);
    } else if (data.starts_on) {
      pieces.push(`History starts ${shortDate(data.starts_on)}`);
    }
    if (data.has_reconstructed_history && data.reconstructed_before && firstPoint && firstPoint.date < data.reconstructed_before) {
      pieces.push(`Estimated from transactions before ${shortDate(data.reconstructed_before)}`);
    } else if (latestPoint) {
      pieces.push(`Latest ${money0(metricOf(latestPoint))}`);
    }
    metaEl.textContent = pieces.join(' · ') || 'No balance history recorded yet.';
  }

  let series;
  if (isSingleAccount) {
    series = [{
      name: isLiab ? 'Balance owed' : 'Balance',
      className: isLiab ? 'c-debt' : 'c-net',
      area: true,
      values: points.map((p) => (isLiab ? p.total_debt_cents : p.total_assets_cents)),
    }];
  } else {
    series = [{
      name: 'Net worth',
      className: 'c-net',
      area: true,
      values: points.map((p) => p.net_worth_cents),
    }];
    if (nwState.showBreakdown) {
      series.push(
        { name: 'Assets', className: 'c-assets', values: points.map((p) => p.total_assets_cents) },
        { name: 'Debt', className: 'c-debt', dashed: true, values: points.map((p) => p.total_debt_cents) }
      );
    }
  }

  const events = (data.events || []).map((ev) => ({
    date: ev.date,
    label: `Account added: ${ev.name}`,
    detail: `${ev.delta_cents >= 0 ? '+' : ''}${money0(ev.delta_cents)}`,
    raw: ev,
  }));

  Charts.lines(host, {
    points,
    series,
    events,
    height: 230,
    ariaLabel: isSingleAccount ? `${selectedAcct?.name || 'Account'} balance over time` : 'Net worth over time',
  });

  const legend = $('nw-legend');
  if (legend) {
    legend.replaceChildren(
      ...series.map((s) => h('span', {}, h('span', { class: `sw ${s.className}` }), s.name))
    );
  }

  const eventsList = $('nw-events');
  if (eventsList) {
    if (!events.length) {
      eventsList.hidden = true;
      eventsList.replaceChildren();
    } else {
      eventsList.hidden = false;
      eventsList.replaceChildren(
        ...events.map((ev) =>
          h('li', {},
            h('span', { class: 'event-tag', text: ev.date }),
            h('span', {},
              h('strong', { text: ev.raw.name }),
              ` started in history (${ev.detail}) — step change marked on chart.`
            )
          )
        )
      );
    }
  }

  // Quick account pills with each account's timeline span.
  const pillsWrap = $('nw-accounts');
  if (pillsWrap) {
    if (!nwState.accountId && Array.isArray(data.accounts) && data.accounts.length) {
      pillsWrap.replaceChildren(
        ...data.accounts.map((a) => {
          const span = spanLabel(a.history_starts_on);
          return h('button', {
            type: 'button',
            class: 'nw-acct-pill',
            onclick: () => {
              nwState.accountId = String(a.id);
              if ($('nw-account')) $('nw-account').value = nwState.accountId;
              renderNetWorthChart().catch((err) => showMessage(err.message, true));
            },
          }, a.name, span ? h('small', { class: 'muted', text: span }) : null);
        })
      );
    } else if (nwState.accountId) {
      pillsWrap.replaceChildren(
        h('button', {
          type: 'button',
          class: 'nw-acct-pill active',
          text: '← Back to all accounts',
          onclick: () => {
            nwState.accountId = '';
            if ($('nw-account')) $('nw-account').value = '';
            renderNetWorthChart().catch((err) => showMessage(err.message, true));
          },
        })
      );
    } else {
      pillsWrap.replaceChildren();
    }
  }

  // History utility bar: 1-click Plaid full-history backfill & older statement import.
  const histBar = $('nw-history-bar');
  const histNote = $('nw-history-note');
  const pullBtn = $('nw-pull-history');
  if (histBar && histNote && pullBtn) {
    const hasAccounts = Array.isArray(data.accounts) && data.accounts.length > 0;
    const canPullPlaid = Boolean(status?.plaidEnabled && (status?.connections?.length > 0));
    histBar.hidden = !hasAccounts;
    pullBtn.hidden = !canPullPlaid;
    if (hasAccounts) {
      histNote.textContent = data.has_reconstructed_history
        ? 'Past balances are rebuilt from posted transactions. Want even older years?'
        : 'Timeline grows with every sync and imported statement.';
    }
  }
}

// ---------------------------------------------------------------------------
// Assets & Real Estate (#73)

let assetsBound = false;
let assetsPropertyTypeTouched = false;
let assetsRentCastStatus = null;
const DEFAULT_ADDR_STATUS = 'Pick a suggestion to fill the address fields below, or type them manually.';

function invalidateMoneyCaches() {
  for (const key of [...cache.keys()]) {
    if (
      key.startsWith('/api/properties') ||
      key.startsWith('/api/overview') ||
      key.startsWith('/api/balance-history') ||
      key === '/api/meta' ||
      key === '/api/accounts'
    ) {
      cache.delete(key);
    }
  }
}

function syncAddHomeRentCastUi(rcStatus) {
  assetsRentCastStatus = rcStatus;
  const wrap = $('as-rentcast-auto-wrap');
  const cb = $('as-auto-rentcast');
  const lbl = $('as-auto-rentcast-label');
  const more = $('as-details-more');
  if (!wrap || !cb || !lbl) return;

  if (rcStatus?.configured) {
    wrap.hidden = false;
    const rem = Number(rcStatus.callsRemaining ?? 0);
    if (rem > 0) {
      cb.disabled = false;
      cb.checked = true;
      lbl.textContent = `Fetch valuation & home details from RentCast when saved (uses 1 of ${rem} remaining calls this month)`;
      if (more) more.open = false;
    } else {
      cb.checked = false;
      cb.disabled = true;
      lbl.textContent = `RentCast monthly call cap reached (${rcStatus.callsUsed}/${rcStatus.monthlyCap}) — enter an estimate manually below`;
      if (more) more.open = true;
    }
  } else {
    wrap.hidden = true;
    cb.checked = false;
    if (more) more.open = true;
  }
}

function bindAssetsControls() {
  if (assetsBound) return;
  assetsBound = true;
  const toggle = $('as-add-toggle');
  const panel = $('as-add-panel');
  const cancel = $('as-add-cancel');
  const form = $('as-add-form');
  const submitBtn = $('as-add-submit');
  const propTypeSel = $('as-property-type');
  const searchInput = $('as-address-search');
  const listbox = $('as-address-listbox');
  const statusEl = $('as-address-status');

  let suggestions = [];
  let activeIndex = -1;
  let debounceTimer = null;
  let inflight = null;

  function setStatus(text, selected = false) {
    if (!statusEl) return;
    statusEl.textContent = text;
    statusEl.classList.toggle('is-selected', selected);
  }

  function closeListbox() {
    suggestions = [];
    activeIndex = -1;
    if (listbox) {
      listbox.hidden = true;
      listbox.replaceChildren();
    }
    if (searchInput) {
      searchInput.setAttribute('aria-expanded', 'false');
      searchInput.removeAttribute('aria-activedescendant');
    }
  }

  function resetAddressSearch() {
    clearTimeout(debounceTimer);
    inflight?.abort();
    inflight = null;
    if (searchInput) searchInput.value = '';
    closeListbox();
    setStatus(DEFAULT_ADDR_STATUS, false);
    assetsPropertyTypeTouched = false;
  }

  function updateActiveOption(nextIndex) {
    if (!listbox || !searchInput || !suggestions.length) return;
    const len = suggestions.length;
    activeIndex = ((nextIndex % len) + len) % len;
    const opts = listbox.querySelectorAll('[role="option"]');
    opts.forEach((el, idx) => {
      const selected = idx === activeIndex;
      el.setAttribute('aria-selected', selected ? 'true' : 'false');
      if (selected) {
        searchInput.setAttribute('aria-activedescendant', el.id);
        el.scrollIntoView?.({ block: 'nearest' });
      }
    });
  }

  function applySuggestion(item) {
    if (!form || !item) return;
    const setField = (name, value) => {
      const el = form.elements.namedItem(name);
      if (el && 'value' in el) el.value = value || '';
    };
    setField('address_line1', item.address_line1);
    setField('city', item.city);
    setField('state', item.state);
    setField('postal_code', item.postal_code);
    if (searchInput) searchInput.value = item.label || item.address_line1 || '';
    closeListbox();
    setStatus('Address filled in below — add unit/apt if needed, then save.', true);
  }

  function renderSuggestions(items, degraded) {
    if (!listbox || !searchInput) return;
    suggestions = items;
    activeIndex = -1;
    if (!items.length) {
      closeListbox();
      setStatus(
        degraded
          ? 'Address search is temporarily unavailable — enter the address manually below.'
          : 'No matching addresses found — enter the address manually below.',
        false
      );
      return;
    }
    listbox.replaceChildren(
      ...items.map((item, idx) => {
        const secondary = [
          item.city,
          [item.state, item.postal_code].filter(Boolean).join(' '),
          item.country && item.country !== 'US' ? item.country : '',
        ]
          .filter(Boolean)
          .join(', ');
        const li = h(
          'li',
          {
            id: `as-addr-opt-${idx}`,
            class: 'address-option',
            role: 'option',
            'aria-selected': 'false',
          },
          h('span', { class: 'address-option-main', text: item.address_line1 || item.label }),
          secondary ? h('span', { class: 'address-option-sub', text: secondary }) : null
        );
        // Handle selection on mousedown so input blur does not dismiss the listbox before click fires.
        li.addEventListener('mousedown', (ev) => {
          ev.preventDefault();
          applySuggestion(item);
        });
        return li;
      })
    );
    listbox.hidden = false;
    searchInput.setAttribute('aria-expanded', 'true');
    searchInput.removeAttribute('aria-activedescendant');
    setStatus(`${items.length} ${items.length === 1 ? 'match' : 'matches'} — use arrow keys or click to fill.`, false);
  }

  const BROWSER_PHOTON_URL = 'https://photon.komoot.io/api/';
  const BROWSER_PHOTON_TTL_MS = 5 * 60 * 1000;
  const browserPhotonCache = new Map();
  const US_STATE_ABBR = {
    alabama: 'AL', alaska: 'AK', arizona: 'AZ', arkansas: 'AR', california: 'CA',
    colorado: 'CO', connecticut: 'CT', delaware: 'DE', 'district of columbia': 'DC',
    florida: 'FL', georgia: 'GA', hawaii: 'HI', idaho: 'ID', illinois: 'IL',
    indiana: 'IN', iowa: 'IA', kansas: 'KS', kentucky: 'KY', louisiana: 'LA',
    maine: 'ME', maryland: 'MD', massachusetts: 'MA', michigan: 'MI', minnesota: 'MN',
    mississippi: 'MS', missouri: 'MO', montana: 'MT', nebraska: 'NE', nevada: 'NV',
    'new hampshire': 'NH', 'new jersey': 'NJ', 'new mexico': 'NM', 'new york': 'NY',
    'north carolina': 'NC', 'north dakota': 'ND', ohio: 'OH', oklahoma: 'OK',
    oregon: 'OR', pennsylvania: 'PA', 'puerto rico': 'PR', 'rhode island': 'RI',
    'south carolina': 'SC', 'south dakota': 'SD', tennessee: 'TN', texas: 'TX',
    utah: 'UT', vermont: 'VT', virginia: 'VA', washington: 'WA', 'west virginia': 'WV',
    wisconsin: 'WI', wyoming: 'WY',
  };

  function normalizeBrowserPhoton(features, query, limit = 6) {
    if (!Array.isArray(features)) return [];
    const numMatch = /^\s*(\d+[A-Za-z]?(?:-\d+)?)\s+\S/.exec(String(query || ''));
    const typedNum = numMatch ? numMatch[1] : null;
    const ranked = [];

    for (const feat of features) {
      const p = feat?.properties;
      if (!p || typeof p !== 'object') continue;
      const country = String(p.countrycode || 'US').trim().toUpperCase() || 'US';
      const city = String(p.city || p.locality || p.district || '').trim();
      const rawState = String(p.state || '').trim();
      const state =
        country === 'US'
          ? (/^[a-z]{2}$/i.test(rawState) ? rawState.toUpperCase() : US_STATE_ABBR[rawState.toLowerCase()] || rawState)
          : rawState;
      const postalCode = String(p.postcode || '').trim();
      const streetField = String(p.street || (p.type === 'street' ? p.name : '') || '').trim();
      const rawStreet = (streetField.includes(',') ? streetField.split(',')[0].trim() : streetField).replace(/\s+/g, ' ');
      const rawNumber = String(p.housenumber || '').trim();

      let line1 = '';
      let hasExactHouse = false;
      if (rawNumber && rawStreet) {
        line1 = rawStreet.toLowerCase().startsWith(`${rawNumber.toLowerCase()} `) ? rawStreet : `${rawNumber} ${rawStreet}`;
        hasExactHouse = true;
      } else if (rawStreet && typedNum) {
        line1 = rawStreet.toLowerCase().startsWith(`${typedNum.toLowerCase()} `) ? rawStreet : `${typedNum} ${rawStreet}`;
      } else if (rawStreet) {
        line1 = rawStreet;
      } else {
        continue;
      }
      if (!city && !postalCode) continue;

      const stateZip = [state, postalCode].filter(Boolean).join(' ');
      const labelParts = [line1, city, stateZip].filter(Boolean);
      if (country && country !== 'US') labelParts.push(country);

      ranked.push({
        label: labelParts.join(', '),
        address_line1: line1.slice(0, 160),
        city: city.slice(0, 80),
        state: state.slice(0, 40),
        postal_code: postalCode.slice(0, 20),
        country: country.slice(0, 8),
        source: 'photon',
        _rank: (country === 'US' ? 40 : 0) + (hasExactHouse ? 25 : 0) + (postalCode ? 15 : 0) + (city ? 10 : 0) + (state ? 5 : 0),
      });
    }

    ranked.sort((a, b) => b._rank - a._rank);
    const seen = new Set();
    const out = [];
    for (const item of ranked) {
      const key = [item.address_line1, item.city, item.state, item.postal_code, item.country]
        .map((s) => String(s || '').trim().toLowerCase().replace(/[^a-z0-9]/g, ''))
        .join('|');
      if (seen.has(key)) continue;
      seen.add(key);
      const { _rank, ...clean } = item;
      out.push(clean);
      if (out.length >= limit) break;
    }
    return out;
  }

  async function fetchBrowserPhotonSuggestions(q, parentSignal) {
    const cacheKey = q.toLowerCase();
    const hit = browserPhotonCache.get(cacheKey);
    if (hit && Date.now() - hit.at < BROWSER_PHOTON_TTL_MS) {
      return { ok: true, suggestions: hit.suggestions };
    }
    const baseUrl = typeof window.__PFD_PHOTON_FALLBACK_URL__ === 'string'
      ? window.__PFD_PHOTON_FALLBACK_URL__
      : BROWSER_PHOTON_URL;
    if (!baseUrl) return { ok: false, suggestions: [] };

    const url = new URL(baseUrl, location.href);
    url.searchParams.set('q', q);
    url.searchParams.set('limit', '12');
    url.searchParams.set('lang', 'en');
    url.searchParams.append('layer', 'house');
    url.searchParams.append('layer', 'street');
    url.searchParams.set('lat', '39.8283');
    url.searchParams.set('lon', '-98.5795');

    const localCtrl = new AbortController();
    const onParentAbort = () => localCtrl.abort();
    parentSignal?.addEventListener('abort', onParentAbort, { once: true });
    const timer = setTimeout(() => localCtrl.abort(), 4500);
    try {
      const res = await fetch(url.toString(), {
        method: 'GET',
        headers: { Accept: 'application/json' },
        mode: 'cors',
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
        signal: localCtrl.signal,
      });
      if (!res.ok) return { ok: false, suggestions: [] };
      const data = await res.json();
      const suggestions = normalizeBrowserPhoton(data?.features, q, 6);
      if (browserPhotonCache.size >= 40) {
        const oldest = browserPhotonCache.keys().next().value;
        if (oldest !== undefined) browserPhotonCache.delete(oldest);
      }
      browserPhotonCache.set(cacheKey, { at: Date.now(), suggestions });
      return { ok: true, suggestions };
    } catch {
      return { ok: false, suggestions: [] };
    } finally {
      clearTimeout(timer);
      parentSignal?.removeEventListener('abort', onParentAbort);
    }
  }

  async function fetchAddressSuggestions(q) {
    inflight?.abort();
    const ctrl = new AbortController();
    inflight = ctrl;
    setStatus('Searching addresses…', false);
    try {
      const res = await fetch(`/api/properties/address-suggest?q=${encodeURIComponent(q)}&limit=6`, {
        signal: ctrl.signal,
      });
      if (res.status === 401) {
        location.replace('/login.html');
        return;
      }
      const data = res.ok ? await res.json().catch(() => ({})) : { suggestions: [], degraded: true };
      if (ctrl.signal.aborted || !searchInput || searchInput.value.trim() !== q) return;
      let items = Array.isArray(data.suggestions) ? data.suggestions : [];
      let degraded = Boolean(data.degraded);

      // Shared cloud egress IPs (such as Cloudflare Workers) are sometimes throttled by Photon.
      // Fall back to a direct cookie-less, referrer-less browser query from the user's own connection.
      if (degraded && !items.length) {
        const fb = await fetchBrowserPhotonSuggestions(q, ctrl.signal);
        if (ctrl.signal.aborted || !searchInput || searchInput.value.trim() !== q) return;
        if (fb.ok) {
          items = fb.suggestions;
          degraded = false;
        }
      }
      renderSuggestions(items, degraded);
    } catch (err) {
      if (err?.name === 'AbortError') return;
      renderSuggestions([], true);
    }
  }

  if (searchInput) {
    searchInput.addEventListener('input', () => {
      clearTimeout(debounceTimer);
      const q = searchInput.value.trim();
      if (q.length < 3) {
        inflight?.abort();
        inflight = null;
        closeListbox();
        setStatus(DEFAULT_ADDR_STATUS, false);
        return;
      }
      debounceTimer = setTimeout(() => fetchAddressSuggestions(q), 240);
    });

    searchInput.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowDown') {
        if (!suggestions.length) return;
        e.preventDefault();
        updateActiveOption(activeIndex < 0 ? 0 : activeIndex + 1);
      } else if (e.key === 'ArrowUp') {
        if (!suggestions.length) return;
        e.preventDefault();
        updateActiveOption(activeIndex <= 0 ? suggestions.length - 1 : activeIndex - 1);
      } else if (e.key === 'Enter' && !listbox?.hidden && suggestions.length) {
        e.preventDefault();
        applySuggestion(suggestions[activeIndex >= 0 ? activeIndex : 0]);
      } else if (e.key === 'Escape' && !listbox?.hidden) {
        e.preventDefault();
        closeListbox();
      }
    });

    searchInput.addEventListener('blur', () => {
      setTimeout(() => closeListbox(), 120);
    });
  }

  if (propTypeSel) {
    propTypeSel.addEventListener('change', () => {
      assetsPropertyTypeTouched = true;
    });
  }

  if (toggle && panel) {
    toggle.addEventListener('click', () => {
      panel.hidden = !panel.hidden;
      if (!panel.hidden) {
        syncAddHomeRentCastUi(assetsRentCastStatus);
        (searchInput || form?.querySelector('input[name="address_line1"]'))?.focus();
      } else {
        resetAddressSearch();
      }
    });
  }
  if (cancel && panel) {
    cancel.addEventListener('click', () => {
      panel.hidden = true;
      form?.reset();
      resetAddressSearch();
    });
  }
  if (form) {
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const fd = new FormData(form);
      const body = Object.fromEntries(fd.entries());
      if (!body.linked_mortgage_account_id) delete body.linked_mortgage_account_id;
      if (!body.initial_value) delete body.initial_value;
      if (!body.purchase_price) delete body.purchase_price;
      if (!body.purchase_date) delete body.purchase_date;

      const autoCb = $('as-auto-rentcast');
      const autoWrap = $('as-rentcast-auto-wrap');
      const shouldAutoFetch = Boolean(autoCb && !autoWrap?.hidden && !autoCb.disabled && autoCb.checked);
      const syncType = !assetsPropertyTypeTouched;

      if (submitBtn) {
        submitBtn.disabled = true;
        submitBtn.textContent = shouldAutoFetch ? 'Saving & fetching valuation…' : 'Saving…';
      }
      try {
        const created = await api('/api/properties', body);
        await Household.claim(created.property.id);
        let msg = 'Property added.';
        let isWarn = false;
        if (shouldAutoFetch && created?.property?.id) {
          try {
            await api(`/api/properties/${created.property.id}/refresh`, { sync_property_type: syncType });
            msg = 'Property added and valuation fetched from RentCast.';
          } catch (rcErr) {
            msg = `Property added, but RentCast could not fetch a valuation: ${rcErr.message}`;
            isWarn = true;
          }
        }
        form.reset();
        resetAddressSearch();
        panel.hidden = true;
        invalidateMoneyCaches();
        showMessage(msg, isWarn);
        await renderAssets();
      } catch (err) {
        showMessage(err.message, true);
      } finally {
        if (submitBtn) {
          submitBtn.disabled = false;
          submitBtn.textContent = 'Save property';
        }
      }
    });
  }
}

const SOURCE_LABELS = {
  rentcast: 'RentCast AVM',
  zillow: 'Zillow Zestimate',
  redfin: 'Redfin Estimate',
  realtor: 'Realtor.com',
  appraisal: 'Appraisal',
  tax_assessment: 'Tax assessment',
  manual: 'Manual',
  manual_override: 'Manual override',
  other: 'Other',
};

async function renderAssets() {
  bindAssetsControls();
  cache.delete('/api/properties');
  const data = await api('/api/properties');
  const properties = data.properties || [];
  const summary = data.summary || {};
  const re = summary.real_estate_summary || {};
  const liabilities = data.liability_accounts || [];

  let rcStatus = null;
  if (status?.capabilities?.realEstateSetup) {
    try {
      cache.delete('/api/setup/rentcast');
      rcStatus = (await api('/api/setup/rentcast'))?.rentcast ?? null;
    } catch {
      rcStatus = null;
    }
  }
  syncAddHomeRentCastUi(rcStatus);

  // Populate mortgage dropdown in add form
  const mortSel = $('as-mortgage-select');
  if (mortSel) {
    mortSel.replaceChildren(
      h('option', { value: '', text: 'None' }),
      ...liabilities.map((a) => h('option', { value: String(a.id), text: `${a.name} (${money0(a.balance_cents || 0)})` }))
    );
  }

  $('as-summary').replaceChildren(
    h('div', { class: 'stat' }, h('span', { text: 'Total home value' }), h('strong', { text: money0(re.estimated_value_cents || 0) })),
    h('div', { class: 'stat' }, h('span', { text: 'Linked mortgages' }), h('strong', { text: money0(re.linked_mortgage_balance_cents || 0) })),
    h('div', { class: 'stat' }, h('span', { text: 'Home equity' }), h('strong', { text: money0(re.home_equity_cents || 0) })),
    h('div', { class: 'stat' }, h('span', { text: 'Total net worth' }), h('strong', { text: money0(summary.net_worth_cents || 0) })),
  );

  const listEl = $('as-list');
  if (!properties.length) {
    listEl.replaceChildren(
      h('section', { class: 'panel' },
        h('p', { class: 'muted', text: 'No homes or properties added yet. Click "Add home" above to link a property by address and track equity — no API key required.' })
      )
    );
    return;
  }

  listEl.replaceChildren(...properties.map((p) => buildPropertyCard(p, liabilities, rcStatus)));
}

function buildPropertyCard(p, liabilities, rcStatus) {
  const be = p.best_estimate || {};
  const specs = [
    p.beds != null ? `${p.beds} bd` : null,
    p.baths != null ? `${p.baths} ba` : null,
    p.sqft != null ? `${Number(p.sqft).toLocaleString()} sq ft` : null,
    p.year_built != null ? `Built ${p.year_built}` : null,
  ].filter(Boolean).join(' · ');

  const refreshBtn = h('button', {
    type: 'button',
    class: 'ghost',
    text: rcStatus?.configured
      ? `Refresh AVM (${rcStatus.callsRemaining} left)`
      : 'Refresh AVM',
    onclick: async () => {
      if (!rcStatus?.configured) {
        showMessage('Add your free RentCast API key in Settings, or add a Zillow/Redfin/manual estimate below.', true);
        return;
      }
      refreshBtn.disabled = true;
      try {
        await api(`/api/properties/${p.id}/refresh`, {});
        invalidateMoneyCaches();
        showMessage('Valuation refreshed from RentCast.');
        await renderAssets();
      } catch (err) {
        showMessage(err.message, true);
      } finally {
        refreshBtn.disabled = false;
      }
    },
  });

  const deleteBtn = h('button', {
    type: 'button',
    class: 'ghost danger',
    text: 'Delete',
    onclick: async () => {
      const ok = await ask({
        title: `Delete ${p.display_name}?`,
        text: 'This removes the property and all of its valuation history. Linked mortgage accounts stay intact.',
        ok: 'Delete property',
        danger: true,
      });
      if (!ok) return;
      try {
        await api(`/api/properties/${p.id}/delete`, {});
        invalidateMoneyCaches();
        showMessage('Property deleted.');
        await renderAssets();
      } catch (err) {
        showMessage(err.message, true);
      }
    },
  });

  // Advanced strategy & linked mortgage editor
  const stratSel = h('select', { name: 'estimate_strategy' },
    h('option', { value: 'blended_median', text: 'Blended median (recommended)' }),
    h('option', { value: 'primary_avm', text: 'Primary AVM (RentCast)' }),
    h('option', { value: 'manual_override', text: 'Manual override' }),
  );
  stratSel.value = p.estimate_strategy || 'blended_median';
  const overrideInput = h('input', {
    name: 'manual_override',
    inputmode: 'decimal',
    placeholder: 'e.g. 485000',
    value: p.manual_override_cents != null ? String(p.manual_override_cents / 100) : '',
  });
  const mortEditSel = h('select', { name: 'linked_mortgage_account_id' },
    h('option', { value: '', text: 'None' }),
    ...liabilities.map((a) => h('option', { value: String(a.id), text: `${a.name} (${money0(a.balance_cents || 0)})` }))
  );
  mortEditSel.value = p.linked_mortgage_account_id != null ? String(p.linked_mortgage_account_id) : '';

  const stratForm = h('form', {
    class: 'property-strategy-row',
    onsubmit: async (e) => {
      e.preventDefault();
      try {
        await api(`/api/properties/${p.id}/update`, {
          estimate_strategy: stratSel.value,
          manual_override: overrideInput.value.trim() || null,
          linked_mortgage_account_id: mortEditSel.value || null,
        });
        invalidateMoneyCaches();
        showMessage('Estimate settings saved.');
        await renderAssets();
      } catch (err) {
        showMessage(err.message, true);
      }
    },
  },
    h('label', { class: 'field' }, 'Best estimate strategy', stratSel),
    h('label', { class: 'field' }, 'Manual override ($)', overrideInput),
    h('label', { class: 'field' }, 'Linked mortgage', mortEditSel),
    h('div', {}, h('button', { type: 'submit', class: 'primary', text: 'Save settings' })),
  );

  // Add manual/reference valuation form
  const valForm = h('form', {
    class: 'entry-form',
    onsubmit: async (e) => {
      e.preventDefault();
      const fd = new FormData(valForm);
      const body = Object.fromEntries(fd.entries());
      if (!body.low) delete body.low;
      if (!body.high) delete body.high;
      if (!body.notes) delete body.notes;
      try {
        await api(`/api/properties/${p.id}/valuations`, body);
        invalidateMoneyCaches();
        showMessage('Estimate saved.');
        await renderAssets();
      } catch (err) {
        showMessage(err.message, true);
      }
    },
  },
    h('label', { class: 'field' }, 'Source',
      h('select', { name: 'source' },
        ...['zillow', 'redfin', 'realtor', 'appraisal', 'tax_assessment', 'manual', 'rentcast', 'other'].map((s) =>
          h('option', { value: s, text: SOURCE_LABELS[s] || s })
        )
      )
    ),
    h('label', { class: 'field' }, 'Value ($)', h('input', { name: 'value', required: true, inputmode: 'decimal', placeholder: '485000' })),
    h('label', { class: 'field' }, 'Low ($ optional)', h('input', { name: 'low', inputmode: 'decimal', placeholder: '465000' })),
    h('label', { class: 'field' }, 'High ($ optional)', h('input', { name: 'high', inputmode: 'decimal', placeholder: '510000' })),
    h('label', { class: 'field' }, 'Date', h('input', { name: 'as_of_date', type: 'date', value: today() })),
    h('label', { class: 'field wide' }, 'Notes (optional)', h('input', { name: 'notes', maxlength: 500, placeholder: 'From annual county tax notice' })),
    h('div', { class: 'wide' }, h('button', { type: 'submit', class: 'primary', text: 'Add estimate' })),
  );

  // Valuation history rows
  const valRows = (p.valuations || []).map((v) =>
    h('tr', {},
      h('td', { text: SOURCE_LABELS[v.source] || v.source }),
      h('td', { text: v.as_of_date }),
      h('td', { class: 'num', text: money0(v.value_cents) }),
      h('td', { class: 'num', text: v.low_cents != null && v.high_cents != null ? `${money0(v.low_cents)} – ${money0(v.high_cents)}` : '—' }),
      h('td', { text: v.notes || '—' }),
      h('td', { class: 'num' },
        h('button', {
          type: 'button',
          class: 'ghost danger small',
          text: 'Remove',
          onclick: async () => {
            try {
              await api(`/api/properties/${p.id}/valuations/${v.id}/delete`, {});
              invalidateMoneyCaches();
              showMessage('Estimate removed.');
              await renderAssets();
            } catch (err) {
              showMessage(err.message, true);
            }
          },
        })
      ),
    )
  );

  // Comparable sales from most recent valuation that carries comps
  const compVal = (p.valuations || []).find((v) => Array.isArray(v.comps) && v.comps.length);
  const compsSection = compVal
    ? h('div', {},
        h('h3', { style: 'font-size:0.9rem;margin:0 0 8px', text: `Comparable sales (${SOURCE_LABELS[compVal.source] || compVal.source}, ${compVal.as_of_date})` }),
        h('div', { class: 'table-wrap' },
          h('table', { class: 'stack' },
            h('thead', {}, h('tr', {}, h('th', { text: 'Address' }), h('th', { text: 'Details' }), h('th', { class: 'num', text: 'Distance' }), h('th', { class: 'num', text: 'Price' }))),
            h('tbody', {}, ...compVal.comps.map((c) =>
              h('tr', {},
                h('td', { text: c.address }),
                h('td', { text: [c.beds != null ? `${c.beds} bd` : null, c.baths != null ? `${c.baths} ba` : null, c.sqft != null ? `${Number(c.sqft).toLocaleString()} sq ft` : null].filter(Boolean).join(' · ') || '—' }),
                h('td', { class: 'num', text: c.distance_miles != null ? `${c.distance_miles} mi` : '—' }),
                h('td', { class: 'num', text: c.price_cents != null ? money0(c.price_cents) : '—' }),
              )
            )),
          )
        )
      )
    : null;

  return h('section', { class: 'panel property-card' },
    h('div', { class: 'property-head' },
      h('div', {},
        h('h2', { text: p.display_name }),
        h('div', { class: 'property-meta' },
          h('span', { text: p.formatted_address }),
          specs ? h('span', { text: specs }) : null,
          be.is_stale ? h('span', { class: 'stale-pill', text: 'Estimate >180 days old' }) : null,
        ),
      ),
      h('div', { class: 'property-links' },
        h('a', { class: 'button', href: p.lookup_links.zillow, target: '_blank', rel: 'noopener noreferrer', text: 'Zillow' }),
        h('a', { class: 'button', href: p.lookup_links.redfin, target: '_blank', rel: 'noopener noreferrer', text: 'Redfin' }),
        h('a', { class: 'button', href: p.lookup_links.realtor, target: '_blank', rel: 'noopener noreferrer', text: 'Realtor.com' }),
        refreshBtn,
        deleteBtn,
      ),
    ),
    h('div', { class: 'stats property-stats' },
      h('div', { class: 'stat' },
        h('span', { text: 'Estimated value' }),
        h('strong', { text: be.value_cents != null ? money0(be.value_cents) : 'No estimate' }),
        be.as_of_date ? h('small', { text: `As of ${be.as_of_date}` }) : null,
      ),
      h('div', { class: 'stat' },
        h('span', { text: 'Linked mortgage' }),
        h('strong', { text: p.linked_mortgage ? money0(p.linked_mortgage.balance_cents) : 'None linked' }),
        p.linked_mortgage ? h('small', { text: p.linked_mortgage.name }) : null,
      ),
      h('div', { class: 'stat' },
        h('span', { text: 'Home equity' }),
        h('strong', { text: p.home_equity_cents != null ? money0(p.home_equity_cents) : '—' }),
        h('small', { text: 'Value minus mortgage (not double-counted)' }),
      ),
    ),
    h('div', { class: 'property-advanced advanced-only' },
      h('div', { class: 'property-range-note' },
        h('span', { text: `Strategy: ${be.strategy_used === 'blended_median' ? 'Blended median' : be.strategy_used === 'primary_avm' ? 'Primary AVM' : 'Manual override'}` }),
        be.low_cents != null && be.high_cents != null ? h('span', { text: `Range: ${money0(be.low_cents)} – ${money0(be.high_cents)}` }) : null,
        be.sources_used?.length ? h('span', { text: `Sources: ${be.sources_used.map((s) => SOURCE_LABELS[s] || s).join(', ')}` }) : null,
      ),
      stratForm,
      h('details', { class: 'disclosure' },
        h('summary', {}, icon('plus'), 'Add reference estimate (Zillow, Redfin, appraisal, manual)'),
        valForm,
      ),
      h('div', { class: 'table-wrap' },
        h('table', { class: 'stack' },
          h('thead', {}, h('tr', {}, h('th', { text: 'Source' }), h('th', { text: 'Date' }), h('th', { class: 'num', text: 'Estimate' }), h('th', { class: 'num', text: 'Range' }), h('th', { text: 'Notes' }), h('th', { text: '' }))),
          h('tbody', {}, ...(valRows.length ? valRows : [h('tr', {}, h('td', { colspan: 6, class: 'muted', text: 'No valuations recorded yet.' }))])),
        ),
      ),
      compsSection,
    ),
  );
}

// ---------------------------------------------------------------------------
// RentCast BYOK setup panel in Settings (#73)

function renderRentCastSection(rc) {
  const host = $('rentcast-panel');
  if (!host) return;
  const wrap = h('div', { class: 'rc-panel' });
  wrap.append(
    h('h2', { text: 'Real estate valuation (RentCast API)' }),
    h('p', { class: 'muted lead' },
      'Optional free-tier bring-your-own key for automated home value estimates (50 free calls/month). ',
      h('a', { href: 'https://app.rentcast.io/app/api', target: '_blank', rel: 'noopener noreferrer', text: 'Get a free API key at app.rentcast.io' }),
      '. Your key is write-only and never returned to the browser or included in backups.'
    ),
    h('div', { class: 'rc-quota' },
      h('strong', { text: rc.configured ? 'Key saved' : 'No key saved (manual mode)' }),
      h('span', { text: `${rc.callsUsedThisMonth} / ${rc.monthlyCap} calls used this month` }),
      h('span', { class: 'muted', text: `${rc.callsRemaining} remaining` }),
    ),
  );

  const keyInput = h('input', {
    type: 'password',
    autocomplete: 'off',
    placeholder: rc.configured ? 'Enter a new key to replace the saved one' : 'Paste your RentCast API key',
    maxlength: 200,
    required: true,
  });
  const keyForm = h('form', {
    class: 'entry-form',
    onsubmit: async (e) => {
      e.preventDefault();
      try {
        const res = await apiWithStepUp('/api/setup/rentcast/key', { apiKey: keyInput.value }, { actionPhrase: 'save your RentCast API key' });
        keyInput.value = '';
        showMessage('RentCast API key saved.');
        renderRentCastSection(res.rentcast);
      } catch (err) {
        if (!err.cancelled) showMessage(err.message, true);
      }
    },
  },
    h('label', { class: 'field wide' }, 'RentCast API key (write-only)', keyInput),
    h('div', { class: 'wide actions' },
      h('button', { type: 'submit', class: 'primary', text: rc.configured ? 'Replace key' : 'Save key' }),
      rc.configured ? h('button', {
        type: 'button',
        class: 'ghost danger',
        text: 'Remove key',
        onclick: async () => {
          const ok = await ask({
            title: 'Remove RentCast API key?',
            text: 'Existing home valuations remain saved. You can keep updating estimates manually or add a new key later.',
            ok: 'Remove key',
            danger: true,
          });
          if (!ok) return;
          try {
            const res = await apiWithStepUp('/api/setup/rentcast/remove', { confirm: true }, { actionPhrase: 'remove your RentCast API key' });
            showMessage('RentCast API key removed.');
            renderRentCastSection(res.rentcast);
          } catch (err) {
            if (!err.cancelled) showMessage(err.message, true);
          }
        },
      }) : null,
    ),
  );

  const capInput = h('input', { type: 'number', min: 1, max: 49, step: 1, value: String(rc.monthlyCap) });
  const autoBox = h('input', { type: 'checkbox', checked: Boolean(rc.autoRefresh) });
  const prefsForm = h('form', {
    class: 'property-strategy-row',
    onsubmit: async (e) => {
      e.preventDefault();
      try {
        const res = await api('/api/setup/rentcast/settings', {
          monthlyCap: Number(capInput.value),
          autoRefresh: autoBox.checked,
        });
        showMessage('RentCast quota settings saved.');
        renderRentCastSection(res.rentcast);
      } catch (err) {
        showMessage(err.message, true);
      }
    },
  },
    h('label', { class: 'field' }, 'Monthly call cap (max 49)', capInput),
    h('label', { class: 'switch' }, autoBox, 'Auto-refresh monthly'),
    h('div', {}, h('button', { type: 'submit', class: 'ghost', text: 'Save quota settings' })),
  );

  wrap.append(keyForm, prefsForm);
  host.replaceChildren(wrap);
}

// ---------------------------------------------------------------------------
// Start

// Opened from another device: show a sign-out button.
fetch('/api/session').then((r) => r.json()).then(({ remote }) => {
  for (const btn of [$('signout-btn'), $('signout-btn-2')]) {
    btn.hidden = !remote;
    btn.onclick = async () => {
      await fetch('/logout', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      location.replace('/login.html');
    };
  }
}).catch(() => {});

// Show the installed version, pop up an update banner when a newer release is
// out, and let the owner trigger 1-click updates right from the dashboard.
const DISMISSED_UPDATE_KEY = 'pfdDismissedUpdate';
let versionInfo = null;
let updateActionStatus = null;
let updateDialogOpener = null;
let updatePollTimer = null;

function safeHttpsButton(url, label, className = 'button') {
  if (typeof url !== 'string' || !url.startsWith('https://')) return null;
  return h('a', { href: url, target: '_blank', rel: 'noopener noreferrer', class: className, text: label });
}

function stopUpdatePoll() {
  if (updatePollTimer) {
    clearTimeout(updatePollTimer);
    updatePollTimer = null;
  }
}

async function refreshUpdateActionStatus({ rerenderSettings = false } = {}) {
  if (!status?.capabilities?.inAppUpdates) return null;
  try {
    cache.delete('/api/updates/status');
    const res = await api('/api/updates/status');
    updateActionStatus = res?.updates ?? null;
    const updSection = $('updates-section');
    if (updSection && (rerenderSettings || !updSection.hidden)) {
      updSection.hidden = !updateActionStatus;
      if (updateActionStatus) renderUpdatesSection(updateActionStatus);
    }
    if (versionInfo) applyVersionInfo(versionInfo);
    return updateActionStatus;
  } catch {
    return null;
  }
}

function buildUpdateGuide(v) {
  const method = v.installMethod || (v.cloudHost ? 'cloud' : 'local');
  const releaseUrl = v.url || v.releasesUrl;
  const actionsUrl = v.syncWorkflowUrl || v.syncActionsUrl;
  const links = [];
  let summary = '';
  let steps = '';
  let command = null;

  if (method === 'cloudflare') {
    summary = 'Update your copy on GitHub so Cloudflare Workers rebuilds and deploys it.';
    steps = `On GitHub, open ${v.deployRepo || 'your copy of this repository'}, go to Actions, choose "Sync upstream updates (PR)" and click Run workflow. Then merge the pull request it opens. If you made your copy with GitHub's Fork button, you can click Sync fork → Update branch instead. Cloudflare rebuilds automatically while keeping your database intact.`;
    if (actionsUrl) links.push({ url: actionsUrl, label: 'Open GitHub Actions', primary: true });
    if (v.deployRepoUrl) links.push({ url: v.deployRepoUrl, label: 'Open GitHub repo', primary: !actionsUrl });
    if (v.manageUrl) links.push({ url: v.manageUrl, label: 'Open Cloudflare', primary: links.length === 0 });
  } else if (method === 'desktop') {
    summary = 'Download the latest installer from GitHub Releases to update the desktop app.';
    steps = 'Download the newest installer for your computer and install it over this copy. Your private data folder and settings stay untouched.';
    if (releaseUrl) links.push({ url: releaseUrl, label: `Download v${v.latest}`, primary: true });
  } else if (method === 'render') {
    summary = 'Redeploy from your Render dashboard to pick up the new release.';
    steps = 'Open your service on Render and click Manual Deploy → Deploy latest commit. Your saved disk and settings stay intact.';
    if (v.manageUrl) links.push({ url: v.manageUrl, label: 'Open Render', primary: true });
    if (v.deployRepoUrl) links.push({ url: v.deployRepoUrl, label: 'Open GitHub repo', primary: false });
  } else if (method === 'railway') {
    summary = 'Sync your GitHub fork so Railway rebuilds with the new release.';
    steps = v.deployRepo
      ? `Open ${v.deployRepo} on GitHub and click Sync fork → Update branch (or run its Sync upstream workflow under Actions). Railway rebuilds automatically while keeping your /app/data volume.`
      : 'Open your fork on GitHub and click Sync fork → Update branch. Railway rebuilds automatically while keeping your /app/data volume.';
    if (v.deployRepoUrl) links.push({ url: v.deployRepoUrl, label: 'Sync on GitHub', primary: true });
    if (actionsUrl) links.push({ url: actionsUrl, label: 'Open GitHub Actions', primary: false });
    if (v.manageUrl) links.push({ url: v.manageUrl, label: 'Open Railway', primary: links.length === 0 });
  } else if (method === 'fly') {
    summary = 'Pull the new release and redeploy to Fly.io.';
    steps = 'In a terminal inside the app folder, pull the newest release and run fly deploy. Your Fly volume stays untouched.';
    command = 'git pull && fly deploy';
    if (v.manageUrl) links.push({ url: v.manageUrl, label: 'Open Fly.io', primary: false });
  } else if (method === 'docker') {
    summary = 'Run ./update.sh in the app folder to rebuild and restart Docker.';
    steps = 'In a terminal inside the app folder on your computer or server, run ./update.sh (or git pull && docker compose up -d --build). If you started the ready-made image with docker run instead, see docs/UPDATING.md. Your Docker volume and .env stay untouched.';
    command = './update.sh';
  } else if (v.cloudHost) {
    summary = `Redeploy the app from your ${v.cloudHost} dashboard.`;
    steps = `Open your ${v.cloudHost} dashboard to redeploy the newest release. Your data and settings are kept.`;
    if (v.manageUrl) links.push({ url: v.manageUrl, label: `Open ${v.cloudHost}`, primary: true });
  } else {
    summary = 'Run ./update.sh in the app folder to install the update.';
    steps = 'Open a terminal in the app folder and run ./update.sh. It downloads the release, updates dependencies, saves a database backup before any schema change, and restarts the background service if installed.';
    command = './update.sh';
  }

  return { summary, steps, command, links, releaseUrl };
}

function buildCommandRow(command) {
  const copyBtn = h('button', {
    type: 'button',
    class: 'small',
    text: 'Copy command',
    onclick: async () => {
      const ok = await copyText(command);
      showMessage(ok ? `Copied "${command}" to clipboard.` : 'Could not copy automatically — select the command and copy it.', !ok);
    },
  });
  return h('div', { class: 'update-cmd' }, h('code', { text: command }), copyBtn);
}

function closeUpdateDialog() {
  stopUpdatePoll();
  const dlg = $('update-dlg');
  if (dlg?.open) {
    dlg.returnValue = '';
    dlg.close();
  }
  const opener = updateDialogOpener;
  updateDialogOpener = null;
  if (opener && opener.isConnected && typeof opener.focus === 'function') {
    opener.focus();
  }
}

function pollUntilVersionLive(targetVersion, progressEl, { intervalMs = 2500, maxWaitMs = 120_000, label = 'Waiting for the new version to come online…' } = {}) {
  stopUpdatePoll();
  const deadline = Date.now() + maxWaitMs;
  const tick = async () => {
    try {
      const res = await fetch('/api/version', { cache: 'no-store' });
      if (res.ok) {
        const next = await res.json();
        if (next?.current && next.current === targetVersion) {
          progressEl.className = 'update-progress ok';
          progressEl.replaceChildren(h('strong', { text: `Version ${targetVersion} is now running. Reloading…` }));
          setTimeout(() => location.reload(), 600);
          return;
        }
      }
    } catch {
      // Expected briefly while local service restarts.
    }
    if (Date.now() < deadline) {
      updatePollTimer = setTimeout(tick, intervalMs);
    } else {
      progressEl.className = 'update-progress';
      progressEl.replaceChildren(
        h('span', { text: `${label} Still deploying — you can close this window and reload in a minute.` }),
        h('button', { type: 'button', class: 'small', text: 'Reload now', onclick: () => location.reload() })
      );
    }
  };
  updatePollTimer = setTimeout(tick, intervalMs);
}

function openUpdateDialog(v = versionInfo, openerEl = null) {
  if (!v?.updateAvailable) return;
  const dlg = $('update-dlg');
  if (!dlg) return;
  stopUpdatePoll();
  if (openerEl && !dlg.contains(openerEl)) {
    updateDialogOpener = openerEl;
  } else if (document.activeElement && document.activeElement !== document.body && !dlg.contains(document.activeElement)) {
    updateDialogOpener = document.activeElement;
  }
  const guide = buildUpdateGuide(v);
  const canApply = Boolean(updateActionStatus?.canApply);
  const applyMode = updateActionStatus?.applyMode || 'none';
  $('update-dlg-title').textContent = `Update to version ${v.latest}`;

  const bodyNodes = [
    h('p', { class: 'muted', text: `Installed: v${v.current} → Latest: v${v.latest}. Your data and settings are kept, and a backup is saved before any database change.` }),
  ];

  const progressEl = h('div', { id: 'update-progress', class: 'update-progress', role: 'status', 'aria-live': 'polite', hidden: true });

  if (canApply && applyMode === 'local_git') {
    bodyNodes.push(
      h('p', {
        text: updateActionStatus.local?.canAutoRestart
          ? `Click Update to v${v.latest} below to save a backup, download the release directly from the parent repository, install packages, and restart your dashboard automatically.`
          : `Click Update to v${v.latest} below to save a backup, download the release directly from the parent repository, and install updated packages. You will just need to restart the app afterward.`,
      }),
      progressEl
    );
  } else if (canApply && applyMode === 'github_sync') {
    bodyNodes.push(
      h('p', {
        text: `Click Update to v${v.latest} below to sync ${updateActionStatus.deployRepo} with the parent repository. Your host will rebuild and deploy the new version automatically while keeping your database intact.`,
      }),
      progressEl
    );
  } else {
    bodyNodes.push(h('p', { text: guide.steps }));
    if (guide.command) bodyNodes.push(buildCommandRow(guide.command));
    if (updateActionStatus?.github?.supported && !updateActionStatus?.github?.configured) {
      bodyNodes.push(
        h('p', { class: 'muted' },
          'Want 1-click updates inside the app next time? ',
          h('button', {
            type: 'button',
            class: 'link-btn',
            id: 'update-dlg-setup-github',
            text: 'Connect GitHub under Banks & sync → Updates',
            onclick: () => {
              closeUpdateDialog();
              location.hash = '#/settings';
              setTimeout(() => $('updates-section')?.scrollIntoView?.({ behavior: reduceMotion() ? 'auto' : 'smooth', block: 'start' }), 150);
            },
          }),
          '.'
        )
      );
    }
  }
  $('update-dlg-body').replaceChildren(...bodyNodes);

  const actionNodes = [];
  if (canApply) {
    const applyBtn = h('button', {
      type: 'button',
      id: 'update-apply-btn',
      class: 'primary',
      text: `Update to v${v.latest}`,
      onclick: async () => {
        applyBtn.disabled = true;
        applyBtn.classList.add('busy');
        progressEl.hidden = false;
        progressEl.className = 'update-progress';
        progressEl.replaceChildren(
          h('span', {
            text: applyMode === 'local_git'
              ? `Backing up database and downloading v${v.latest}…`
              : `Syncing ${updateActionStatus.deployRepo} on GitHub…`,
          })
        );
        try {
          const res = await apiWithStepUp(
            '/api/updates/apply',
            { confirm: true },
            { actionPhrase: `install version ${v.latest}` }
          );
          if (res.updates) {
            updateActionStatus = res.updates;
            const updSection = $('updates-section');
            if (updSection && !updSection.hidden) renderUpdatesSection(res.updates);
          }
          progressEl.className = 'update-progress ok';
          const nodes = [h('strong', { text: res.message || `Updated to version ${v.latest}.` })];
          if (res.detailsUrl && res.detailsUrl.startsWith('https://')) {
            nodes.push(h('a', { href: res.detailsUrl, target: '_blank', rel: 'noopener noreferrer', text: 'View progress on GitHub' }));
          }
          progressEl.replaceChildren(...nodes);
          if (res.alreadyUpToDate) {
            await checkForUpdatesNow(null);
            applyBtn.hidden = true;
          } else if (res.mode === 'local_git' && res.restarted) {
            applyBtn.hidden = true;
            pollUntilVersionLive(v.latest, progressEl, { intervalMs: 2000, maxWaitMs: 90_000, label: 'Waiting for the dashboard to finish restarting…' });
          } else if (res.mode === 'github_sync') {
            applyBtn.hidden = true;
            pollUntilVersionLive(v.latest, progressEl, { intervalMs: 5000, maxWaitMs: 180_000, label: 'Waiting for your cloud host to finish deploying…' });
          } else {
            applyBtn.hidden = true;
          }
        } catch (err) {
          applyBtn.disabled = false;
          applyBtn.classList.remove('busy');
          if (err?.cancelled) {
            progressEl.hidden = true;
            return;
          }
          progressEl.className = 'update-progress warn';
          const nodes = [h('span', { text: err?.message || 'Could not apply the update.' })];
          if (err?.detailsUrl && err.detailsUrl.startsWith('https://')) {
            nodes.push(h('a', { href: err.detailsUrl, target: '_blank', rel: 'noopener noreferrer', text: 'Open GitHub' }));
          }
          progressEl.replaceChildren(...nodes);
        }
      },
    });
    actionNodes.push(applyBtn);
  }

  for (const item of guide.links) {
    const btn = safeHttpsButton(item.url, item.label, !canApply && item.primary ? 'button primary' : 'button');
    if (btn) actionNodes.push(btn);
  }
  const notesAlreadyLinked = guide.links.some((item) => item.url === guide.releaseUrl);
  if (guide.releaseUrl && !notesAlreadyLinked) {
    const notesBtn = safeHttpsButton(guide.releaseUrl, 'See what\'s new', 'button');
    if (notesBtn) actionNodes.push(notesBtn);
  }
  actionNodes.push(h('button', { type: 'button', id: 'update-close-btn', class: 'ghost', text: 'Close', onclick: () => closeUpdateDialog() }));
  $('update-dlg-actions').replaceChildren(...actionNodes);

  if (!dlg.open) dlg.showModal();
  (dlg.querySelector('.actions button.primary, .actions a.primary, .update-cmd button, .actions a, .actions button'))?.focus();
}

$('update-dlg')?.addEventListener('cancel', (e) => {
  e.preventDefault();
  closeUpdateDialog();
});

function renderUpdatesSection(u) {
  const host = $('updates-panel');
  if (!host || !u) return;

  const currentVer = u.currentVersion || versionInfo?.current || '—';
  const latestVer = u.latestVersion || versionInfo?.latest || null;
  const hasUpdate = Boolean(u.updateAvailable && latestVer);

  const badgeText = u.canApply
    ? (u.applyMode === 'local_git' ? '1-click local updates ready' : '1-click cloud updates ready')
    : (u.github?.supported ? 'Manual updates (connect GitHub for 1-click)' : 'Manual updates');

  const actionBtns = [];
  if (hasUpdate) {
    actionBtns.push(
      h('button', {
        type: 'button',
        id: 'updates-panel-apply',
        class: 'primary small',
        text: u.canApply ? `Update to v${latestVer}` : `How to update to v${latestVer}`,
        onclick: (e) => openUpdateDialog(versionInfo || {
          current: currentVer,
          latest: latestVer,
          updateAvailable: true,
          installMethod: u.installMethod,
          cloudHost: u.cloudHost,
          deployRepo: u.deployRepo,
          deployRepoUrl: u.deployRepoUrl,
          syncActionsUrl: u.syncActionsUrl,
          syncWorkflowUrl: u.syncWorkflowUrl,
        }, e.currentTarget),
      })
    );
  }
  actionBtns.push(
    h('button', {
      type: 'button',
      class: 'ghost small',
      text: 'Check for updates',
      onclick: (e) => checkForUpdatesNow(e.currentTarget),
    })
  );

  const wrap = h('div', { class: 'updates-panel' },
    h('div', { class: 'updates-status-row' },
      h('div', {},
        h('h2', { text: 'Dashboard updates' }),
        h('div', { class: 'updates-status-meta' },
          h('span', {
            class: 'muted',
            text: hasUpdate
              ? `Version ${currentVer} installed · Version ${latestVer} available`
              : `Version ${currentVer} installed`,
          }),
          h('span', { class: `updates-badge${u.canApply ? ' ready' : ''}`, text: badgeText }),
        ),
      ),
      h('div', { class: 'update-card-actions' }, ...actionBtns),
    )
  );

  if (u.local?.supported && !u.local?.eligible && u.local?.reason) {
    wrap.append(h('p', { class: 'muted', text: u.local.reason }));
  }

  if (u.github?.lastSyncAt && u.github?.lastSyncVersion) {
    wrap.append(
      h('p', {
        class: 'muted',
        text: `Last in-app update triggered for v${u.github.lastSyncVersion} on ${new Date(u.github.lastSyncAt).toLocaleString()}.`,
      })
    );
  }

  if (u.github?.supported) {
    if (u.github.managedByEnv) {
      wrap.append(
        h('p', {
          class: 'muted',
          text: `1-click cloud updates are configured via the GITHUB_UPDATE_TOKEN environment secret${u.deployRepo ? ` for ${u.deployRepo}` : ''}.`,
        })
      );
    } else {
      const repoInput = h('input', {
        type: 'text',
        id: 'upd-gh-repo',
        value: u.deployRepo || '',
        placeholder: 'yourname/personal-finance-dashboard',
        autocomplete: 'off',
        maxlength: 140,
        required: true,
      });
      const tokenInput = h('input', {
        type: 'password',
        id: 'upd-gh-token',
        autocomplete: 'off',
        placeholder: u.github.tokenSaved ? 'Enter a new token to replace the saved one' : 'github_pat_...',
        maxlength: 255,
        required: !u.github.tokenSaved,
      });
      const ghForm = h('form', {
        id: 'upd-gh-form',
        class: 'entry-form',
        onsubmit: async (e) => {
          e.preventDefault();
          const submitBtn = ghForm.querySelector('button[type="submit"]');
          await busy(submitBtn, async () => {
            try {
              const res = await apiWithStepUp(
                '/api/updates/github',
                { deployRepo: repoInput.value, token: tokenInput.value },
                { actionPhrase: 'save your GitHub update token' }
              );
              tokenInput.value = '';
              updateActionStatus = res.updates;
              showMessage('GitHub 1-click updates connected.');
              renderUpdatesSection(res.updates);
              if (versionInfo) applyVersionInfo(versionInfo);
            } catch (err) {
              if (!err?.cancelled) showMessage(err.message, true);
            }
          });
        },
      },
        h('label', { class: 'field wide' }, 'Your fork / deploy repository (owner/repo)', repoInput),
        h('label', { class: 'field wide' }, 'GitHub personal access token (write-only)', tokenInput),
        h('div', { class: 'wide actions' },
          h('button', { type: 'submit', class: 'primary', text: u.github.tokenSaved ? 'Save changes' : 'Save & verify' }),
          u.github.tokenSaved ? h('button', {
            type: 'button',
            id: 'upd-gh-remove',
            class: 'ghost danger',
            text: 'Remove token',
            onclick: async () => {
              const ok = await ask({
                title: 'Remove GitHub update token?',
                text: 'Your dashboard will still notify you of new releases, and you can always update manually on GitHub or reconnect later.',
                ok: 'Remove token',
                danger: true,
              });
              if (!ok) return;
              try {
                const res = await apiWithStepUp(
                  '/api/updates/github/remove',
                  { confirm: true },
                  { actionPhrase: 'remove your GitHub update token' }
                );
                updateActionStatus = res.updates;
                showMessage('GitHub update token removed.');
                renderUpdatesSection(res.updates);
                if (versionInfo) applyVersionInfo(versionInfo);
              } catch (err) {
                if (!err?.cancelled) showMessage(err.message, true);
              }
            },
          }) : null,
        ),
      );

      const details = h('details', { class: 'disclosure', open: !u.canApply },
        h('summary', {},
          u.github.configured
            ? `GitHub 1-click updates connected (${u.deployRepo})`
            : 'Set up 1-click cloud updates with GitHub'
        ),
        h('p', { class: 'muted' },
          'Optional: save a ',
          h('a', {
            href: 'https://github.com/settings/personal-access-tokens/new',
            target: '_blank',
            rel: 'noopener noreferrer',
            text: 'fine-grained GitHub token',
          }),
          ' scoped only to your fork repository with Contents (Read & write) — or Actions (Read & write) to run the sync workflow. The token is write-only and never returned to the browser or included in backups.'
        ),
        ghForm
      );
      wrap.append(details);
    }
  }

  host.replaceChildren(wrap);
}

function applyVersionInfo(v, { revealBanner = false } = {}) {
  versionInfo = v;
  const versionLine = $('version-line');
  const checkBtn = $('check-updates-btn');
  const pill = $('update-pill');
  const pill2 = $('update-pill-2');
  const banner = $('update-banner');
  const note = $('update-note');

  if (!v?.current) {
    if (checkBtn) checkBtn.hidden = true;
    return;
  }

  if (versionLine) {
    versionLine.textContent = v.updateAvailable
      ? `Version ${v.current} installed (version ${v.latest} available).`
      : `Version ${v.current}${v.checking ? ' installed.' : ''}`;
  }
  if (checkBtn) {
    checkBtn.hidden = !v.checking;
  }

  if (!v.updateAvailable) {
    if (pill) pill.hidden = true;
    if (pill2) pill2.hidden = true;
    if (banner) banner.hidden = true;
    if (note) note.hidden = true;
    return;
  }

  const guide = buildUpdateGuide(v);
  const canApply = Boolean(updateActionStatus?.canApply);
  const bannerSummary = canApply
    ? (updateActionStatus.applyMode === 'local_git'
        ? 'Click Update now to back up your data and install automatically.'
        : `Click Update now to sync ${updateActionStatus.deployRepo} and redeploy automatically.`)
    : guide.summary;

  for (const badge of [pill, pill2]) {
    if (!badge) continue;
    badge.hidden = false;
    badge.textContent = `Update v${v.latest}`;
    badge.onclick = (e) => {
      e.preventDefault();
      $('more-sheet')?.hidePopover?.();
      openUpdateDialog(v, e.currentTarget);
    };
  }

  let dismissedVersion = null;
  try { dismissedVersion = localStorage.getItem(DISMISSED_UPDATE_KEY); } catch { dismissedVersion = null; }
  if (revealBanner) {
    try { localStorage.removeItem(DISMISSED_UPDATE_KEY); } catch { /* ignore */ }
    dismissedVersion = null;
  }

  if (banner) {
    $('update-banner-msg').replaceChildren(
      h('strong', { text: `Version ${v.latest} is available. ` }),
      bannerSummary
    );
    const openBtn = $('update-banner-open');
    openBtn.textContent = canApply ? 'Update now' : 'How to update';
    openBtn.onclick = (e) => openUpdateDialog(v, e.currentTarget);
    const dismissBtn = $('update-banner-dismiss');
    dismissBtn.setAttribute('aria-label', `Dismiss update notice for version ${v.latest}`);
    dismissBtn.onclick = () => {
      try { localStorage.setItem(DISMISSED_UPDATE_KEY, String(v.latest)); } catch { /* ignore */ }
      banner.hidden = true;
    };
    banner.hidden = dismissedVersion === String(v.latest);
  }

  if (note) {
    const cardNodes = [
      h('div', {},
        h('strong', { text: `Version ${v.latest} is available. ` }),
        canApply ? bannerSummary : guide.steps,
        ' Your data and settings are kept, and a backup is saved first.'
      ),
    ];
    if (!canApply && guide.command) cardNodes.push(buildCommandRow(guide.command));
    const cardActions = [];
    if (canApply) {
      cardActions.push(
        h('button', {
          type: 'button',
          class: 'primary small',
          text: `Update to v${v.latest}`,
          onclick: (e) => openUpdateDialog(v, e.currentTarget),
        })
      );
    }
    for (const item of guide.links) {
      const btn = safeHttpsButton(item.url, item.label, !canApply && item.primary ? 'button primary small' : 'button small');
      if (btn) cardActions.push(btn);
    }
    const notesAlreadyLinked = guide.links.some((item) => item.url === guide.releaseUrl);
    if (guide.releaseUrl && !notesAlreadyLinked) {
      const link = safeHttpsButton(guide.releaseUrl, 'See what\'s new', 'button small');
      if (link) cardActions.push(link);
    }
    if (cardActions.length) cardNodes.push(h('div', { class: 'update-card-actions' }, ...cardActions));
    note.replaceChildren(...cardNodes);
    note.hidden = false;
  }
}

async function checkForUpdatesNow(button = $('check-updates-btn')) {
  const run = async () => {
    try {
      const res = await fetch('/api/version?refresh=1', { cache: 'no-store' });
      if (!res.ok) throw new Error('Could not check for updates right now.');
      const v = await res.json();
      await refreshUpdateActionStatus({ rerenderSettings: true });
      applyVersionInfo(v, { revealBanner: true });
      if (v.updateAvailable) {
        showMessage(`Version ${v.latest} is available.`);
      } else if (v.lastCheckOk === false) {
        showMessage(v.checkError || 'Could not reach GitHub to check for updates right now. Try again in a moment.', true);
      } else if (v.current) {
        showMessage(`You are up to date (version ${v.current}).`);
      }
    } catch (err) {
      showMessage(err.message || 'Could not check for updates right now.', true);
    }
  };
  return button ? busy(button, run) : run();
}

if ($('check-updates-btn')) {
  $('check-updates-btn').onclick = (e) => checkForUpdatesNow(e.currentTarget);
}

fetch('/api/version', { cache: 'no-store' }).then((r) => (r.ok ? r.json() : null)).then((v) => {
  if (v) applyVersionInfo(v);
}).catch(() => {});

window.addEventListener('hashchange', () => route());
let resizeTimer;
let lastWidth = window.innerWidth;
window.addEventListener('resize', () => {
  if (window.innerWidth === lastWidth) return; // phones fire resize on scroll
  lastWidth = window.innerWidth;
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => {
    const view = parseHash().view;
    if (view === 'credit') drawCreditTrend();
    else if (['overview', 'reports', 'interest'].includes(view) && !editing) route();
  }, 300);
});

// ---------------------------------------------------------------------------
// Phone PWA support: shell-only service worker + "Put it on your phone" guide

const PHONE_GUIDE_DISMISSED_KEY = 'pfd-phone-guide-dismissed';
let deferredInstallPrompt = null;

function isStandaloneApp() {
  return Boolean(
    window.matchMedia?.('(display-mode: standalone)')?.matches ||
    window.matchMedia?.('(display-mode: fullscreen)')?.matches ||
    window.navigator?.standalone === true
  );
}

function initPhonePwa() {
  if (window.__demo) return;

  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  }

  const banner = $('phone-install-banner');
  const openBtn = $('phone-install-open');
  const dismissBtn = $('phone-install-dismiss');
  const dlg = $('phone-guide-dlg');
  const closeBtn = $('phone-guide-close');
  const okBtn = $('phone-guide-ok');
  const nativeBtn = $('phone-guide-install-btn');
  if (!banner || !dlg) return;

  const updateVisibility = () => {
    let dismissed = false;
    try { dismissed = localStorage.getItem(PHONE_GUIDE_DISMISSED_KEY) === '1'; } catch { /* ignore */ }
    const isPhoneWidth = window.matchMedia?.('(max-width: 720px)')?.matches;
    banner.hidden = dismissed || isStandaloneApp() || !isPhoneWidth;
  };

  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferredInstallPrompt = e;
    if (nativeBtn) nativeBtn.hidden = false;
    updateVisibility();
  });

  window.addEventListener('appinstalled', () => {
    deferredInstallPrompt = null;
    if (nativeBtn) nativeBtn.hidden = true;
    banner.hidden = true;
  });

  let guideOpener = null;
  const closeGuide = () => {
    if (dlg.open) dlg.close();
    const target = guideOpener;
    guideOpener = null;
    if (target && target.isConnected && !target.closest('[hidden]')) target.focus();
  };
  openBtn?.addEventListener('click', (e) => {
    guideOpener = e.currentTarget;
    if (nativeBtn) nativeBtn.hidden = !deferredInstallPrompt;
    dlg.showModal();
    (nativeBtn && !nativeBtn.hidden ? nativeBtn : okBtn || closeBtn)?.focus();
  });
  closeBtn?.addEventListener('click', closeGuide);
  okBtn?.addEventListener('click', closeGuide);
  dlg.addEventListener('close', () => {
    const target = guideOpener;
    guideOpener = null;
    if (target && target.isConnected && !target.closest('[hidden]')) target.focus();
  });
  nativeBtn?.addEventListener('click', async () => {
    if (!deferredInstallPrompt) return;
    deferredInstallPrompt.prompt();
    try { await deferredInstallPrompt.userChoice; } catch { /* ignore */ }
    deferredInstallPrompt = null;
    nativeBtn.hidden = true;
    closeGuide();
  });
  dismissBtn?.addEventListener('click', () => {
    try { localStorage.setItem(PHONE_GUIDE_DISMISSED_KEY, '1'); } catch { /* ignore */ }
    banner.hidden = true;
  });

  window.matchMedia?.('(max-width: 720px)')?.addEventListener?.('change', updateVisibility);
  window.matchMedia?.('(display-mode: standalone)')?.addEventListener?.('change', updateVisibility);
  updateVisibility();
}

initPhonePwa();

(async () => {
  try {
    await Promise.all([loadStatus(), loadMeta(), loadExperienceMode().then(() => loadLayout())]);
    if (status?.capabilities?.inAppUpdates) {
      refreshUpdateActionStatus().catch(() => {});
    }
    // A bank link waiting to finish belongs to the real data: leave it alone here.
    if (SampleData.active) return await route();
    // H2: resume any in-page link completion saved in sessionStorage across a
    // reload or a forced sign-in redirect.
    const pendingComplete = readPendingComplete();
    if (pendingComplete) {
      deliverPendingLinkComplete(pendingComplete);
    }
    // Returning from a bank's own login page (OAuth redirect, only used when
    // a redirect address is configured): resume the Link session we started.
    let saved = null;
    try { saved = JSON.parse(localStorage.getItem('plaidLink') || 'null'); } catch { saved = null; }
    if (saved && saved.linkToken && new URLSearchParams(location.search).has('oauth_state_id')) {
      await startEmbeddedLink(saved, { receivedRedirectUri: location.href });
    }
    await route();
  } catch (err) {
    showMessage(err.message, true);
  }
})();
