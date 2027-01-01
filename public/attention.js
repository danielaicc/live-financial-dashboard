// Needs attention: up to three things worth acting on, next to net worth on
// the Overview. Loaded before app.js and uses its helpers ($, h, api, ask, ...),
// so nothing here may run until a page is shown.

const ATTENTION_SHOWN = 3;
const ATTENTION_ICONS = { bill_due: 'calendar', low_balance: 'alert', bank: 'sync', price_rise: 'interest', budget: 'budget', card_limit: 'cards', large_charge: 'info', backup: 'alert', bank_files: 'file', suggestion: 'check' };
const attentionState = { expanded: false, seq: 0 };

/** The panel covers everything, so it only shows with "All" picked. */
const loadAttention = (scope) => (scope === 'all' && meta.accounts.length ? api('/api/attention').catch(() => null) : Promise.resolve(null));

function drawAttention(a) {
  attentionState.seq++;
  const box = $('ov-attention');
  box.dataset.empty = String(!a);
  box.hidden = panelHidden('attention') || (!a && !editing);
  if (!a) return;
  if (a.items.length <= ATTENTION_SHOWN) attentionState.expanded = false;
  const shown = attentionState.expanded ? a.items : a.items.slice(0, ATTENTION_SHOWN);
  const more = a.items.length - ATTENTION_SHOWN;
  $('at-list').replaceChildren(...shown.map(attentionCard));
  $('at-list').hidden = !shown.length;
  $('at-empty').hidden = shown.length > 0;
  $('at-more').hidden = more <= 0;
  $('at-more').textContent = attentionState.expanded ? 'Show fewer' : `Show ${more} more`;
  $('at-more').setAttribute('aria-expanded', String(attentionState.expanded));
  $('at-more').onclick = () => { attentionState.expanded = !attentionState.expanded; drawAttention(a); };
  $('at-restore').hidden = !a.put_away_count;
  $('at-restore').textContent = `Bring back ${a.put_away_count} hidden`;
  $('at-restore').onclick = () => changeAttention('/api/attention/restore', {}, 'Hidden alerts are back.');
  $('at-choose').onclick = () => chooseAlerts(a);
}

function attentionCard(a) {
  const action = a.action.kind === 'sync'
    ? h('button', { type: 'button', class: 'small primary', text: a.action.label, onclick: (e) => syncNow(e.currentTarget) })
    : h('a', { class: 'button small primary', href: a.action.hash, text: a.action.label });
  const back = shortDate(a.snooze_until);
  return h('li', { class: `at-card ${a.level}`, 'data-kind': a.kind },
    icon(ATTENTION_ICONS[a.kind] || 'info'),
    h('div', { class: 'at-text' }, h('strong', { text: a.title }), h('span', { text: a.detail })),
    h('div', { class: 'at-actions' }, action,
      h('button', {
        type: 'button', class: 'small ghost', text: 'Later', 'aria-label': `Remind me later: ${a.title}`, title: `Hide until ${back}`,
        onclick: () => changeAttention('/api/attention/put-away', { key: a.key, snooze: true }, `Hidden until ${back}.`),
      }),
      h('button', {
        type: 'button', class: 'small ghost', text: 'Dismiss', 'aria-label': `Dismiss: ${a.title}`,
        onclick: () => changeAttention('/api/attention/put-away', { key: a.key }, 'Dismissed.'),
      })));
}

/** Saves a change, then redraws just this panel. */
async function changeAttention(path, body, message) {
  try {
    await api(path, body);
    const seq = attentionState.seq;
    const a = await api('/api/attention');
    if (seq !== attentionState.seq || $('ov-attention').hidden) return; // the page moved on meanwhile
    drawAttention(a);
    showMessage(message);
    // The pressed button is gone: keep the keyboard in this panel.
    $('at-title').focus({ preventScroll: true });
  } catch (err) {
    showMessage(err.message, true);
  }
}

async function chooseAlerts(a) {
  const values = await ask({
    title: 'Choose what to be told about',
    fields: [
      ...a.kinds.map((k) => ({ name: k.kind, label: k.label, type: 'checkbox', value: k.on })),
      { name: 'low_limit', label: 'Checking counts as low below', inputmode: 'decimal', value: (a.low_balance_cents / 100).toFixed(2).replace(/\.00$/, '') },
    ],
    ok: 'Save',
    onSubmit: (v) => api('/api/attention/settings', {
      off: a.kinds.filter((k) => !v[k.kind]).map((k) => k.kind),
      low_balance: v.low_limit,
    }),
  });
  if (!values) return;
  showMessage('Saved.');
  await route();
}
