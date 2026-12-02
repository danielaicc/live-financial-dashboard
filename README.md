# Personal Finance Dashboard

A private, self-hosted dashboard for your money. It runs on your own computer
or server, keeps everything in one database file that never leaves it, and
shows all your accounts and transactions in one place.

- **Link your banks with Plaid** (optional), using your own free Plaid keys.
  Balances and transactions then sync by themselves every few hours.
- **Or drop in files from your bank.** CSV downloads from Chase, Bank of
  America, Wells Fargo, Capital One, American Express, Citi, Discover, Apple
  Card and U.S. Bank are recognized automatically, most other bank CSVs work
  too, and so does any QFX/OFX (Quicken) file. No Plaid account needed.
- **See the big picture:** net worth, cash, card balances, spending by
  category and merchant, income, interest and fees, month by month.
- **Reports** over any dates with filters and a CSV download.
- **Cards:** how much of each limit is used, APR, minimum payment and due
  date (when your bank shares them), and what interest is costing you.
- **Short names and groups** for your accounts, and a place to note **loans
  and gifts** that never went through a bank.
- **Ask your AI app** (Claude, ChatGPT and others) about your money through
  the built-in, read-only MCP server. Optional.

No account to create, no subscription, no tracking. You bring your own Plaid
keys; nobody else ever sees your data.

## What it looks like

All screens below use made-up sample data.

**Overview:** net worth, cash, card balances, this month against last, and the last 12 months.

![Overview](docs/screenshots/overview.png)

**Reports:** any dates, filtered by account, category, merchant or amount, with a CSV download.

![Reports](docs/screenshots/reports.png)

**Interest & fees:** what each card is costing you, month by month.

![Interest and fees](docs/screenshots/interest.png)

**Import:** drop in files from your bank and preview them before anything is saved.

![Import](docs/screenshots/import.png)

**On your phone:**

<img src="docs/screenshots/phone.png" alt="Overview on a phone" width="320">

## Quick start

You need [Docker](https://docs.docker.com/get-docker/) **or**
[Node.js 20 or newer](https://nodejs.org). Then, in a terminal:

```sh
git clone https://github.com/danielaicc/live-financial-dashboard.git
cd live-financial-dashboard
./setup.sh
```

`setup.sh` creates your private settings file (`.env`), makes a strong
password and shows it to you once, and offers to save your Plaid keys (press
Enter to skip). Then start the app whichever way you like:

**With Docker**

```sh
docker compose up -d --build
```

**With Node.js**

```sh
npm install
npm start
```

Open **http://localhost:3000**. With Docker it asks for the password from
setup; with Node.js on your own computer it opens straight away.

On Windows, run these in WSL or Git Bash, or use Docker Desktop. No `bash`?
Copy `.env.example` to `.env` and set `APP_PASSWORD` to 12 or more
characters by hand.

## First steps in the app

1. **No Plaid yet?** Open **Import**, add an account under "Your own
   accounts", and drop in a file downloaded from your bank.
   Details: [docs/IMPORT.md](docs/IMPORT.md).
2. **With Plaid keys:** the app starts in **Sandbox**, with Plaid's fake test
   banks, so you can try everything safely. Open **Settings → Add account**,
   pick any bank and log in with `user_good` / `pass_good`. When you're
   ready for your real banks, see [docs/PLAID.md](docs/PLAID.md).

## Guides

| Guide | What it covers |
| --- | --- |
| [docs/PLAID.md](docs/PLAID.md) | Getting your own Plaid keys, Sandbox, going live, connection limits, banks that log in on their own site |
| [docs/IMPORT.md](docs/IMPORT.md) | Bank files: where to download them, which banks are recognized, how duplicates are avoided |
| [docs/HOSTING.md](docs/HOSTING.md) | Every way to run it: your computer, Docker, a home server, a cloud server, and opening it from your phone with Tailscale, Cloudflare Tunnel or a reverse proxy |
| [docs/DASHBOARD.md](docs/DASHBOARD.md) | What each page shows and how the numbers are worked out |
| [docs/MCP.md](docs/MCP.md) | Connecting Claude, ChatGPT and other AI apps |
| [docs/DATA_MODEL.md](docs/DATA_MODEL.md) | How the data is stored (for developers) |

## Privacy and safety

- Your Plaid keys and password live only in `.env` on your machine. That
  file is ignored by git, so it is never uploaded.
- All data is in one SQLite file under `data/` (or the Docker volume),
  readable only by your user. It contains bank access tokens, so treat
  backups of it like a password.
- By default the app only answers on the computer it runs on. The moment it
  is reachable from other devices, every page needs your password, wrong
  tries are rate-limited, and sessions last 30 days.
- The AI (MCP) server is off until you turn it on, is read-only, and each AI
  app must be approved with your password.
- Sandbox test data and real data are kept in separate database files.
- This is a personal tool for one person or household. It is not a bank, not
  financial advice, and comes with no warranty.

## Commands

| Command | What it does |
| --- | --- |
| `./setup.sh` | One-time setup; safe to run again |
| `npm start` | Start the app at http://localhost:3000 |
| `npm run sync` | Pull the latest data for every linked bank, then exit |
| `npm run status` | Print connections, balances and transaction count |
| `npm test` | Run the automated tests (they use a fake Plaid) |
| `npm run mcp:setup` | Turn on AI app access |
| `npm run mcp:revoke` | List AI apps with access (`-- --all` signs them out) |
| `npm run service:install` | macOS: keep the app running in the background |
| `docker compose up -d --build` | Start, or update after `git pull`, with Docker |

## For developers

- Node.js 20+, Express, SQLite (`better-sqlite3`), the official `plaid` SDK.
  Plain JavaScript, no build step. `npm test` runs everything offline.
- `src/plaid/client.js` is the only file that talks to Plaid.
- `src/services/sync.js` syncs with `/accounts/get` and `/transactions/sync`.
- `src/services/imports.js` reads bank files. Bank layouts are one entry each
  in `CSV_FORMATS`; see [docs/IMPORT.md](docs/IMPORT.md#adding-a-bank).
- `src/services/reports.js` holds the dashboard's numbers.
- `src/mcp/` is the MCP server.
- `src/db/migrations/` holds numbered SQL files applied once each at startup.

Contributions are welcome. Please never include real bank files, account
numbers or keys in issues, tests or pull requests; make up sample rows.

## License

MIT. See [LICENSE](LICENSE).
