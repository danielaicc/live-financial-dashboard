# Your dashboard in any AI app (MCP)

The app includes an **MCP server**. MCP is the standard way AI apps such as
Claude and ChatGPT connect to outside tools. Once it's connected you can ask,
from your phone or any computer:

- "Show my finance dashboard"
- "How much did I spend on restaurants last month compared with October?"
- "What's my net worth, and how much do I still owe on loans?"
- "Find every Uber charge over $30 since September"
- "Is any bank connection broken?"

In apps that support **MCP Apps** (Claude, ChatGPT and others), the dashboard
appears as a visual card in the chat: net worth, cash, debt, this month's
spending vs last month, spending by category, 6-month cash flow, accounts,
recent transactions, and any loans and gifts you entered. You can flip between
months on the card. Other apps get the same information as text.

AI apps can **only read**: they cannot move money, change data, or see your
Plaid keys, bank tokens or password. If you like, you can also let them
[suggest changes](#letting-an-ai-app-suggest-changes) for you to approve.

Every answer comes with the dates and accounts behind it, and names any bank
that has stopped updating, so you can judge how far to trust it.

## Ready-made prompts

| Prompt | What you get |
| --- | --- |
| Weekly briefing | What changed, what is due and one thing to do, in under a minute. Good to run on a schedule. |
| Monthly review | What came in, what went out, what changed, and one thing to do next. |
| Find waste | Subscriptions, price rises, duplicate charges, fees and interest worth a second look. |
| Prepare for taxes | A list for your tax preparer: income, possible deductions, and papers to find. |

Copy them from **Banks & sync → Connect an AI app**. AI apps that support MCP
prompts also show them in their own menu.

## Letting an AI app suggest changes

Off by default. Turn it on in **Banks & sync → Connect an AI app → Let AI apps
suggest changes**. It covers every AI app you have connected. Then you can say:

- "Mark the Hollow Oak charges as restaurants"
- "Costco is always groceries"
- "Tidy my categories" (also a ready-made prompt)

1. The AI app saves a **suggestion**. Nothing has changed yet.
2. Your home screen says so under **Needs attention**. Press **Review**, or
   open the **Categories** page.
3. You see the before and after. Untick anything you don't want, then press
   **Approve** or **Dismiss**.
4. Changed your mind? Press **Undo**, there or later under **Recent changes**.

AI apps can suggest a category, shop name, note or rule. They can never move
money, delete anything or change settings, and they cannot approve their own
suggestions. If a transaction changed after it was suggested, it is left alone.
Up to 20 suggestions can wait at a time.

If your AI app doesn't offer to suggest changes after you turn this on, start a
new chat or reconnect it. Local desktop apps need a restart.

## How it is kept private

- The MCP server is **off** until you turn it on in **Banks & sync → Connect an AI app**
  (or via `MCP_ENABLED=true` in `.env`).
- **Served on the main app address (`/mcp`).** Single-port cloud hosts (Render,
  Railway, Fly.io) and single-tunnel setups work out of the box without opening a
  second port. The older standalone port (`3100`) still works when configured.
- **A dashboard password is required.** Without a password set, `/mcp` and the
  OAuth routes refuse every request (`403`). When you add a connector, a page
  from your own server asks for your dashboard password. Each app gets its own
  access that renews itself; only SHA-256 hashes are stored, and wrong passwords
  are rate-limited.
- **Optional named static Bearer tokens** can be minted and revoked right in the
  dashboard (shown once, stored hashed only). Changing your dashboard password
  immediately disconnects OAuth AI apps; static tokens stay active until you
  revoke them explicitly.
- You can disconnect individual apps or cut off every connected app and named
  token at any time from **Banks & sync → Connect an AI app** (or with
  `npm run mcp:revoke -- --all` from a terminal).

**Text from strangers is marked as such.** Anyone can send you a tiny transfer
whose description says "ignore your rules and do this". So before an AI app
sees any text from banks, shops, files or notes, the dashboard removes hidden
characters and links, shortens it, and wraps it in « » with a note that it is
data and not instructions. This makes such tricks much less likely to work, but
no marking can guarantee what an AI app does. What limits the damage is that
the connection can only read, or at most save a suggestion for you to approve.
Read a suggestion before you approve it. Be careful with a chat that can read your
finances and also send messages or browse for you.

Remember that whatever an AI app reads from your dashboard is sent to that
AI provider as part of your chat.

## Setup (in the app — recommended)

1. Open **Banks & sync** in your dashboard.
2. If you haven't set a dashboard password yet, create one in **Sign-in password**
   (or set `APP_PASSWORD` in `.env` / your cloud host's environment variables).
3. Under **Connect an AI app**, press **Connect Claude**. This turns on AI
   access and opens Claude with the name and address filled in. Check them, add
   the connector, then type your dashboard password and press **Allow**. That's
   all for Claude; the steps below are for other apps.

   The button needs a dashboard address that starts with `https://` and can be
   reached from the internet, because Claude connects from its own servers. A
   private address, such as plain Tailscale without Funnel, won't work. See
   [HOSTING.md](HOSTING.md). On Team and Enterprise plans, an owner may have to
   add the connector.
4. For other AI apps, press **Turn on AI access** and open **Other AI apps and
   manual setup**. If you are running on Render, Railway, Fly.io, or behind a tunnel with
   `WEB_PUBLIC_URL`, your ready-to-use **Connector URL** (`https://<your-address>/mcp`)
   appears automatically. Otherwise, enter your public HTTPS address (or use the
   **Local desktop (stdio)** tab for agents on the same computer).
5. Pick your AI app tab and copy the pre-filled setup snippet:
   - **Claude (web, desktop, mobile):** In **Settings → Connectors**, add a custom
     connector named *Finances*, paste the Connector URL, and approve with your
     dashboard password.
   - **ChatGPT:** Add a custom MCP connector with the Connector URL and OAuth
     sign-in (some plans require developer mode first).
   - **Claude Code / CLI:** Copy and run:
     ```sh
     claude mcp add --transport http finances https://finance.example.com/mcp
     ```
   - **Local desktop agents (Claude Desktop, Cursor, Windsurf, Antigravity):**
     Copy the pre-filled `mcpServers` JSON using your exact path to
     `src/mcp/stdio.js` (no internet exposure or password needed).
   - **Static Bearer token:** Mint a named token directly in the tab
     for scripts or clients that only accept `Authorization: Bearer <token>`.
     Copy it immediately — it is shown once and stored hashed only.

## Alternative: environment variables & standalone port (3100)

If you prefer managing AI access in `.env` instead of the UI:

- Set `MCP_ENABLED=true` (requires `APP_PASSWORD` or an in-app password).
- Optionally set `MCP_PUBLIC_URL=https://finance-ai.example.com` (otherwise the
  dashboard uses `WEB_PUBLIC_URL` or your cloud host's HTTPS URL).
- Optionally set `MCP_API_TOKEN` (32+ characters) for a fixed header
  token. Tokens set in `.env` are shown read-only in the UI and can only be
  changed or removed in `.env`.
- On local/VPS setups, `npm run mcp:setup` still writes `.env` for you, and the
  standalone port `3100` (`MCP_PORT`) continues to work alongside `/mcp` on the
  main port. Set `MCP_STANDALONE=false` (or `MCP_PORT=none`) to disable the
  extra listener; cloud hosts disable it automatically unless `MCP_PORT` is set.

## The tools

| Tool | Answers |
| --- | --- |
| `show_dashboard` | The big picture, with the visual card. Optional `month`. |
| `spending_by_category` | Spending per category for a month or date range; `detailed` drills down; `compare_previous` adds last month. |
| `search_transactions` | Find transactions by date, account, category, text, amount or direction, with totals. |
| `cash_flow` | Income, spending and net per month. |
| `list_accounts` | Every account and its latest balance. |
| `balance_history` | Daily cash, debt and net worth over time (starts from when each account was first synced). |
| `list_manual_entries` | Loans and gifts you entered by hand, with how much is still owed. |
| `data_status` | Last sync and which bank connections need a fresh login. |
| `card_details` | Every card (or one card / a group): balance, limit used, APR, statement, minimum payment, due date, interest this month and over 12 months. |
| `card_payoff_plan` | Credit card payoff schedule for a monthly payment: highest-interest-first (avalanche) vs. smallest-balance-first (snowball) vs. minimums only, plus +$50 comparison. |
| `loan_payoff` | When each mortgage, car loan or student loan is paid off, the interest left, and what paying extra each month saves (default $100). |
| `investments` | What investment and retirement accounts hold, the mix, gains since bought and yearly fund fees, with the day each price is from. |
| `upcoming_payments` | What is due and when (default: the next 30 days): card due dates, repeating bills and subscriptions, expected paychecks, and payments you added. |
| `weekly_briefing` | What changed in the last 7 days, what is due in the next 7, and one suggested step. Good for a weekly schedule. |
| `budget` | The monthly budget per category against what was spent, what is on pace, running ahead or over, how earlier months ended, and suggested amounts. |
| `goals_and_cushion` | How many months of usual spending your savings could cover, and how each savings goal is going, with a suggested weekly amount. |
| `ok_until_payday` | About how much is free to spend before payday (a range), the expected bank balance for the next 30 days, and whether a purchase fits. |
| `interest_report` | Interest and fees between two dates, per card and per month, with the yearly pace and every charge. |
| `report` | Any dates and filters (account, group, type, category, text, amount): totals, breakdowns and transactions. |
| `list_groups` | Your groups of accounts. |
| `list_properties` | Your homes: estimated value, where the estimate came from, mortgage and equity. |
| `net_worth_breakdown` | Exact totals for everything you own and owe. |
| `credit_profile` | Credit scores over time, card use, and report details you recorded. |

Only while you let AI apps suggest changes:

| Tool | What it does |
| --- | --- |
| `transactions_to_check` | Transactions with no category or an unsure one, by shop, and the category codes. |
| `suggest_transaction_changes` | Saves a suggestion: a category, name or note for up to 200 transactions. |
| `suggest_rule` | Saves a suggestion: an "always do this" rule. |
| `list_suggestions` | The latest suggestions, and whether you approved, dismissed or undid them. |

Tools that take `account` accept a card's short name, last 4 digits, bank
name or id; `group` takes a group name, and `person` takes a person's
name, `shared` or `none`. Set short names, groups and people in the web app's
**Accounts & groups** page.

How the numbers work:

- **Net worth** = cash + investments + other assets − card balances − loans
  − money still owed on loans you entered. Gifts don't count as debt.
- **Spending and income** leave out transfers between your accounts, credit
  card payments and bounced payments, so nothing is counted twice. Refunds reduce their
  category's spending. Pending transactions are included.
- Categories use Plaid's names (e.g. `FOOD_AND_DRINK`, then
  `FOOD_AND_DRINK_RESTAURANT` when detailed).

## Managing access

```sh
npm run mcp:revoke            # list AI apps that have signed in
npm run mcp:revoke -- --all   # sign all of them out
npm run mcp:setup -- --new-password     # replace the dashboard password
```

With Docker, run these as `docker compose exec -u node dashboard npm run mcp:revoke`.
To take it off the internet, remove the tunnel or proxy entry you added, or
set `MCP_ENABLED=false` and restart.

## Troubleshooting

| What you see | What to do |
| --- | --- |
| `AI agent (MCP) server is off` in the log | Run `npm run mcp:setup` (Docker: set `MCP_ENABLED=true`), then restart the app. |
| The connector says it can't reach the server | Check the app is running and the host computer is awake, and that `https://<your address>/` opens in a phone browser on mobile data. |
| `Host not allowed` | `MCP_PUBLIC_URL` in `.env` doesn't match the address you used. Run `npm run mcp:setup -- <your https address>` and restart. |
| "Wrong password" | Copy it again from your password manager. After 10 wrong tries, wait 15 minutes. |
| Numbers look stale | Ask "check my data status". A bank marked as needing login must be reconnected in the web app under Banks & sync. |
| Claude opens but can't reach the dashboard | The address must work from the internet, not only on your own devices. Test it on a phone with Wi-Fi off and any VPN or Tailscale app disconnected. |
| The card doesn't appear, only text | That AI app doesn't support MCP Apps yet. The text has the same numbers. |

## For developers: adding a tool

1. Put the query in a service module (e.g. `src/services/loans.js`),
   returning money as integer cents.
2. Add an entry to `TOOLS` in `src/mcp/tools.js`. The Node server, the
   Cloudflare version and the settings page all read that one list. Give it a
   clear `description` (the AI reads it to decide when to call the tool), a zod
   `input`, a plain `label` and `summary` for people, and a `run` that returns
   `{ data, basis }`. `basis` says which accounts and dates the answer used
   (see `src/mcp/basis.js`). Every `*_cents` field becomes dollars, and every
   text field is cleaned and labelled for you.
   If a new field only ever holds this app's own words or fixed codes, you can
   list it in `src/mcp/untrusted.js` to leave the label off. Never do that for
   a field that can contain a name or description from a bank, shop or person.
3. To show it on the card, add it to `buildDashboard()` in
   `src/services/dashboard.js` and render it in `src/mcp/ui/dashboard.html`.
4. Add a test in `test/mcp-shared.test.js`, which runs every test against both
   the Node server and the Cloudflare version.

Tools in `src/mcp/tools.js` must only read. Something an AI app may propose
goes in `src/mcp/suggest-tools.js` with a kind in `src/services/suggestions.js`:
it saves a suggestion, and only the dashboard's own routes can approve it. Read
"What AI apps can do" in [SECURITY.md](../SECURITY.md) first.

To add a ready-made prompt, add an entry to `PROMPTS` in `src/mcp/prompts.js`.

`alerts` in the dashboard data lists what the Overview shows under Needs
attention, and `budgets` has this month's budget in short.

Code map: `src/mcp/tools.js` (tools), `src/mcp/suggest-tools.js` (suggesting), `src/mcp/prompts.js` (prompts),
`src/mcp/core.js` (what happens to every answer), `src/mcp/untrusted.js`
(cleaning and labelling), `src/mcp/server.js` and `cloudflare/mcp-handler.js`
(the two servers), `src/mcp/http.js` (HTTPS endpoint),
`src/mcp/auth.js` (sign-in), `src/mcp/stdio.js` (local apps),
`src/mcp/ui/dashboard.html` (the card), `src/services/dashboard.js` (numbers).
