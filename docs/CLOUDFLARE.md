# Run on Cloudflare Workers (Free Plan, 1-Click)

Deploy your own private copy of Personal Finance Dashboard to Cloudflare Workers with a permanent HTTPS address (`https://personal-finance-dashboard.<your-name>.workers.dev`). There is no Docker, no server to patch, and no laptop that has to stay awake.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/danielaicc/live-financial-dashboard)

---

## What you get on the Cloudflare Free Plan

- **\$0/month** on Cloudflare's Workers Free plan.
- **Persistent SQLite database** inside a single Durable Object (`FinanceDashboardDO`), using Cloudflare's built-in SQLite storage:
  - Up to **5 GB** total SQLite storage (**1 GB** per Durable Object; personal finance databases are usually a few MB)
  - **5 million** row reads/day and **100,000** row writes/day
  - **100,000** HTTP requests/day
- **Automatic background bank sync** every 6 hours via a built-in Durable Object Alarm (uses zero Cloudflare Cron Trigger slots, so it never collides with the Free plan's 5-cron account limit).
- **Phone-ready Plaid Hosted Link** (works cleanly on mobile browsers without popup blockers).
- **Optional RentCast BYOK** home valuation lookups (paste your own free RentCast API key in Settings; capped at 45–49 calls/month).
- **Built-in AI connector (`/mcp`)** for Claude, ChatGPT, Claude Code, and Cursor with both OAuth 2.1 and named Bearer tokens.
- **Private by default**: every HTML page, script, and API request passes through the Worker before any static file is served (`run_worker_first: true`).

> **Important:** The Worker refuses all sign-ins, API requests, and MCP connections until you set an `APP_PASSWORD` secret of at least 12 characters. Nobody on the internet can claim or read an unconfigured deployment.

---

## Step 1: Click Deploy to Cloudflare

1. Click the **Deploy to Cloudflare** button above.
2. Sign in to a free Cloudflare account (or create one at [dash.cloudflare.com](https://dash.cloudflare.com/sign-up)).
3. Choose a password under **`APP_PASSWORD`**: at least 12 characters, saved in your password manager. It is the only thing you need to fill in; leave everything else as it is.
4. Click the button to create and deploy. Cloudflare copies this repository into your own GitHub account and builds your dashboard from that copy.
5. Wait about 1–2 minutes for the first deploy to finish, open your new `*.workers.dev` address, and sign in.

---

## Step 2: If you need to set or change the password

Your dashboard stays locked, and shows a setup page, until it has a password of 12 or more characters. To add or change it:

1. Open the [Cloudflare Dashboard](https://dash.cloudflare.com/) → **Workers & Pages**.
2. Click your **`personal-finance-dashboard`** Worker.
3. Go to **Settings** → **Variables and Secrets**.
4. Add or edit **`APP_PASSWORD`** with the type **Secret** (encrypted, and never shown again after saving).
5. Click **Save and deploy**, then reload your dashboard and sign in.

Your session cookie is `HttpOnly`, `Secure`, and `SameSite=Lax`, stored only as a SHA-256 hash inside SQLite. Sensitive changes (overwriting Plaid keys, saving/removing a RentCast key, changing AI access settings) ask you to re-enter your password if your sign-in is older than 15 minutes.

---

## Step 3: Connect your banks (Plaid Hosted Link)

1. Sign in to your dashboard and open **Banks & sync**.
2. Follow the in-app **Plaid setup wizard**:
   - Enter your Plaid `client_id` and **Sandbox** secret first to run the automatic self-test.
   - Enter your **Production** secret once Plaid approves your Trial or Paid account.
   - Credentials are saved write-only inside your Durable Object's `cf_settings` table and are never returned to the browser.
3. On Cloudflare Workers, **Hosted Link** is enabled by default so you can finish bank sign-in on your phone or in a separate tab.
   - After connecting a bank, Plaid redirects back to `https://<your-worker>.workers.dev/link-done.html`.
   - From then on, a built-in Durable Object Alarm syncs all linked accounts every 6 hours automatically.

> **Prefer bank files instead of Plaid?** Skip Plaid completely and import CSV, QFX, OFX, or QBO files under **Banks & sync → Import file**.

### Optional: set Plaid keys as Worker Secrets

If you prefer managing Plaid keys in Cloudflare instead of the in-app wizard, add these Secrets under **Settings → Variables and Secrets**:

| Name | Example | Notes |
| --- | --- | --- |
| `PLAID_CLIENT_ID` | `64abc...` | Locks the in-app wizard to read-only (`environment`-managed) |
| `PLAID_SECRET` | `89def...` | Your Sandbox or Production secret |
| `PLAID_ENV` | `production` | `production` (default) or `sandbox` |
| `PLAID_REDIRECT_URI` | `https://<worker>.workers.dev/link-done.html` | Optional OAuth redirect URI |
| `PLAID_LINK_MODE` | `hosted` | `hosted` (default), `auto`, or `embedded` |

---

## Step 4: Optional home values (RentCast BYOK)

1. Create a free account at [app.rentcast.io/app/api](https://app.rentcast.io/app/api) (50 free calls/month).
2. In your dashboard, open **Settings → Real estate** (or **Net Worth → Properties**).
3. Paste your RentCast API key and keep the monthly cap at **45** (never exceeds RentCast's free tier).
4. The key is stored write-only inside `cf_settings` and never sent back to the browser.

Alternatively, set `RENTCAST_API_KEY` as a Cloudflare Worker Secret.

---

## Step 5: Connect Claude, ChatGPT, or Claude Code (`/mcp`)

Your Worker includes an MCP endpoint at:

```text
https://<your-worker>.workers.dev/mcp
```

### Turn it on

1. In your dashboard, open **Banks & sync → Connect an AI app**.
2. For Claude, press **Connect Claude**: it turns access on and opens Claude with the address filled in. For other apps, press **Turn on AI access** (or set the Worker variable `MCP_ENABLED=true`).

### Option A: Claude / ChatGPT (OAuth 2.1)

1. Press **Connect Claude**, or in Claude or ChatGPT add a custom remote MCP connector pointing to `https://<your-worker>.workers.dev/mcp`.
2. When the approval page opens, enter your `APP_PASSWORD` and click **Allow**.
3. Your AI app gets its own rotating OAuth 2.1 access token (PKCE S256). You can revoke it anytime in **Banks & sync → Connect an AI app**.

### Option B: Claude Code / Cursor / scripts (Bearer token)

1. In **Banks & sync → Connect an AI app**, create a **named token** (e.g. `Claude Code laptop`).
2. Copy the `pfd_mcp_...` token immediately — it is shown once and only its SHA-256 hash is stored.
3. Configure your MCP client with header:
   ```text
   Authorization: Bearer pfd_mcp_...
   ```
   (Or set a fixed `MCP_API_TOKEN` Secret in Cloudflare Worker Settings.)

AI apps can only **read**, unless you turn on **Let AI apps suggest changes**.
Even then, nothing changes until you approve it in the dashboard. See
[MCP.md](MCP.md#letting-an-ai-app-suggest-changes).

---

## Step 6: Recommended — attach a custom domain

Because Cloudflare's free shared `*.workers.dev` domain is frequently abused by phishing campaigns, Chrome / Google Safe Browsing occasionally shows a false-positive "Dangerous site" warning on newly created `*.workers.dev` URLs that host a login page or finance app.

If you own any domain managed in Cloudflare DNS, attach a subdomain (for example `finance.yourdomain.com`):

1. Open the [Cloudflare Dashboard](https://dash.cloudflare.com/) → **Workers & Pages** → **`personal-finance-dashboard`**.
2. Go to **Settings** → **Domains & Routes** → **Add** → **Custom Domain**.
3. Enter your subdomain (e.g. `finance.yourdomain.com`) and click **Add domain**.
4. Once it loads cleanly over HTTPS, optionally disable the default `*.workers.dev` route on the same **Domains & Routes** page.

The Worker automatically allows the incoming custom hostname — no code changes or redeploys are required. If you configured `PLAID_REDIRECT_URI` or connected Claude/ChatGPT MCP to the old `workers.dev` URL, update those to your custom domain.

---

## Step 7: Optional extra lock — Cloudflare Access (Zero Trust)

If you want an email one-time code, Google SSO, or passkey prompt *in front of* the dashboard password:

1. Open [one.dash.cloudflare.com](https://one.dash.cloudflare.com/) (Zero Trust Free plan covers up to 50 users).
2. Go to **Access → Applications → Add an application → Self-hosted**.
3. Enter your custom domain (or `*.workers.dev` domain).
4. Add an **Allow** policy restricted to your own email address.
5. Note: if you enable Access on the whole domain, add a **Bypass** application for `/mcp`, `/.well-known/*`, `/register`, `/token`, `/authorize`, `/authorize/approve`, and `/link-done.html` so Claude/ChatGPT OAuth and Plaid Hosted Link redirects can still reach your Worker.

---

## Updating to a newer version

Your Worker checks GitHub Releases at most once a day (cached inside your Durable Object's SQLite storage so it survives restarts without repeating requests) and pops up an **Update available** banner inside the dashboard whenever a new release ships. You can also click **Check for updates** at the bottom of **Banks & sync** anytime.

The **Deploy to Cloudflare** button gives you your own copy of this repository, not a GitHub fork, so GitHub does not show a **Sync fork** button on it. Use the update workflow that comes with your copy:

1. Open your copy on GitHub and go to **Actions**. Enable workflows if GitHub asks. Once, under **Settings → Actions → General**, also allow GitHub Actions to create pull requests.
2. Choose **Sync upstream updates (PR)** and click **Run workflow**. It also runs by itself every Monday.
3. It fetches the newest release, checks that `npm run cf:build` works, and opens a pull request. Merge it, and Cloudflare rebuilds and redeploys your Worker. Your data stays in `FinanceDashboardDO`.

### If the update shows a red cross

Copies made before version 1.6.0 have an update workflow that can fail. It cannot repair itself, because GitHub does not let a workflow change workflow files. Replace it once:

1. Open [the new version of the file](https://raw.githubusercontent.com/danielaicc/live-financial-dashboard/main/.github/workflows/sync-upstream-pr.yml), then select and copy all of it.
2. In your copy on GitHub, open `.github/workflows/sync-upstream-pr.yml` and click the pencil (**Edit this file**).
3. Replace everything with what you copied, and click **Commit changes**.
4. Run the workflow again, as above.

From then on it always uses the newest update steps. Your dashboard keeps working on its current version in the meantime.

If you changed files of the app yourself, the run may stop and name the files that need merging by hand.

### Forks

If you made your copy with GitHub's **Fork** button instead, open it on GitHub and click **Sync fork → Update branch**.

New database migrations in `src/db/migrations/` run automatically on the first request after deploy.

---

## Optional Worker variables reference

| Variable | Type | Default | Purpose |
| --- | --- | --- | --- |
| `APP_PASSWORD` | Secret | *(required)* | Dashboard & MCP OAuth password (min 12 chars) |
| `ALLOWED_HOSTS` | Variable | *(auto)* | Extra comma-separated hostnames (e.g. custom domain) |
| `PUBLIC_URL` | Variable | *(auto)* | Override public HTTPS origin for Hosted Link & MCP |
| `UPDATE_CHECK` | Variable | `true` | Set to `false` to disable in-app GitHub release update checks |
| `DEPLOY_REPO` | Variable | *(auto)* | Override your GitHub `owner/repo` linked from the in-app update popup |
| `PLAID_CLIENT_ID` | Secret | — | Optional env-managed Plaid client ID |
| `PLAID_SECRET` | Secret | — | Optional env-managed Plaid secret |
| `PLAID_ENV` | Variable | `production` | `production` or `sandbox` |
| `RENTCAST_API_KEY` | Secret | — | Optional env-managed RentCast API key |
| `MCP_ENABLED` | Variable | *(in-app)* | Force `true` or `false` for `/mcp` |
| `MCP_PUBLIC_URL` | Variable | *(auto)* | Override HTTPS origin advertised in OAuth metadata |
| `MCP_API_TOKEN` | Secret | — | Optional fixed Bearer token for `/mcp` |

---

## Migrating from a Mac, Windows, or Linux computer (without losing bank connections)

You can move your entire dashboard — including live Plaid connections, sync cursors, accounts, nicknames, groups, balance history, credit card details, transactions, manual entries, real estate properties, credit scores, and display settings — to Cloudflare Workers **without spending any new Plaid Trial slots**.

1. **Export a portable encrypted backup from your computer:**
   - **From the browser UI:** open **Banks & sync → Backups & restore**, tick **I'm moving to another copy** (this takes your Plaid keys, SimpleFIN connection and home value key along), enter a passphrase (12+ characters), and click **Download encrypted backup**.
   - **Or from the command line:**
     ```bash
     npm run backup:portable
     ```
     (You can pass `--db <path>`, `--out <path>`, `--mode real|sandbox`, or `--passphrase-file <path>` if needed.)
2. **Import into Cloudflare Workers:**
   - Open your Cloudflare Worker URL → sign in → **Banks & sync → Backups & restore**.
   - Under **Restore from a backup file**, select your `.pfdbak` file, enter the same passphrase, click **Preview backup**, verify the counts, and click **Restore this backup**.
   - Your Cloudflare sign-in session, `APP_PASSWORD`, any keys set as Worker Secrets, and any bank connections already added on Cloudflare stay intact.
3. **Only if you used the command line, or an ordinary backup, enter your existing Plaid keys once on Cloudflare:**
   - Open **Banks & sync** and enter the same Plaid `client_id` and secret you used locally (or set `PLAID_CLIENT_ID` / `PLAID_SECRET` as Worker Secrets).
   - Because the existing Plaid `access_token`s and `sync_cursor`s came across in the backup, **0 new Plaid Trial slots are used** and syncing picks up right where it left off.
4. **Verify, then turn off the old local service:**
   - Run a sync on Cloudflare and confirm balances and recent transactions match. Once satisfied, delete the backup file and stop the old background service on your computer (`npm run service:uninstall`).

The same portable `.pfdbak` format works in reverse: download an encrypted backup from Cloudflare Workers and restore it back into a local Node, desktop, or Docker install anytime.

---

## Notes & limitations vs. local/Docker install

- **Password changes** happen in Cloudflare Worker Settings (`APP_PASSWORD`), not inside the dashboard UI (`capabilities.password: false`).
- **Encrypted portable backups & restore** (`pfd-backup-json-v2`) are supported directly in the UI (`capabilities.backups: true`), alongside Cloudflare Durable Objects' automatic SQLite durability. Downloads and restores in the browser encrypt/decrypt locally using WebCrypto (`PBKDF2-SHA256` 600,000 iterations + `AES-256-GCM`), so your backup passphrase never leaves your browser and stays well inside the Cloudflare Workers Free CPU budget. Local raw `.db` / `pfd-backup-v1` SQLite files are rejected on upload with a reminder to export the portable format instead.
- **Diagnostics & support bundle** (`capabilities.diagnostics: true`) report Cloudflare Workers runtime details and aggregate connection/sync counts while excluding secrets, tokens, bank/account names, amounts, and paths.
- **No Node-only filesystem or `better-sqlite3` dependencies** run on Workers. All services reuse `src/services/*` through `cloudflare/sqlite-do-adapter.js`, `cloudflare/express-adapter.js`, and `cloudflare/plaid-fetch.js`.
- **Single-user design:** one Durable Object instance (`idFromName('default')`) holds your database, settings, and rate limiter.
