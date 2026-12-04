# Issue #6 architecture: settings, secrets and reloading

This is the design the Plaid wizard, Hosted Link, in-app password, backups and
diagnostics all build on. It is binding for PR-04, PR-05, PR-10, PR-11 and
PR-12, and D12 is binding for every pull request (see
[work-orders.md](work-orders.md)). Changing a decision here needs the
architect's agreement first; say so in the pull request rather than working
around it.

## Where things stand today

- Every setting comes from the process environment, loaded from `.env` by
  `loadConfig` (`src/config.js:14`). Plaid keys and the password exist only
  there.
- `src/server.js` builds one database handle, one Plaid client and one
  Express app at startup. Nothing can change until the process restarts.
- Which database file is opened depends on the Plaid environment:
  `data/finance-sandbox.db` or `data/finance-production.db`. Without Plaid
  keys the app uses the production file, because bank files are real data.
- Sign-in sessions, display preferences and AI-app approvals live inside
  whichever database file is open.

Issue #6 asks for keys and a password entered in the app, saved without a
restart, and never shown again. None of that is possible with the above.

## Decisions

### D1. App-managed settings live in one file beside the database

`<data folder>/settings.json`, where the data folder is the folder that
holds the database (`data/` locally, `/app/data` in Docker and on cloud
hosts, so it is already on the saved volume or disk).

- Created with mode `0600` in a `0700` folder. Written atomically: write a
  temporary file in the same folder, `fsync`, rename over the old one.
  Several processes open the store (the server, `npm run sync`,
  `npm run status`), so tidying up temporary files left by a crash must
  not touch one that another process is still writing: remove only files
  in the store's own exact name pattern, and only when they are minutes
  old.
- It is **not** `.env`: a container cannot write its own `.env`, cloud hosts
  have none, and rewriting a file people edit by hand is fragile.
- It is **not** the database, for three reasons:
  1. The file decides which database to open, so it cannot live inside one.
  2. Database copies leave the machine (backups, and soon downloads). Today
     a leaked copy holds bank access tokens that are useless without the
     Plaid secret. Keeping the secret out of the database keeps it that way
     for every copy the app itself makes or exports.
  3. Restoring an old backup must not roll back keys or the password.
- `data/backups/` holds database copies only. `settings.json` is never
  copied into a backup, a support bundle or a diagnostics page.
- What this does **not** cover: a raw copy of the whole data folder, or a
  cloud host's disk snapshot, contains both the database and
  `settings.json`, exactly as copying `.env` together with `data/` does
  today. PR-12 rewrites the "Backups" part of `docs/HOSTING.md` to
  recommend the in-app encrypted download and to say this plainly about
  raw copies and snapshots.

Shape, version 1:

```json
{
  "version": 1,
  "mode": "real",
  "plaid": {
    "clientId": "…",
    "secrets": { "sandbox": "…", "production": "…" },
    "verifiedAt": { "sandbox": "2026-12-04T18:00:00Z", "production": null },
    "products": {
      "sandbox": { "transactions": "ok", "liabilities": "ok" },
      "production": { "transactions": "unknown", "liabilities": "unknown" }
    },
    "plan": null,
    "liveSince": null,
    "linkMode": "auto",
    "redirectUri": null
  },
  "password": { "algo": "scrypt", "N": 32768, "r": 8, "p": 1, "salt": "…", "hash": "…", "changedAt": "…" },
  "web": { "publicUrl": null },
  "counters": { "productionConnections": { "3f9a1c0b77de": 0 } },
  "onboarding": { "completedAt": null }
}
```

`products` is kept per environment, like `verifiedAt`, because each secret
is checked on its own; a value is `"ok"`, `"missing"` or `"unknown"`.

`plan` is `null`, `"trial"` or `"paid"`. The connection limit follows from
it and is not stored separately: `"paid"` means no limit in the app;
`"trial"` and `null` (not chosen yet) mean 10.

`counters` and `onboarding` are the app's own bookkeeping, not settings. The
app always writes them, even when every setting comes from the environment.
`counters.productionConnections` is keyed by the first 12 hex characters of
SHA-256(client_id), the "client fingerprint". It only ever goes up. See D7.

An unreadable or corrupt file must stop startup with one plain sentence and
one recovery action. It must never be silently replaced with an empty one:
that would throw away saved keys.

- "Corrupt" includes a file that parses but holds the wrong kind of value
  where a key, the password record or a connection counter belongs (a
  number for a secret, a password record with no hash, a counter that is
  not a whole number). Reading such a file as "nothing saved" would let the
  next write throw the value away. Fields that are missing, or `null`, are
  fine and take their defaults.
- The one recovery action is to move the file out of the data folder and
  start again; the app then asks for the Plaid keys and the password
  again. Never "restore it from a backup": backups do not hold this file.
- `mode` and `plaid.linkMode` are checked when they are written, so a bad
  value is refused at once instead of stopping the next start.
- A value the app does not know in `mode`, `plaid.plan` or `plaid.linkMode`
  is also read as a damaged file. So adding a value to one of them changes
  the file's format: it needs a new `version`, which an older dashboard
  answers with "update the dashboard", not with "damaged, move it away".
  `demo` (D4) avoids the question by never being saved.

### D2. The environment wins, and what it sets is read-only in the app

Each group of settings has exactly one source.

| Group | Comes from the environment when | Otherwise |
| --- | --- | --- |
| Plaid: keys, environment and connection limit | `PLAID_CLIENT_ID` **and** `PLAID_SECRET` are set. `PLAID_ENV` and `PLAID_CONNECTION_LIMIT` then apply exactly as today (no limit unless one is set). | `settings.json`. `PLAID_ENV` and `PLAID_CONNECTION_LIMIT` are **both ignored**; the mode and the plan decide. |
| Password | `APP_PASSWORD` is set | scrypt hash in `settings.json` |
| Public address | `WEB_PUBLIC_URL` is set | `settings.json` (`web.publicUrl`) |
| Redirect address | `PLAID_REDIRECT_URI` is set | `settings.json` (`plaid.redirectUri`) |
| How Plaid opens | `PLAID_LINK_MODE` is set (`auto`, `hosted` or `embedded`) | `settings.json` (`plaid.linkMode`, `auto` unless changed) |

When a group comes from the environment, the app shows its state and says
where it is managed ("set in your `.env` file", "set in Render's
Environment"), and every write to that group is refused with a clear reason.
No group is ever merged from two sources.

The limit belongs to the Plaid group on purpose. `.env.example` ships
`PLAID_ENV=sandbox` and `PLAID_CONNECTION_LIMIT=10` uncommented, so most
existing installs have both in `.env` with no keys. If the limit were its
own group, those users could never choose "paid plan" in the app.

Wherever the app needs "a password exists" (opening to other devices with
`HOST`, `WEB_PUBLIC_URL`, `MCP_ENABLED`), a password from either source
counts (PR-10).

Why this way round: people who run it as a service keep full control, nobody
is silently overridden, and every existing install behaves exactly as before
(all current tests keep passing unchanged). New installs made with the
starters have nothing in the environment, so the app manages everything.

`.env.example` changes to match in PR-07: `PLAID_ENV` and
`PLAID_CONNECTION_LIMIT` become commented-out, and the file says the app
manages them unless you set them here.

### D3. One resolver produces the effective configuration

`resolveConfig(env, settings)` is a pure function that returns the same
shape `loadConfig` returns today, plus `sources` (which source each group
came from) and `mode`. `loadConfig` stays as a thin wrapper so the command
line tools that use it (`npm run sync`, `status`) and existing tests keep
working, and so the tools see app-managed keys too. (`npm run mcp:setup`
does not use it today: it edits `.env` as text. See D8.)

The wrapper reads `settings.json` only when `loadDotenv` is true. Tests
pass `false`, so `test/config.test.js` is untouched and no test ever reads
a developer's own settings file. The data folder is an option, so tests
that want a settings file point at a temporary folder.

### D4. The dashboard shows one "mode" at a time

| Mode | Database | Plaid client |
| --- | --- | --- |
| `real` | `finance-production.db` | Production, once a verified Production secret is saved **and** the user has completed "turn on real banks" (`liveSince`). Otherwise off: bank files only. |
| `sandbox` | `finance-sandbox.db` | Sandbox |
| `demo` (PR-13) | In memory, made-up data | A stand-in that links nothing |

- `real` is the default. Bank-files-only users are already here today.
- **Saving Sandbox keys does not change the mode.** Sandbox is proven by an
  automatic self-test that stores nothing (see
  [plaid-wizard.md](plaid-wizard.md)). This is deliberate: today, adding
  Sandbox keys switches to the Sandbox database, so a user who imported bank
  files first would watch their data vanish.
- With environment-managed keys the mode follows `PLAID_ENV` as today, and
  real banks count as turned on. `demo` is still available.
- With `DATABASE_PATH` set there is one database file, so in-app `sandbox`
  mode is not offered.
- `demo` is never written to `settings.json`. It lasts until the user
  leaves it or the dashboard restarts; the file keeps naming the mode to
  go back to.

### D5. Settings take effect without a restart

A new `src/runtime.js` owns everything that today is built once in
`src/server.js`: the resolved configuration, the open database, the Plaid
client, the Express app, the AI (MCP) app, the sync schedule and the
listening ports. The HTTP servers are created once and hand each request to
the *current* app.

`runtime.reload()`:

1. Runs one at a time; later calls wait.
2. Resolves the next configuration. If nothing that matters changed, it
   does nothing.
3. Protects bank links (from PR-08; see "What a session in flight holds
   up" in [hosted-link.md](hosted-link.md)), in this order:
   1. Stops link work: from here until the reload ends, no new link
      session is created and no token exchange is started. Requests for
      either wait, and are answered by the new generation.
   2. Waits for a token exchange already under way (from the poller or
      from the page) to finish and be written.
   3. Then refuses with `LINK_IN_PROGRESS`, and the time it will be free,
      when the change could orphan a link: while a `new` link session for
      real banks is in flight, the reload is refused if it would leave
      `real` mode, replace the real-bank database (a restore), remove the
      Production secret, or change the client_id. Nothing else is held up:
      not leaving practice mode, not a new secret for the same client_id,
      not a password or address change.

   Doing 1 and 2 first is what makes 3 safe: no session can appear between
   the check and the swap, and no exchange is cut in half. A refused
   reload lets link work carry on at once.
4. Waits for a sync in progress to finish and pauses the schedule.
5. Builds the whole next generation first: opens the database (running
   migrations), creates the Plaid client, creates the app. If any step
   fails, the current generation stays untouched and the caller gets the
   error. Swapping is all or nothing.
6. Opens the ports the next generation needs and does not have yet (the
   public port `WEB_PUBLIC_PORT`, the AI port). A port that cannot be
   opened fails the reload here, with nothing swapped and nothing written
   to either database.
7. Swaps, in one step with no waiting inside it: sign-in sessions are
   written to the new database (see below), the new generation takes
   over, and every timer of the old generation is cancelled. Requests
   already in flight finish on the old generation; its database closes
   when they are done (or after 30 seconds).
8. Closes the ports that are no longer wanted, **without waiting for
   them**: the listener stops accepting at once, idle connections are
   closed, and whatever is still open is closed after a short limit. Then
   it restarts the sync schedule and lets the link-session service look
   over the database it now has (hosted-link H2, "Starting up, and
   entering a mode").

An earlier version of this section swapped first and opened or closed the
ports afterwards. Reviewing PR-05 showed what that order allows, so these
rules are fixed:

- **The public listener never serves an app without its sign-in guard.**
  A request that arrives on the public listener is refused unless the
  generation in charge has the public address on. This is decided for each
  request by which listener accepted it, not by a port number. Measured on
  PR-05: with the address being turned off, a visitor who had never signed
  in was answered with the account list on a connection opened earlier.
- **A reload never waits for somebody's connection.** Measured on PR-05:
  one unfinished connection on the public port held a reload for as long
  as it stayed open, and a request on the public port that turned the
  address off and waited for the reload was never answered, because the
  reload was waiting for that request's own connection.
- **Nothing can fail after sessions are written.** Ports are opened in
  step 6 for this reason. If the swap step fails anyway, the rows it wrote
  are removed again. Measured on PR-05: a reload that failed on a taken
  port left copies of every session in the other database, and a sign-out
  made afterwards was undone by the next switch.
- **Signing in, signing out and checking a session act on the database in
  charge at that moment**, not on the one the request started with. A
  sign-out answered during a switch must hold afterwards.
- **A reload does not start a sync.** The first sync shortly after start
  belongs to the start of the process. After a reload, failed or not, the
  next scheduled sync is due when it was due before. Otherwise every save
  in the setup wizard waits for a sync that the save before it caused.

**Stopping is quick.** On SIGTERM or SIGINT the process is gone within
about two seconds, whatever is connected: it closes every connection,
closes the database, and exits after a hard limit even if something has
not finished. A browser keeps spare connections open that never send
anything; waiting for those would make Stop Dashboard (PR-02) and
`docker stop` fall back to killing the process every time.

**Nothing from an old generation may run after its database closes.** Every
timer a generation starts (the sync schedule, the follow-up syncs after a
link, the link-session poller) is registered with that generation and
cancelled at the swap. Follow-up syncs are armed again in the new
generation for connections created in the last 10 minutes. Every background
promise ends in a `.catch` that logs the error type: today the follow-up
sync (`src/server.js:47`) has none, and a rejected promise there would stop
the whole process.

When the database file changes, two things are carried across so nobody is
thrown out mid-wizard:

- **every unexpired sign-in session**, moved, not copied: written into the
  new file before the swap with its original `created_at` (D9's 15 minutes
  and D8's password-change rule both read that time), and deleted from the
  old file once the swap has succeeded. Moving means a later sign-out
  leaves no second copy waiting in the other file. The write leaves the
  target's sessions exactly equal to the source's: a row left behind by
  an earlier switch whose delete failed is removed, so a signed-out
  session can never come back;
- display preferences (`ui_settings`), copied only if the target has none.

Both tables are created on first use today, not by a migration, so this
must cope with either one not existing yet on either side.

AI-app approvals are per database and are not copied; switching between
`real` and `sandbox` means approving AI apps again in the other one. The
sign-in rate limiter lives in the runtime, not in an app generation, so a
reload never resets wrong-password counts.

A restore (PR-12) follows the same idea one step further: sign-in sessions
and AI-app approvals come from the database being replaced, never from the
backup. A backup must not bring back a browser or an app that was signed
out after it was made.

Rejected alternative: exit and let a supervisor restart the app. Plain
`npm start` has no supervisor, and restart behaviour cannot be tested
in-process.

### D6. Secrets are write-only by construction

1. Only `src/runtime.js`, `src/config.js` (the `loadConfig` wrapper, D3)
   and files under `src/settings/` may import the settings store. A test
   reads every file in `src/` and fails if anything else does. The test
   treats the whole `src/settings/` folder as the boundary: an import of
   any file in it from outside the allowed list fails, so a re-export
   cannot carry the store out, and it reads `import()` calls and
   back-quoted paths too.
2. Route handlers never receive the store, the resolved configuration or a
   secret. They receive narrow services (`plaidSetup`, `passwords`) whose
   every return value is safe to send to a browser. The same holds for
   whatever the runtime hands to a route group when it builds one: the
   database, the Plaid client, the sign-in helper, the mode, a function
   that asks for a reload, and those services. Never the store, the
   resolved configuration, or the runtime object itself (its current
   generation holds the configuration). The import test cannot see an
   argument, so this is checked in review and by the canary.
3. The only secret-free view is `store.publicView()`, built from an
   **allow-list** of fields. Diagnostics and the support bundle are built
   the same way. Never a deny-list ("everything except…").
4. What the browser may learn about saved keys: whether each one is saved,
   when it was last verified, and the last four characters of the
   client_id. Never any part of a secret.
5. Secrets (the Plaid secret and the password) travel only in JSON POST
   bodies. Never in a URL, a header we set, a cookie, `localStorage` or
   `sessionStorage`. Responses from setup endpoints carry
   `Cache-Control: no-store`. The one token the page may put in
   `sessionStorage` is a public token waiting to be reported, with its
   attempt id and session id (hosted-link H2); it is not a secret in this
   sense.
6. Inputs for secrets are `type="password"` with `autocomplete="off"`, and
   the field is cleared as soon as the request is sent. If the server
   answers `REAUTH_REQUIRED` (D9), the page may hold the value in memory
   for the one retry that follows the password prompt, and drops it after.
7. Nothing logs a request body. Raw Plaid SDK errors are never logged or
   returned (they carry request headers, including the secret); only
   `PlaidApiError` is, as `src/plaid/client.js` already does. Add Plaid's
   `request_id` to `PlaidApiError`; it is safe and useful for support.
8. A malformed JSON body gets a generic `400`. Only the error *type* is
   logged, because newer Node versions quote part of the input in the
   message.
9. Link tokens and hosted Link addresses are short-lived keys to a Plaid
   session. They are not logged and not included in diagnostics.

A "canary" test proves it: every secret is set to a unique marker string,
every endpoint is exercised including failures, and the test fails if a
marker appears in any response body or header, any log line, the
diagnostics output or the support bundle.

- The markers are planted where the real values live: a `settings.json`
  in a temporary data folder (both Plaid secrets, the password hash and
  salt) and the database (access tokens), and the app is built from them
  the way `src/server.js` builds it, with the real Plaid client and only
  its network call replaced by one that fails with a raw SDK-style error
  carrying the secret in its request headers. From PR-06 on that means
  through the runtime: route groups are handed to the app by the runtime,
  so a canary that builds the app directly would not see their routes.
- "Every endpoint" is taken from the app's own list of registered routes.
  The test fails when a route exists that it does not call, so a new
  route cannot be forgotten.
- Each route is called signed out, signed in, and with a body that makes
  it fail.
- The walk follows routes mounted through a router as well, and fails on
  anything mounted that it cannot list. The number of routes is written in
  the test, so a route that drops out of the list is noticed as surely as
  a new one.
- From "Before PR-06" on, the signed-in call must also succeed: each route
  gets a valid body and the test names the status it expects, and a second
  pass uses a Plaid stand-in that answers successfully with markers for
  everything that must stay on the server. The public token the test
  sends in is a marker as well, so an answer that echoes it, or a line
  that logs it or the request body, fails. Log capture covers direct
  writes to the process's output, not only `console`.

### D7. No Production access token is ever dropped silently

Each Production access token stands for one of a Trial plan's ten lifetime
connections. Losing a token burns a slot for good. So:

- A new connection is written to the database immediately after the token
  exchange, before any other network call (PR-00 fixes a case today where
  it is not).
- Each connection row records which Plaid account made it:
  `connections.plaid_client`, the client fingerprint (D1). Added by a
  migration in PR-06. Rows from before the migration have `NULL`; when a
  database is opened with Plaid keys in use, `NULL` rows for that
  environment are filled in with the current fingerprint (they can only
  have been made with the keys the install had).
- The app keeps its own high-water count of Production connections per
  Plaid account (`counters.productionConnections`), outside the database.
  It is raised every time a Production connection is stored, and when a
  link could not be saved (hosted-link H2). **"Used" is the larger of the
  count for the current fingerprint and the number of Production rows whose
  fingerprint is that one or is still empty.** Restoring an old backup,
  deleting a connection or losing the database cannot make it go down, and
  connections made with a different Plaid account are not counted against
  this one. An install that already has Production rows when this count
  first exists starts with their number. A count that cannot be read or
  written never fails a request that has already stored a connection.
- The count reaches the app as a function the runtime hands to
  `createApp`; `src/app.js` never touches the settings store (D6, D12).
  When no function is given, or no client_id is known (tests that build
  the app directly, the live demo), "used" is simply the number of
  Production rows, exactly as today.
- Restoring a backup keeps any connection that exists now but not in the
  backup (PR-12).
- Saving keys with a different client_id while Production connections exist
  is refused unless the user confirms in words, because those connections
  only work with the keys they were made with.
- Removing keys, switching mode and resetting data never delete connection
  rows.
- While a new real-bank link is in flight, nothing may close or replace the
  real-bank database or its keys (D5 step 3).
- A bank Plaid has already created is saved even when the limit has been
  reached. That can happen when a Plaid address the user had agreed to is
  opened and used a second time (hosted-link H2, "One address, several
  results"). Refusing to save it would not un-create it.

The app's count is a courtesy: Plaid enforces the real limit. Whether Plaid
counts a connection when the user finishes or when the token is exchanged
is not stated outright; the design assumes the earlier moment (see the
note in [hosted-link.md](hosted-link.md)). If the app's count ever runs
ahead of Plaid's, choosing "paid plan" removes the app's limit and leaves
Plaid's in charge.

### D8. The password is stored as a hash, and local access can reset it

- Stored with `crypto.scrypt` (N=32768, r=8, p=1, 16-byte random salt,
  32-byte result). Pass `maxmem: 67108864` (64 MiB): with Node's default
  memory cap these parameters fail with
  `ERR_CRYPTO_INVALID_SCRYPT_PARAMS`. No new dependency. Minimum length
  stays 12.
- `webAuth` and the AI-app approval page stop comparing against a plain
  password and instead call `verifyPassword(candidate)`, which handles both
  sources (plain `APP_PASSWORD` from the environment, or the stored hash).
  Every password check, including the "current password" asked for when
  changing it, counts against the sign-in rate limiter.
- Who may set a password:
  - **Create** (none exists): only a request on this-computer-only access
    (not `isRemote`). A remote first visitor can never claim the app.
  - **Change from another device**: must supply the current password.
  - **Change on the computer itself**: no current password needed. That is
    the lost-password reset, with no terminal: sit at the computer, open the
    dashboard, set a new one. Someone at that computer can already read
    every file.
- **Changing the password signs out every other browser and disconnects
  AI apps.** The change writes `password.changedAt`. From then on a sign-in
  session is valid only if it was created at or after that moment, and the
  same goes for an AI-app token. The browser that made the change gets a
  fresh session. Because the rule is a comparison of times and not a
  deletion of rows, it holds in both database files and still holds after
  an older backup is restored.
  - Be exact about the format. Both tables store `created_at` as text in
    UTC, `YYYY-MM-DD HH:MM:SS`. Store `changedAt` as **whole Unix
    seconds** and compare numbers: `CAST(strftime('%s', created_at) AS
    INTEGER) >= changedAt`. Never compare the text with an ISO time (the
    `T` and the space sort differently), and never parse the text in
    JavaScript without saying it is UTC.
  - The tables keep whole seconds, so write `changedAt` as the **next**
    whole second and create the fresh session with that same time instead
    of the column's default. Then "at or after `changedAt`" keeps the new
    session and drops one made a moment before the change.
  - The rule covers AI-app refresh tokens too, so an old one cannot be
    traded for a new access token. AI-app approvals still in progress
    (authorization codes, which last minutes and carry no creation time)
    are deleted at the change and whenever a database is opened.
  - The older rows are also **deleted**: in the open database at the
    change, and in any other database when it is next opened. The time
    rule is what makes the change immediate everywhere; the deletion is
    what stops old rows becoming valid again if the password later moves
    to the environment, where the time rule does not apply.
  - Not covered, and the screen must say so: a fixed AI token set in
    `.env` (`MCP_API_TOKEN`, which `npm run mcp:setup` creates). It is not
    tied to the password and keeps working until it is changed in `.env`.
- With `APP_PASSWORD` in the environment (always the case in Docker and on
  cloud hosts), the app says where to change it and offers no form.
  Sessions then behave exactly as today.
- When a password first exists, sign-in can start to be required without a
  restart (D5).
- `npm run mcp:setup` writes a new `APP_PASSWORD` into `.env` today when it
  finds none, and refuses to run without a `.env`. It must not write one
  when a password has been set in the app: it would silently take the
  password over (D2) and lock the user out of the one they chose. PR-10
  has it ask `loadConfig` whether a password exists, and run without a
  `.env`.

### D9. Step-up for the riskiest actions from other devices

A session lasts 30 days. For these actions a remote session must have
signed in within the last 15 minutes, otherwise the endpoint answers `403`
with code `REAUTH_REQUIRED` and the page asks for the password again:

- changing the password;
- replacing or removing saved Plaid keys. Exactly: writing a secret into a
  slot that already holds one, changing the client_id, or removing either.
  Filling an empty slot does not need it, so the first Sandbox secret and
  the first Production secret both save without it;
- downloading or restoring a backup.

Nothing else needs it. In particular (PR-06 review): choosing the plan,
going live, switching mode, the advanced settings, running the self-test
and making a local backup do not. None of them reads or replaces a secret,
and each can be undone from the same screen.

Requests on this-computer-only access are exempt (there may be no password).

Details that matter:

- It is `403`, not `401`. The page sends the browser to the sign-in screen
  on **any** `401` (`request()` in `public/app.js`), which would throw away
  the form the user was filling in.
- "Signed in within 15 minutes" means the session was created within 15
  minutes. Asking for the password again goes through the ordinary sign-in
  route, which issues a fresh session and counts against the same rate
  limiter. There is no second password-checking route.
- The check is one helper, `requireRecentSignIn`, added in PR-04 with its
  tests. The routes that use it arrive later (PR-06, PR-10, PR-12).
- The page's side (a small password prompt in place, then one retry of the
  request that was refused) is built in PR-07, the first screen that can
  meet it, and reused by PR-10 and PR-12.

### D10. Cross-site requests are refused twice over

Today, changes must be JSON POSTs and the `Host` header must be an expected
name. Add one more check for every request that is not `GET`, `HEAD` or
`OPTIONS`, on the web app (not the AI port, which has its own rules):

- if `Sec-Fetch-Site` is present and is neither `same-origin` nor `none`:
  refuse with `403`;
- if `Origin` is present: accept only when its host and port equal the
  `Host` header, or its hostname is one of the configured public names
  (`WEB_PUBLIC_URL`, the cloud host's name, `ALLOWED_HOSTS` entries that are
  not loopback). Otherwise `403`.

Requests with neither header (the command line, tests) pass as before.

### D11. Encryption at rest: not in version 1, and why

`settings.json` is a private file, exactly as protected as `.env` is today.
The Plaid secret is not encrypted because the bank access tokens sit in
plain text in the database next to it; encrypting one and not the other buys
nothing against someone who can read the folder. What matters is that the
two never leave the machine together in anything the app makes, which D1
guarantees. A raw copy of the folder is outside that guarantee, as it is
today, and the guides say so.

What is encrypted: **downloaded backups** (PR-12), with a passphrase the
user chooses (scrypt, AES-256-GCM, Node's built-in crypto). Download folders
are often synced to a cloud drive, and a backup holds access tokens.

Operating-system keychains (macOS Keychain, Windows Credential Manager) are
evaluated in spike SP-2. The store's interface (`read`, `update`,
`publicView`) is small enough to put a keychain behind later.

Windows note: file modes do not apply there. The file inherits the
permissions of the folder it is in, which is private to the user when the
app lives inside their user folder. The Windows starter (PR-03) must warn if
the app folder is somewhere shared, such as `C:\` or a public folder.

### D12. The live demo keeps working

The public demo is the real app running in a browser: `demo/build.mjs`
bundles `src/app.js` and everything it imports, swapping only `express`,
`plaid`, `node:path`, `node:crypto` and the `./config.js` import made by
`src/app.js` for small stand-ins. `test/demo.test.js` builds it as part of
`npm test`. Most of this issue adds server code that cannot run in a
browser, so:

- Nothing reachable by `import` from `src/app.js` may need anything new
  from Node: not `node:fs`, not `node:child_process`, not the settings
  store, not the runtime, and nothing from `./config.js` beyond `ROOT_DIR`.
- New groups of routes (Plaid setup, link sessions, password, diagnostics,
  backups) live in their own modules. The **runtime** imports them and
  hands them to `createApp` as a list of functions; `src/app.js` calls each
  one with the app and never imports them itself.
- Those modules register routes with `app.get` and `app.post` only. The
  demo's stand-in for Express has nothing else: no `Router`, no `put` or
  `delete`, and it ignores every `app.use` except error handlers. A request
  check added with `app.use` therefore does not run in the demo; nothing
  the demo needs may depend on one.
- `/api/status` gains `capabilities`, one true-or-false entry per optional
  group (`plaidSetup`, `linkSessions`, `password`, `diagnostics`,
  `backups`). The page shows a screen only when its entry is true, so the
  demo, where none are, shows today's screens and no dead buttons.
- New migrations are plain SQL that also runs in the demo's in-browser
  database.

Four limits of the stand-ins that are easy to trip over:

1. The `./config.js` stand-in applies only to the import made by
   `src/app.js` itself. Any other module reachable from `src/app.js` that
   imports `config.js`, even just for `ROOT_DIR`, breaks the build.
2. The `node:crypto` stand-in is a default export with `createHash` for
   SHA-256 only. A named import (`import { createHash } from …`) breaks
   the build; anything else (`randomBytes`, `timingSafeEqual`, `scrypt`)
   builds but fails when the demo runs.
3. The `node:path` stand-in has only `join`.
4. The Express stand-in takes one handler per route and uses only the
   first error handler. A second handler on a route, or a second error
   handler in `src/app.js`, leaves the request unanswered. So the generic
   answer to malformed JSON (D6 rule 8) goes inside the existing error
   handler.

`test/demo.test.js` builds the bundle but does not run it, so a pull
request that changes `src/app.js`, `public/` or `demo/` also opens the
built demo by hand and clicks through the screens it touched.

**Add account in the demo.** The demo runs with Plaid "on" and a pretend
client whose link calls answer "Linking a real bank is turned off in this
demo…" (`demo/browser/entry.js`). That message reaches the user today
through `POST /api/link/token`. When PR-09 moves the page to link sessions
and removes that route, the demo hands `createApp` its own tiny route
group: `POST /api/link/sessions` answering with the same message, with
`capabilities.linkSessions` true. **Add account** in the demo then behaves
exactly as it does now.

A pull request that breaks the demo build, or changes what the demo shows
without meaning to, is not done ([acceptance.md](acceptance.md)).

## Threats considered

| Threat | Answer |
| --- | --- |
| A website the user visits tries to change settings on `localhost` | JSON-only changes, `Host` allow-list, plus D10 |
| Someone with a stolen session cookie | Cannot read secrets (D6). Cannot change the password, swap keys or take a backup without the password (D9). |
| A stranger reaches a fresh cloud install before the owner | A password can only be created from the computer itself (D8); cloud installs take theirs from the host. Without one the app serves no data and no sign-in, only a page saying where to set it (PR-14). |
| A backup or support bundle is shared or leaks | Neither contains the Plaid secret or password hash (D1). Downloaded backups are encrypted (D11). Bundles are allow-listed (D6). |
| A raw copy of the data folder, or a host's disk snapshot, leaks | Holds everything, as a copy of `.env` plus `data/` does today. Not solved here; the guides warn about it and point to the encrypted download (D1, D11). |
| The app is closed, or showing the other mode, while the user finishes at their bank | The server keeps the session and checks again on startup and on entering a mode; changes that would orphan a link in flight are refused (D5, hosted-link H2) |
| Secrets in logs | D6 rules 7 to 9, proven by the canary test |
| The secret is sent somewhere other than Plaid | The Plaid address is fixed by environment name in the SDK. Checking a secret against both of Plaid's own environments is allowed (see the wizard spec); nothing else ever receives it. |
| A crash or closed tab during linking burns a Trial slot | D7, and the server-side session poller in [hosted-link.md](hosted-link.md) |
| Someone at the keyboard resets the password | Accepted. They can already read the database file. |

## What is deliberately out of scope

- A shared Plaid account, or any server of ours in the path. Keys stay
  bring-your-own.
- Encrypting the database itself.
- Plaid webhooks. A computer at home cannot receive them; scheduled sync and
  polling cover what the app needs.
- More than one user or more than one password.
