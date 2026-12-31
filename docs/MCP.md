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

Everything is **read-only**: AI apps can look but cannot move money, change
data, or see your Plaid keys, bank tokens or password.

## How it is kept private

- The MCP server is **off** until you turn it on in **Banks & sync → AI Agent (MCP)**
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
  token at any time from **Banks & sync → AI Agent (MCP)** (or with
  `npm run mcp:revoke -- --all` from a terminal).

Remember that whatever an AI app reads from your dashboard is sent to that
AI provider as part of your chat.

## Setup (in the app — recommended)

1. Open **Banks & sync** in your dashboard.
2. If you haven't set a dashboard password yet, create one in **Sign-in password**
   (or set `APP_PASSWORD` in `.env` / your cloud host's environment variables).
3. Under **AI Agent (MCP)**, click **Turn on AI access**.
4. If you are running on Render, Railway, Fly.io, or behind a tunnel with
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
   - **Static Bearer token:** Mint a named read-only token directly in the tab
     for scripts or clients that only accept `Authorization: Bearer <token>`.
     Copy it immediately — it is shown once and stored hashed only.

## Alternative: environment variables & standalone port (3100)

If you prefer managing AI access in `.env` instead of the UI:

- Set `MCP_ENABLED=true` (requires `APP_PASSWORD` or an in-app password).
- Optionally set `MCP_PUBLIC_URL=https://finance-ai.example.com` (otherwise the
  dashboard uses `WEB_PUBLIC_URL` or your cloud host's HTTPS URL).
- Optionally set `MCP_API_TOKEN` (32+ characters) for a fixed read-only header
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
| `upcoming_payments` | What is due and when (default: the next 30 days): card due dates, repeating bills and subscriptions, expected paychecks, and payments you added. |
| `ok_until_payday` | About how much is free to spend before payday (a range), the expected bank balance for the next 30 days, and whether a purchase fits. |
| `interest_report` | Interest and fees between two dates, per card and per month, with the yearly pace and every charge. |
| `report` | Any dates and filters (account, group, type, category, text, amount): totals, breakdowns and transactions. |
| `list_groups` | Your groups of accounts. |

Tools that take `account` accept a card's short name, last 4 digits, bank
name or id; `group` takes a group name. Set short names and groups in the web
app's **Accounts & groups** page.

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
| The card doesn't appear, only text | That AI app doesn't support MCP Apps yet. The text has the same numbers. |

## For developers: adding a tool

1. Put the query in a service module (e.g. `src/services/investments.js`),
   returning money as integer cents.
2. Register a tool in `src/mcp/server.js` with `server.registerTool(...)`:
   a clear description (the AI reads it to decide when to call the tool), a
   zod `inputSchema`, `annotations: READ_ONLY`, and `return result(data)`.
   `result()` turns every `*_cents` field into dollars.
3. To show it on the card, add it to `buildDashboard()` in
   `src/services/dashboard.js` and render it in `src/mcp/ui/dashboard.html`.
4. Add a test in `test/mcp.test.js`.

Placeholders already exist for what's next: `budgets` and `alerts` in the
dashboard data say `installed: false`, and the `investments` group already
counts brokerage accounts toward net worth once linked.

Code map: `src/mcp/server.js` (tools), `src/mcp/http.js` (HTTPS endpoint),
`src/mcp/auth.js` (sign-in), `src/mcp/stdio.js` (local apps),
`src/mcp/ui/dashboard.html` (the card), `src/services/dashboard.js` (numbers).
