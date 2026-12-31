// "Connect Claude" and the ready-made prompts, on the Settings page (part of
// the "Connect an AI app" panel that app.js draws). Uses app.js's helpers
// (h, icon, $, api, ...), which exist by the time anything here runs.

/**
 * Opens Claude's "Add custom connector" window with the name and address
 * filled in. The person still checks and confirms it there. Documented at
 * https://claude.com/docs/connectors/building/directory-vs-custom
 */
function claudeConnectLink(connectorUrl) {
  return `https://claude.ai/customize/connectors?modal=add-custom-connector&connectorName=Finances&connectorUrl=${encodeURIComponent(connectorUrl)}`;
}

/** What stands between this person and the button, if anything. */
function claudeConnectState(s) {
  if (!s.hasPassword) return 'needs-password';
  if (!s.isPublicUrl || !s.connectorUrl.startsWith('https://')) return 'needs-address';
  if (!s.enabled && s.enabledManagedBy === 'environment') return 'locked-off';
  return s.enabled ? 'ready' : 'off';
}

function goToField(id) {
  // The password form is missing when this device may not set one; that panel says why.
  const field = $(id) ?? $('password-section');
  if (!field) return;
  field.scrollIntoView({ block: 'center', behavior: reduceMotion() ? 'auto' : 'smooth' });
  field.focus({ preventScroll: true });
}

/** After a trip to Claude, show the new connection without a page reload. */
function refreshWhenBack() {
  const onBack = async () => {
    if (document.visibilityState !== 'visible') return;
    document.removeEventListener('visibilitychange', onBack);
    try {
      cache.delete('/api/mcp/status');
      mcpSetupStatus = await api('/api/mcp/status');
      if (!mcpUi.busy) renderMcpSection(mcpSetupStatus);
    } catch { /* the page shows it on the next visit */ }
  };
  document.addEventListener('visibilitychange', onBack);
}

function renderClaudeConnect(s) {
  const state = claudeConnectState(s);
  const connected = s.enabled && s.clients.some((c) => /claude/i.test(c.name || '') && c.liveTokens > 0);
  const box = h('div', { id: 'ai-connect', class: 'ai-connect', 'data-state': state });
  const label = connected ? 'Connect Claude again' : 'Connect Claude';

  if (connected) box.append(h('p', { id: 'ai-connected', class: 'ai-connected' }, icon('check'), h('strong', { text: 'Claude is connected.' })));

  if (state === 'ready') {
    box.append(h('a', {
      id: 'ai-connect-claude',
      class: `button${connected ? '' : ' primary'}`,
      href: claudeConnectLink(s.connectorUrl),
      target: '_blank',
      rel: 'noopener noreferrer',
      onclick: refreshWhenBack,
      text: label,
    }));
  } else if (state === 'off') {
    box.append(h('button', {
      id: 'ai-connect-claude',
      type: 'button',
      class: 'primary',
      disabled: mcpUi.busy ? '' : null,
      text: mcpUi.busy ? 'Turning on…' : label,
      onclick: async () => {
        await toggleMcpEnabled(s);
        if (!mcpSetupStatus?.enabled) return;
        refreshWhenBack();
        // If the browser blocks this, the button is now a plain link to the same place.
        window.open(claudeConnectLink(mcpSetupStatus.connectorUrl), '_blank', 'noopener,noreferrer');
      },
    }));
  }

  if (state === 'ready' || state === 'off') {
    box.append(h('ol', { class: 'ai-steps' },
      h('li', {}, 'Claude opens with the name and address filled in. Check them and add the connector.'),
      h('li', {}, 'Type your dashboard password on the page that opens, and press ', h('strong', { text: 'Allow' }), '.'),
      h('li', {}, 'Ask Claude: "Show my finance dashboard."')));
  } else if (state === 'needs-password') {
    box.append(
      h('p', { text: 'To connect Claude, first choose a dashboard password. Claude can only connect after you type it.' }),
      h('div', {}, h('button', { id: 'ai-go-password', type: 'button', class: 'primary', text: 'Choose a password', onclick: () => goToField('pw-new') })));
  } else if (state === 'needs-address') {
    box.append(
      h('p', { text: 'Claude connects over the internet, but this dashboard can only be opened on this computer or your home network. Give it a web address that starts with https:// first.' }),
      h('div', { class: 'ai-actions' },
        h('button', {
          id: 'ai-go-address',
          type: 'button',
          class: 'primary',
          text: 'Add my web address',
          onclick: () => {
            const more = $('mcp-more');
            if (more) more.open = true;
            goToField('mcp-public-url-input');
          },
        }),
        h('a', {
          class: 'button',
          href: 'https://github.com/danielaicc/live-financial-dashboard/blob/main/docs/HOSTING.md',
          target: '_blank',
          rel: 'noopener noreferrer',
          text: 'How to get one',
        })));
  }
  return box;
}

function renderAiPrompts(prompts) {
  if (!Array.isArray(prompts) || !prompts.length) return null;
  return h('div', { class: 'mcp-block' },
    h('h3', { text: 'Things to ask' }),
    h('p', { class: 'muted', style: 'font-size:13px', text: 'Copy one into your AI app. Apps that support ready-made prompts also list them in their own menu.' }),
    h('ul', { id: 'ai-prompts', class: 'mcp-list' },
      ...prompts.map((p) => h('li', { 'data-prompt': p.name },
        h('div', { class: 'mcp-list-meta' },
          h('strong', { text: p.title }),
          h('span', { class: 'mcp-list-sub', text: p.summary })),
        makeMcpCopyButton('Copy', () => p.text)))));
}
