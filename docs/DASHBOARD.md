# The web dashboard

Open it at http://localhost:3000 on the computer it runs on, or from your
phone or laptop at your own https address (see [HOSTING.md](HOSTING.md)).
Every view has its own link, so you can bookmark one or add it to your
phone's home screen.

## Try it with made-up data

`npm run demo` starts the dashboard at http://localhost:3300 with fake
accounts and transactions in memory. It never calls Plaid and never touches
your real database; stop it and the data is gone. Handy for trying the design
or taking screenshots.

## The pages

The menu has seven sections. Pages that belong together are tabs at the top of
their section, and every page keeps its own address.

| Section | Pages |
| --- | --- |
| **Home** | Overview, Weekly briefing |
| **Transactions** | Transactions, Categories |
| **Upcoming** | Calendar, Until payday |
| **Plan** | Budget, Goals |
| **Accounts** | All accounts with a page for each, Names & groups, Investments, Assets & home, Loans & gifts, and Credit in Advanced view |
| **Reports** | Reports, and Interest & fees in Advanced view |
| **Settings** | Banks & sync, Import, and Diagnostics where available |

On a phone, Plan, Reports and Settings are under **More**. The **Add** button
connects a bank, imports a bank file, or adds a transaction you type in.

**Overview.** The big picture on about one screen, for everything or for just
what you pick in the "Show" menu: all cards, one of your groups, or a single
account. It shows:

- **Net worth**, how it changed over 30 days and the past year, and what it is
  made of.
- **Needs attention**, when everything is shown: at most three
  alerts, each with one main button. A bill or card payment due in the next few days
  or overdue, a checking account that is low or may not cover a bill, a bank
  that stopped updating or a balance over a month old, a regular bill that went up, a budget that is
  over or heading there, a savings goal that is reached or falling behind, a card at 90% of its limit, an unusually large charge, new files in the
  watched folder, or a weekly backup that stopped working. An alert goes away by itself once the
  cause is gone. **Later** hides it for a few days (one day for bills and low
  balances), **Dismiss** hides it for good, and the next bill or price rise
  still shows. **Choose alerts** turns kinds off and sets when checking counts
  as low ($100 to start with).
- **Three key numbers**: what is free until payday, what is left in the budget,
  and how long your savings would last. Each opens its page. With one person
  picked, the last two are what they spent and what came in.
- **Where your money went** in the last 30 days: what came in on the left, and
  the biggest categories and what was left over on the right. Tap a category to
  see its transactions.

Advanced view adds the details below: short notes worth knowing, cash flow, net
worth over time, every account, recent activity, 12 months of spending and
income, categories, merchants, credit, upcoming payments, loans and investments.
Picking one account or group shows its history and recent activity in both views.

**Customize the overview.** Click **Customize** (the pencil on a phone). Drag
a panel by its handle to move it (or focus the handle and use the arrow
keys), pick its width (⅓, ½, ⅔ or full), or hide it with the eye button.
Hidden panels wait under "Add back". The layout is saved by the server, so your phone
and laptop share it, and Simple and Advanced view each have their own. **Reset** puts everything back.
If you arranged the Overview before it fit one screen, yours stays as it was
until you choose the new one from the note at the top.

**Transactions.** Everything in one list, newest first, under the day it
happened. The search box finds a shop, category, note, account or amount.
**Filter** narrows by dates, account, category, amount and kind, or puts the
largest first, and each filter that is on shows as a button that removes it. **Select** lets you pick several (up to 500) and
change their category in one go, with one Undo. Press a transaction to open it beside the
list (from the bottom on a phone), change its category, name or note there, and
save; **Details** has the rest.

**Jump anywhere.** Press ⌘K (Ctrl K on Windows) or `/`, or tap the search
icon on a phone, then type a card, group, month, report or action ("travel",
"october", "interest", "sync") and press Enter. Pages you are about to open
start loading as you hover or highlight them, so switching feels instant.

**Hide amounts.** Press the eye, next to the theme buttons or at the top on a
phone, and every amount of money becomes dots, for when someone else can see
your screen. Press it again to show them. Each device remembers its own choice.
Percentages and the shape of charts stay visible.

**Theme.** Light, dark or match your device, at the bottom of the sidebar (or
under More on a phone).

**Reports.** The digging-in page. Choose dates (this month, last month, last
30 or 90 days, this year, last year, last 12 months, all time, or your own
dates) and filter by account, card or group, by what to show (all,
spending, income, interest, fees, interest and fees, transfers), by category,
by words in the description, by amount and by money in or out. You get totals,
a month-by-month chart, spending by category, a table per card or account, top
merchants and every matching transaction. **Download CSV** saves the matching
transactions for Excel or Numbers.

**Categories.** Opened with "Fix categories" in Reports, or from the home
screen when something needs a look. Tap the category of any transaction to
change it, rename the shop or add a note. "Always do this" makes a rule and
shows which past transactions it will change before you save. The page lists
what to check (no category, or one the bank is unsure about), your rules, and
recent changes with Undo. "Add a transaction" is for cash and anything no bank
will send. "Not spending" leaves a transaction out of every total. If you let
your AI app suggest changes ([MCP.md](MCP.md#letting-an-ai-app-suggest-changes)),
they wait at the top under **To approve**, and nothing changes until you press
Approve.

**Calendar.** What is due and when, one month at a time. It fills itself in:

- **Cards** show the due date and minimum payment your bank reports.
- **Bills, subscriptions, loan payments and paychecks** that repeat in your
  transactions are found automatically, usually after three of them. Future
  ones are what the app expects, so an amount marked "about" can differ.
- **Anything else** (property tax, a bill you pay in cash) you add with
  **Add payment**.

Payments that went through are ticked off when the matching transaction
arrives. A bar above the month shows how much of its bills is **paid**, **still to
pay**, **overdue**, or **not seen yet** (the day passed without a matching
payment). The top of the page shows the next 30 days of bills next to the money
in your bank accounts. Under **Your regular bills and income**, press **Change** to correct one, or
**Remove** if it isn't a regular bill; you can put it back at any time.
Bills charged to a card are counted apart, because you pay them later
through the card.

**Until payday.** About how much is free to spend before your next payday,
as a range, with the working shown. It is the money in your checking accounts,
minus the bills due through payday, minus what you usually spend. It also has:

- **Can I afford this?** Type a price to see if it fits, is tight, or when it
  would fit. It looks 30 days ahead, so it also spots a bill after payday.
- **The next 30 days** of your bank balance as a chart, with the lowest day
  and a list of every bill and paycheck behind it. Add or remove items there.
- **Amount to always keep**, a cushion that is held back. You get a warning if
  your money could drop below it.

It is an estimate. Everyday spending comes from your last three months and can
be switched off. Card payments use the whole statement if you usually pay in
full, otherwise about what you paid last time. If a balance is more than a week
old, there is no answer until you sync or import a newer file.

**Weekly briefing.** One page to read once a week, also in short on the
Overview. Fixed rules write it, so it works without AI.

- **One thing to do**: the most pressing item under Needs attention, or
  something useful such as sorting a few transactions. What you dismissed there
  stays away here too.
- **What changed** in the last 7 full days. Regular bills are kept apart, so a
  week with rent in it does not look expensive. The rest is compared with a
  usual week: the middle one of up to eight weeks before. It also names a
  category well above its usual, money that came in, price rises, net worth and
  the budget so far. Each line opens the figures behind it.
- **Due in the next 7 days**, and about how much is free until payday.

If a bank or file has not caught up, it says which account is missing days
instead of showing too little spending. To have it read to you every week, copy
the request at the bottom of the page into a connected AI app that can run
things on a schedule.

**Budget.** A monthly amount per category, compared with what you spent.

- **Setting it up** takes one press. The amounts are already filled in with
  your average over the last three full months. Change any, or leave some out.
  You can also budget a smaller category such as Groceries, or one amount for
  all spending together.
- **One bar per category** shows what is spent, and a mark shows what is usual
  by today: the share of the month gone by, or more for a bill that always
  comes early, such as rent. Well past the mark is "running ahead".
- **Changes count from this month on.** Earlier months keep the budget they
  had, and "How each month ended" lists them.
- When a budget is over, or heading there, it shows under **Needs attention**.

The amounts spent are the same as "Spending by category" in Reports. Refunds
are taken off. Unspent money is not carried into the next month.

**Goals.** What you are saving for, and your cushion: how long your money
would last if no more came in.

- **"You could cover 2.4 months"** is the money in your checking and savings
  accounts, minus what is set aside for goals, divided by what you usually
  spend in a month (the average of the last three full months). It is rounded
  down. CDs, health and education accounts are left out unless you choose them.
  A second figure counts only the basics, such as housing and groceries. Card
  debt is shown next to it, not taken off. You choose how many months to aim for.
- **Add a goal** with an amount and, if you like, a date. Type in what you put
  aside, or let the goal follow the whole balance of one account.
- **A weekly amount for each.** With a date, it is what the date needs. Without
  one, it is a share of half the money you usually have left over, after the
  goals with dates. The page says so when the dates need more than you have.
- **Needs attention** shows a goal that is reached, falls behind, or whose date
  has come. **Finish** a goal when you spend the money.

Goals only keep count. They never move money at your bank.

**Interest & fees.** Interest charged and fees, per card and per month, with
the yearly pace if the last 3 full months continue, each card's APR when the
bank shares it, and every single charge.

**All accounts.** Every account with its balance, under cash, cards,
investments, property and loans, with a total for each. Press one for its own
page: the balance now and over time, what matters for that kind of account
(limit used, payment due and interest rate for a card, money in for a bank
account), and its latest transactions. **Edit** there changes its short name,
who it belongs to, or hides it. On a laptop the same list stays in the menu, so
any account is one press away from any page.

**Plan a goal.** Under Plan, Goals, press **Plan** on a goal and slide how much you put
aside each week. It draws the way there and names the day; **Use this date** makes
that day the goal's date.

**This month so far.** Reports opens on this month, with its spending drawn day
by day next to a usual month: the average of the three full months before it.
It says how much more or less you spent than usual by this day. Pick other
dates, or a category or shop, and the chart by month is back.

**Names & groups.** Give each card or account a short name ("Travel card",
"Joint checking"); it is used everywhere, including your AI apps. Make groups
like "Business cards" or "Household"; each group then appears in every
account picker.

**Yours, mine, ours.** On **Names & groups**, add the names of the people in
your home and choose who each account belongs to: one person, or shared. A row
of names then appears at the top of the pages. Press one to see only those
accounts, on the Overview, Reports, Calendar, Until payday, Investments, loans
and the rest. The Overview also shows each person's part of the net worth.

- The budget, goals, weekly briefing, credit profile and categories always cover everyone.
- Money owed to people and payments you typed in are not on an account, so they
  only show under **Everyone**.
- Each new tab starts at **Everyone**.
- Labels are for looking, not for privacy: everyone who signs in sees everything.

**Investments.** What each investment or retirement account holds, the mix of
stocks, bonds and cash, how much it gained since you bought it, and what the
funds charge a year. Holdings arrive in one of three ways:

- **From the bank.** SimpleFIN sends them with each sync when the bank shares
  them. With Plaid, press **Get it from my bank** first, because
  [Plaid charges for it](PLAID.md#investments).
- **From a file.** Press **Add from a file** and pick the positions file from Fidelity,
  Schwab, Vanguard or most other brokers (CSV, or QFX/OFX). You see what it
  found and choose the account before anything is saved. A newer file replaces
  what the account held.
- **Typed in.** Press **Type it in**. A ticker or a name, with the shares and price or just the value.

The app does not look up prices. Each one shows the day it is from, and you get
a reminder on the page when yours are more than a month old. **Update prices**
changes them all at once.

Holdings never count twice: net worth uses the account's balance. For an
account you added yourself, the balance follows its holdings. If you typed a
bigger balance, the rest shows as "Cash or not listed".

The kind and the yearly fee of well-known funds are filled in. Where the app
doesn't know, it says so, and you can set them with **Edit**. Gains leave out
dividends, past sales and taxes. None of this is investment advice.

**Loans & gifts.** For each mortgage, car loan and student loan: the month it is
paid off, the interest still to pay, where your next payment goes, and what
paying more each month saves (move the slider). Loans at linked banks show up
on their own. Many banks also share the rate and payment of mortgages and
student loans; when yours doesn't, press **Edit** and type them from your
statement. What you type is used instead of the bank's number. **Add a loan**
is for a lender you have not linked; the app then counts down what you owe
each month, but your net worth keeps the balance you typed until you update it.

A mortgage payment often includes property tax and insurance. That part does
not pay down the loan, so the app works it out from the loan's original terms
or asks you for it.

The lower half is for money that never went through your accounts, entered by
hand: a loan is to be paid back (what is still owed counts as debt), a gift
is not.

**Welcome.** An empty dashboard opens with three choices: add a bank file,
connect a bank, or look around with sample data. After the first account, a
short list shows what is left to set up. Skip or hide it and it stays away.

**Sample data.** A made-up household, for one browser tab at a time. It lives in
a separate throwaway database, so nothing you click changes your own data, and
other tabs, syncing and AI apps keep using your real data. Click **Exit sample
data** to leave.

**More than one currency.** Totals use one currency: US dollars if any of the
chosen accounts is in dollars, otherwise the most common one. Accounts in other
currencies are named above the totals and left out of them. Nothing is
converted. Choose one of those accounts by itself to see its own totals.

**Import.** Add transactions from files you download from your bank, and
add accounts for banks you have not linked ([IMPORT.md](IMPORT.md)). Point it
at the folder where you save bank files and new ones appear by themselves,
ready to review.

**Banks & sync** (was Settings). Bank connections, Sync now, Add account, and the switch for
interest rates. **Weekly backup** saves an encrypted copy in a folder you pick
([HOSTING.md](HOSTING.md#backups)).

## Interest rates (APR), minimum payment and due date

Interest you were actually charged is always shown: it comes from your
transactions. The APR, last statement, minimum payment and due date come from
the bank through Plaid's "Liabilities" data, which needs your OK once per
bank login:

1. Open **Banks & sync** and click **Turn on interest rates** next to the bank.
2. Plaid opens. Approve sharing the extra information (log in to the bank if
   it asks).
3. Done. It does **not** count as a new Plaid connection; it updates the
   existing one.

Banks you link from now on ask for this permission at the start.

## Importing bank files

See [IMPORT.md](IMPORT.md): where to download files, which banks are
recognized, and how duplicates are avoided.

## How the numbers work

- **Spending** leaves out transfers between your accounts, credit card
  payments and bounced payments ("Returned Payment"), so nothing is counted
  twice. It includes interest and fees, because those are real costs.
  Refunds reduce their category.
- **Card interest** is its own category ("Card interest") instead of being
  inside "Bank fees". It is found by Plaid's category or, when that is
  missing, by descriptions like "PURCHASE INTEREST CHARGE".
- **Fees** are bank and card fees such as annual fees and foreign transaction
  fees.
- **Limit used** = card balance ÷ credit limit. Above 70% is flagged.
- Pending transactions are included and shown in grey.

## For developers

- Numbers: `src/services/reports.js` (`overview`, `report`, `reportCsv`,
  `interestReport`, `accountsDetailed`). The classification rules
  (`IS_INTEREST`, `IS_FEE`, `IS_TRANSFER`, ...) are SQL snippets at the top.
- Nicknames and groups: `src/services/accountSettings.js`.
- First run: `public/welcome.js`. Sample data: `public/sample-data.js` marks the
  tab's requests with `X-Sample-Data: 1`; `src/app.js` sends marked requests to
  the app made by `src/sample/app.js` (in memory with Node, a second Durable
  Object on Cloudflare).
- Which accounts count toward totals: `src/services/currency.js`.
- Card details from Plaid Liabilities: `src/services/liabilities.js`, called
  from `syncConnection`. It never fails the regular sync. Status per
  connection is in `connections.liabilities_status`.
- API: `GET /api/overview`, `/api/report`, `/api/report.csv`, `/api/interest`,
  `/api/meta`; `POST /api/accounts/:id/nickname`, `/api/groups`,
  `/api/groups/:id/update`, `/api/groups/:id/delete`. Selection params:
  `accounts=1,2`, `group=<id or name>`, `scope=cards|cash`,
  `person=<id or name>|shared|none`.
- Page: `public/app.js` (views and hash routing), `public/charts.js` (SVG
  charts, no libraries), `public/styles.css`.
- Imports: `src/services/imports.js` (readers, account guess, categories,
  `planImport` / `commitImport` / `undoImport`), migration
  `004_imports.sql`, routes `POST /api/import/preview`, `/api/import/commit`,
  `GET /api/imports`, `POST /api/imports/:id/undo`. Keys: `ofx:<account>:<FITID>`
  or a hash of account, date, amount, description and the row's position
  among identical rows in the file. Rows dated 3+ days into Plaid's history
  for that account are skipped; within 3 days of its start they are matched
  by amount.
- Weekly briefing: `src/services/briefing.js` (the rules and the wording),
  `public/briefing.js`, tests in `test/briefing.test.js`.
- People: `src/services/people.js`, `public/household.js` (the filter; a new page
  or route that takes `person` is added to its lists), tests in
  `test/people.test.js`.
- Budget: `src/services/budget.js`, `public/budget.js`, tests in
  `test/budget.test.js`.
- Goals and cushion: `src/services/goals.js`, `public/goals.js`, tests in
  `test/goals.test.js`.
- Corrections and rules: `src/services/corrections.js`, `public/categories.js`,
  tests in `test/corrections.test.js`.
- Changes AI apps suggest: `src/services/suggestions.js`,
  `src/mcp/suggest-tools.js`, `public/suggestions.js`, tests in
  `test/suggestions.test.js`.
- Tests: `test/reports.test.js`, `test/imports.test.js`.
