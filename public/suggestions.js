// "To approve" on the Categories page: changes an AI app suggested, each with
// a before and after. Nothing changes until Approve is pressed, and what was
// approved can be undone. Uses the helpers in app.js and categories.js, so
// nothing here may run until a page is shown.
//
// Names, reasons and notes come from AI apps and banks: always `text`, never HTML.

/** What one suggested change does, in words. */
function suggestedChangeText({ before, after }) {
  const parts = [];
  if ('category' in after) parts.push(`${categoryName(before.category)} → ${categoryName(after.category)}`);
  if ('merchant_name' in after) parts.push(`now called “${after.merchant_name}”`);
  if ('note' in after) parts.push(`note: “${after.note}”${before.note ? ` (replaces “${before.note}”)` : ''}`);
  return parts.join(', ');
}

const SUGGESTION_STATES = {
  done: 'Already done',
  changed: 'You changed this since, so it is left alone',
  gone: 'This transaction is no longer here',
};

function suggestedTransactions(s) {
  const boxes = [];
  const list = h('ul', { class: 'fix-changes sg-changes' }, s.items.map((i) => {
    const ready = i.state === 'ready';
    const box = h('input', { type: 'checkbox', checked: ready, disabled: !ready, value: i.id });
    if (ready) boxes.push(box);
    return h('li', {}, h('label', { class: ready ? '' : 'muted' }, box, h('span', {},
      i.name ? h('span', {}, h('b', { text: i.name }), ` ${shortDate(i.date)} · ${money(i.amount_cents, i.currency)} · ${i.account_name}`) : null,
      h('small', { class: 'sg-after', text: ready ? suggestedChangeText(i) : SUGGESTION_STATES[i.state] }),
      ready && i.category_by_hand ? h('small', { class: 'muted', text: 'You chose the current category yourself.' }) : null)));
  }));
  return { list, boxes };
}

function suggestedRule(p) {
  if (!p) return h('p', { class: 'muted', text: 'This rule can no longer be used, because something it needs is gone.' });
  return h('div', { class: 'fix-effect' },
    h('p', { text: p.will_change
      ? `${plural(p.will_change, 'past transaction')} will change, and new ones from now on.`
      : 'Past transactions already look like this. New ones will too.' }),
    p.replaces ? h('p', { class: 'muted', text: `Replaces your rule: ${p.replaces}.` }) : null,
    p.kept_by_hand ? h('p', { class: 'muted', text: `${plural(p.kept_by_hand, 'transaction')} you set by hand will stay.` }) : null,
    p.changes.length ? h('ul', { class: 'fix-changes sg-changes' }, p.changes.map((c) => h('li', {},
      h('span', {}, h('b', { text: c.before.name }), ` ${shortDate(c.date)} · ${money(c.amount_cents, c.currency)}`),
      h('small', { class: 'sg-after', text: [
        c.before.category !== c.after.category ? `${c.before.category} → ${c.after.category}` : null,
        c.before.name !== c.after.name ? `now called “${c.after.name}”` : null,
      ].filter(Boolean).join(', ') })))) : null,
    p.will_change > p.changes.length ? h('p', { class: 'muted', text: `and ${(p.will_change - p.changes.length).toLocaleString()} more` }) : null);
}

function suggestionCard(s) {
  const isRule = s.kind === 'rule';
  const { list, boxes } = isRule ? { list: suggestedRule(s.effect), boxes: [] } : suggestedTransactions(s);
  const ticked = () => boxes.filter((b) => b.checked).map((b) => Number(b.value));
  const approve = h('button', { type: 'button', class: 'small primary' });
  const update = () => {
    const n = ticked().length;
    approve.textContent = isRule ? 'Approve rule' : n ? `Approve ${plural(n, 'change')}` : 'Approve';
    approve.disabled = isRule ? !s.effect : !n;
  };
  for (const b of boxes) b.addEventListener('change', update);
  update();
  const send = (button, action, body, after) => busy(button, async () => {
    try {
      await after(await api(`/api/suggestions/${s.id}/${action}`, body));
    } catch (err) {
      // Something moved on meanwhile: show how things are now.
      await refreshAfterFix();
      showMessage(err.message, true);
    }
  });
  approve.onclick = () => send(approve, 'approve', isRule ? {} : { transaction_ids: ticked() }, fixedMessage);
  return h('li', { class: 'sg-card', 'data-suggestion': s.id },
    h('div', { class: 'fix-row-text' },
      h('strong', { text: s.title }),
      h('span', { class: 'muted', text: `${s.app_name} suggested this · ${relativeSyncText(s.created_at)}` }),
      s.reason ? h('span', { class: 'sg-reason', text: `It says: “${s.reason}”` }) : null),
    list,
    h('div', { class: 'fix-row-actions' }, approve,
      h('button', {
        type: 'button', class: 'small ghost', text: 'Dismiss', 'aria-label': `Dismiss: ${s.title}`,
        onclick: (e) => send(e.currentTarget, 'dismiss', {}, async () => { await refreshAfterFix(); showMessage('Dismissed. Nothing changed.'); }),
      })));
}

function drawSuggestions(waiting) {
  $('ct-suggestions-section').hidden = !waiting.length;
  $('ct-suggestions').replaceChildren(...waiting.map(suggestionCard));
}

// ---------------------------------------------------------------------------
// The switch, under Banks & sync, Connect an AI app

function renderSuggestionSwitch(s) {
  const on = Boolean(s.suggestions);
  return h('div', { id: 'ai-suggest', class: 'mcp-block' },
    h('div', { class: 'mcp-head' },
      h('div', { class: 'mcp-head-title' }, h('h3', { text: 'Let AI apps suggest changes' }),
        h('span', { class: `mcp-state-badge${on ? ' on' : ''}`, text: on ? 'On' : 'Off' })),
      h('button', {
        id: 'ai-suggest-toggle', type: 'button', class: 'small', disabled: mcpUi.busy ? '' : null, 'aria-pressed': String(on),
        text: on ? 'Turn off suggestions' : 'Allow suggestions', onclick: () => toggleSuggestions(s),
      })),
    h('p', { class: 'muted', style: 'font-size:13.5px', text: on
      ? 'Ask your AI app to sort transactions, for example "mark these as groceries". Its suggestions wait on your Categories page. Nothing changes until you approve it there, and you can undo it.'
      : 'With this on, you can say "mark these as groceries" and approve the result on your Categories page. Nothing changes until you do. AI apps can suggest categories, shop names, notes and rules, never anything that moves money, deletes data or changes settings.' }),
    on ? h('p', {}, h('a', { href: '#/categories', text: 'Open Categories' })) : null);
}

async function toggleSuggestions(s) {
  if (mcpUi.busy) return;
  const next = !s.suggestions;
  let status = s;
  mcpUi.busy = true;
  mcpUi.error = null;
  mcpUi.notice = null;
  renderMcpSection(s);
  try {
    status = (await apiWithStepUp('/api/mcp/settings', { suggestions: next }, { actionPhrase: 'to change what AI apps may do' })).status;
    mcpSetupStatus = status;
    mcpUi.notice = next
      ? 'AI apps can now suggest changes. If your AI app does not offer it yet, start a new chat or reconnect it.'
      : 'AI apps can no longer suggest changes. Any that are waiting stay on your Categories page.';
    mcpUi.focusTargetId = 'mcp-notice';
  } catch (err) {
    mcpUi.error = err?.cancelled ? 'No changes were made.' : (err?.message || 'Could not save that.');
    mcpUi.focusTargetId = 'mcp-error';
  }
  mcpUi.busy = false;
  renderMcpSection(status);
}
