// The parts that look after themselves: the weekly backup (Banks & sync) and
// the watched folder for bank files (Import), with the folder picker both use.
// Loaded before app.js and uses its helpers ($, h, api, ask, ...), so nothing
// here may run until a page is shown.

const LookAfter = (() => {
  const canUseFolders = () => Boolean(status?.capabilities?.folders);
  const say = (err) => { if (!err?.cancelled) showMessage(err.message, true); };
  const nice = (iso) => new Date(iso).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });

  // --- Folder picker --------------------------------------------------------

  /** Resolves to the chosen folder's location, or null. The folders are those of the computer running the dashboard. */
  function pickFolder({ title, text }) {
    const dlg = $('folder-dlg');
    const list = $('fd-list');
    const use = $('fd-use');
    const errorEl = $('fd-error');
    $('fd-title').textContent = title;
    $('fd-text').textContent = text;
    let here = null;
    let trail = []; // the places passed through, so Back retraces them
    let seq = 0;

    const show = async (path) => {
      const mine = ++seq;
      dlg.setAttribute('aria-busy', 'true');
      let next;
      try {
        next = await apiWithStepUp('/api/folders/browse', { path }, { actionPhrase: 'to choose a folder' });
      } catch (err) {
        if (mine !== seq) return false;
        if (err.cancelled) dlg.close();
        errorEl.textContent = err.message;
        errorEl.hidden = false;
        return false;
      } finally {
        if (mine === seq) dlg.removeAttribute('aria-busy');
      }
      if (mine !== seq) return false;
      here = next;
      errorEl.hidden = true;
      use.disabled = !here.path;
      use.textContent = here.path ? `Use “${here.name}”` : 'Use this folder';
      $('fd-back').hidden = !here.path;
      $('fd-where').textContent = here.path ?? 'Where to start';
      list.replaceChildren(...(here.folders.length
        ? here.folders.map((f) => h('li', {}, h('button', { type: 'button', class: 'fd-item', onclick: () => open(f.path) },
          icon('folder'), h('span', { text: f.name }), icon('right'))))
        : [h('li', { class: 'muted fd-none', text: here.path
          ? 'No folders inside this one.'
          : 'No folders are shared with the dashboard. It runs inside a container, which only sees folders you share with it: see “Folders in Docker” in docs/HOSTING.md. On a cloud host, download a backup on Banks & sync instead.' })]));
      list.scrollTop = 0;
      return true;
    };
    const open = async (path) => {
      const from = here?.path ?? null;
      if (await show(path)) {
        trail.push(from);
        (list.querySelector('button') || use).focus();
      }
    };
    $('fd-back').onclick = async () => {
      const to = trail.length ? trail.at(-1) : here.parent;
      if (await show(to)) {
        trail.pop();
        (list.querySelector('button') || $('fd-cancel')).focus();
      }
    };
    $('fd-cancel').onclick = () => dlg.close();
    list.replaceChildren(h('li', { class: 'skel' }), h('li', { class: 'skel' }));
    errorEl.hidden = true;
    use.disabled = true;
    dlg.showModal();
    show(null).then((ok) => { if (ok) list.querySelector('button')?.focus(); });
    return new Promise((resolve) => {
      let chosen = null;
      use.onclick = () => { chosen = here.path; dlg.close(); };
      dlg.onclose = () => { seq++; resolve(chosen); };
    });
  }

  // --- Weekly backup --------------------------------------------------------

  let setup = null; // { folder } while the form is open

  async function renderAutoBackup({ focus = null } = {}) {
    const section = $('auto-backup-section');
    let b = null;
    if (canUseFolders()) {
      cache.delete('/api/auto-backup');
      b = await api('/api/auto-backup').catch(() => null);
    }
    section.hidden = !b;
    if (!b) return;
    drawAutoBackup(b);
    if (focus) $(focus)?.focus();
  }

  function drawAutoBackup(b) {
    const redraw = (focus) => { drawAutoBackup(b); $(focus)?.focus(); };
    const parts = [
      h('div', { class: 'section-head' }, h('h2', { id: 'ab-title', tabindex: '-1', text: 'Weekly backup' }),
        h('span', { class: b.on && !b.error ? 'badge production' : b.on ? 'badge' : 'badge off', text: b.on ? (b.error ? 'Needs a look' : 'On') : 'Off' })),
    ];
    if (b.on) {
      if (b.error) parts.push(h('p', { class: 'note warn', role: 'status', text: `The last try did not work. ${b.error}` }));
      parts.push(
        h('dl', { class: 'ab-facts' },
          h('dt', { text: 'Last backup' }), h('dd', { text: b.last_at ? `${nice(b.last_at)} (${formatBytes(b.last_bytes)})` : 'None yet' }),
          h('dt', { text: 'Next' }), h('dd', { text: b.error || !b.next_at || Date.parse(b.next_at) < Date.now() ? 'As soon as possible' : `${new Date(b.next_at).toLocaleDateString([], { dateStyle: 'medium' })}, or when the dashboard is next running` }),
          h('dt', { text: 'Folder' }), h('dd', { class: 'ab-path', text: b.folder })),
        h('p', { class: 'muted', text: `The newest ${b.kept} are kept. To get your data back, choose one of these files under “Restore from a backup file” below and type your passphrase.` }));
    } else {
      parts.push(h('p', { class: 'muted lead', text: 'Once a week, an encrypted copy of everything goes into a folder you pick. Choose one that OneDrive, iCloud Drive or Dropbox looks after, and your data survives a lost or broken computer.' }));
    }
    if (setup) parts.push(setupForm(b, redraw));
    else {
      const run = h('button', { type: 'button', id: 'ab-run', class: 'primary small', text: 'Back up now', onclick: () => busy(run, async () => {
        try {
          await api('/api/auto-backup/run', {});
          showMessage('Backup saved.');
        } catch (err) { say(err); }
        await renderAutoBackup({ focus: 'ab-run' });
      }) });
      const open = h('button', { type: 'button', id: 'ab-setup', class: b.on ? 'ghost small' : 'primary', text: b.on ? 'Change folder or passphrase' : 'Set up weekly backup',
        onclick: () => { setup = { folder: null }; redraw('ab-pick'); } });
      const off = h('button', { type: 'button', class: 'ghost small', text: 'Turn off', onclick: async () => {
        if (!(await ask({ title: 'Turn off the weekly backup?', text: 'Backups already saved stay in the folder.', ok: 'Turn off', danger: true }))) return;
        try {
          await apiWithStepUp('/api/auto-backup/off', {}, { actionPhrase: 'to turn off the weekly backup' });
          showMessage('Weekly backup turned off.');
        } catch (err) { say(err); }
        await renderAutoBackup({ focus: 'ab-setup' });
      } });
      parts.push(h('div', { class: 'wizard-actions' }, b.on ? [run, open, off] : open));
    }
    $('auto-backup').replaceChildren(...parts);
  }

  function setupForm(b, redraw) {
    const field = (id, label) => {
      const input = h('input', { id, type: 'password', autocomplete: 'new-password', required: true });
      return h('label', { class: 'field' }, h('span', { text: label }), input);
    };
    const error = h('p', { class: 'note warn', role: 'alert', hidden: true });
    const fail = (text, focus) => { error.textContent = text; error.hidden = false; $(focus)?.focus(); };
    const where = h('span', { id: 'ab-where', class: 'ab-path', text: setup.folder ?? 'No folder chosen yet' });
    const pick = h('button', { type: 'button', id: 'ab-pick', text: setup.folder ? 'Choose another folder' : 'Choose a folder', onclick: async () => {
      const folder = await pickFolder({
        title: 'Where should backups go?',
        text: 'These are folders on the computer that runs the dashboard. A cloud drive or a USB drive is safest.',
      });
      if (!folder) return;
      setup.folder = folder;
      where.textContent = folder;
      pick.textContent = 'Choose another folder';
      error.hidden = true;
      $('ab-pass').focus();
    } });
    const save = h('button', { type: 'submit', class: 'primary', text: b.on ? 'Save and back up now' : 'Turn on and back up now' });
    const form = h('form', { id: 'ab-form', class: 'wizard-form', novalidate: true, onsubmit: (e) => {
      e.preventDefault();
      const passphrase = $('ab-pass').value;
      if (!setup.folder) return fail('Choose a folder first.', 'ab-pick');
      if (passphrase.trim().length < 12) return fail('Choose a passphrase of at least 12 characters.', 'ab-pass');
      if (passphrase !== $('ab-confirm').value) return fail('The two passphrases do not match.', 'ab-confirm');
      return busy(save, async () => {
        try {
          await apiWithStepUp('/api/auto-backup', { folder: setup.folder, passphrase }, { actionPhrase: 'to set up the weekly backup' });
        } catch (err) {
          if (!err.cancelled) fail(err.message, err.code === 'INVALID_PASSPHRASE' ? 'ab-pass' : 'ab-pick');
          return;
        }
        setup = null;
        showMessage('Weekly backup is on, and the first one is saved.');
        await renderAutoBackup({ focus: 'ab-title' });
      });
    } },
    h('div', { class: 'ab-folder' }, pick, where),
    h('p', { class: 'muted', text: `Backups go in a folder called “Finance Dashboard backups” there.` }),
    field('ab-pass', 'Passphrase (12 or more characters)'),
    field('ab-confirm', 'Type it again'),
    h('p', { class: 'muted', text: `Save it in your password manager. Without it nobody can open the backups, including you.${b.on ? ' Older backups still open with the old one.' : ''}` }),
    error,
    h('div', { class: 'wizard-actions' }, save,
      h('button', { type: 'button', class: 'ghost', text: 'Cancel', onclick: () => { setup = null; redraw('ab-setup'); } })));
    return form;
  }

  // --- Watched folder -------------------------------------------------------

  let watchSeq = 0;

  async function renderWatchedFolder() {
    const seq = ++watchSeq;
    let w = null;
    if (canUseFolders()) {
      cache.delete('/api/watched-folder');
      w = await api('/api/watched-folder').catch(() => null);
    }
    if (seq !== watchSeq) return;
    $('im-watch').hidden = !w;
    $('im-ready').hidden = !w || !w.files.length;
    if (!w) return;
    $('im-ready-title').textContent = w.files.length === 1 ? 'A file is ready to review' : `${w.files.length} files are ready to review`;
    $('im-ready-list').replaceChildren(...w.files.map(readyFile));
    drawWatch(w);
  }

  function readyFile(f) {
    const about = [f.bank, f.rows ? plural(f.rows, 'transaction') : 'balance only',
      f.first_date === f.last_date ? f.first_date && shortDate(f.first_date) : `${shortDate(f.first_date)} to ${shortDate(f.last_date)}`,
      `saved ${new Date(f.saved_at).toLocaleDateString([], { month: 'short', day: 'numeric' })}`].filter(Boolean).join(' · ');
    const review = h('button', { type: 'button', class: 'primary small', text: 'Review', 'aria-label': `Review ${f.filename}`, onclick: () => busy(review, async () => {
      try {
        const { filename, content } = await api('/api/watched-folder/open', { id: f.id });
        previewFile(new File([content], filename));
        $('im-previews').scrollIntoView({ block: 'center', behavior: reduceMotion() ? 'auto' : 'smooth' });
      } catch (err) { say(err); }
    }) });
    const hide = h('button', { type: 'button', class: 'ghost small', text: 'Hide', 'aria-label': `Hide ${f.filename}`, title: 'Stop suggesting this file. It stays in your folder.', onclick: async () => {
      try {
        await api('/api/watched-folder/hide', { id: f.id });
        await renderWatchedFolder();
        ($('im-ready-list').querySelector('button') || $('im-file')).focus();
      } catch (err) { say(err); }
    } });
    return h('li', {}, icon('file'), h('div', { class: 'at-text' }, h('strong', { text: f.filename }), h('span', { text: about })), h('div', { class: 'ready-actions' }, review, hide));
  }

  function drawWatch(w) {
    const change = async (folder, message) => {
      try {
        await apiWithStepUp('/api/watched-folder', { folder }, { actionPhrase: 'to change the watched folder' });
        cache.clear();
        showMessage(message);
        await renderWatchedFolder();
        $('im-watch').querySelector('button')?.focus();
      } catch (err) { say(err); }
    };
    const choose = h('button', { type: 'button', id: 'im-watch-choose', class: 'small', text: w.on ? 'Change' : 'Choose a folder', onclick: async () => {
      const folder = await pickFolder({
        title: 'Where do you save bank files?',
        text: 'Usually Downloads, on the computer that runs the dashboard. Only CSV, QFX, OFX, QBO and PDF files directly in it are read, and none are changed.',
      });
      if (folder) await change(folder, 'Watching that folder.');
    } });
    if (!w.on) {
      $('im-watch').replaceChildren(h('p', {}, h('strong', { text: 'Skip the picking. ' }), 'Point to the folder where you save bank files, and new ones show up here ready to review.'), choose);
      return;
    }
    const others = w.others ? ` ${plural(w.others, 'other file')} there did not look like a bank file.` : '';
    $('im-watch').replaceChildren(
      h('p', {}, h('strong', { text: 'Watching ' }), h('span', { class: 'ab-path', text: w.folder }),
        h('br'), w.error ? h('span', { class: 'error', text: w.error }) : h('span', { class: 'muted', text: `${w.files.length ? 'Nothing is imported until you say so.' : 'No new bank files right now.'}${others}` })),
      choose,
      h('button', { type: 'button', class: 'small ghost', text: 'Stop watching', onclick: () => change(null, 'No longer watching a folder.') }));
  }

  // Back from the bank's website with a new file: show it without a reload.
  // The window can gain focus before app.js, which declares currentView, has loaded.
  window.addEventListener('focus', () => {
    if (typeof currentView !== 'undefined' && currentView === 'import' && canUseFolders() && !document.querySelector('dialog[open]')) renderWatchedFolder();
  });

  return { renderAutoBackup, renderWatchedFolder };
})();
