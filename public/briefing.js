// Weekly briefing: the page and its Overview panel. Loaded before app.js and
// uses its helpers ($, h, icon, api, ...), so nothing here may run until a page
// is shown. Every sentence comes from src/services/briefing.js, which the
// `weekly_briefing` AI tool reads too.

const BRIEFING_ICONS = { spending: 'cards', category: 'budget', income: 'plus', price_rise: 'interest', net_worth: 'reports', budget: 'budget' };
const BRIEFING_ASK = 'Every Monday at 8 in the morning, use my finance dashboard to give me my weekly money briefing: what changed, what is due, and the one suggested step. Keep it under a minute to read aloud.';

const briefingDay = (d) => new Date(`${d}T12:00:00`).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
const briefingDates = (b) => `${briefingDay(b.from)} to ${briefingDay(b.to)}`;

/** Which accounts are missing days, or null. */
function briefingGaps(b) {
  if (!b.behind.length) return null;
  const list = new Intl.ListFormat('en-US').format(b.behind.map((a) => `${a.name} only goes up to ${shortDate(a.through)}`));
  return b.state === 'behind' ? `This week's transactions are not in yet: ${list}.` : `Spending may be higher than this: ${list}.`;
}

/** The panel on the Overview: three short answers. The suggested step is already above it, under Needs attention. */
async function renderBriefingPanel() {
  const box = $('ov-briefing');
  try {
    const b = await api('/api/briefing');
    if (b.state === 'empty') return box.replaceChildren(h('p', { class: 'muted', text: 'Your first briefing is ready as soon as there are transactions.' }));
    const part = (when, title, detail) => h('div', {},
      h('p', { class: 'wb-when', text: when }), h('p', { class: 'wb-title', text: title }), h('p', { class: 'wb-detail', text: detail }));
    const behind = b.state === 'behind';
    const first = behind ? { title: 'Spending is not known yet', detail: briefingGaps(b) } : b.changes[0];
    const others = behind ? b.changes : b.changes.slice(1);
    const second = others.find((c) => c.tone === 'watch') ?? others.find((c) => c.kind === 'net_worth') ?? others[0];
    box.replaceChildren(h('div', { class: 'wb-brief' },
      part(briefingDates(b), first.title, first.detail),
      second ? part('Also this week', second.title, second.detail) : null,
      part('Next 7 days', b.due.title, b.due.detail)));
  } catch {
    box.replaceChildren(h('p', { class: 'muted', text: 'This could not be worked out right now.' }));
  }
}

async function renderBriefing() {
  const b = await api('/api/briefing');
  const empty = b.state === 'empty';
  $('wb-empty').hidden = !empty;
  for (const id of ['wb-step', 'wb-changes-panel', 'wb-due-panel', 'wb-aloud']) $(id).hidden = empty;
  Welcome.renderLeftOut($('wb-currency'), b);
  if (empty) return;

  const { step } = b;
  $('wb-step').replaceChildren(...[
    h('h2', { text: step ? 'One thing to do' : 'Nothing needs doing this week' }),
    step ? h('p', { class: 'wb-title', text: step.title }) : null,
    h('p', { class: 'wb-detail', text: step ? step.detail : 'No bills to chase, no low balances and nothing to fix.' }),
    step?.tip ? h('p', { text: step.tip }) : null,
    step ? h('div', { class: 'actions' }, step.action.kind === 'sync'
      ? h('button', { type: 'button', class: 'primary', text: step.action.label, onclick: (e) => syncNow(e.currentTarget) })
      : h('a', { class: 'button primary', href: step.action.hash, text: step.action.label })) : null].filter(Boolean));

  $('wb-dates').textContent = briefingDates(b);
  const gaps = briefingGaps(b);
  $('wb-behind').hidden = !gaps;
  $('wb-behind').textContent = gaps ?? '';
  $('wb-changes').replaceChildren(...b.changes.map((c) => h('li', {},
    h('a', { href: c.hash, class: c.tone, 'data-kind': c.kind },
      icon(BRIEFING_ICONS[c.kind] || 'info'),
      h('span', {}, h('span', { class: 'wb-title', text: c.title }), h('span', { class: 'wb-detail', text: c.detail })),
      icon('right')))));
  const usual = b.spending?.usual_other_cents;
  $('wb-usual').hidden = usual == null;
  $('wb-usual').textContent = usual == null ? '' : `A usual week is about ${money0(Math.round(usual / 1000) * 1000)} besides regular bills, interest and fees. It is the middle one of the weeks before this, up to eight.`;

  $('wb-due-text').textContent = `${b.due.title}. ${b.due.detail}`;
  $('wb-due').replaceChildren(...[...b.due.items, ...b.due.income].sort((x, y) => x.date.localeCompare(y.date)).map(paymentRow));
  $('wb-free').hidden = !b.free;
  $('wb-free').textContent = b.free?.text ?? '';

  $('wb-ask').textContent = BRIEFING_ASK;
  $('wb-copy').onclick = async () => {
    const ok = await copyText(BRIEFING_ASK);
    showMessage(ok ? 'Copied. Paste it into your AI app.' : 'Could not copy. Select the text and copy it by hand.', !ok);
  };
}
