// Fixing categories, shop names and notes, "always do this" rules, the list
// of transactions worth checking, and transactions typed in by hand.
// Uses the helpers in app.js (h, api, money, showMessage, ...), which loads
// right after this file.

/** The menu label for a category code, e.g. "Groceries". */
function categoryName(code) {
  if (!code) return 'Uncategorized';
  for (const p of meta.category_options ?? []) {
    if (p.category === code) return code === 'NOT_SPENDING' ? 'Not spending' : p.label;
    const d = p.detailed.find((x) => x.category === code);
    if (d) return /^Other( |$)/.test(d.label) ? `Other: ${p.label.toLowerCase()}` : d.label;
  }
  return category(code);
}

/** What the category column says for a transaction. */
function transactionCategoryText(t) {
  if (t.category_source === 'you' || t.category_source === 'rule') return categoryName(t.category_detailed || t.category_primary);
  if (t.kind === 'interest') return 'Interest';
  if (t.kind === 'fee') return `Fee · ${category((t.category_detailed || '').replace('BANK_FEES_', ''))}`;
  return category(t.category_primary);
}

function categorySelect(current, { empty = 'Choose a category', required = false } = {}) {
  const options = meta.category_options ?? [];
  const known = options.some((p) => p.category === current || p.detailed.some((d) => d.category === current));
  const single = options.filter((p) => !p.detailed.length);
  const select = h('select', { name: 'category', required },
    h('option', { value: '', text: empty }),
    current && !known ? h('option', { value: current, text: category(current) }) : null,
    single.map((p) => h('option', { value: p.category, text: p.label })),
    options.filter((p) => p.detailed.length).map((p) => h('optgroup', { label: p.label },
      p.category === current ? h('option', { value: p.category, text: `${p.label} (general)` }) : null,
      p.detailed.map((d) => h('option', { value: d.category, text: d.label })))));
  select.value = current || '';
  return select;
}

// ---------------------------------------------------------------------------
// One dialog, filled in for each job

let fixDlg = null;

/** Opens a dialog with a title, content and buttons. `onSave` runs on submit; an error stays in the dialog. */
function openFixDialog({ title, sub, body, okLabel = 'Save', onSave, extra = null }) {
  const opener = document.activeElement;
  fixDlg?.remove();
  const error = h('p', { class: 'ask-error', role: 'alert', hidden: true });
  const ok = h('button', { type: 'submit', class: 'primary', text: okLabel });
  const dlg = h('dialog', { class: 'ask fix-dlg', 'aria-labelledby': 'fix-dlg-title' },
    h('form', {
      novalidate: true,
      onsubmit: (e) => {
        e.preventDefault();
        if (ok.disabled) return;
        error.hidden = true;
        busy(ok, async () => {
          try {
            await onSave();
            dlg.close();
          } catch (err) {
            error.textContent = err.message;
            error.hidden = false;
          }
        });
      },
    },
    h('h2', { id: 'fix-dlg-title', text: title }),
    sub ? h('p', { class: 'muted', text: sub }) : null,
    body, error,
    h('div', { class: 'actions' }, extra, h('button', { type: 'button', class: 'ghost', text: 'Cancel', onclick: () => dlg.close() }), ok)));
  dlg.addEventListener('close', () => {
    dlg.remove();
    if (fixDlg === dlg) fixDlg = null;
    if (opener?.isConnected && document.activeElement === document.body) opener.focus();
  });
  dlg.addEventListener('click', (e) => { if (e.target === dlg) dlg.close(); });
  fixDlg = dlg;
  document.body.append(dlg);
  dlg.showModal();
  dlg.querySelector('select, input')?.focus();
  return dlg;
}

/** Shows the page again with the new numbers. */
async function refreshAfterFix() {
  await loadMeta();
  await route();
}

async function fixedMessage(result) {
  const n = result.changed_by_rules;
  await refreshAfterFix();
  showMessage(n ? `Saved. ${plural(n, 'transaction')} updated.` : 'Saved.', false, {
    label: 'Undo',
    run: () => undoFix(result.change_id),
  });
}

async function undoFix(changeId) {
  try {
    await api(`/api/corrections/${changeId}/undo`, {});
    await refreshAfterFix();
    showMessage('Put back as it was.');
  } catch (err) {
    showMessage(err.message, true);
  }
}

// ---------------------------------------------------------------------------
// The rule part: what to look for, and what that would change

/**
 * Fields for "which transactions" plus a live count of past transactions the
 * rule would change. `result()` gives { category, merchant_name } to set.
 */
function ruleEditor(match, { id = null, result }) {
  const field = h('select', {},
    h('option', { value: 'merchant', text: 'The shop is exactly' }),
    h('option', { value: 'description', text: 'The description contains' }));
  field.value = match.match_field;
  const value = h('input', { value: match.match_value, maxlength: 120, autocomplete: 'off' });
  const account = h('select', {}, h('option', { value: '', text: 'Every account' }),
    meta.accounts.map((a) => h('option', { value: a.id, text: a.display_name })));
  account.value = match.account_id ?? '';
  const effect = h('div', { class: 'fix-effect', role: 'status' });

  const read = () => ({ match_field: field.value, match_value: value.value.trim(), account_id: account.value ? Number(account.value) : null });
  let timer = null;
  let seq = 0;
  const show = async () => {
    const mine = ++seq;
    const set = result();
    if (!set.category && !set.merchant_name) {
      effect.replaceChildren(h('p', { class: 'muted', text: 'Pick a category to see what will change.' }));
      return;
    }
    let p;
    try {
      p = await request('/api/category-rules/preview', { id, ...read(), ...set });
    } catch (err) {
      if (mine === seq) effect.replaceChildren(h('p', { class: 'ask-error', text: err.message }));
      return;
    }
    if (mine !== seq) return;
    const line = p.will_change
      ? `${plural(p.will_change, 'past transaction')} will change, and new ones from now on.`
      : p.matched ? 'Past transactions already look like this. New ones will too.' : 'Nothing here matches yet. New ones that do will be sorted for you.';
    effect.replaceChildren(...[
      h('p', {}, h('strong', { text: line })),
      p.kept_by_hand ? h('p', { class: 'muted', text: `${plural(p.kept_by_hand, 'transaction')} you set by hand will stay as you left ${p.kept_by_hand === 1 ? 'it' : 'them'}.` }) : null,
      p.will_change ? h('details', {}, h('summary', { text: 'See which ones' }),
        h('ul', { class: 'fix-changes' }, p.changes.map((c) => h('li', {},
          h('span', {}, h('b', { text: c.before.name }), ` ${shortDate(c.date)} · ${money(c.amount_cents, c.currency)}`),
          h('small', { class: 'muted', text: [
            c.before.category !== c.after.category ? `${c.before.category} → ${c.after.category}` : null,
            c.before.name !== c.after.name ? `now called ${c.after.name}` : null,
          ].filter(Boolean).join(', ') })))),
        p.will_change > p.changes.length ? h('p', { class: 'muted', text: `and ${(p.will_change - p.changes.length).toLocaleString()} more` }) : null) : null,
    ].filter(Boolean));
  };
  const update = () => { clearTimeout(timer); timer = setTimeout(show, 250); };
  for (const el of [field, account]) el.addEventListener('change', update);
  value.addEventListener('input', update);
  const fields = h('div', { class: 'fix-fields' },
    h('label', {}, 'Which transactions', field),
    h('label', {}, 'Text to look for', value),
    h('label', {}, 'In', account));
  return { fields, effect, read, update };
}

// ---------------------------------------------------------------------------
// Fix one transaction

/** The fields to fix one transaction, for the panel and the dialog. `close` closes whichever holds them. */
function fixFields(info, { always = false, close }) {
  const t = info.transaction;
  const current = t.category_detailed || t.category_primary || '';
  const shown = t.merchant_name || t.description;
  const typed = t.source === 'manual';

  const cat = categorySelect(current);
  const name = h('input', { value: t.merchant_name || '', placeholder: t.bank_merchant_name || t.description, maxlength: 80, autocomplete: 'off' });
  const note = h('input', { value: t.note || '', maxlength: 500, placeholder: 'Only you see this', autocomplete: 'off' });
  // An empty name box means "the bank's name".
  const newName = () => { const v = name.value.trim(); return v === (t.bank_merchant_name || '') ? '' : v; };

  const every = h('input', { type: 'checkbox', checked: always });
  const rule = ruleEditor(info.suggested_match, {
    result: () => ({ category: cat.value || undefined, merchant_name: newName() || undefined }),
  });
  const target = info.suggested_match.match_field === 'merchant' ? shown : info.suggested_match.match_value;
  const rulePart = h('div', { class: 'fix-rule', hidden: !always }, rule.effect,
    h('details', {}, h('summary', { text: 'Change what counts as a match' }), rule.fields));
  every.onchange = () => { rulePart.hidden = !every.checked; if (every.checked) rule.update(); };
  cat.addEventListener('change', () => { if (every.checked) rule.update(); });
  name.addEventListener('input', () => { if (every.checked) rule.update(); });

  const corrected = t.category_source !== 'bank' && !typed;
  const bankSays = t.bank_category_primary ? `The bank says ${categoryName(t.bank_category_detailed || t.bank_category_primary)}.` : 'The bank gave no category.';
  if (always) rule.update();
  return {
    body: h('div', { class: 'fix-body' },
      h('label', {}, 'Category', cat),
      typed ? null : h('p', { class: 'muted fix-bank' }, corrected && t.category_source === 'rule' ? 'Set by one of your rules. ' : '', bankSays, ' ',
        corrected ? h('button', {
          type: 'button', class: 'link-btn', text: "Go back to the bank's category",
          onclick: (e) => busy(e.currentTarget, async () => {
            try {
              const r = await api(`/api/transactions/${t.id}/reset-category`, {});
              close();
              await fixedMessage(r);
            } catch (err) { showMessage(err.message, true); }
          }),
        }) : null),
      h('label', { class: 'fix-always' }, every, h('span', {}, `Always do this for ${target}`, h('small', { class: 'muted', text: 'Past and future transactions' }))),
      rulePart,
      h('details', { open: Boolean(t.note || t.user_merchant_name) }, h('summary', { text: 'Rename it or add a note' }),
        h('div', { class: 'fix-fields' }, h('label', {}, 'Name to show', name), h('label', {}, 'Note', note)))),
    extra: typed ? h('button', { type: 'button', class: 'ghost fix-extra', text: 'Edit or delete', onclick: () => { close(); openTypedTransaction(t); } }) : null,
    save: async () => {
      const body = {};
      if (cat.value && (every.checked || cat.value !== current)) body.category = cat.value;
      if (newName() !== (t.user_merchant_name || (t.merchant_name !== t.bank_merchant_name ? t.merchant_name : '') || '')
        || (every.checked && newName())) body.merchant_name = newName();
      if (note.value.trim() !== (t.note || '')) body.note = note.value;
      if (every.checked) body.rule = rule.read();
      if (!Object.keys(body).length) return;
      await fixedMessage(await api(`/api/transactions/${t.id}/correct`, body));
    },
  };
}

async function openFixTransaction(id, { always = false } = {}) {
  let info;
  try {
    info = await request(`/api/transactions/${id}`);
  } catch (err) {
    showMessage(err.message, true);
    return;
  }
  const t = info.transaction;
  let dlg = null;
  const fields = fixFields(info, { always, close: () => dlg.close() });
  if (t.merchant_name && t.description !== t.merchant_name) fields.body.prepend(h('p', { class: 'muted fix-desc', text: t.description }));
  dlg = openFixDialog({
    title: t.merchant_name || t.description,
    sub: `${money(t.amount_cents, t.currency)} · ${shortDate(t.date)} · ${t.account_name}`,
    body: fields.body, extra: fields.extra, onSave: fields.save,
  });
}

/** Add or change a rule on its own. */
function openRule(r = null) {
  const cat = categorySelect(r?.category, { empty: 'Leave the category alone' });
  const name = h('input', { value: r?.merchant_name || '', maxlength: 80, placeholder: 'Leave the name alone', autocomplete: 'off' });
  const editor = ruleEditor(r ?? { match_field: 'description', match_value: '' }, {
    id: r?.id ?? null,
    result: () => ({ category: cat.value || undefined, merchant_name: name.value.trim() || undefined }),
  });
  cat.addEventListener('change', editor.update);
  name.addEventListener('input', editor.update);
  openFixDialog({
    title: r ? 'Edit rule' : 'Add a rule',
    body: h('div', { class: 'fix-body' }, editor.fields,
      h('div', { class: 'fix-fields' }, h('label', {}, 'Set the category to', cat), h('label', {}, 'Show the name as (optional)', name)),
      editor.effect),
    onSave: async () => fixedMessage(await api(r ? `/api/category-rules/${r.id}/update` : '/api/category-rules',
      { ...editor.read(), category: cat.value || null, merchant_name: name.value.trim() || null })),
  });
  if (r) editor.update();
}

/** Type in a transaction no bank will send, such as cash; or change one typed earlier. */
async function openTypedTransaction(t = null) {
  let accounts = [];
  try {
    accounts = (await api('/api/corrections')).typing_accounts;
  } catch (err) {
    showMessage(err.message, true);
    return;
  }
  const hasCash = accounts.some((a) => a.name === 'Cash');
  const direction = h('select', {}, h('option', { value: 'out', text: 'Money out' }), h('option', { value: 'in', text: 'Money in' }));
  direction.value = t && t.amount_cents > 0 ? 'in' : 'out';
  const amount = h('input', { inputmode: 'decimal', placeholder: '0.00', value: t ? (Math.abs(t.amount_cents) / 100).toFixed(2) : '', autocomplete: 'off' });
  const description = h('input', { maxlength: 120, placeholder: 'e.g. Farmers market', value: t?.description ?? '', autocomplete: 'off' });
  const date = h('input', { type: 'date', value: t?.date ?? today() });
  const account = h('select', {}, hasCash ? null : h('option', { value: 'cash', text: 'Cash' }),
    accounts.map((a) => h('option', { value: a.id, text: a.name })));
  account.value = t?.account_id ?? accounts.find((a) => a.name === 'Cash')?.id ?? 'cash';
  const cat = t ? null : categorySelect('', { empty: 'Choose a category (optional)' });
  const note = t ? null : h('input', { maxlength: 500, autocomplete: 'off' });
  const dlg = openFixDialog({
    title: t ? 'Edit transaction' : 'Add a transaction',
    sub: t ? null : 'For cash, or anything your bank will not send. It does not change any account balance.',
    okLabel: t ? 'Save' : 'Add',
    body: h('div', { class: 'fix-body' },
      h('div', { class: 'fix-pair' }, h('label', {}, 'Amount', amount), h('label', {}, 'Direction', direction)),
      h('label', {}, 'What was it for?', description),
      h('div', { class: 'fix-pair' }, h('label', {}, 'Date', date), h('label', {}, 'Account', account)),
      cat ? h('label', {}, 'Category', cat) : null,
      note ? h('label', {}, 'Note (optional)', note) : null),
    extra: t ? h('button', {
      type: 'button', class: 'ghost fix-extra', text: 'Delete',
      onclick: async () => {
        dlg.close();
        if (!(await ask({ title: 'Delete this transaction?', text: `${t.description}, ${money(t.amount_cents, t.currency)}`, ok: 'Delete', danger: true }))) return;
        try {
          await api(`/api/transactions/${t.id}/delete`, {});
          await refreshAfterFix();
          showMessage('Deleted.');
        } catch (err) { showMessage(err.message, true); }
      },
    }) : null,
    onSave: async () => {
      await api(t ? `/api/transactions/${t.id}/update` : '/api/transactions', {
        amount: amount.value, direction: direction.value, description: description.value, date: date.value, account_id: account.value,
        ...(t ? {} : { category: cat.value || null, note: note.value }),
      });
      await refreshAfterFix();
      showMessage(t ? 'Saved.' : 'Added.');
    },
  });
  amount.focus();
}

// ---------------------------------------------------------------------------
// The Categories page

async function renderCategories() {
  const token = routeToken;
  // Not from the cache: an AI app may have suggested something a moment ago.
  const [c, { waiting }] = await Promise.all([api('/api/corrections'), request('/api/suggestions')]);
  if (token !== routeToken) return;
  drawSuggestions(waiting);
  const act = (button, path, body, message) => busy(button, async () => {
    try {
      const r = await api(path, body);
      if (r.change_id) await fixedMessage(r);
      else { await refreshAfterFix(); showMessage(message); }
    } catch (err) { showMessage(err.message, true); }
  });

  $('ct-add').onclick = () => openTypedTransaction();
  $('ct-add-rule').onclick = () => openRule();

  const { groups, total_groups: total } = c.to_check;
  $('ct-check-title').textContent = total ? `To check · ${total}` : 'To check';
  $('ct-check').replaceChildren(...(groups.length ? groups.map((g) => {
    const sum = g.money_out_cents && g.money_in_cents
      ? `${money(g.money_out_cents, g.latest.currency)} out, ${money(g.money_in_cents, g.latest.currency)} in` : g.money_in_cents ? `${money(g.money_in_cents, g.latest.currency)} in` : money(g.money_out_cents, g.latest.currency);
    return h('li', {},
      h('div', { class: 'fix-row-text' }, h('strong', { text: g.label }),
        h('span', { class: 'muted', text: `${plural(g.count, 'transaction')} · ${sum} · latest ${shortDate(g.latest.date)}` }),
        h('span', { class: 'muted', text: g.guess ? `The bank guessed ${g.guess}, but was not sure` : 'No category yet' })),
      h('div', { class: 'fix-row-actions' },
        h('button', { type: 'button', class: 'small', text: 'Choose category', onclick: () => openFixTransaction(g.latest.id, { always: true }) }),
        h('button', { type: 'button', class: 'small ghost', text: g.guess ? 'Looks right' : 'Skip', 'aria-label': `${g.guess ? 'Looks right' : 'Skip'}: ${g.label}`,
          onclick: (e) => act(e.currentTarget, '/api/corrections/confirm', { transaction_ids: g.transaction_ids }) })));
  }) : [h('li', { class: 'muted', text: 'Nothing to check. Transactions with no category, or one the bank is unsure about, show up here.' })]));
  $('ct-check-more').hidden = total <= groups.length;
  $('ct-check-more').textContent = `Showing the ${groups.length} biggest. ${(total - groups.length).toLocaleString()} more appear as you go.`;

  const ids = c.rules.map((r) => r.id);
  const move = (i, by) => { const next = [...ids]; [next[i], next[i + by]] = [next[i + by], next[i]]; return next; };
  $('ct-rules').replaceChildren(...(c.rules.length ? c.rules.map((r, i) => {
    const what = r.match_field === 'merchant' ? r.match_value : `Contains “${r.match_value}”`;
    const sets = [r.category_label, r.merchant_name ? `shown as “${r.merchant_name}”` : null].filter(Boolean).join(', ');
    return h('li', {},
      h('div', { class: 'fix-row-text' }, h('strong', { text: `${what} → ${sets}` }),
        h('span', { class: 'muted', text: [r.account_name ? `Only ${r.account_name}` : null, r.category ? plural(r.transaction_count, 'transaction') : null].filter(Boolean).join(' · ') })),
      h('div', { class: 'fix-row-actions' },
        c.rules.length > 1 ? h('button', { type: 'button', class: 'small ghost', text: '↑', disabled: i === 0, 'aria-label': `Move up: ${what}`, onclick: (e) => act(e.currentTarget, '/api/category-rules/order', { ids: move(i, -1) }) }) : null,
        c.rules.length > 1 ? h('button', { type: 'button', class: 'small ghost', text: '↓', disabled: i === c.rules.length - 1, 'aria-label': `Move down: ${what}`, onclick: (e) => act(e.currentTarget, '/api/category-rules/order', { ids: move(i, 1) }) }) : null,
        h('button', { type: 'button', class: 'small ghost', text: 'Edit', 'aria-label': `Edit: ${what}`, onclick: () => openRule(r) }),
        h('button', { type: 'button', class: 'small ghost', text: 'Delete', 'aria-label': `Delete: ${what}`, onclick: (e) => act(e.currentTarget, `/api/category-rules/${r.id}/delete`, {}) })));
  }) : [h('li', { class: 'muted', text: 'No rules yet. Tap the category of any transaction, change it, and tick “Always do this”.' })]));

  $('ct-changes-section').hidden = !c.changes.length;
  $('ct-changes').replaceChildren(...c.changes.map((x) => h('li', {},
    h('div', { class: 'fix-row-text' }, h('span', { text: x.summary }), h('small', { class: 'muted', text: relativeSyncText(x.created_at) })),
    x.undone_at ? h('span', { class: 'muted', text: 'Undone' })
      : h('button', { type: 'button', class: 'small ghost', text: 'Undo', 'aria-label': `Undo: ${x.summary}`, onclick: (e) => busy(e.currentTarget, () => undoFix(x.id)) }))));
}
