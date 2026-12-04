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

**[Try the live demo](https://danielaicc.github.io/live-financial-dashboard/)** in your browser. It is filled with
made-up data, nothing to install, and nothing you change is saved.

[![A tour of the dashboard: overview, reports, interest and fees, cards, import and settings](docs/screenshots/tour.gif)](https://danielaicc.github.io/live-financial-dashboard/)

<details>
<summary><b>See each screen</b> (click a picture to enlarge)</summary>
<br>

| | | |
| :---: | :---: | :---: |
| [<img src="docs/screenshots/overview.png" width="260" alt="Overview">](docs/screenshots/overview.png) | [<img src="docs/screenshots/reports.png" width="260" alt="Reports">](docs/screenshots/reports.png) | [<img src="docs/screenshots/interest.png" width="260" alt="Interest and fees">](docs/screenshots/interest.png) |
| **Overview:** net worth, cash, card balances, this month against last | **Reports:** any dates, filtered by account, category, merchant or amount, with a CSV download | **Interest & fees:** what each card costs you, month by month |
| [<img src="docs/screenshots/cards.png" width="260" alt="Cards and groups">](docs/screenshots/cards.png) | [<img src="docs/screenshots/import.png" width="260" alt="Import">](docs/screenshots/import.png) | [<img src="docs/screenshots/settings.png" width="260" alt="Banks and sync">](docs/screenshots/settings.png) |
| **Cards & groups:** your own short names and groups of accounts | **Import:** drop in bank files and preview them before anything is saved | **Banks & sync:** bank connections and card interest rates |

It also fits a phone:

<img src="docs/screenshots/phone.png" alt="Overview on a phone" width="240">

</details>

All pictures use made-up sample data.

## Quick start

### Keep it on your own computer (macOS, no terminal)

1. **Download the dashboard:** click the green **Code** button near the top of
   this page, then click **Download ZIP** (or download the latest source ZIP
   from the [**Releases**](https://github.com/danielaicc/live-financial-dashboard/releases)
   page). No GitHub account is needed.
2. **Unzip it:** double-click the downloaded ZIP file in Finder, then move the
   unzipped folder somewhere private inside your Home or Documents folder.
3. **Install Node.js 22 or newer** if you do not have it yet: download the LTS
   installer from [nodejs.org](https://nodejs.org) and click through it. (If
   you skip this step, the starter will open nodejs.org for you.)
4. **Double-click `Start Dashboard.command`.** Because the file was downloaded
   from the internet and is not signed with a paid Apple Developer certificate,
   macOS Gatekeeper blocks it the first time:
   - **macOS 15 (Sequoia) and newer:** a warning says Apple could not verify
     the file is free of malware. Click **Done** (not **Move to Trash**), open
     **System Settings → Privacy & Security**, scroll down to **Security**,
     click **Open Anyway** next to `Start Dashboard.command`, confirm with your
     password or Touch ID, and click **Open**.
   - **macOS 14 (Sonoma) and earlier:** Control-click (or right-click)
     `Start Dashboard.command`, choose **Open**, and click **Open** in the
     dialog.
   - You only do this once. Future double-clicks open straight away.
5. **What you will see:** a window opens, installs the app's required files on
   the first run (about a minute), starts the dashboard on this computer only
   with no password and no `.env` file needed, and opens
   **http://localhost:3000** in your browser. You can close that window once
   the dashboard is open; to stop the dashboard later, run
   `node src/cli/launch.js --stop` (a dedicated Stop shortcut arrives next).

### Developer setup (terminal, Docker, or Linux)

You need [Docker](https://docs.docker.com/get-docker/) **or**
[Node.js 22 or newer](https://nodejs.org). Then, in a terminal:

```sh
git clone https://github.com/danielaicc/live-financial-dashboard.git
cd live-financial-dashboard
./setup.sh
```

`setup.sh` creates your private settings file (`.env`), makes a strong
password and shows it to you once, offers to save your Plaid keys (press
Enter to skip), checks that Docker is running or Node.js 22+ is available,
and offers to start the dashboard and open it in your browser. You can also
start it yourself whichever way you like:

**With Docker**

```sh
docker compose up -d --build
```

**With Node.js**

```sh
node src/cli/launch.js
```

Open **http://localhost:3000**. With Docker it asks for the password from
setup; with Node.js on your own computer it opens straight away.

On Windows, run these in WSL or Git Bash, or use Docker Desktop. No `bash`?
Copy `.env.example` to `.env` and set `APP_PASSWORD` to 12 or more
characters by hand.

## Or let your AI agent set it up

Prefer not to type commands? Paste this into an AI coding agent that can run
commands on your computer (Claude Code, Cursor, Codex and similar). It will
install the dashboard and walk you through each choice.

```text
Please set up the self-hosted Personal Finance Dashboard on this computer and
walk me through it step by step. I am not a programmer, so explain each step
in plain language and wait for my answer when you need a choice from me.

Repository: https://github.com/danielaicc/live-financial-dashboard

1. Read README.md, docs/HOSTING.md and docs/PLAID.md in that repository first
   and follow them; do not guess at steps they already describe.
2. Check whether I have Docker or Node.js 22 or newer. If I have neither,
   tell me which one you recommend for my computer and help me install it.
3. Ask me where to put the folder, then clone the repository there.
4. Run ./setup.sh from that folder. It creates my private .env file and a
   dashboard password. Tell me to save that password in my password manager.
5. Ask whether I want to link banks with Plaid now or start with bank files
   (CSV) only. If Plaid: point me to docs/PLAID.md to get my own keys, and
   have me enter them into ./setup.sh or the .env file myself.
6. Start the app (docker compose up -d --build, or npm install && npm start),
   confirm http://localhost:3000 opens, and show me where to link a bank in
   Banks & sync or import a file on the Import page.
7. Ask whether I want it to keep running in the background and whether I want
   to open it from my phone. If so, follow docs/HOSTING.md and explain the
   options before changing anything.

Rules: never ask me to paste my Plaid keys, my dashboard password or my bank
logins into this chat, and never print, log or commit the contents of .env or
the data folder. Start in Plaid Sandbox mode and only switch to real banks
when I say so. Do not expose the app to the internet unless I ask for it.
```

## Or host it in the cloud

No computer to leave running? A cloud host can run it for you, with an https
address that works from any device and the password always on.

[![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/danielaicc/live-financial-dashboard)

That button sets everything up on Render in one click. Railway, Fly.io and
any server that runs Docker work too. [docs/CLOUD.md](docs/CLOUD.md) has the
steps, what it costs (a few dollars a month; free plans have no saved disk),
and why hosts like Vercel cannot run it. Your data then lives on that
company's servers, so pick this only if you are comfortable with that.

## First steps in the app

1. **No Plaid yet?** Open **Import**, add an account under "Your own
   accounts", and drop in a file downloaded from your bank.
   Details: [docs/IMPORT.md](docs/IMPORT.md).
2. **With Plaid keys:** the app starts in **Sandbox**, with Plaid's fake test
   banks, so you can try everything safely. Open **Banks & sync → Add account**,
   pick any bank and log in with `user_good` / `pass_good`. When you're
   ready for your real banks, see [docs/PLAID.md](docs/PLAID.md).

## Guides

| Guide | What it covers |
| --- | --- |
| [docs/PLAID.md](docs/PLAID.md) | Getting your own Plaid keys, Sandbox, going live, connection limits, banks that log in on their own site |
| [docs/IMPORT.md](docs/IMPORT.md) | Bank files: where to download them, which banks are recognized, how duplicates are avoided |
| [docs/HOSTING.md](docs/HOSTING.md) | Every way to run it: your computer, Docker, a home server, a cloud server, and opening it from your phone with Tailscale, Cloudflare Tunnel or a reverse proxy |
| [docs/CLOUD.md](docs/CLOUD.md) | Running it on a cloud host instead: one-click Render, Railway, Fly.io, and what any host needs |
| [docs/UPDATING.md](docs/UPDATING.md) | Getting new versions: the update notice, `./update.sh`, automatic backups, going back |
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
- Besides your bank connections through Plaid, the app makes one outside
  request: once a day it asks GitHub for this project's newest release
  number, so it can tell you about updates. Nothing about you is sent, and
  `UPDATE_CHECK=false` in `.env` turns it off.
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
| `docker compose up -d --build` | Start with Docker |
| `./update.sh` | Update to the newest release (the dashboard tells you when there is one) |

## For developers

- Node.js 22+, Express, SQLite (`better-sqlite3`), the official `plaid` SDK.
  Plain JavaScript, no build step. `npm test` runs everything offline.
- `src/plaid/client.js` is the only file that talks to Plaid.
- `src/services/sync.js` syncs with `/accounts/get` and `/transactions/sync`.
- `src/services/imports.js` reads bank files. Bank layouts are one entry each
  in `CSV_FORMATS`; see [docs/IMPORT.md](docs/IMPORT.md#adding-a-bank).
- `src/services/reports.js` holds the dashboard's numbers.
- `src/mcp/` is the MCP server.
- `src/db/migrations/` holds numbered SQL files applied once each at startup.
- `demo/` builds the live demo: the same front end and routes running in the
  browser on made-up data (`npm run demo:build`, output in `demo/dist`). After
  changing how a screen looks, run `npm run screenshots` to retake the README
  pictures (needs Playwright, and ffmpeg for the animated tour).

## Contributing

This project is free and open source, and contributions are welcome. See
[CONTRIBUTING.md](CONTRIBUTING.md) for how to report a problem or send a
change, and [SECURITY.md](SECURITY.md) for reporting a security problem
privately. Never include real bank files, account numbers or keys in issues,
tests or pull requests; make up sample rows.

## License

Free to use, change and share under the [MIT License](LICENSE).
