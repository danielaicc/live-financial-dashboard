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

- The MCP server is **off** until you turn it on, and runs on its own port
  (3100), separate from the web app.
- **Every AI app must sign in.** When you add the connector, a page from your
  own server asks for your dashboard password (`APP_PASSWORD`). Each app gets
  its own access that renews itself; only fingerprints (hashes) of it are
  stored. Wrong passwords are rate-limited.
- AI apps run in the cloud, so they can only reach your dashboard through a
  public **https** address that you set up. Nothing is exposed until you do.
- You can cut off every connected app at any time with
  `npm run mcp:revoke -- --all`.

Remember that whatever an AI app reads from your dashboard is sent to that
AI provider as part of your chat.

## Setup

### 1. Turn it on

**Node.js:**

```sh
npm run mcp:setup
```

**Docker:** add `MCP_ENABLED=true` to `.env`, then `docker compose up -d`.

### 2. Give the MCP server a public https address

Use any method from [HOSTING.md](HOSTING.md), pointed at port **3100**:

- **Tailscale Funnel:** `tailscale funnel --bg 3100`. If the web dashboard
  already uses your Tailscale address, put this one on another port:
  `tailscale funnel --bg --https=8443 3100`, which gives
  `https://my-computer.example.ts.net:8443`.
- **Cloudflare Tunnel:** a second public hostname, for example
  `finance-ai.example.com`, pointing to `http://localhost:3100`.
- **Caddy on a server:** a second site block with
  `reverse_proxy 127.0.0.1:3100`.

Save the address and restart the app:

```sh
npm run mcp:setup -- https://finance-ai.example.com
```

(Docker: set `MCP_PUBLIC_URL=https://finance-ai.example.com` in `.env`, then
`docker compose up -d`.)

Check: opening the address in a browser should say *Personal Finance
Dashboard MCP server*. Your **connector URL** is the address plus `/mcp`.

### 3. Connect your AI apps

**Claude (web, desktop and phone).** In **Settings → Connectors**, add a
custom connector, name it *Finances* and paste your connector URL. When you
connect, a page from your server asks to allow access: enter your dashboard
password and click **Allow**. Try "Show my finance dashboard".

**ChatGPT and other apps.** Add a custom MCP connector with your connector
URL and OAuth sign-in (some plans need developer mode turned on first).
Approve with your password the same way.

**Claude Code** and other tools that support OAuth:

```sh
claude mcp add --transport http finances https://finance-ai.example.com/mcp
```

Tools that only accept a fixed header can use
`Authorization: Bearer <MCP_API_TOKEN>`, where the token is the
`MCP_API_TOKEN` line that `npm run mcp:setup` wrote to `.env`. Treat it like
a password.

**On the same computer** (a desktop AI app, no internet address needed). Add
this to the app's MCP configuration, with the real path to your folder:

```json
{
  "mcpServers": {
    "finances": {
      "command": "node",
      "args": ["/path/to/live-financial-dashboard/src/mcp/stdio.js"]
    }
  }
}
```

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
| `interest_report` | Interest and fees between two dates, per card and per month, with the yearly pace and every charge. |
| `report` | Any dates and filters (account, group, type, category, text, amount): totals, breakdowns and transactions. |
| `list_groups` | Your groups of accounts. |

Tools that take `account` accept a card's short name, last 4 digits, bank
name or id; `group` takes a group name. Set short names and groups in the web
app's **Cards & groups** page.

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
