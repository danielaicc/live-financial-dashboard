// PDF statements on the Import page. The PDF is read here in the browser
// (pdf-text.js), and only its text goes to your dashboard. Before anything can
// be imported, the rows have to add up to the closing balance, or the person
// has to say they checked them.
/* global h, icon, money, ask, plural */
const Statements = (() => {
  const TEXT = '%STATEMENT-TEXT'; // how text already read from a PDF starts
  const isPdf = (file) => /\.pdf$/i.test(file.name) || file.type === 'application/pdf';

  let reader = null;
  const loadReader = () => (reader ??= Promise.all([import('./vendor/pdfjs/pdf.js'), import('./pdf-text.js')]).then(([pdfjs, { pdfToText }]) => {
    pdfjs.GlobalWorkerOptions.workerSrc = new URL('vendor/pdfjs/pdf.worker.js', document.baseURI).href;
    return (bytes, options) => pdfToText(pdfjs, bytes, options);
  }).catch(() => {
    reader = null;
    throw new Error('The PDF reader did not load. Check your connection and try again, or update your browser.');
  }));

  /** The statement's text. Asks for the password when the PDF is locked. */
  async function read(file) {
    const bytes = new Uint8Array(await file.arrayBuffer());
    // From the watched folder, the text has already been read.
    if (new TextDecoder().decode(bytes.subarray(0, TEXT.length)) === TEXT) return new TextDecoder().decode(bytes);
    const toText = await loadReader();
    let password;
    for (;;) {
      try {
        return await toText(bytes.slice(), { password });
      } catch (err) {
        if (err.code !== 'PASSWORD') throw err;
        const answer = await askInTurn({
          title: 'This PDF is locked',
          text: `${password ? 'That password did not work. ' : ''}Type the password for ${file.name}. Your bank chose it, and it is often explained in the email the statement came with. It is used once and not saved.`,
          fields: [{ name: 'password', label: 'PDF password', type: 'password' }],
          ok: 'Open',
        });
        if (!answer?.password) throw err;
        password = answer.password;
      }
    }
  }

  // Several locked PDFs dropped at once are asked about one after the other.
  let asking = Promise.resolve();
  const askInTurn = (question) => (asking = asking.then(() => ask(question)));

  const toCents = (text) => {
    const v = String(text).replace(/[$£€,\s]/g, '');
    return /^-?\d{1,10}(\.\d{1,2})?$/.test(v) ? Math.round(Number(v) * 100) : null;
  };
  const asText = (cents) => (cents == null ? '' : (cents / 100).toFixed(2));

  /** One sentence on whether the rows lead from the opening to the closing balance. */
  function sum({ opening, closing, money_in, money_out, card }, currency) {
    const $ = (c) => money(c, currency);
    if (opening == null || closing == null) {
      const which = opening == null && closing == null ? 'opening and closing balances' : opening == null ? 'opening balance' : 'closing balance';
      return { ok: false, text: `Type the ${which} printed on your statement, so the rows can be checked against ${which.endsWith('s') ? 'them' : 'it'}.` };
    }
    const end = card ? opening + money_out - money_in : opening + money_in - money_out;
    const sums = card
      ? `${$(opening)} owed before, plus ${$(money_out)} of charges, minus ${$(money_in)} of payments and credits, is ${$(end)}`
      : `${$(opening)} at the start, plus ${$(money_in)} in, minus ${$(money_out)} out, is ${$(end)}`;
    if (end === closing) return { ok: true, text: `It adds up: ${sums}, the same as on the statement.` };
    return { ok: false, text: `This does not add up yet: ${sums}, but the statement says ${$(closing)}. That is ${$(Math.abs(closing - end))} apart, so a row is missing, extra or wrong.` };
  }
  const verdict = ({ ok, text }) => h('p', { class: `st-check ${ok ? 'ok' : 'off'}`, role: 'status' }, icon(ok ? 'check' : 'alert'), h('span', { text }));

  /** The checking step for one preview card. `part` is which account in the PDF it is for. */
  function review(part) {
    let edits = null; // { opening, closing, rows } once the person has changed something
    let draft = null; // the same while they are still typing, kept when the card redraws
    let open = null; // whether the rows are open for changes; null until the first look
    let checked = false;

    let account; // the account the box was ticked for

    /** Call with each new preview: a tick for one account says nothing about another. */
    const see = (p) => {
      if (p.account_id !== account) checked = false;
      account = p.account_id;
    };
    const needsWork = (s) => !s.adds_up || s.year_unknown;
    const editing = (p) => open ?? needsWork(p.statement);

    function editor(p, { currency, redraw }) {
      const s = p.statement;
      const start = draft ?? { opening: asText(s.opening_cents), closing: asText(s.closing_cents), rows: s.rows.map((r) => ({
        date: r.date, description: r.description, way: r.amount_cents > 0 ? 'in' : 'out', amount: asText(Math.abs(r.amount_cents)) })) };
      const list = h('div', { class: 'st-edit-rows' });
      const live = h('div', {});
      const opening = h('input', { inputmode: 'decimal', autocomplete: 'off', placeholder: '0.00', value: start.opening, oninput: () => changed() });
      const closing = h('input', { inputmode: 'decimal', autocomplete: 'off', placeholder: '0.00', value: start.closing, oninput: () => changed() });
      const rows = new Set();

      const check = () => {
        let money_in = 0;
        let money_out = 0;
        for (const r of rows) {
          const c = Math.abs(toCents(r.amount.value) ?? 0);
          if (r.way.value === 'in') money_in += c;
          else money_out += c;
        }
        live.replaceChildren(verdict(sum({ opening: toCents(opening.value), closing: toCents(closing.value), money_in, money_out, card: p.is_card }, currency)));
      };
      const changed = () => {
        draft = { opening: opening.value, closing: closing.value, rows: [...rows].map((r) => ({
          date: r.date.value, description: r.description.value, way: r.way.value, amount: r.amount.value })) };
        check();
      };
      const addRow = ({ date = '', description = '', way = 'out', amount = '' } = {}) => {
        const n = rows.size + 1;
        const row = {
          date: h('input', { type: 'date', value: date, 'aria-label': `Date, row ${n}`, oninput: changed }),
          description: h('input', { value: description, maxlength: 200, placeholder: 'Description', 'aria-label': `Description, row ${n}`, oninput: changed }),
          way: h('select', { 'aria-label': `Money in or out, row ${n}`, onchange: changed },
            h('option', { value: 'out', text: p.is_card ? 'Charge' : 'Money out' }), h('option', { value: 'in', text: p.is_card ? 'Payment or credit' : 'Money in' })),
          amount: h('input', { inputmode: 'decimal', autocomplete: 'off', placeholder: '0.00', value: amount, 'aria-label': `Amount, row ${n}`, oninput: changed }),
        };
        row.way.value = way;
        const el = h('div', { class: 'st-edit-row' }, row.date, row.description, row.way, row.amount,
          h('button', { type: 'button', class: 'ghost small', text: 'Remove', 'aria-label': `Remove row ${n}${description ? `, ${description}` : ''}`, onclick: () => {
            const near = el.nextElementSibling ?? el.previousElementSibling;
            rows.delete(row);
            el.remove();
            changed();
            (near?.querySelector('button') ?? add).focus();
          } }));
        rows.add(row);
        list.append(el);
        return row;
      };
      const add = h('button', { type: 'button', class: 'small ghost', onclick: () => {
        addRow({ date: s.end ?? '' }).date.focus();
        changed();
      } }, icon('plus'), 'Add a row');
      for (const r of start.rows) addRow(r);
      check();

      const problem = h('p', { class: 'error', role: 'alert', hidden: true });
      const done = h('button', { type: 'button', class: 'small primary', text: 'Use these rows', onclick: () => {
        const bad = [...rows].find((r) => !r.date.value || !r.description.value.trim() || !toCents(r.amount.value));
        const badBalance = [opening, closing].find((i) => i.value.trim() && toCents(i.value) == null);
        if (bad || badBalance || !rows.size) {
          problem.textContent = badBalance ? 'A balance must be an amount like 1250.75.' : bad ? 'Every row needs a date, a description and an amount.' : 'Add at least one row.';
          problem.hidden = false;
          (badBalance ?? (bad ? [bad.date, bad.description, bad.amount].find((i) => !i.value.trim()) ?? bad.amount : add)).focus();
          return;
        }
        edits = {
          opening: opening.value,
          closing: closing.value,
          rows: [...rows].map((r) => ({ date: r.date.value, description: r.description.value, amount: `${r.way.value === 'in' ? '' : '-'}${asText(Math.abs(toCents(r.amount.value)))}` })),
        };
        draft = null;
        open = false;
        checked = false;
        redraw();
      } });
      const cancel = h('button', { type: 'button', class: 'small ghost', text: 'Cancel', onclick: () => {
        draft = null;
        open = false;
        redraw();
      } });
      return h('div', { class: 'st-edit' },
        h('p', { class: 'muted', text: 'Compare these rows with your statement. Fix what is wrong, add what is missing, and remove what is not a transaction.' }),
        h('div', { class: 'st-ends' },
          h('label', {}, p.is_card ? 'Owed before (previous balance)' : 'Opening balance', opening),
          h('label', {}, p.is_card ? 'Owed now (new balance)' : 'Closing balance', closing)),
        list,
        h('div', {}, add),
        live,
        problem,
        h('div', { class: 'actions' }, done, needsWork(s) && !edits && open == null ? null : cancel));
    }

    function panel(p, tools) {
      const s = p.statement;
      const notes = [];
      if (s.year_unknown) notes.push('The year was not clear on this statement. Check that the dates are right.');
      if (s.wrong_kind) notes.push(p.is_card ? 'This looks like a card statement, but the account you picked is not a card.' : 'This looks like a bank account statement, but the account you picked is a card.');
      const warn = notes.map((text) => verdict({ ok: false, text }));
      if (editing(p)) return h('div', { class: 'st-review' }, ...warn, editor(p, tools));
      const answer = verdict(sum({ opening: s.opening_cents, closing: s.closing_cents, money_in: s.in_cents, money_out: s.out_cents, card: p.is_card }, tools.currency));
      const box = h('input', { type: 'checkbox', checked, onchange: () => {
        checked = box.checked;
        tools.update();
      } });
      return h('div', { class: 'st-review' }, answer, ...warn,
        s.ready ? null : h('label', { class: 'switch' }, box, 'I checked this against my statement. Import it anyway.'),
        h('div', {}, h('button', { type: 'button', class: 'small ghost', onclick: () => {
          open = true;
          tools.redraw();
        } }, icon('edit'), `Check or change ${s.rows.length === 1 ? 'the row' : `all ${plural(s.rows.length, 'row')}`}`)));
    }

    return {
      see,
      editing,
      panel,
      ready: (p) => !editing(p) && (p.statement.ready || checked),
      fixes: () => ({ part, checked, ...edits }),
    };
  }

  return { isPdf, read, review };
})();
