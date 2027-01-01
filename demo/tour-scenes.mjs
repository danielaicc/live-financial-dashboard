// What the tour video shows and says, in order. This is the only file to edit
// when a feature is added or a screen changes. How to: demo/TOUR.md.

import { makePdf } from '../test/make-pdf.js';

export const SITE_URL = 'https://danielaicc.github.io/live-financial-dashboard/';
export const REPO_URL = 'https://github.com/danielaicc/live-financial-dashboard';

const day = (daysAgo) => {
  const [year, month, date] = new Date(Date.now() - daysAgo * 864e5).toISOString().slice(0, 10).split('-');
  return `${month}/${date}/${year}`;
};
const right = { right: true };
const row = (y, daysAgo, text, amount, balance) => [
  [40, y, day(daysAgo)], [110, y, text], ...(amount ? [[420, y, amount, right]] : []), [520, y, balance, right],
];

/** A made-up PDF statement, dated so it always looks recent. Its rows add up. */
const statement = () => makePdf([[
  [40, 40, 'Pinecrest Bank', { size: 12 }], [380, 40, `Statement Period ${day(21)} - ${day(1)}`],
  [40, 80, 'JOINT CHECKING', { size: 12 }], [300, 80, 'Account Number: 000002604'],
  [40, 95, 'Date'], [110, 95, 'Transaction Description'], [420, 95, 'Amount', right], [520, 95, 'Balance', right],
  ...row(110, 21, 'Previous Balance', '', '2,071.90'),
  ...row(125, 14, 'CITY FUEL', '72.40-', '1,999.50'),
  ...row(140, 9, 'BRIGHTWORKS INC PAYROLL', '1,250.00', '3,249.50'),
  ...row(155, 5, 'NOODLE HOUSE', '18.75-', '3,230.75'),
  ...row(170, 2, 'GREENLEAF MARKET', '46.20-', '3,184.55'),
  ...row(185, 1, 'Ending Balance', '', '3,184.55'),
]]);

export const SCENES = [
  { card: true, title: 'All your money in one place', text: 'A private dashboard that runs on your own computer or cloud account.', say: 'This is a private dashboard for all your money, on your own computer or cloud account.' },
  {
    id: 'overview', view: 'overview',
    title: 'See your whole picture',
    text: 'Everything added up, for your household or for each of you.',
    say: 'Home adds up everything you own and owe, and shows what needs your attention. See it for your whole household, or just for you.',
    steps: [{ hold: 5 }, { click: '#who-pick button:nth-of-type(2)' }, { hold: 2 }],
    stillFirst: true,
    picture: 'What needs attention, net worth and spending',
  },
  {
    id: 'briefing', view: 'briefing',
    title: 'Your week in a minute',
    text: 'What changed, what is coming, and what to look at.',
    say: 'A short weekly briefing tells you what changed, and what is coming.',
    steps: [{ hold: 4.5 }],
    picture: 'A weekly briefing of what changed and what is coming',
  },
  {
    id: 'calendar', view: 'calendar',
    title: 'Know what is coming',
    text: 'Bills, subscriptions and paydays, found in your transactions.',
    say: 'The calendar shows the bills, subscriptions and paydays coming up. It finds them in your transactions.',
    steps: [{ hold: 1.5 }, { click: '#cal-next' }, { hold: 3.5 }],
    picture: 'Upcoming bills and paydays, month by month',
  },
  {
    id: 'payday', view: 'payday',
    title: 'Know what is OK to spend',
    text: 'What is free until payday, after your bills.',
    say: 'See how much is free to spend until payday, and check if you can afford something.',
    steps: [{ hold: 2 }, { type: { into: '#pd-afford-amount', text: '120' } }, { click: '#pd-afford-form button' }, { hold: 3 }],
    picture: 'What is OK to spend until payday, and whether you can afford something',
  },
  {
    id: 'budget', view: 'budget',
    title: 'Keep to a simple budget',
    text: 'One bar for each category, and how the month is going.',
    say: 'Set a budget in one press, from what you usually spend, and see how each month is going.',
    // The month before, because this one is nearly empty on its first days.
    steps: [{ hold: 1 }, { click: '#bg-prev' }, { scrollTo: '#bg-month' }, { hold: 3 }],
    picture: 'A monthly budget, with one bar for each category',
  },
  {
    id: 'goals', view: 'goals',
    title: 'Save for what you want',
    text: 'How long your savings would last, and what to put aside.',
    say: 'Goals show how long your savings would last, and what to put aside for things like a trip.',
    steps: [{ hold: 2.5 }, { scrollTo: '#gl-lines' }, { hold: 2.5 }],
    stillFirst: true,
    picture: 'How many months your savings could cover, and what you are saving for',
  },
  {
    id: 'reports', view: 'reports',
    title: 'See where it goes',
    text: 'Spending by category, account and store, over any dates.',
    say: 'Reports show where your money goes, over any dates you choose.',
    steps: [{ hold: 1.5 }, { click: '[data-range="last_90"]' }, { scrollTo: 'section:has(> #rp-categories)' }, { hold: 3 }],
    picture: 'Any dates, filtered by account, category or store, with a CSV download',
  },
  {
    id: 'transactions', view: 'transactions',
    title: 'Find any transaction',
    text: 'One list to search. Fix a category once, and it stays fixed.',
    say: 'Every transaction is in one list you can search. If a category is wrong, fix it once, and it stays fixed.',
    steps: [{ hold: 1.5 }, { type: { into: '#tr-text', text: 'hollow oak' } }, { hold: 1.5 }, { click: '.tr-cat' }, { choose: { from: 'dialog[open] select[name="category"]', option: 'Restaurant' } }, { hold: 2 }],
    stillFirst: true,
    picture: 'Every transaction in one list, with search and filters',
  },
  {
    id: 'account', view: 'accounts',
    title: 'A page for each account',
    text: 'Its balance over time, what is due, and the latest activity.',
    say: 'Each account has its own page.',
    steps: [{ click: '.ac-group:nth-of-type(2) .ac-row' }, { hold: 1.5 }],
    stillOnly: true,
    picture: 'One card: its balance over time, what is due, and the latest activity',
  },
  {
    id: 'categories', view: 'categories',
    title: 'Fix a category once',
    text: 'It stays fixed, for past and future transactions.',
    say: 'If something is in the wrong category, fix it once, and it stays fixed.',
    steps: [{ hold: 1 }, { click: '#ct-check button' }, { choose: { from: 'dialog[open] select[name="category"]', option: 'Gyms and fitness centers' } }, { hold: 2.5 }],
    stillOnly: true,
    picture: 'Choosing a category for a shop, for past and future transactions',
  },
  {
    id: 'cards', view: 'cards',
    title: 'Pay off cards sooner',
    text: 'See your payoff date, and what a little extra each month saves.',
    say: 'The payoff plan shows when your cards will be paid off.',
    steps: [{ hold: 1 }, { scrollTo: '#cd-payoff-section' }, { hold: 2 }],
    picture: 'Your own names and groups, plus a card payoff plan',
  },
  {
    id: 'loans', view: 'loans',
    title: 'And your mortgage',
    text: 'When each loan ends, and what paying extra saves.',
    say: 'It works for your mortgage and car loan too, and shows what a little extra saves.',
    steps: [{ hold: 2 }, { scrollTo: '#ln-list' }, { hold: 3 }],
    picture: 'When each loan is paid off, and what paying extra saves',
  },
  {
    id: 'assets', view: 'assets',
    title: 'Count your home too',
    text: 'Its value, the mortgage, and the part you own.',
    say: 'Add your home, to see its value, the mortgage, and the part you own.',
    steps: [{ hold: 3.5 }],
    stillOnly: true,
    picture: 'Home value, mortgage and equity',
  },
  {
    id: 'investments', view: 'investments',
    title: 'See what you have invested',
    text: 'Your mix, what you gained, and what the funds cost you.',
    say: 'See how your investments are split, what you gained, and what the fees cost you.',
    steps: [{ hold: 2.5 }, { scrollTo: '#inv-accounts' }, { hold: 2 }],
    stillFirst: true,
    picture: 'The mix, gains and yearly fund fees of a retirement account',
  },
  {
    id: 'settings', view: 'settings',
    title: 'Connect your banks',
    text: 'Paste one SimpleFIN token, then pick the accounts to add.',
    say: 'Connect your banks by pasting one token, and your accounts stay up to date.',
    steps: [{ hold: 1 }, { click: '#sf-connect' }, { hold: 1.5 }, { click: '#sf-save' }, { hold: 2 }],
    picture: 'Connecting banks and choosing which accounts to add',
  },
  {
    id: 'import', view: 'import',
    title: 'Or drop in a statement',
    text: 'A PDF or download from your bank, checked before it is saved.',
    say: 'Or drop in a PDF statement. It checks that the numbers add up, before anything is saved.',
    setup: { path: '/api/accounts', body: { institution: 'Pinecrest Bank', name: 'Joint checking', kind: 'checking', mask: '2604', balance: '2071.90' } },
    steps: [{ hold: 1.5 }, { file: { name: 'pinecrest-statement.pdf', content: statement } }, { hold: 3 }],
    picture: 'Drop in a statement or bank file and check it before anything is saved',
  },
  {
    id: 'ai', view: 'categories',
    title: 'Let your AI app help',
    text: 'Ask it questions, or let it suggest tidier categories.',
    say: 'Your A.I. app can answer questions, and suggest tidier categories. Nothing changes until you approve it.',
    steps: [{ hold: 4.5 }, { click: '#ct-suggestions button.primary' }, { hold: 2 }],
    stillFirst: true,
    picture: 'Categories an AI app suggested, waiting for your approval',
  },
  { card: true, title: 'Try it now, with made-up data', text: SITE_URL.replace(/^https:\/\/|\/$/g, ''), say: 'Try it now in your browser, with made-up data. It is free, and open source.', end: true },
];
