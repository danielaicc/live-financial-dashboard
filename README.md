# Personal Finance Dashboard

A private, **self-hosted** dashboard for your money — "self-hosted" means it
runs on a computer or server you control instead of a company's subscription
service. Everything is stored in one database file that belongs to you, showing
all your accounts and transactions in one place.

- **Start with bank files (recommended):** drop in CSV downloads from Chase,
  Bank of America, Wells Fargo, Capital One, American Express, Citi, Discover,
  Apple Card, U.S. Bank and most other banks, or any QFX/OFX (Quicken) file.
  PDF statements work too, with no AI involved. No extra account or keys needed.
- **Add automatic syncing when you want it (optional):** with **SimpleFIN**
  (about $15 a year) you paste one token and you're done. With **Plaid** it is
  free, using your own keys, but takes more setup. Either way, balances and
  transactions update by themselves and go straight to your own machine.
  [Compare them](docs/SIMPLEFIN.md#which-way-is-right-for-me).
- **See the big picture:** net worth, cash, card balances, spending by
  category and merchant, income, interest and fees, month by month.
- **Reports** over any dates with filters and a CSV download.
- **Categories you can fix.** Tap a wrong category, change it, and choose
  "always do this" for that shop. Syncs never undo it, and you can.
- **A weekly briefing.** What changed, what is due and one thing to do, in
  plain sentences. An AI app you connect can read it to you every week.
- **A simple budget.** Start with amounts taken from what you usually spend,
  then see one bar per category: on pace, running ahead or over.
- **Goals and a cushion.** See how many months your savings could cover, and
  how much to put aside each week for a trip, a car or a deposit.
- **Cards:** how much of each limit is used, APR, minimum payment and due
  date (when your bank shares them), and what interest is costing you.
- **Loans made plain:** when your mortgage, car loan or student loan is paid
  off, the interest still to come, and what an extra $100 a month saves.
- **Yours, mine, ours.** Label each account as one person's or shared, then see
  any page for one of you, or for everyone.
- **Investments in full:** what your brokerage, IRA and 401(k) accounts hold,
  the mix of stocks, bonds and cash, what you gained, and what the funds cost
  you a year. From your bank, a broker's file, or typed in.
- **Short names and groups** for your accounts, and a place to note **loans
  and gifts** that never went through a bank.
- **Ask your AI app** (Claude, ChatGPT and others) about your money through
  the built-in AI connector (optional). It can only read. If you allow it, your
  AI app can also suggest categories and names, and **nothing changes until
  you approve it** in the dashboard.

No subscription, no tracking, and nobody else ever sees your data.

## 1. Try the live demo

**[Try the live demo](https://danielaicc.github.io/live-financial-dashboard/)** in your browser. It is filled with
made-up data, nothing to install, and nothing you change is saved.

[![A tour of the dashboard. Click to watch the video](https://danielaicc.github.io/live-financial-dashboard/tour/tour.gif)](https://danielaicc.github.io/live-financial-dashboard/tour/)

**[Watch the one-minute tour](https://danielaicc.github.io/live-financial-dashboard/tour/)**

<details>
<summary><b>See each screen</b> (click a picture to enlarge)</summary>
<br>

| | | |
| :---: | :---: | :---: |
| [<img src="https://danielaicc.github.io/live-financial-dashboard/tour/overview.png" width="260" alt="Overview">](https://danielaicc.github.io/live-financial-dashboard/tour/overview.png) | [<img src="https://danielaicc.github.io/live-financial-dashboard/tour/calendar.png" width="260" alt="Calendar">](https://danielaicc.github.io/live-financial-dashboard/tour/calendar.png) | [<img src="https://danielaicc.github.io/live-financial-dashboard/tour/payday.png" width="260" alt="Until payday">](https://danielaicc.github.io/live-financial-dashboard/tour/payday.png) |
| **Overview:** what needs attention, net worth and spending | **Calendar:** upcoming bills and paydays, found in your transactions | **Until payday:** what is OK to spend after your bills |
| [<img src="https://danielaicc.github.io/live-financial-dashboard/tour/reports.png" width="260" alt="Reports">](https://danielaicc.github.io/live-financial-dashboard/tour/reports.png) | [<img src="https://danielaicc.github.io/live-financial-dashboard/tour/cards.png" width="260" alt="Accounts and groups">](https://danielaicc.github.io/live-financial-dashboard/tour/cards.png) | [<img src="https://danielaicc.github.io/live-financial-dashboard/tour/assets.png" width="260" alt="Assets and home">](https://danielaicc.github.io/live-financial-dashboard/tour/assets.png) |
| **Reports:** any dates, filtered by account, category, merchant or amount, with a CSV download | **Names & groups:** your own short names and groups, plus a card payoff plan | **Assets & home:** what your home is worth, the mortgage, and your share |
| [<img src="https://danielaicc.github.io/live-financial-dashboard/tour/settings.png" width="260" alt="Banks and sync">](https://danielaicc.github.io/live-financial-dashboard/tour/settings.png) | [<img src="https://danielaicc.github.io/live-financial-dashboard/tour/import.png" width="260" alt="Import">](https://danielaicc.github.io/live-financial-dashboard/tour/import.png) | [<img src="https://danielaicc.github.io/live-financial-dashboard/tour/categories.png" width="260" alt="Categories">](https://danielaicc.github.io/live-financial-dashboard/tour/categories.png) |
| **Banks & sync:** connect your banks, then pick the accounts to add | **Import:** drop in bank files and check every line before anything is saved | **Categories:** fix one once and it stays fixed, for past and future transactions |
| [<img src="https://danielaicc.github.io/live-financial-dashboard/tour/loans.png" width="260" alt="Loans and gifts">](https://danielaicc.github.io/live-financial-dashboard/tour/loans.png) | [<img src="https://danielaicc.github.io/live-financial-dashboard/tour/budget.png" width="260" alt="Budget">](https://danielaicc.github.io/live-financial-dashboard/tour/budget.png) | [<img src="https://danielaicc.github.io/live-financial-dashboard/tour/ai.png" width="260" alt="Suggestions from an AI app">](https://danielaicc.github.io/live-financial-dashboard/tour/ai.png) |
| **Loans & gifts:** when each loan is paid off, and what paying extra saves | **Budget:** set in one press from what you usually spend | **AI suggestions:** your AI app suggests, and nothing changes until you approve |
| [<img src="https://danielaicc.github.io/live-financial-dashboard/tour/investments.png" width="260" alt="Investments">](https://danielaicc.github.io/live-financial-dashboard/tour/investments.png) | [<img src="https://danielaicc.github.io/live-financial-dashboard/tour/goals.png" width="260" alt="Goals">](https://danielaicc.github.io/live-financial-dashboard/tour/goals.png) | [<img src="https://danielaicc.github.io/live-financial-dashboard/tour/briefing.png" width="260" alt="Weekly briefing">](https://danielaicc.github.io/live-financial-dashboard/tour/briefing.png) |
| **Investments:** your mix, gains and what the funds cost you | **Goals:** how long your savings would last, and what to put aside | **Weekly briefing:** what changed, and what is coming |
| [<img src="https://danielaicc.github.io/live-financial-dashboard/tour/transactions.png" width="260" alt="Transactions">](https://danielaicc.github.io/live-financial-dashboard/tour/transactions.png) | [<img src="https://danielaicc.github.io/live-financial-dashboard/tour/account.png" width="260" alt="One account">](https://danielaicc.github.io/live-financial-dashboard/tour/account.png) | |
| **Transactions:** everything in one list, with search, filters and changes to several at once | **A page for each account:** its balance over time, what is due, and the latest activity | |

It also fits a phone:

<img src="https://danielaicc.github.io/live-financial-dashboard/tour/phone.png" alt="Overview on a phone" width="240">

</details>

All pictures use made-up sample data.

## Choose how to run it

Pick whichever option matches how you want to use the dashboard. You do not
need Docker or a terminal for the demo, Cloudflare Workers, or the desktop app.

| Option | Where the data lives | What it costs | Computer must stay on? | Works on a phone? |
| --- | --- | --- | --- | --- |
| **[1. Try the live demo](#1-try-the-live-demo)** | In your browser tab only (made-up data, erased on reload) | Free | No | Yes, open the demo link on your phone |
| **[Option 1: 1-Click Free Cloud (Cloudflare Workers)](#option-1-1-click-free-cloud-cloudflare-workers)** | In your own Cloudflare Durable Object SQLite database (protected by your password and HTTPS) | **$0/month** on Cloudflare Workers Free tier | No — always on | Yes — steady HTTPS URL, phone & AI/MCP ready |
| **[Option 2: 1-Click Local Desktop App](#option-2-1-click-local-desktop-app)** | On your own computer, outside cloud-synced folders | **$0/month forever** | Yes, while syncing automatically | No (`127.0.0.1` only) |
| **[Other cloud hosts (Render, Railway, Fly.io)](#other-cloud-hosts)** | On that cloud host's saved disk (protected by your password and HTTPS) | A few dollars a month | No — always on | Yes, from any phone or computer |
| **[Manual local setup (Node.js ZIP)](#manual-local-setup-nodejs-zip)** | In `data/` on your own computer | Free | Yes, while you view it or sync automatically | Optional via private network ([docs/HOSTING.md](docs/HOSTING.md)) |

Want the same dashboard on your computer **and** your phone? See
[One dashboard on all your devices](docs/DEVICES.md).

Already comfortable with a **terminal** (the text command window on your
computer)? Jump to **[Developer setup](#developer-setup)** at the bottom.

## Option 1: 1-Click Free Cloud (Cloudflare Workers)

The easiest always-on setup: deploy your own private dashboard with a steady
HTTPS URL, zero Docker, and **$0/month** on Cloudflare's Workers Free plan.

- **Where the data lives:** inside a private SQLite database in your own
  Cloudflare account (`FinanceDashboardDO`). The setup page asks you to choose
  a password (`APP_PASSWORD`, at least 12 characters). Every page, script, and
  API route needs it, with optional Cloudflare Access in front.
- **What it costs:** **$0/month** on Cloudflare Workers Free (5 GB total SQLite
  storage, 1 GB per Durable Object, 100k requests/day).
- **Computer must stay on?** No — automatic bank sync runs every 6 hours via
  Cloudflare Cron Trigger.
- **Works on a phone & AI apps?** Yes — steady HTTPS address, phone-ready Plaid
  Hosted Link, and built-in `/mcp` for Claude and ChatGPT.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/danielaicc/live-financial-dashboard)

See **[docs/CLOUDFLARE.md](docs/CLOUDFLARE.md)** for the full step-by-step
setup (setting `APP_PASSWORD`, connecting Plaid Hosted Link, optional RentCast
home values, optional Cloudflare Access, and `/mcp` AI connector setup).

## Option 2: 1-Click Local Desktop App

Run the dashboard as a normal app on your computer — **zero Docker, zero
Node.js, zero Git, and zero terminal**.

- **Where the data lives:** 100% locally on your computer inside your OS app
  data folder (`~/Library/Application Support/Personal Finance Dashboard/data`,
  `%APPDATA%\Personal Finance Dashboard\data`, or
  `~/.config/Personal Finance Dashboard/data`), never inside Desktop, Documents,
  Downloads, OneDrive, or iCloud Drive.
- **What it costs:** **$0/month forever**.
- **Computer must stay on?** Only while you want scheduled Plaid syncs to run
  in the background (closing the window keeps the tray icon running).
- **Works on a phone?** Not by itself — it listens strictly on `127.0.0.1` on
  this computer. The app can also open a dashboard you run on Cloudflare or a
  home server, so your phone and computer share one
  ([docs/DEVICES.md](docs/DEVICES.md)). To move later, use **Banks & sync →
  Backups & restore → I'm moving to another copy**.

Download the file for your computer (no GitHub account needed) and open it:

| Your computer | Download |
| --- | --- |
| **Mac with an Apple chip** (M1 or newer) | [Mac installer, Apple chip (.dmg)](https://github.com/danielaicc/live-financial-dashboard/releases/latest/download/Personal-Finance-Dashboard-mac-arm64.dmg) |
| **Mac with an Intel chip** | [Mac installer, Intel (.dmg)](https://github.com/danielaicc/live-financial-dashboard/releases/latest/download/Personal-Finance-Dashboard-mac-x64.dmg) |
| **Windows 10 or 11** (64-bit) | [Windows installer (.exe)](https://github.com/danielaicc/live-financial-dashboard/releases/latest/download/Personal-Finance-Dashboard-win-x64.exe) |
| **Ubuntu or Debian** (64-bit) | [Linux package (.deb)](https://github.com/danielaicc/live-financial-dashboard/releases/latest/download/Personal-Finance-Dashboard-linux-amd64.deb) |
| **Other Linux** (64-bit) | [Portable app (.AppImage)](https://github.com/danielaicc/live-financial-dashboard/releases/latest/download/Personal-Finance-Dashboard-linux-x86_64.AppImage) |

Not sure which Mac you have? Open the Apple menu and choose **About This Mac**:
it says either "Chip: Apple" or "Processor: Intel".

**The first time you open it,** your computer warns that it does not know who
made the app, because these installers are not signed with a paid certificate:

- **Mac:** drag the app into **Applications** and open it. When the warning
  appears, click **Done**, then go to **System Settings → Privacy & Security**
  and click **Open Anyway**.
- **Windows:** click **More info**, then **Run anyway**.

See **[docs/DESKTOP.md](docs/DESKTOP.md)** for step-by-step
first-launch instructions, tray controls, data folder paths,
and troubleshooting.

## Other cloud hosts

Prefer a traditional container host instead of Cloudflare Workers? Render,
Railway, Fly.io, and any Docker VPS work too — typically a few dollars a month
for the smallest paid plan plus a saved disk (free container plans do not keep
files across restarts).

[![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/danielaicc/live-financial-dashboard)

See [docs/CLOUD.md](docs/CLOUD.md) for Render, Railway, Fly.io, and a full
comparison of cloud hosts (including why static-only hosts like Vercel and
Netlify cannot run the database).

## Manual local setup (Node.js ZIP)

Prefer running directly from source without the desktop app installer?
Everything stays on your own computer in one private database file.

- **Where the data lives:** on your computer, inside the app's `data/` folder.
  Nothing is sent to any third party unless you choose to connect a bank later.
- **What it costs:** free.
- **Computer must stay on?** Yes — the dashboard and automatic bank syncing
  only run while your computer is awake and the app is open.
- **Works on a phone?** On this computer only by default. You can add private
  phone access later with Tailscale or a tunnel ([docs/HOSTING.md](docs/HOSTING.md)).

### Step 1: Download the dashboard (no GitHub account needed)

You do **not** need a GitHub account or any developer tools to download this
project. Pick either way:

1. **From this page:** click the green **Code** button near the top, then
   click **Download ZIP**.
2. **Or from the Releases page:** open
   [**Releases**](https://github.com/danielaicc/live-financial-dashboard/releases)
   and click **`Source code (zip)`** under the newest release.

Unzip the downloaded file and move the unzipped folder directly inside your
personal home folder — **not** inside Documents, Desktop or Downloads, because
many computers sync those folders to OneDrive or iCloud, which would upload
your database.

- **On Windows:** open File Explorer, click the address bar at the top, type
  `%USERPROFILE%` and press Enter — that is your home folder
  (`C:\Users\<your name>`). Note that Windows' **Extract All** often creates an
  extra outer folder; open the inner folder that contains `package.json`.
- **On macOS:** open Finder and press **Shift + Command + H** to open your Home
  folder, then drag the unzipped folder there.

### Step 2: Install Node.js

Install [**Node.js 22 or newer**](https://nodejs.org) — **Node.js** is the
free runtime that lets this app run directly on your computer. Download the
installer from nodejs.org and click through it with the default options.

### Step 3: Start the dashboard

- **On Windows (no terminal, WSL or Git Bash needed):** open the unzipped
  folder that contains `Start Dashboard.bat` in File Explorer and double-click
  **`Start Dashboard.bat`**. Because it came from an internet download and is
  not signed with a paid Windows publisher certificate, Windows Defender
  SmartScreen may show **"Windows protected your PC"** the first time: click
  **More info**, then **Run anyway**. A window opens, installs the app's
  required files on the first run (about a minute), starts the dashboard on
  this computer only with no password and no `.env` file needed, and opens
  **http://localhost:3000** in your browser. You can close that window once
  the dashboard is open; double-clicking `Start Dashboard.bat` again later
  opens your browser to the running dashboard.

  If Windows will not open the file, open the unzipped folder that contains
  `package.json` in File Explorer, click the address bar at the top, type
  `cmd` and press Enter, and run:

  ```cmd
  npm ci --omit=dev
  npm start
  ```

- **On macOS (no terminal needed):** open the unzipped folder that contains
  `Start Dashboard.command` and double-click **`Start Dashboard.command`**.
  Because it was downloaded from the internet and is not signed with a paid
  Apple Developer certificate, macOS may block it the first time: allow it
  once in **System Settings → Privacy & Security** (**Open Anyway**), or
  Control-click the file and choose **Open** on older macOS versions. A window
  opens, installs the app's required files on the first run (about a minute),
  starts the dashboard on this computer only with no password and no `.env`
  file needed, and opens **http://localhost:3000** in your browser. You can
  close that window once the dashboard is open; double-clicking
  `Start Dashboard.command` again later opens your browser to the running
  dashboard.

  If macOS will not open the file, open **Terminal** (press **Command + Space**,
  type `Terminal`, press Return), type `cd ` (with a space), drag the unzipped
  folder onto the Terminal window, press Return, and run:

  ```sh
  npm ci --omit=dev
  npm start
  ```

- **On Linux:** double-click `Start Dashboard.command`, or open a terminal in
  the unzipped folder that contains `package.json` and run
  `node src/cli/launch.js`.

When you see `running at http://localhost:3000`, open **http://localhost:3000**
in your browser. **`localhost`** is an address that means "this computer only"
— no other device on your network or the internet can open it, so no password
is asked for on this computer.

**To stop the dashboard:** double-click **`Stop Dashboard.bat`** (Windows) or
**`Stop Dashboard.command`** (macOS), or press **Control + C** if you started
it in a terminal window.

**Optional — start automatically when you sign in:** open a terminal in the
dashboard folder and run `node src/cli/launch.js --autostart-on` (uses your
personal Windows Startup folder with no administrator rights, or a macOS
LaunchAgent). Turn it off any time with `node src/cli/launch.js --autostart-off`.

> **Want a password (for phone access) right now?**
> That uses a private settings file called **`.env`** — a plain text file in
> the dashboard folder that holds your private settings and is never uploaded.
> On macOS or Linux, run `./setup.sh` to create it. On Windows, copy
> `.env.example` to `.env`, open `.env` in Notepad, set `APP_PASSWORD=` to a
> password of 12 or more characters, save, and restart the dashboard (see
> [docs/HOSTING.md](docs/HOSTING.md)). For automatic bank syncing with Plaid,
> you do not need `.env` — open **Banks & sync** inside the dashboard.

## First steps in the app

The first screen offers three ways to begin: add a bank file, connect a bank,
or look around with sample data (a made-up household, kept apart from your own
data, with an **Exit sample data** button at the top).

1. **Start with bank files (recommended):** choose **Add a file** and drop in a
   CSV, QFX/OFX or PDF statement downloaded from your bank. The page has the
   download steps for the big US banks, asks which account the file belongs to, and
   shows you a preview before anything is saved.
   Details: [docs/IMPORT.md](docs/IMPORT.md).
2. **Optional: automatic syncing with SimpleFIN.** Open **Banks & sync**, link
   your banks on SimpleFIN's site and paste the token it gives you
   (guide: [docs/SIMPLEFIN.md](docs/SIMPLEFIN.md)).
3. **Or automatic syncing with Plaid:** when you want balances and
   transactions to update automatically, open **Banks & sync** inside the
   dashboard and follow the 7 steps (guide: [docs/PLAID.md](docs/PLAID.md)).
   - You paste your Plaid `client_id` and Sandbox secret into the page — the
     app checks them with Plaid, runs an automatic self-test, and saves them
     without editing `.env` or restarting. Any bank files you imported stay
     right where they are.
   - You can optionally switch to **Practice mode** to try linking a pretend
     bank (`user_good` / `pass_good`) in a separate practice database, and
     click **Back to my real data** at any time.
   - Once Plaid approves your account for real banks, paste your Production
     secret in step 6 and turn on real banks in step 7.
   - Each real bank login you link uses one **Plaid connection** (all
     checking, savings and card accounts under that login count together as one
     connection). Plaid's free Trial plan includes 10 lifetime connections, and
     the dashboard counts and guards them for you.

## Or let your AI agent set it up

Prefer not to type commands? Paste this into an AI coding agent that can run
commands on your computer (Claude Code, Cursor, Codex and similar). It will
install the dashboard with Node.js or **Docker** (a tool that packages the app
and everything it needs into an isolated container) and walk you through each
choice.

```text
Please set up the self-hosted Personal Finance Dashboard on this computer and
walk me through it step by step. I am not a programmer, so explain each step
in plain language and wait for my answer when you need a choice from me.

Repository: https://github.com/danielaicc/live-financial-dashboard

1. Read README.md, docs/HOSTING.md and docs/PLAID.md in that repository first
   and follow them; do not guess at steps they already describe.
2. Check whether I have Node.js 22 or newer (or Docker). If I have neither,
   tell me which one you recommend for my computer and help me install it.
3. Ask me where to put the folder (inside my home folder, not Documents,
   Desktop or Downloads), then download or clone the repository there.
4. Run ./setup.sh from that folder if I am using Docker or want a password
   (or help me set APP_PASSWORD in .env on Windows). Tell me to save any
   password in my password manager.
5. Start the app (node src/cli/launch.js, npm start, or docker compose up -d
   --build) and confirm http://localhost:3000 opens.
6. Ask whether I want to start with bank files (CSV) on the Import page or
   link banks with Plaid. If Plaid: show me the step-by-step Plaid setup
   wizard inside Banks & sync (and docs/PLAID.md) so I can paste my own keys
   directly into the dashboard myself without editing .env.
7. Ask whether I want it to keep running in the background and whether I want
   to open it from my phone. If so, follow docs/HOSTING.md and explain the
   options before changing anything.

Rules: never ask me to paste my Plaid keys, my dashboard password or my bank
logins into this chat, and never print, log or commit the contents of .env or
the data folder. Do not expose the app to the internet unless I ask for it.
```

## Guides

| Guide | What it covers |
| --- | --- |
| [docs/IMPORT.md](docs/IMPORT.md) | Bank files: where to download them, which banks are recognized, how duplicates are avoided |
| [docs/SIMPLEFIN.md](docs/SIMPLEFIN.md) | Connecting banks with one token, and how bank files, SimpleFIN and Plaid compare |
| [docs/PLAID.md](docs/PLAID.md) | Setting up Plaid in Banks & sync, Practice mode, going live on Trial or paid plans, connection limits, banks that log in on their own site |
| [docs/CLOUDFLARE.md](docs/CLOUDFLARE.md) | 1-click free-tier Cloudflare Workers deployment (SQLite Durable Object, Cron sync, Plaid Hosted Link, RentCast BYOK, `/mcp`, optional Cloudflare Access) |
| [docs/DESKTOP.md](docs/DESKTOP.md) | 1-click local desktop app installers (`.dmg` / `.exe` / `.AppImage`), first-launch steps, tray actions, data folder locations, and packaging notes |
| [docs/DEVICES.md](docs/DEVICES.md) | One dashboard on your phone, Mac, Windows and Linux devices, always showing the same numbers |
| [docs/HOSTING.md](docs/HOSTING.md) | Every way to run it: your computer, Docker, a home server, a cloud server, and opening it from your phone with Tailscale, Cloudflare Tunnel or a reverse proxy |
| [docs/CLOUD.md](docs/CLOUD.md) | Cloud host comparison and setup: Cloudflare Workers ($0/month), Render, Railway, Fly.io, and what any host needs |
| [docs/UPDATING.md](docs/UPDATING.md) | Getting new versions: the update notice, `./update.sh`, updating from a ZIP ("Without git" — keep your `data/` folder!), automatic backups, going back |
| [docs/DASHBOARD.md](docs/DASHBOARD.md) | What each page shows and how the numbers are worked out |
| [docs/MCP.md](docs/MCP.md) | Connecting Claude, ChatGPT and other AI apps |
| [docs/DATA_MODEL.md](docs/DATA_MODEL.md) | How the data is stored (for developers) |

## Privacy and safety

- Your Plaid keys and password live only on your machine — in private files
  (`data/settings.json` and/or `.env`, readable only by your user and ignored
  by git), so nothing is ever uploaded.
- All data is in one SQLite file under `data/` (or the Docker volume),
  readable only by your user. It contains bank access tokens, so treat
  backups of it like a password.
- Turn on **Weekly backup** in Banks & sync and an encrypted copy goes into a
  folder you pick, such as OneDrive or iCloud Drive, every week.
- By default the app only answers on the computer it runs on (`localhost`).
  The moment it is reachable from other devices, every page needs your
  password, wrong tries are rate-limited, and sessions last 30 days.
- The AI (MCP) server is off until you turn it on, and each AI app must be
  approved with your password. AI apps can only read. If you allow suggestions
  (off by default), they can propose categories, names, notes and rules, and
  you approve or dismiss each one. They can never move money. See
  [SECURITY.md](SECURITY.md#what-ai-apps-can-do).
- Practice (Sandbox) test data and real data are kept in separate database
  files.
- Besides your bank connections through Plaid, the app makes one outside
  request: once a day it asks GitHub for this project's newest release
  number, so it can tell you about updates. Nothing about you is sent, and
  `UPDATE_CHECK=false` in `.env` turns it off.
- This is a personal tool for one person or household. It is not a bank, not
  financial advice, and comes with no warranty.

## Developer setup

For developers or self-hosters who prefer Git and Docker:

- **Where the data lives:** in `data/` (with Node.js) or the `finance-data`
  Docker volume on your machine or server.
- **What it costs:** free on your own machine (or the cost of your own server).
- **Computer must stay on?** Yes, while running locally or on a home server.
- **Works on a phone?** On `localhost` by default; reachable from other devices
  with Tailscale, a reverse proxy, or a tunnel ([docs/HOSTING.md](docs/HOSTING.md)).

You need [Docker](https://docs.docker.com/get-docker/) **or**
[Node.js 22 or newer](https://nodejs.org). In a terminal:

```sh
git clone https://github.com/danielaicc/live-financial-dashboard.git
cd live-financial-dashboard
./setup.sh
```

`setup.sh` creates `.env`, makes a strong password and shows it to you once,
offers to save your Plaid keys (press Enter to skip), checks that Docker is
running or Node.js 22+ is available, and offers to start the dashboard and
open it in your browser. You can also start the app yourself whichever way you
like:

**With Docker**

```sh
docker compose up -d --build
```

Or, without downloading the code, start the ready-made image (replace the
password with your own, 12 or more characters):

```sh
docker run -d --name finance-dashboard --restart unless-stopped \
  -p 127.0.0.1:3000:3000 -v finance-data:/app/data \
  -e APP_PASSWORD='choose-a-long-password' \
  ghcr.io/danielaicc/live-financial-dashboard:latest
```

**With Node.js**

```sh
npm install
npm start
```

Open **http://localhost:3000**. With Docker it asks for the password from
setup; with Node.js on your own computer it opens straight away.

No `bash`? Copy `.env.example` to `.env` and set `APP_PASSWORD` to 12 or more
characters by hand.

### Commands

| Command | What it does |
| --- | --- |
| `./setup.sh` | One-time setup; safe to run again |
| `npm start` | Start the app at http://localhost:3000 |
| `npm run sync` | Pull the latest data for every linked bank, then exit |
| `npm run status` | Print connections, balances and transaction count |
| `npm test` | Run the automated tests (they use a fake Plaid and a fake SimpleFIN) |
| `npm run mcp:setup` | Turn on AI app access |
| `npm run mcp:revoke` | List AI apps with access (`-- --all` signs them out) |
| `npm run service:install` | macOS: keep the app running in the background |
| `docker compose up -d --build` | Start with Docker |
| `./update.sh` | Update to the newest release (the dashboard tells you when there is one) |

### Codebase notes

- Node.js 22+, Express, SQLite (`better-sqlite3`), the official `plaid` SDK.
  Plain JavaScript, no build step. `npm test` runs everything offline.
- `src/plaid/client.js` is the only file that talks to Plaid, and
  `src/providers/simplefin.js` the only one that talks to SimpleFIN.
- `src/services/sync.js` syncs with `/accounts/get` and `/transactions/sync`.
- `src/services/imports.js` reads bank files. Bank layouts are one entry each
  in `CSV_FORMATS`; see [docs/IMPORT.md](docs/IMPORT.md#adding-a-bank).
- `src/services/reports.js` holds the dashboard's numbers.
- `src/mcp/` is the MCP server.
- `src/db/migrations/` holds numbered SQL files applied once each at startup.
- `demo/` builds the live demo: the same front end and routes running in the
  browser on made-up data (`npm run demo:build`, output in `demo/dist`). `npm
  run tour` also makes the tour video and the pictures above. Both run on
  every change to `main`; see [demo/TOUR.md](demo/TOUR.md).

## Contributing

This project is free and open source, and contributions are welcome. See
[CONTRIBUTING.md](CONTRIBUTING.md) for how to report a problem or send a
change, and [SECURITY.md](SECURITY.md) for reporting a security problem
privately. Never include real bank files, account numbers or keys in issues,
tests or pull requests; make up sample rows.

## License

Free to use, change and share under the [MIT License](LICENSE).
