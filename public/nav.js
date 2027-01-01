// The menu: a few sections, and a row of tabs for the pages inside each one.
// Every page keeps its own address (#/budget), so old links and bookmarks work.
// Loaded before app.js and uses its helpers ($, h), so nothing here may run
// until a page is shown.
//
// To add a page: put it in the section it belongs to. Only a new kind of thing
// deserves a new section, which also needs a link in index.html (#nav, and
// .tabbar or #more-sheet for phones).

const Nav = (() => {
  // `advanced`: only offered in Advanced view. `when`: only offered if true.
  // `under`: has no tab of its own and lights up that one.
  const SECTIONS = {
    home: { label: 'Home', pages: [{ view: 'overview', label: 'Overview' }, { view: 'briefing', label: 'Weekly briefing' }] },
    transactions: { label: 'Transactions', pages: [{ view: 'transactions', label: 'Transactions' }, { view: 'categories', label: 'Categories' }] },
    upcoming: { label: 'Upcoming', pages: [{ view: 'calendar', label: 'Calendar' }, { view: 'payday', label: 'Until payday' }] },
    plan: { label: 'Plan', pages: [{ view: 'budget', label: 'Budget' }, { view: 'goals', label: 'Goals' }] },
    accounts: {
      label: 'Accounts',
      pages: [{ view: 'accounts', label: 'All accounts' }, { view: 'account', under: 'accounts' }, { view: 'cards', label: 'Names & groups' }, { view: 'investments', label: 'Investments' }, { view: 'assets', label: 'Assets & home' },
        { view: 'loans', label: 'Loans & gifts' }, { view: 'credit', label: 'Credit', advanced: true }],
    },
    reports: { label: 'Reports', pages: [{ view: 'reports', label: 'Reports' }, { view: 'interest', label: 'Interest & fees', advanced: true }] },
    settings: {
      label: 'Settings',
      pages: [{ view: 'settings', label: 'Banks & sync' }, { view: 'import', label: 'Import' },
        { view: 'diagnostics', label: 'Diagnostics', when: () => Boolean(status?.capabilities?.diagnostics) }],
    },
  };
  const ON_MORE_SHEET = new Set(['plan', 'reports', 'settings']);

  const sectionOf = (view) => Object.keys(SECTIONS).find((key) => SECTIONS[key].pages.some((p) => p.view === view)) ?? 'home';

  /** Called for every page: lights up its section and shows the section's tabs. */
  function draw(view) {
    const section = sectionOf(view);
    for (const a of document.querySelectorAll('a[data-section]')) {
      const on = a.dataset.section === section;
      a.classList.toggle('active', on);
      // The tab row names the exact page; the menu marks the section it is in.
      if (on) a.setAttribute('aria-current', 'true');
      else a.removeAttribute('aria-current');
    }
    document.querySelector('[data-more]').classList.toggle('active', ON_MORE_SHEET.has(section));

    const under = SECTIONS[section].pages.find((p) => p.view === view)?.under;
    const open = under ?? view;
    const pages = SECTIONS[section].pages.filter((p) => !p.under && (p.view === open || !p.when || p.when()));
    const tabs = $('page-tabs');
    tabs.setAttribute('aria-label', `${SECTIONS[section].label} pages`);
    const focused = tabs.contains(document.activeElement);
    tabs.replaceChildren(...pages.map((p) => h('a', {
      href: `#/${p.view}`, text: p.label, 'data-view': p.view,
      // A page opened from a link keeps its tab even in Simple view.
      class: p.view === open ? 'active' : p.advanced ? 'advanced-only' : null,
      'aria-current': p.view === open ? (under ? 'true' : 'page') : null,
    })));
    const active = tabs.querySelector('.active');
    if (focused) active?.focus({ preventScroll: true });
    // On a narrow phone the row scrolls sideways: bring the open page's tab into it.
    if (active) tabs.scrollLeft = active.offsetLeft - (tabs.clientWidth - active.offsetWidth) / 2;
  }

  /** The Add button's menu: below the button on a laptop, a sheet on a phone. */
  function setUpAddMenu() {
    const menu = $('add-menu');
    menu.addEventListener('beforetoggle', (e) => {
      if (e.newState !== 'open') return;
      const from = $('side-add-account').getBoundingClientRect();
      menu.style.setProperty('--menu-top', `${from.bottom + 6}px`);
      menu.style.setProperty('--menu-left', `${from.left}px`);
    });
    for (const item of menu.querySelectorAll('a, button')) item.addEventListener('click', () => menu.hidePopover());
    $('add-typed').addEventListener('click', () => openTypedTransaction());
  }

  return { SECTIONS, sectionOf, draw, setUpAddMenu };
})();
