// What the tour video shows and says, in order. This is the only file to edit
// when a feature is added or a screen changes. How to: demo/TOUR.md.

export const SITE_URL = 'https://danielaicc.github.io/live-financial-dashboard/';
export const REPO_URL = 'https://github.com/danielaicc/live-financial-dashboard';

const day = (daysAgo) => new Date(Date.now() - daysAgo * 864e5).toISOString().slice(0, 10).replaceAll('-', '');
const sale = (daysAgo, amount, name) =>
  `<STMTTRN><TRNTYPE>${amount < 0 ? 'DEBIT' : 'CREDIT'}<DTPOSTED>${day(daysAgo)}<TRNAMT>${amount}<FITID>tour-${daysAgo}<NAME>${name}</STMTTRN>`;

/** A made-up bank download, dated so it always looks recent. */
const bankFile = () => `OFXHEADER:100
DATA:OFXSGML
VERSION:102

<OFX><SIGNONMSGSRSV1><SONRS><STATUS><CODE>0<SEVERITY>INFO</STATUS><DTSERVER>${day(0)}<LANGUAGE>ENG<FI><ORG>Pinecrest Bank<FID>0000</FI></SONRS></SIGNONMSGSRSV1>
<BANKMSGSRSV1><STMTTRNRS><TRNUID>1<STATUS><CODE>0<SEVERITY>INFO</STATUS><STMTRS><CURDEF>USD
<BANKACCTFROM><BANKID>000000000<ACCTID>000002604<ACCTTYPE>CHECKING</BANKACCTFROM>
<BANKTRANLIST><DTSTART>${day(20)}<DTEND>${day(0)}
${sale(2, -46.2, 'GREENLEAF MARKET')}
${sale(5, -18.75, 'NOODLE HOUSE')}
${sale(9, 1250, 'BRIGHTWORKS INC PAYROLL')}
${sale(14, -72.4, 'CITY FUEL')}
</BANKTRANLIST><LEDGERBAL><BALAMT>3184.55<DTASOF>${day(0)}</LEDGERBAL></STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>
`;

export const SCENES = [
  { card: true, title: 'All your money in one place', text: 'A private dashboard that runs on your own computer or cloud account.', say: 'This is your private money dashboard. It brings everything together, on your own computer or cloud account.' },
  {
    id: 'overview', view: 'overview',
    title: 'See your whole picture',
    text: 'Cash, investments, home, cards and loans, added up for you.',
    say: 'See your cash, investments, home, cards and loans, all added up for you, and how that changes over time.',
    steps: [{ hold: 3 }, { scrollTo: '[data-widget="networth"]' }, { hold: 2.5 }],
    stillFirst: true,
    picture: 'Net worth, spending and short notes worth knowing',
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
    id: 'reports', view: 'reports',
    title: 'See where it goes',
    text: 'Spending by category, account and store, over any dates.',
    say: 'Reports show where your money goes, by category, account and store, over any dates you choose.',
    steps: [{ hold: 1.5 }, { click: '[data-range="last_90"]' }, { scrollTo: 'section:has(> #rp-categories)' }, { hold: 3 }],
    picture: 'Any dates, filtered by account, category or store, with a CSV download',
  },
  {
    id: 'cards', view: 'cards',
    title: 'Pay off cards sooner',
    text: 'See your payoff date, and what a little extra each month saves.',
    say: 'The payoff plan shows when your cards will be paid off, and how much a little extra each month saves.',
    steps: [{ hold: 1 }, { scrollTo: '#cd-payoff-section' }, { hold: 4 }],
    picture: 'Your own names and groups, plus a card payoff plan',
  },
  {
    id: 'assets', view: 'assets',
    title: 'Count your home too',
    text: 'Its value, the mortgage, and the part you own.',
    say: 'Add your home, to see its value, the mortgage, and the part you own.',
    steps: [{ hold: 3.5 }],
    picture: 'Home value, mortgage and equity',
  },
  {
    id: 'credit', view: 'credit',
    title: 'Follow your credit score',
    text: 'Log scores as you get them and see which way they are heading.',
    say: 'Write down your credit scores, and see which way they are heading.',
    steps: [{ hold: 3.5 }],
    picture: 'Credit scores and card use over time',
  },
  {
    id: 'import', view: 'import',
    title: 'Start with a file from your bank',
    text: 'Check every line before it is saved. The balance updates too.',
    say: 'To begin, just drop in a file from your bank. You can check every line before it is saved.',
    setup: { path: '/api/accounts', body: { institution: 'Pinecrest Bank', name: 'Joint checking', kind: 'checking', mask: '2604', balance: '2071.90' } },
    steps: [{ hold: 1.5 }, { file: { name: 'pinecrest-checking.qfx', content: bankFile } }, { hold: 4 }],
    picture: 'Drop in bank files and check them before anything is saved',
  },
  { card: true, title: 'Ask your AI app about your money', text: 'Connect Claude, ChatGPT and others. They can look, but never change anything.', say: 'You can also connect an A.I. app, and ask it about your money. It can look, but never change anything.' },
  { card: true, title: 'Try it now, with made-up data', text: SITE_URL.replace(/^https:\/\/|\/$/g, ''), say: 'Try it now in your browser, with made-up data. It is free, and open source.', end: true },
];
