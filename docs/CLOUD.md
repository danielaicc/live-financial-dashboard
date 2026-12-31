# Hosting it in the cloud

You do not have to run the dashboard on your own computer. A cloud host can
run it for you, always on, with an https address you open from any device.

**Before you choose this, know the trade:** your financial data and bank
access tokens will be stored on that company's servers instead of at home.
The app protects itself with your password on every page, https, and a limit
on wrong password tries, and nobody else gets an account. If you want the
data to stay in your house, use [HOSTING.md](HOSTING.md) instead.

## What any host needs

The app keeps all your data in one SQLite database and runs scheduled bank
syncs. A cloud host needs persistent SQLite storage plus encrypted secret
settings ("environment variables"), which decides which hosts fit:

| Needed | Why |
| --- | --- |
| Persistent SQLite storage (a Durable Object on Cloudflare Workers, **or** a saved disk at `/app/data` on a container host) | Your database lives there; without persistent storage, everything is lost on restart |
| Always-available runtime or Cron Trigger | Serves the dashboard and syncs your banks on a schedule |
| Secret settings ("environment variables" / Secrets) | Your `APP_PASSWORD` and optional Plaid / RentCast keys |

| Host | Fits? | Setup | Rough cost |
| --- | --- | --- | --- |
| **[Cloudflare Workers (SQLite Durable Object)](CLOUDFLARE.md)** | **Yes** | **1-click button** | **$0/month** on the Workers Free tier |
| [Render](#render-one-click) | Yes | One click | Its smallest paid plan plus a small disk fee |
| [Railway](#railway) | Yes | A few clicks | Paid by usage; its entry plan usually covers an app this small |
| [Fly.io](#flyio) | Yes | Three commands | Paid by usage; among the cheapest for one small always-on app |
| Any server with Docker (VPS) | Yes | [HOSTING.md, part E](HOSTING.md#e-a-cloud-server-vps) | The server's price |
| Vercel, Netlify, Cloudflare Pages (static), GitHub Pages | **No** | | Static-only hosts or short-lived functions without persistent SQLite storage |

Prices change. Container hosts (Render, Railway, Fly.io) generally require a
small paid plan for a saved disk, while **Cloudflare Workers** runs free on its
SQLite Durable Object tier.

Every option below turns the password on automatically, because the app is
reachable from the internet.

## Cloudflare Workers (1-click, $0/month)

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/danielaicc/live-financial-dashboard)

Runs on Cloudflare's Workers Free plan with zero Docker, a steady
`https://<your-worker>.workers.dev` URL, persistent SQLite storage in a single
Durable Object (`FinanceDashboardDO`), automatic 6-hour Cron bank sync,
phone-ready Plaid Hosted Link, optional Cloudflare Access, and read-only `/mcp`
for Claude/ChatGPT.

The setup page asks you to choose a password (`APP_PASSWORD`, 12 or more
characters); the dashboard stays locked without one. See
**[docs/CLOUDFLARE.md](CLOUDFLARE.md)** for step-by-step setup.

## Render (one click)

[![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/danielaicc/live-financial-dashboard)

1. Click the button and sign in to Render (or create an account).
2. Leave `PLAID_CLIENT_ID` and `PLAID_SECRET` empty — you can set Plaid up
   inside the dashboard on **Banks & sync** once it is running
   ([PLAID.md](PLAID.md)), or paste them here only if you prefer
   environment-managed keys.
3. Click **Apply**. The first build takes a few minutes.
4. Open the service, then **Environment**, and copy the value of
   `APP_PASSWORD`. Render made a long random one for you. Save it in your
   password manager. You may replace it with your own (12 or more
   characters).
5. Open the `onrender.com` address at the top of the page, sign in, and open
   **Banks & sync** whenever you are ready to link banks.

The settings come from [`render.yaml`](../render.yaml): the smallest paid
plan (a saved disk is not available on the free plan) and a 1 GB disk.

- **Real banks:** follow the steps in **Banks & sync** inside the dashboard
  (if you instead set `PLAID_CLIENT_ID` and `PLAID_SECRET` in Render's
  Environment, also set `PLAID_ENV=production` there).
- **Updating:** new versions are not installed by themselves. When you want
  one, click **Manual Deploy**, then **Deploy latest commit**.

## Railway

1. Fork this repository on GitHub (the **Fork** button). In
   [Railway](https://railway.com), choose **New Project**, then
   **Deploy from GitHub repo**, and pick your fork.
2. Open the service's **Variables** and add `APP_PASSWORD` with a password of
   your own (12 or more characters; a password manager can make one). You do
   not need to add Plaid keys here — set Plaid up inside **Banks & sync**
   after signing in.
3. Add a volume: right-click the project canvas (or press Command K) and
   choose **Volume**, connect it to the service, and set the mount path to
   `/app/data`. Without this step your data is lost at every restart.
4. Under **Settings**, **Networking**, click **Generate Domain** and choose
   port `3000`.
5. Open the address, sign in, and open **Banks & sync** whenever you are
   ready to link banks.

Railway builds from the `Dockerfile` using [`railway.json`](../railway.json).
To update later, click **Sync fork** on your fork's GitHub page; Railway
then rebuilds by itself.

## Fly.io

Install the [`fly` command](https://fly.io/docs/flyctl/install/), then in a
terminal, in a copy of this repository:

```sh
fly launch --copy-config --no-deploy     # pick a name and region; keeps fly.toml's settings
fly secrets set APP_PASSWORD='your-own-long-password'
fly deploy
```

It prints an address like `https://your-name.fly.dev`. Open it, sign in, and
open **Banks & sync** to link banks with Plaid ([PLAID.md](PLAID.md)) or
import bank files. To update later: `git pull`, then `fly deploy`.

[`fly.toml`](../fly.toml) asks for the smallest machine, kept running so
your banks keep syncing, and a 1 GB saved disk.

## Another host

Anything that runs a Dockerfile with a saved disk works. Give it:

- the disk mounted at `/app/data`
- `APP_PASSWORD` (12 or more characters)
- the port the app listens on: `3000`, or set `PORT` to what the host expects
- if the page says "Host not allowed": `ALLOWED_HOSTS` set to the address the
  host gave you, without `https://` (Render, Railway and Fly are recognized
  automatically)

## Good to know

- **Use a strong password.** The sign-in page is on the public internet.
  Wrong password tries are limited.
- **Updates:** the dashboard shows a note when a new version is out
  ([UPDATING.md](UPDATING.md)); install it with the host's steps above. A
  backup of the database is saved on the disk first.
- **Backups:** the safest way is **Banks & sync → Backups & restore →
  Download encrypted backup** inside the app (it encrypts your data with a
  passphrase and leaves out your Plaid keys and sign-in password). Render,
  Railway and Fly also offer disk snapshots, which are handy for quick recovery
  — just note that a host's disk snapshot holds your bank access tokens and
  your Plaid keys together on the same volume, so treat snapshots as private
  and keep encrypted in-app downloads for off-host copies.
- **AI apps (MCP):** works right on your main cloud address at
  `https://<your-app-address>/mcp` — no second port needed. Open **Banks & sync
  → Connect an AI app** to turn it on, copy your Connector URL and setup guide for
  Claude, ChatGPT, or Claude Code, and manage or disconnect connected apps. See
  [MCP.md](MCP.md).
- **Plaid on a phone:** no redirect address is needed by default. On a phone,
  tablet or home-screen app, Plaid automatically opens in a new tab (Hosted
  Link) so banks that sign in on their own site work out of the box. A redirect
  address is only optional under **Banks & sync → Advanced** if you switch to
  in-page mode ([PLAID.md](PLAID.md)).
