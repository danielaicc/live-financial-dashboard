# Issue #6 work orders

One section per pull request. Read [README.md](README.md) first for the
order, the rules and who decides what.

Every pull request also meets the shared definition of done in
[acceptance.md](acceptance.md#definition-of-done-for-every-pull-request).
"Gate" says who must sign off before the maintainer merges: **Architect**
means the design is fixed by a spec and the architect checks the result
against it; **Standard** means the executor decides the details within the
scope written here.

Sizes are rough: S under 200 changed lines, M 200 to 600, L more. An L may
be split into two pull requests if each half passes on its own.

---

## PR-00 · Never lose a bank connection after Plaid creates it

- **Gate:** Architect · **Size:** S · **Depends on:** nothing
- **Spec:** [hosted-link.md, H5](hosted-link.md#h5-store-the-connection-before-anything-else-can-fail)
- **Change:** `addPlaidConnection` (`src/services/connections.js:5`) writes
  the connection row straight after the token exchange, then fetches the
  bank's name and updates the row; a failure fetching the name is ignored. A
  sync fills in a missing name.
- **Touches:** `src/services/connections.js`, `src/services/sync.js`,
  `test/fake-plaid.js` (let `getInstitution` fail on demand), a test.
- **Accept when:** with the bank-name call failing, the exchange route
  still returns a connection that syncs; the name appears after the next
  sync; existing tests pass unchanged.

## PR-01 · README: three plain choices and a download without Git

- **Gate:** Standard · **Size:** M · **Depends on:** nothing
- **Change:** Reorder `README.md` around: try the demo; easiest real setup
  (a cloud host); keep data on my computer; developer setup last. For each
  choice state where the data lives, what it costs, whether a computer must
  stay on, and whether a phone works. Add the download path: the green
  **Code** button, **Download ZIP**, and the Releases page, and say no
  GitHub account is needed. Recommend bank files first; present Plaid as
  optional automatic syncing. Explain on first use: self-hosted, localhost,
  Docker, Node.js, `.env`, Sandbox, Production, Plaid connection.
- **Out of scope:** per-system walkthroughs with pictures and the video
  (PR-15, after the starters exist). Do not describe starters that are not
  merged yet.
- **Accept when:** a reader can choose a path without the words Git, Docker
  or Node appearing before the choice; the Windows path does not start with
  WSL or Git Bash; the four facts are stated for every path; developer
  commands are all still present, lower down.

## PR-02 · One launcher that finishes the job, and the macOS starter

- **Gate:** Standard · **Size:** L · **Depends on:** nothing
- **Change:**
  - `GET /healthz`: no sign-in, no data, returns
    `{ ok: true, app: "personal-finance-dashboard", version }`. Use it for
    the Docker health check, `render.yaml` and `railway.json`.
  - `src/cli/launch.js`, plain Node, the same code on every system:
    checks first (Node 22 or newer; the port is free, or already ours; the
    data folder can be written; the app's parts are installed, installing
    them with `npm ci --omit=dev` if not), starts the app, waits for
    `/healthz`, opens the browser, and records its process id in the data
    folder. `--stop` and `--status` use that record. If the dashboard is
    already running, it just opens the browser.
  - `Start Dashboard.command` for macOS (and Linux): finds Node 22+ in the
    usual places, or says how to get it and opens the download page.
  - `setup.sh` (the Docker and developer path): check that Docker is
    running or that Node is new enough, offer to start, wait for
    `/healthz`, open the browser.
  - Zero settings needed: with no `.env` the launcher starts the app on
    this computer only, with no password, ready for bank files.
- **Every failure prints one problem and one thing to do.** At least: port
  in use by something else; Node missing; Node too old; Docker installed
  but not running; the database library failed to install; the data folder
  cannot be written; the app did not answer within 60 seconds.
- **Design decision already made:** starters use Node, not Docker. A Node
  installer is a few clicks; Docker Desktop is the hardest prerequisite in
  the whole project. Docker stays as the documented alternative.
- **Out of scope:** Windows files (PR-03); removing the Plaid questions
  from `setup.sh` (PR-07, when the wizard exists); a password (PR-10).
- **Accept when:** on a Mac with Node 22 and a fresh ZIP download, a double
  click ends with the dashboard open in the browser and no terminal typing;
  each failure above produces its one-problem, one-action message (tests
  cover the checks by injecting the conditions); `/healthz` works signed
  out and reveals nothing but the version.

## PR-03 · Windows starter, stop, and start-at-login

- **Gate:** Standard · **Size:** M · **Depends on:** PR-02
- **Change:** `Start Dashboard.bat` and `setup.ps1` (find Node 22+, or
  explain and open the download page; then run the launcher).
  `Stop Dashboard.bat` and `Stop Dashboard.command`. Opt-in start at login:
  a per-user Startup shortcut on Windows (no administrator rights), the
  existing launchd service on macOS, both switched on and off through the
  launcher. Warn if the app folder is in a shared place such as `C:\`
  (architecture D11). Run the test suite on `windows-latest` and
  `macos-latest` in CI as well.
- **Out of scope:** an installer (spike SP-1).
- **Accept when:** on Windows with Node 22 and a fresh ZIP, double-clicking
  `Start Dashboard.bat` from File Explorer ends with the dashboard open,
  without WSL, Git Bash or Docker; after a reboot with start-at-login on,
  the dashboard is reachable without running anything; CI is green on all
  three systems.

## PR-04 · Settings file, one resolver, and request hardening

- **Gate:** Architect · **Size:** M · **Depends on:** nothing
- **Spec:** [architecture.md](architecture.md) D1, D2, D3, D6, D10
- **Change:** `src/settings/store.js` (read, atomic update, allow-listed
  `publicView`), `src/settings/resolve.js` (`resolveConfig`), `loadConfig`
  as a wrapper. The same-origin check (D10). Generic handling of malformed
  JSON (D6 rule 8). `request_id` on `PlaidApiError`. The import-boundary
  test and the canary test helper.
- **No visible change.** Nothing writes the file yet.
- **Accept when:** all existing tests pass without edits; precedence tests
  cover every row of the D2 table; a corrupt `settings.json` stops startup
  with a clear message and is left untouched; the file is created `0600`;
  cross-site POSTs are refused and same-site ones are not; the boundary
  test fails if another module imports the store.

## PR-05 · Apply settings without a restart

- **Gate:** Architect · **Size:** L · **Depends on:** PR-04
- **Spec:** [architecture.md](architecture.md) D4, D5
- **Change:** `src/runtime.js`; `src/server.js` shrinks to starting it.
  Modes `real` and `sandbox`. Stable listeners that hand requests to the
  current app; the public and AI ports open and close with the settings;
  the sync schedule follows; the sign-in session and display preferences
  are carried across a database change; the sign-in rate limiter survives
  reloads.
- **Accept when:** a test changes settings, calls `reload()`, and the very
  next request is answered from the other database with the same cookie
  still signed in; a failing reload (unopenable database) leaves the old
  generation serving; a request in flight during a reload completes;
  starting with only environment settings behaves exactly as today.

## PR-06 · Plaid setup on the server

- **Gate:** Architect · **Size:** L · **Depends on:** PR-05
- **Spec:** [plaid-wizard.md](plaid-wizard.md) (Server API, Checking keys,
  Self-test, Plain-language Plaid errors, Limits)
- **Change:** `src/plaid/setup.js`, `src/plaid/errors.js`, the routes, the
  two new client methods, the fake Plaid account in `test/fake-plaid.js`,
  `POST /api/backups`, the high-water connection count, `help` on Plaid
  errors, plain-language status in the connections list.
- **Accept when:** every test listed at the end of the wizard spec passes;
  the canary test covers every new route.

## PR-07 · Plaid setup wizard on screen, and the Plaid guide

- **Gate:** Architect · **Size:** L · **Depends on:** PR-06
- **Spec:** [plaid-wizard.md](plaid-wizard.md) (The steps the user sees,
  The paid plan path, Documentation)
- **Change:** the seven steps on Banks & sync; practice-mode banner; usage
  line; `docs/PLAID.md` rewritten; other guides, `.env.example`, the README
  agent prompt and `setup.sh` updated; new screenshots (made-up data only).
- **Accept when:** starting with no keys and nothing in `.env`, a person can
  paste Sandbox keys, see the checklist pass, paste a Production secret,
  turn on real banks and reach the Plaid window, without a restart and
  without leaving the browser (walked through by hand against the fake, and
  again with real keys in the final acceptance); a wrong-environment secret
  shows the specific message; secret fields empty themselves after sending;
  no text in the app tells a user to edit `.env` to link banks.

## PR-08 · Link sessions and Hosted Link on the server

- **Gate:** Architect · **Size:** L · **Depends on:** PR-00, PR-05
- **Spec:** [hosted-link.md](hosted-link.md) H1, H2, H6, H7 (server part),
  H8, Server API
- **Change:** migration `006_link_sessions.sql`,
  `src/services/linkSessions.js`, the routes, the client methods, the fake,
  startup resume, the reload guard.
- **Accept when:** every server test listed at the end of the Hosted Link
  spec passes; the three existing link routes behave as before.

## PR-09 · Choosing how Plaid opens, and falling back

- **Gate:** Architect · **Size:** M · **Depends on:** PR-08 (and PR-07 for
  the "Advanced" redirect section)
- **Spec:** [hosted-link.md](hosted-link.md) H3, H4, H7 (screen part), H8
- **Change:** `public/app.js` link flow rebuilt on sessions; the mode
  table; the real-link button; waiting state with Check now and Cancel;
  fallback offers; Reconnect offered first when a bank needs a login;
  `link-done.html`; the "Advanced: redirect address" section;
  `docs/PLAID.md` and `docs/HOSTING.md` phone sections rewritten (no
  redirect address needed).
- **Accept when:** the hand script "Link from anywhere" in
  [acceptance.md](acceptance.md) passes on a desktop browser with pop-ups
  allowed, with pop-ups blocked, and on a phone.

## PR-10 · A password you set and change in the app

- **Gate:** Architect · **Size:** M · **Depends on:** PR-05
- **Spec:** [architecture.md](architecture.md) D8, D9
- **Change:** `src/settings/password.js`; `verifyPassword` used by
  `src/webAuth.js` and `src/mcp/auth.js`; routes to create and change; the
  screen under Banks & sync (or a new Settings area); step-up
  (`REAUTH_REQUIRED`); sign-in switching on without a restart;
  `docs/HOSTING.md` "Changing or resetting the password" rewritten.
- **Accept when:** create is refused from a remote request and allowed
  locally; remote change needs the current password; local change does not;
  other sessions are signed out; with `APP_PASSWORD` in the environment the
  form is replaced by where-to-change-it text; no plain password is ever
  written to disk by the app; AI-app approval works with a hashed password.

## PR-11 · Diagnostics page and a support bundle that is safe to share

- **Gate:** Architect (redaction only) · **Size:** M · **Depends on:** PR-04
- **Change:** `GET /api/diagnostics` and a page showing: version; how it is
  run (Node, Docker, which cloud host); the kind of place the database is
  in (not the path); mode; where each settings group comes from; whether
  keys are saved (not their values); counts of connections by status; last
  sync time and result; the last error's code. **Copy** and **Download**
  produce the same allow-listed text.
- **Rule:** built from a list of permitted fields. No free-text error
  messages from banks, no bank or account names, no amounts, no file
  paths under the user's name, no addresses of the user's devices.
- **Accept when:** the canary test passes over the page and the bundle with
  secrets, a made-up access token, account names, a merchant and an amount
  planted in the database; the bundle is plain text a person can read
  before sending.

## PR-12 · Download a backup, and restore one without losing banks

- **Gate:** Architect · **Size:** L · **Depends on:** PR-05, PR-10 (step-up)
- **Spec:** [architecture.md](architecture.md) D7, D9, D11
- **Change:** download as a passphrase-encrypted file (scrypt, AES-256-GCM;
  an unencrypted download only behind an explicit warning that the file
  holds bank access). Restore: decrypt; open read-only; integrity check;
  refuse a backup made by a newer version; show its date and what it
  contains; **keep every connection that exists now but not in the backup**
  (re-added with an empty sync position so it re-syncs); take an automatic
  backup of the current database first; swap through `runtime.reload()`.
  List and restore the automatic copies in `data/backups/` too.
- **Accept when:** a round trip restores accounts and transactions exactly;
  a bank linked after the backup was taken is still linked after restoring
  it, and the Production connection count has not dropped; a wrong
  passphrase and a damaged file fail cleanly with the current data
  untouched; restore from a remote session needs a recent sign-in.

## PR-13 · First-run welcome, sample data, and help finding bank files

- **Gate:** Standard · **Size:** L · **Depends on:** PR-07, PR-10
- **Change:** on an empty dashboard, three choices: import bank files;
  connect banks (opens the Plaid steps); explore with sample data (`demo`
  mode from architecture D4, using the existing made-up data in
  `demo/seed.js`, behind a banner with **Exit sample data**). Per-bank
  "where to find the download" help for the banks the importer recognises.
  A short checklist that tracks what is done.
- **Watch for:** `.dockerignore` excludes `demo/`, so the seed must move or
  be included for Docker and cloud installs. Sample data must never be
  written into the real database.
- **Accept when:** a new user reaches a successful file import or the Plaid
  steps from the welcome screen; sample data can be entered and left with
  the real data unchanged; the welcome does not reappear once dismissed or
  once there is data.

## PR-14 · Cloud hosts: password at deploy, checks after deploy

- **Gate:** Standard · **Size:** M · **Depends on:** PR-11, PR-13
- **Change:** `render.yaml`: ask the user for `APP_PASSWORD` at deploy
  (`sync: false`) instead of generating one; set `PLAID_ENV=sandbox`
  explicitly; drop the Plaid key prompts in favour of the wizard. Use the
  address the host reports (`RENDER_EXTERNAL_URL` and the Railway and Fly
  equivalents) as the public address. A storage check exposed in
  diagnostics as `verified`, `likely`, `unknown` or `no`, and a block on
  "turn on real banks" when it is `no`. After-deploy checklist using
  PR-13's: sign in, import a file or set up Plaid, confirm the disk is
  saved, turn on the host's snapshots, how to update. `docs/CLOUD.md`
  updated, with the data-location trade kept at the top.
- **Executor to investigate and report:** how to tell reliably that
  `/app/data` survives a restart on each host. A mount check gives
  `likely`; seeing the app's own marker file survive a restart gives
  `verified`.
- **Accept when:** a fresh Render deploy reaches a signed-in dashboard with
  the password typed at deploy; with no disk attached, real-bank setup is
  blocked with a plain explanation; the checklist appears once.

## PR-15 · Pictures: first run on Windows and macOS, and a short tour

- **Gate:** Standard · **Size:** M · **Depends on:** PR-03, PR-07
- **Change:** separate Windows and macOS first-run sections in the README
  with screenshots of every prompt a person will meet, including the
  system's own warnings about downloaded files and how to get past them
  safely. A short animated walkthrough from download to first import.
  Made-up data only.
- **Accept when:** each section can be followed with only the pictures and
  captions.

## PR-16 · Phone access guided in the app (Tailscale)

- **Gate:** Architect (security review) · **Size:** M · **Depends on:**
  PR-05, PR-10 · **Priority:** P1
- **Change:** a "Use it on your phone" guide that requires a password
  first, detects Tailscale if installed, walks through sharing the
  password-protected port, saves the address as `web.publicUrl`, and opens
  the public port through `runtime.reload()`. No `.env` edits.
- **Rules:** only startable from the computer itself; never opens the
  no-password port to other devices; never turns on a public (Funnel)
  address without an explicit, separate confirmation.
- **Accept when:** on a computer with Tailscale, a person gets from the
  guide to the dashboard open on their phone and can link a bank there
  (through PR-09's new-tab path).

## PR-17 · Restart, stop and update from inside the app

- **Gate:** Architect (review) · **Size:** L · **Depends on:** PR-02, PR-12
  · **Priority:** P1
- **Change:** the launcher becomes a small supervisor so the app can ask to
  be restarted or stopped. In-app update for local installs where the
  hosting allows it: download the release, back up first, switch, check
  health, and go back automatically if the new version does not come up.
  On cloud hosts, show the host's own update steps instead.
- **Executor to propose first:** a short design note in the pull request
  covering Git installs, ZIP installs and Docker separately, and how the
  download is verified, before writing the update code.
- **Accept when:** an update and a deliberate failed update both end with a
  working dashboard and intact data, with no terminal.

## PR-18 · Guided recovery

- **Gate:** Standard · **Size:** S · **Depends on:** PR-02, PR-09, PR-10,
  PR-11 · **Priority:** P1
- **Change:** `docs/TROUBLESHOOTING.md` and in-app links for: lost password;
  port in use; Docker not running; a sync that fails; a bank that needs
  Reconnect. Each entry is one cause and one action, linking to the
  diagnostics page.
- **Accept when:** every failure message the launcher and the app can show
  links to its entry.

---

## Spikes (a written recommendation, not code)

| Id | Question | Output |
| --- | --- | --- |
| SP-1 | Should there be a signed desktop installer that bundles Node and updates itself? Cost of signing on Windows and macOS, size, how updates work, what it replaces. | A recommendation with a go or no-go, as a comment on a new issue |
| SP-2 | Is it worth keeping the Plaid secret and password hash in the system keychain on local installs? Dependencies, behaviour in Docker and on cloud hosts, what happens on restore to another computer. | Same |
| SP-3 | Packaging for home-server app stores (Umbrel, CasaOS, Unraid and similar): which, how much work, who maintains it. | Same |

## Actions only the maintainer can take

| Id | Action |
| --- | --- |
| M-1 | Set the repository's homepage to the live demo address (repository settings; the first checkbox of workstream 1). |
| M-2 | Provide Plaid Sandbox keys, and later Trial Production keys, through `.env` on a test machine for the live checks in [acceptance.md](acceptance.md). Never in a chat, an issue or a pull request. |
| M-3 | Run the usability test with one person who has never used GitHub; record how long it took and where they stopped. |
| M-4 | Decide the version number for each release (see the suggested points in [README.md](README.md#releases)). |
