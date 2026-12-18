// Hosted Link return page (hosted-link.md H8).
// Plaid sends the browser here whether or not a bank was linked and adds
// nothing to the address, so this page asks the server and never announces
// success by itself.
(() => {
  const titleEl = document.getElementById('link-done-title');
  const messageEl = document.getElementById('link-done-message');
  const detailEl = document.getElementById('link-done-detail');
  const extraLinkEl = document.getElementById('link-done-extra-link');

  let pollTimer = null;

  function clearExtra() {
    detailEl.textContent = '';
    detailEl.hidden = true;
    extraLinkEl.replaceChildren();
    extraLinkEl.hidden = true;
  }

  function showSignedOutOrUnknown() {
    clearExtra();
    titleEl.textContent = '';
    titleEl.hidden = true;
    messageEl.className = '';
    messageEl.textContent = 'Go back to your dashboard tab.';
  }

  function showState({ title, message, detail = '', linkUrl = null, isError = false }) {
    clearExtra();
    titleEl.hidden = !title;
    titleEl.textContent = title || '';
    messageEl.className = isError ? 'login-error' : '';
    messageEl.textContent = message;
    if (detail) {
      detailEl.textContent = detail;
      detailEl.hidden = false;
    }
    if (typeof linkUrl === 'string' && linkUrl.startsWith('https://')) {
      const a = document.createElement('a');
      a.href = linkUrl;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      a.textContent = 'Open Plaid Dashboard';
      extraLinkEl.replaceChildren(a);
      extraLinkEl.hidden = false;
    }
  }

  const sessionId = new URLSearchParams(location.search).get('s');
  if (!sessionId || !sessionId.trim()) {
    showSignedOutOrUnknown();
    return;
  }
  const encodedId = encodeURIComponent(sessionId.trim());

  let lastRenderedKey = null;

  function showStateOnce(key, state) {
    if (lastRenderedKey === key) return;
    lastRenderedKey = key;
    showState(state);
  }

  function handleStatus(data) {
    if (!data || typeof data !== 'object' || !data.status) {
      lastRenderedKey = null;
      showSignedOutOrUnknown();
      return;
    }

    if (data.status === 'linked' || data.status === 'repaired') {
      showStateOnce(`done:${data.status}`, {
        title: 'Bank connected',
        message: 'Your bank is connected. Go back to your dashboard tab.',
      });
      return;
    }

    if (data.status === 'exchanging' || data.saving === true) {
      showStateOnce('saving', {
        title: 'Saving your bank…',
        message: 'Saving your bank…',
      });
      pollTimer = setTimeout(pollStatus, 2000);
      return;
    }

    if (data.status === 'pending') {
      if (data.sync?.ok === false) {
        const syncHelp = data.sync.help || null;
        showStateOnce(`sync-err:${data.sync.errorCode || ''}:${syncHelp?.title || ''}`, {
          title: syncHelp?.title || 'The bank still needs you to sign in again',
          message: syncHelp?.action || data.sync.error || 'Go back to your dashboard tab and try Reconnect again.',
          linkUrl: syncHelp?.link || null,
          isError: true,
        });
        return;
      }
      if (data.lastExit) {
        const exitHelp = data.lastExit.code ? data.lastExit.help : null;
        showStateOnce(`exit:${data.lastExit.at || ''}:${data.lastExit.code || ''}`, {
          title: 'Not finished',
          message: 'You left Plaid before finishing. Go back to your dashboard tab to try again.',
          detail: exitHelp?.action || '',
          linkUrl: exitHelp?.link || null,
        });
        return;
      }
      showStateOnce('pending:checking', {
        title: 'Checking with Plaid…',
        message: 'Waiting for Plaid to confirm your bank connection…',
      });
      pollTimer = setTimeout(pollStatus, 2000);
      return;
    }

    if (data.status === 'failed' || data.status === 'expired') {
      const fallbackTitle = data.status === 'expired' ? 'Link session expired' : 'Could not link bank';
      const fallbackAction =
        data.status === 'expired'
          ? 'This link session expired before finishing. Go back to your dashboard tab to start again.'
          : 'Go back to your dashboard tab to try again.';
      showStateOnce(`term:${data.status}:${data.code || ''}`, {
        title: data.help?.title || fallbackTitle,
        message: data.help?.action || fallbackAction,
        linkUrl: data.help?.link || null,
        isError: true,
      });
      return;
    }

    lastRenderedKey = null;
    showSignedOutOrUnknown();
  }

  async function pollStatus() {
    pollTimer = null;
    try {
      const res = await fetch(`/api/link/sessions/${encodedId}`, { cache: 'no-store' });
      if (res.status === 401 || res.status === 404 || !res.ok) {
        showSignedOutOrUnknown();
        return;
      }
      const data = await res.json().catch(() => null);
      handleStatus(data);
    } catch {
      // Transient network hiccup while saving: ask again shortly.
      pollTimer = setTimeout(pollStatus, 2000);
    }
  }

  async function checkNow() {
    try {
      const res = await fetch(`/api/link/sessions/${encodedId}/check`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
        cache: 'no-store',
      });
      if (res.status === 401 || res.status === 404 || !res.ok) {
        showSignedOutOrUnknown();
        return;
      }
      const data = await res.json().catch(() => null);
      handleStatus(data);
    } catch {
      showSignedOutOrUnknown();
    }
  }

  window.addEventListener('beforeunload', () => {
    if (pollTimer != null) clearTimeout(pollTimer);
  });

  checkNow();
})();
