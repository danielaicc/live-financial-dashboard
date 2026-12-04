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

## Before PR-00 · Make one existing test reliable

- **Gate:** Standard · **Size:** S · **Depends on:** nothing
- **Problem:** `test/demo.test.js:30` ("demo database gives the same
  answers as the real one") fails about one run in four on `main` today.
  It seeds two databases one after the other and compares them whole; the
  rows carry an `updated_at` stamp in whole seconds, so when the two seeds
  fall either side of a second the comparison fails. It has nothing to do
  with Issue #6, but every pull request below is judged by `npm test`.
- **Change:** make the two seeds agree on time (seed both with one fixed
  clock) or compare without the time stamps. Test code only.
- **Accept when:** the test file passes 50 runs in a row.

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

## Before PR-01 · Install with nothing but Node

- **Gate:** Standard · **Size:** S · **Depends on:** nothing
- **Problem (seen on 2026-12-04, on `main`):** on a computer that has Node
  and nothing else, `npm install` and `npm ci` stop with
  `gyp ERR! find Python` and install nothing. npm runs a build step for
  the database library (`better-sqlite3`), and that step will not start
  without Python and a C++ compiler. The step is not needed: the library
  ships ready-made builds for macOS, Windows and Linux (x64 and arm64),
  and with the step skipped the app installs, starts and passes its tests.
  A new Windows PC or Mac has neither Python nor a compiler, so today the
  "keep it on my computer" path fails for exactly the people it is for.
  Docker and the cloud hosts have the tools, which is why nobody noticed.
- **Change:**
  - `.npmrc` in the repository root with `ignore-scripts=true`, and a
    comment saying why. Every install then works the same way: `npm
    install`, `npm ci`, the launcher, `update.sh`, a cloud host's build.
    `npm start`, `npm test` and `npm run …` still run. Scripts named
    `pre…` or `post…` in `package.json` would be skipped, so do not add
    any.
  - A CI job, "install on a bare computer": in a container that has Node
    and no Python or compiler (`node:22-bookworm-slim`), run `npm ci`,
    open an in-memory database, and run `npm test`. It must fail if the
    `.npmrc` line is removed.
  - The Docker image is unchanged (its build stage does not copy
    `.npmrc`).
- **Accept when:** the new CI job is green, and red on a branch without
  the `.npmrc` line (say in the pull request how you checked); the
  existing jobs are green; `npm run demo:build` passes.

## PR-01 · README: three plain choices and a download without Git

- **Gate:** Standard · **Size:** M · **Depends on:** "Before PR-01"
- **Change:** Reorder `README.md` around: try the demo; easiest real setup
  (a cloud host); keep data on my computer; developer setup last. For each
  choice state where the data lives, what it costs, whether a computer must
  stay on, and whether a phone works. Add the download path: the green
  **Code** button, **Download ZIP**, and the Releases page, and say no
  GitHub account is needed. Recommend bank files first; present Plaid as
  optional automatic syncing. Explain on first use: self-hosted, localhost,
  Docker, Node.js, `.env`, Sandbox, Production, Plaid connection.
- **Typed commands must work on a new computer** (until the starters
  replace them):
  - On Windows, send the reader to Command Prompt (`cmd`), not PowerShell.
    A default Windows refuses to run `npm` in PowerShell ("running scripts
    is disabled on this system").
  - Say which folder to be in: the one that contains `package.json`.
    Windows' "Extract All" puts it one folder deeper than the reader
    expects.
  - On a Mac, say how to open Terminal in that folder, step by step.
  - Do not suggest Documents, Desktop or Downloads for the app folder. On
    many computers those sync to OneDrive or iCloud, which would upload
    the database. Suggest a folder directly inside the home folder and say
    how to get there.
- **Out of scope:** per-system walkthroughs with pictures and the video
  (PR-15, after the starters exist). Do not describe starters that are not
  merged yet.
- **Accept when:** a reader can choose a path without the words Git, Docker
  or Node appearing before the choice; the Windows path does not start with
  WSL or Git Bash; the four facts are stated for every path; developer
  commands are all still present, lower down.

## PR-02 · One launcher that finishes the job, and the macOS starter

- **Gate:** Standard · **Size:** L · **Depends on:** "Before PR-01"
- **Change:**
  - `GET /healthz`: no sign-in, no data, returns
    `{ ok: true, app: "personal-finance-dashboard", version }`. Use it for
    the Docker health check, `render.yaml` and `railway.json`.
  - `src/cli/launch.js`, plain Node, the same code on every system:
    checks first (Node 22 or newer; the port is free, or already ours; the
    data folder can be written; the app's parts are installed, installing
    them with `npm ci --omit=dev --ignore-scripts` if not; the database
    library really works, checked by opening a database, not by importing
    the package), starts the app, waits for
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
  - `README.md`: the "keep it on my computer" section gets the macOS steps
    in words (download, unzip, double-click, what you will see). Pictures
    come in PR-15.
- **Every failure prints one problem and one thing to do.** At least: port
  in use by something else; Node missing; Node too old; Docker installed
  but not running; the database library failed to install; the data folder
  cannot be written; the app did not answer within 60 seconds.
  - The one thing to do is something a person can do without a terminal
    and without editing a settings file. "Fix the issue" is not an action.
    A message may add one line "if that does not help, see …" that points
    at one section of a guide.
- **Rules settled in review (2026-12-04):**
  - **Stop never trusts a number alone.** A record left by a crash or a
    restart of the computer is deleted, not acted on. PR-03 puts a Stop
    button on this, so it must never stop some other program.
    - `--stop` signals a process only when the launcher can show that the
      process is this dashboard. On macOS and Linux the proof is the
      process's own command line naming this folder's `src/server.js` by
      its **full path**. The file name on its own is not proof: most Node
      projects have a `src/server.js`, and a second copy of the dashboard
      in another folder has one too.
    - An answer from `/healthz` shows that *a* dashboard is listening on
      the recorded port. It does not show that the recorded process number
      belongs to it (the dashboard may have been started another way since
      the record was written). `--status` may rely on it. `--stop` may
      not.
    - Where the launcher has no proof (Windows, until PR-03), `--stop`
      stops nothing and says so, with one thing to do.
  - **One start at a time.** A lock in the data folder covers installing
    and starting. A second start waits for the first, then opens the
    browser.
    - A lock can never block starting for good. A lock left by a crash is
      taken over, and a lock that cannot be read (an empty file after a
      full disk or a power cut) counts as left over once the file itself
      is a few seconds old.
    - "Its holder is still running" is not proof that a lock is in use.
      After a crash and a restart of the computer, the same process number
      is handed to some other program. A lock older than any start can
      take (about 15 minutes) is left over, whoever holds its number now.
      Younger than that with a live holder, the start waits. Measured on
      PR-02 with the age limit removed: a two-day-old lock naming a live,
      unrelated program blocked every start.
    - Taking over is not "delete, then try again", and renaming the old
      lock away is not enough by itself: measured on PR-02, a second
      starter's rename took the first starter's new lock in one of three
      same-instant tries. After taking a lock away, check that it is the
      one that was judged left over, and put it back if it is not.
    - Two starts within the same millisecond after a crash may still both
      get through. That is accepted as long as the result is "already
      running" or one clear message, never a half-installed app or two
      dashboards. A starter whose own server exits while `/healthz`
      answers as this app reports "already running".
  - **The launcher reads `.env` the way the app does:** a note after a
    value (`PORT=3001  # note`) is not part of the value, and a `PORT`
    that is not a number is one clear problem.
  - **The server must fail loudly when it cannot listen.**
    `src/server.js` ignores the error Express passes to the `listen`
    callback, so with the port taken it prints "running" and stays alive
    without listening. Exit with a message instead.
- **Design decision already made:** starters use Node, not Docker. A Node
  installer is a few clicks; Docker Desktop is the hardest prerequisite in
  the whole project. Docker stays as the documented alternative.
- **Executor to investigate and report in the pull request:** what a Mac
  does with a `.command` file that arrived in a ZIP from GitHub. Does it
  keep its permission to run after unzipping with Finder? What does
  Gatekeeper show on the first double-click, on the current and the
  previous macOS, and what is the shortest safe way past it without a
  terminal? The README steps must describe exactly what was observed.
- **Out of scope:** Windows files (PR-03); removing the Plaid questions
  from `setup.sh` (PR-07, when the wizard exists); a password (PR-10).
- **Accept when:** on a Mac with Node 22 and a fresh ZIP download, a double
  click (plus getting past the system's own warning about downloaded
  files, as the README describes) ends with the dashboard open in the
  browser and no terminal typing; each failure above produces its
  one-problem, one-action message (tests cover the checks by injecting the
  conditions); `/healthz` works signed out and reveals nothing but the
  version.

## PR-03 · Windows starter, stop, and start-at-login

- **Gate:** Standard · **Size:** M · **Depends on:** PR-02
- **Change:** `Start Dashboard.bat` and `setup.ps1` (find Node 22+, or
  explain and open the download page; then run the launcher).
  `Stop Dashboard.bat` and `Stop Dashboard.command`. Opt-in start at login:
  a per-user Startup shortcut on Windows (no administrator rights), the
  launchd service on macOS, both switched on and off through the launcher.
  Warn if the app folder is in a shared place such as `C:\` (architecture
  D11), or inside a folder a cloud service syncs (OneDrive, iCloud Drive,
  Dropbox, Google Drive): the warning says the database would be uploaded
  and how to move the folder. The macOS starter gives the same warning. Run the test suite on `windows-latest` and `macos-latest` in CI as
  well. `README.md`: the Windows steps in words, beside PR-02's.
- **Stop needs proof on every system.** PR-02 proves which process is the
  dashboard by reading its command line, which works on macOS and Linux
  only. Use one proof that needs no system tool and is the same
  everywhere:
  - When the launcher starts the server it makes a random id for that
    start and hands it over in an environment variable. The server returns
    it from `/healthz` as `instance`. The launcher writes it into its
    record beside the process number and the port.
  - `--stop` asks `/healthz` on the recorded port. Only an answer that
    carries the recorded id is proof: the process the launcher started is
    still alive, so its number cannot have been given to another program.
    Then, and only then, stop that process. Any other answer, or none:
    stop nothing, clear the record if the process is gone, and say what
    was found.
  - The id is random, made fresh for each start, and means nothing. It is
    not a secret and is not built from anything on the computer. When the
    server is started without the launcher (Docker, a cloud host,
    `npm start`), there is no id and `/healthz` leaves the field out.
  - Windows ends a process at once, with no chance to close the database.
    SQLite is built to survive that. Prove it: a test stops the server in
    the middle of an import, then opens the database and runs its
    integrity check.
  - PR-02's command-line check still accepts any program that has this
    folder's server file as an argument (`tail -f` or an editor opened on
    it). The id closes that as well.
  - This may replace PR-02's command-line check on macOS and Linux, or sit
    beside it. Either way there is one rule in one place, and a test for
    each of: a record whose process is gone; a record whose number now
    belongs to another program; a dashboard on the recorded port that was
    started another way; another copy of the dashboard in another folder.
- **Left over from PR-02's review** (small, all in the launcher):
  - the lock-age test hangs instead of failing when the age limit is
    removed, and the workflow has no time limit: give it one;
  - a lock dated in the future (the clock was set back) with a live
    holder waits until the clock catches up: judge the age by its size,
    not its sign;
  - on a Mac, `ps` prints one line with nothing between the arguments, so
    `vim /usr/local/bin/node <server path>` passes as "Node running the
    server". The id above is the proof that closes it.
- **The macOS service needs rework, not reuse.** `src/cli/service.js`
  today exits when there is no `.env`, and installs with `KeepAlive` on, so
  launchd restarts the app the moment anything stops it. It must work with
  no `.env`, and **Stop** must actually stop: either Stop unloads the
  service, or the service restarts only after a crash. Stop and the
  service must agree about the one process record the launcher keeps.
- **Executor to investigate and report in the pull request:** what Windows
  shows on the first double-click of a `.bat` from a downloaded ZIP
  (SmartScreen, "mark of the web"), whether `setup.ps1` is stopped by the
  PowerShell execution policy on a default Windows 11 and how the starter
  avoids that without changing the machine's policy, and the shortest safe
  way past each prompt. The README steps must describe what was observed.
- **Out of scope:** an installer (spike SP-1).
- **Accept when:** on Windows with Node 22 and a fresh ZIP, double-clicking
  `Start Dashboard.bat` from File Explorer (plus getting past the system's
  own warning about downloaded files, as the README describes) ends with
  the dashboard open, without WSL, Git Bash or Docker; after a reboot with
  start-at-login on, the dashboard is reachable without running anything;
  Stop leaves nothing running on both systems, with and without
  start-at-login; CI is green on all three systems.

## PR-04 · Settings file, one resolver, and request hardening

- **Gate:** Architect · **Size:** M · **Depends on:** nothing
- **Spec:** [architecture.md](architecture.md) D1, D2, D3, D6, D9, D10,
  D12
- **Change:** `src/settings/store.js` (read, atomic update, allow-listed
  `publicView`), `src/settings/resolve.js` (`resolveConfig`), `loadConfig`
  as a wrapper that reads the file only when `loadDotenv` is true. The
  same-origin check (D10). The step-up helper `requireRecentSignIn` (D9),
  with tests; no route uses it yet. Generic handling of malformed JSON (D6
  rule 8). `request_id` on `PlaidApiError`. The import-boundary test and
  the canary test helper. `createApp` accepts a list of optional route
  groups and `/api/status` reports `capabilities` (D12); the list is empty
  for now.
- **No visible change.** Nothing writes the file yet.
- **Accept when:** all existing tests pass without edits; precedence tests
  cover every row of the D2 table, including that `PLAID_ENV` and
  `PLAID_CONNECTION_LIMIT` are ignored without keys in the environment; a
  corrupt `settings.json` stops startup with a clear message and is left
  untouched; the file is created `0600`; cross-origin POSTs are refused
  and same-origin ones are not; a remote session older than 15 minutes
  gets `403 REAUTH_REQUIRED` from a test route and a local request does
  not; the boundary test fails if another module imports the store; the
  demo build passes.

## PR-05 · Apply settings without a restart

- **Gate:** Architect · **Size:** L · **Depends on:** PR-04
- **Spec:** [architecture.md](architecture.md) D4, D5
- **Change:** `src/runtime.js`; `src/server.js` shrinks to starting it.
  Modes `real` and `sandbox`. Stable listeners that hand requests to the
  current app; the public and AI ports open and close with the settings;
  the sync schedule follows; every unexpired sign-in session is moved
  across a database change with its original `created_at`, and display
  preferences are copied, whether or not those tables exist yet on either
  side; the sign-in rate limiter survives reloads. Every
  timer belongs to a generation and is cancelled at the swap; follow-up
  syncs are armed again; every background promise has a `.catch`. The
  runtime is what hands optional route groups to `createApp` (D12).
- **Accept when:** a test changes settings, calls `reload()`, and the very
  next request is answered from the other database with the same cookie
  still signed in, a second signed-in browser is still signed in too, and
  a session signed out afterwards is not valid again after switching
  back; a failing reload (unopenable database) leaves the old
  generation serving; a request in flight during a reload completes; a
  follow-up sync due after a reload runs against the new database and
  nothing touches the closed one; a rejected background sync does not stop
  the process; starting with only environment settings behaves exactly as
  today.
- **Also accept when** (added after the first review of PR-05; each is a
  rule in D5 or D6 and each needs a test that fails without it):
  - with the public address being turned off, a visitor who never signed
    in and already has a connection open on the public port gets no data;
  - a connection held open by somebody else does not delay `reload()`, and
    a request that arrives on the public port, turns the public address
    off and waits for the reload is answered;
  - a reload that fails (a port that cannot be opened) leaves no session
    row in the other database, and a sign-out made after it still holds
    after the next switch;
  - a sign-out, and a sign-in, answered during a switch hold afterwards;
  - a reload, failed or not, does not start a sync, and the schedule is
    started, paused, restarted and tied to its generation (no test turned
    the schedule on in the first version);
  - with a connection open that has sent nothing, the process is gone
    within about two seconds of SIGTERM;
  - sign-in on the main port when `HOST` is not this-computer-only, and
    the allowed-hosts list, are wired through the runtime;
  - a route group is handed no store, no resolved configuration and no
    runtime object;
  - the runtime's tests have a time limit, so a broken behaviour fails
    instead of hanging.
- **Not here:** checking a saved password hash. That is PR-10
  (`src/settings/password.js`, with the memory cap D8 names). Until then a
  saved hash with no `APP_PASSWORD` behaves as it does today.

## Before PR-06 · The canary also checks answers that succeed

- **Gate:** Architect · **Size:** S · **Depends on:** PR-04
- **Why:** PR-04's canary calls every route, but half of those calls end
  in an error (an empty body, an id that does not exist, a Plaid stand-in
  that always fails). A secret added to an answer that *succeeds* is not
  seen: putting the new access token into the answer of
  `POST /api/link/exchange`, or logging the link token, passes the whole
  suite today. PR-06 and PR-08 add the routes where that mistake would
  matter most, so the proof comes first.
- **Change** (tests only, `test/canary.js` and its test):
  - A second pass with a Plaid stand-in that answers successfully. Every
    value Plaid hands back that must stay on the server is a marker: the
    link token, the hosted address, the access token, the item id. The
    public token the test sends in is a marker too: it must not come back
    in an answer or reach the log (acceptance I2).
  - Each route gets a valid body and real ids, and the test names the
    status it expects for the signed-in call. A route that cannot be made
    to succeed in the test is listed with the reason.
  - Log capture also covers writing straight to the process's output
    (`process.stdout.write`, `process.stderr.write`), not only `console`.
- **Accept when:** each of these, tried by hand on a copy, fails the
  suite: the access token added to the exchange answer; access tokens
  added to the answer that lists accounts; the link token written to the
  log; a raw Plaid error written with `process.stderr.write`; the public
  token, or the request body that carries it, written to the log. No
  change under `src/`.

## PR-06 · Plaid setup on the server

- **Gate:** Architect · **Size:** L · **Depends on:** PR-05, "Before PR-06"
- **Spec:** [plaid-wizard.md](plaid-wizard.md) (Server API, Checking keys,
  Self-test, Plain-language Plaid errors, Limits)
- **Change:** `src/plaid/setup.js`, `src/plaid/errors.js`, the routes
  (including `advanced`), the two new client methods, the fake Plaid
  account in `test/fake-plaid.js`, `POST /api/backups` with manual copies
  kept apart from automatic ones, the migration adding
  `connections.plaid_client`, the high-water connection count and the
  "used" and "limit" rules, `NO_ACCOUNTS` added to `REAUTH_ERROR_CODES`,
  `help` on Plaid errors, and the server's side of plain-language status
  (`status_text` and `error_help` on each connection; the page's side is
  in PR-07, so this pull request has no screen).
- **Not here:** link sessions. `connections.pending` is always `0`, and
  the per-link agreement (`acknowledgedSlot`) arrives with PR-08 and PR-09.
  Today's link routes keep working, now counting with the new rules.
- **Accept when:** every test listed at the end of the wizard spec passes;
  the canary test covers every new route. For that the canary builds the
  app through the runtime, the way `src/server.js` does (D6): the new
  routes reach the app only through the runtime's route groups, and both
  sweeps and both route counts must see them.
- **Left over from PR-05's review. Do these first**, in their own commit
  or their own small pull request. PR-06's routes are the first thing that
  can ask for a reload, so until now none of this could happen:
  - **The copy step is all or nothing.** Today the sessions are written to
    the new database, then the display preferences. If the second copy
    fails (a full disk, a locked file), the reload is rejected and the
    session rows stay in the other database; a sign-out made after that is
    undone by the next switch. The code meant to remove the written rows
    never runs. Write both copies in one transaction, or remove what was
    written when the copy fails. Test: a copy that fails leaves no session
    row in the other database.
  - **Nothing after the swap can fail the reload.** Once the new
    generation is in charge, deleting the moved rows from the old file or
    retiring the old generation may still throw. Catch there, log the
    error type, and go on to close the unwanted ports and restart the
    schedule. `reload()` never rejects after the swap has happened.
  - **A running sync is counted before the old database closes**, the way
    a request in flight is. A follow-up sync that starts while the reload
    is waiting for a new port to open must not have its database closed
    under it.
  - **Tests:** every runtime test has a time limit (four have none); the
    check that the schedule stays with its generation must be able to fail
    (today an old generation's tick dies on its closed database before the
    call the test counts: assert that no scheduled sync failed); a port
    that is no longer wanted and is never closed fails a test instead of
    hanging the run; `stop()` that does not wait for a running reload
    fails a test.

- **After the round-2 review:** the behaviours that work but that no test
  holds yet are listed in issue #57. They go into one test-only pull
  request right after PR-06 merges. PR-07 may start meanwhile and does not
  merge before it.

## PR-07 · Plaid setup wizard on screen, and the Plaid guide

- **Gate:** Architect · **Size:** L · **Depends on:** PR-06, and the
  test-only follow-up to it (issue #57) before it merges
- **Spec:** [plaid-wizard.md](plaid-wizard.md) (The steps the user sees,
  The paid plan path, Documentation)
- **Change:** the seven steps on Banks & sync; practice-mode banner; usage
  line; `docs/PLAID.md` rewritten; other guides, `.env.example`, the README
  agent prompt and `setup.sh` updated; new screenshots (made-up data only).
- **Guides point to the support bundle, not the log.** The log has the
  database's full path and the public address in it. Once PR-11 is merged,
  every guide row that says to open or send `data/dashboard.log` says
  instead: open Diagnostics and copy the support bundle.
- **Also the connections list in plain words:** show each connection's
  `status_text` and `error_help` from PR-06 in place of "Error: CODE".
  Text from the server goes in as text, never as HTML (the help route
  returns the code it was sent).
- **Also the page's side of step-up** (architecture D9): when a request is
  answered `403 REAUTH_REQUIRED`, ask for the password in a small prompt in
  place, sign in, and retry that one request, keeping what was typed. This
  is the first screen that can meet it (replacing or removing a key from
  another device, which is every Docker and cloud user). PR-10 and PR-12
  reuse it.
- **Accept when:** starting with no keys and nothing in `.env`, a person can
  paste Sandbox keys, see the checklist pass, paste a Production secret,
  turn on real banks and reach the Plaid window, without a restart and
  without leaving the browser (walked through by hand against the fake, and
  again with real keys in the final acceptance); a wrong-environment secret
  shows the specific message; secret fields empty themselves after sending;
  replacing a key from another device more than 15 minutes after signing
  in asks for the password and then saves, without retyping the key; no
  text in the app tells a user to edit `.env` to link banks.

## PR-08 · Link sessions and Hosted Link on the server

- **Gate:** Architect · **Size:** L · **Depends on:** PR-00, PR-06 (the
  connection count, the client fingerprint, the error table). Runs side by
  side with PR-07.
- **Spec:** [hosted-link.md](hosted-link.md) H1, H2, H6, H7 (server part),
  H8, Server API
- **Change:** the `link_sessions` migration, `src/services/linkSessions.js`
  (poller; saving a link as soon as Plaid lists it, with retries; several
  results on one address, each in its own row; watching an address until
  it runs out; the check at startup and on entering a mode), the session
  routes as an optional group, the client methods, the fake,
  `connections.pending`, and in `runtime.reload()` the
  three link steps of architecture D5 step 3 (stop link work, wait for an
  exchange under way, then the `LINK_IN_PROGRESS` check).
- **Leave alone:** `/api/link/token`, `/api/link/exchange`,
  `/api/link/repaired`, their tests, and `public/app.js`. The page moves in
  PR-09.
- **Built against the fake.** The fake must behave as Plaid was seen to
  behave in Sandbox on 2026-12-04 (the table and notes under "Checked with
  real Sandbox keys" in the spec): no `link_sessions` key before anyone
  opens Plaid, one attempt added per opening, abandoned attempts that
  never finish, a result that can be listed before its attempt is
  finished, and an address that can be used again after a success.
- **Accept when:** every PR-08 test listed at the end of the Hosted Link
  spec passes; the three existing link routes and their tests are
  unchanged.

## PR-09 · Choosing how Plaid opens, and falling back

- **Gate:** Architect · **Size:** M · **Depends on:** PR-07, PR-08
- **Spec:** [hosted-link.md](hosted-link.md) H3, H4, H7 (screen part), H8,
  "The three existing link routes"
- **Change:** `public/app.js` link flow rebuilt on sessions; the table of
  which way to open; agree first, then open, with the real-link button;
  waiting state with Check now and Cancel; fallback offers; Reconnect
  offered first when a bank needs a login; `link-done.html`, which shows
  what the server says about the session and never announces success by
  itself (H8); links that failed in the last 24 hours shown when the Add
  account dialog opens; the
  "Advanced" section (how Plaid opens, and the redirect address with the
  exact value to register); `docs/PLAID.md` and `docs/HOSTING.md` phone
  sections rewritten (no redirect address needed).
- **The page's report of an in-page link is sturdy** (hosted-link H2):
  it carries the attempt's id with the public token, keeps trying while
  the page is open, and survives a reload or a forced sign-in through
  `sessionStorage`.
- **The live demo:** `demo/browser/entry.js` gains its own tiny route
  group for `POST /api/link/sessions` so **Add account** there shows the
  same "turned off in this demo" message as today (architecture D12).
- **Removes the three old link routes** and rewrites their tests in
  `test/app.test.js` against the session routes. This is the one place in
  the plan where existing tests are rewritten; every behaviour they
  protect today (the limit, access tokens never leaving the server,
  Reconnect not creating a connection) must have a test afterwards.
- **Plaid's behaviour is known.** The five open questions (V1 to V5) were
  answered in Sandbox on 2026-12-04 and are written into the Hosted Link
  spec. Nothing is left to ask before this pull request is accepted; the
  hand script repeats the important parts with real keys.
- **Accept when:** the PR-09 tests in the Hosted Link spec pass; the hand
  script "Link from anywhere" in [acceptance.md](acceptance.md) passes on
  a desktop browser with pop-ups allowed, with pop-ups blocked, and on a
  phone; in the built demo, **Add account** shows the same message as
  before.

## PR-10 · A password you set and change in the app

- **Gate:** Architect · **Size:** M · **Depends on:** PR-05, PR-07 (the
  password prompt it reuses)
- **Spec:** [architecture.md](architecture.md) D8, D9
- **Change:** `src/settings/password.js` (scrypt with the memory cap
  raised, D8); `verifyPassword` used by `src/webAuth.js` and
  `src/mcp/auth.js`; routes to create and change, using the step-up helper
  from PR-04; the screen under Banks & sync (or a new Settings area);
  `password.changedAt` (whole Unix seconds, compared as numbers) deciding
  which sessions and AI-app tokens are still valid, with the older rows
  also deleted; sign-in switching on without a restart; PR-07's password
  prompt reused for `403 REAUTH_REQUIRED`; `docs/HOSTING.md` "Changing or
  resetting the password" rewritten.
- **Also:** everything that refuses to start without `APP_PASSWORD` today
  (`HOST` beyond this computer, `WEB_PUBLIC_URL`, `MCP_ENABLED`) accepts a
  password set in the app. `npm run mcp:setup` asks `loadConfig` whether a
  password exists, stops writing a new `APP_PASSWORD` when one is set in
  the app, and no longer needs a `.env` to exist. The screen says that a
  fixed AI token in `.env` (`MCP_API_TOKEN`) is not changed by a new
  password, and where to change it.
- **Accept when:** create is refused from a remote request and allowed
  locally; remote change needs the current password and a recent sign-in;
  local change does not; wrong current passwords count against the sign-in
  limit; after a change, every other browser is signed out and AI apps
  approved through sign-in must be approved again, in both database files
  and when an older database file is put in place (the test swaps the
  file by hand; PR-12 repeats it through a real restore), in a time zone
  other than UTC as well; with `APP_PASSWORD` in the environment the form
  is replaced
  by where-to-change-it text and sessions behave as today; no plain
  password is ever written to disk by the app; AI-app approval works with a
  hashed password.

## PR-11 · Diagnostics page and a support bundle that is safe to share

- **Gate:** Architect (redaction only) · **Size:** M · **Depends on:** PR-05
  (the mode it reports, and the runtime that hands in its routes)
- **Change:** `GET /api/diagnostics` and a page showing: version; how it is
  run (Node, Docker, which cloud host); the kind of place the database is
  in (not the path); mode; where each settings group comes from; whether
  keys are saved (not their values); counts of connections by status; last
  sync time and result; the last error's code. **Copy** and **Download**
  produce the same allow-listed text. Also allowed (PR-11 review), each a
  yes/no or one of a few fixed words: the system (Windows, macOS, Linux),
  the Node version, the Plaid environment and whether Plaid is on, how
  Plaid opens, the plan, whether a password is set, whether AI apps are on,
  whether a redirect address or a custom database path is set, and the
  time the bundle was made.
- **Rule:** built from a list of permitted fields. No free-text error
  messages from banks, no bank or account names, no amounts, no file
  paths under the user's name, no addresses of the user's devices. The
  routes are an optional group (architecture D12).
- **From the review:** an error code is printed only when it is in a fixed
  list of codes the app knows; anything else prints as one fixed word (a
  shape check is not a list). Every answer is read at the time of the
  request, never kept from when the app started. A database that cannot be
  read is reported as such, in a fixed text, not as empty. The page and
  the bundle use the same plain names for the same fields.
- **Accept when:** the canary test passes over the page and the bundle with
  secrets, a made-up access token, account names, a merchant and an amount
  planted in the database; the bundle is plain text a person can read
  before sending.
- **Merged.** Small follow-ups from its review (tests, one missing code,
  two page messages) are in issue #54, to do after PR-06.

## PR-12 · Download a backup, and restore one without losing banks

- **Gate:** Architect · **Size:** L · **Depends on:** PR-07 (the password
  prompt it reuses; with it PR-06's manual backups and connection count),
  PR-08 (link sessions)
- **Spec:** [architecture.md](architecture.md) D1, D5, D7, D9, D11
- **Change:** download as a passphrase-encrypted file (scrypt, AES-256-GCM;
  an unencrypted download only behind an explicit warning that the file
  holds bank access). Restore: decrypt; open read-only; integrity check;
  refuse a backup made by a newer version; show its date and what it
  contains; **keep every connection that exists now but not in the backup**
  (re-added with an empty sync position so it re-syncs); take an automatic
  backup of the current database first; swap through `runtime.reload()`.
  List and restore the automatic copies in `data/backups/` too.
- **Link sessions:** a restore is refused with `LINK_IN_PROGRESS` while a
  new real-bank link is in flight (D5 step 3). Unfinished link sessions
  found inside the backup are closed as `expired`, and every link token in
  it is cleared, without asking Plaid and before the usual look-over runs:
  they were settled in the database being replaced, and its connections
  are kept by the rule above.
- **Who is signed in comes from now, not from the backup:** sign-in
  sessions and AI-app approvals are taken from the database being
  replaced; the ones inside the backup are discarded (D5).
- **Guides:** rewrite "Backups" in `docs/HOSTING.md` (and the matching
  part of `docs/CLOUD.md`): recommend the in-app encrypted download; say
  plainly that a raw copy of the data folder or a host's disk snapshot
  holds the bank access and the Plaid keys together (D1).
- **Accept when:** a round trip restores accounts and transactions exactly;
  a bank linked after the backup was taken is still linked after restoring
  it, and the Production connection count has not dropped; a wrong
  passphrase and a damaged file fail cleanly with the current data
  untouched; download and restore from a remote session need a recent
  sign-in (`403 REAUTH_REQUIRED`); a restore during a link in flight is
  refused; a browser or AI app that was signed out after the backup was
  made is still signed out after restoring it, and one signed in now stays
  signed in; the downloaded file contains no Plaid secret and no password
  hash.

## PR-13 · First-run welcome, sample data, and help finding bank files

- **Gate:** Standard · **Size:** L · **Depends on:** PR-07, PR-10
- **Change:** on an empty dashboard, three choices: import bank files;
  connect banks (opens the Plaid steps); explore with sample data (`demo`
  mode from architecture D4, using the existing made-up data, behind a
  banner with **Exit sample data**). Per-bank "where to find the download"
  help for the banks the importer recognises, with a screenshot where one
  can be made from made-up data. A short checklist that tracks what is
  done.
- **The seed moves under `src/`.** The Docker image copies only `src/` and
  `public/`, and `.dockerignore` leaves `demo/` out, so sample data cannot
  be read from `demo/seed.js` in Docker or on a cloud host. Move the seed
  into `src/`, and keep `demo/seed.js` as a one-line re-export so the demo
  build and `test/demo.test.js` are untouched. Sample data must never be
  written into the real database.
- **Sample data is a visit, not a saved setting.** `demo` is never written
  to `settings.json`: it lasts until **Exit sample data** or until the
  dashboard restarts, and either way the user is back in the mode the file
  names. The reason is going back a version: the settings file (PR-04)
  treats a `mode` it does not know as a damaged file and tells the user to
  move the file away, which would take the saved keys with it. A dashboard
  from before this work order must never meet `"mode": "demo"`. The same
  holds for any later work order: a new value for `mode`, `plaid.plan` or
  `plaid.linkMode` is a change to the file's format and needs a new
  `version`, which older dashboards answer with "update the dashboard"
  instead of "damaged".
- **Accept when:** a new user reaches a successful file import or the Plaid
  steps from the welcome screen; sample data can be entered and left with
  the real data unchanged; the welcome does not reappear once dismissed or
  once there is data.

## PR-14 · Cloud hosts: password at deploy, checks after deploy

- **Gate:** Standard · **Size:** M · **Depends on:** PR-09, PR-11, PR-13
- **Change:** `render.yaml`: ask the user for `APP_PASSWORD` at deploy
  (`sync: false`) instead of generating one; set `PLAID_ENV=sandbox`
  explicitly; drop the Plaid key prompts in favour of the wizard. Use the
  address the host reports (`RENDER_EXTERNAL_URL` and the Railway and Fly
  equivalents) as the public address and allowed host; that address is
  also what PR-09's "Advanced" section turns into the redirect value to
  register, so check it shows correctly on a cloud host. A storage check
  exposed in diagnostics as `verified`, `likely`, `unknown` or `no`, and a
  block on "turn on real banks" when it is `no`. After-deploy checklist
  using PR-13's: sign in, save the password in a password manager, import
  a file or set up Plaid, confirm the disk is saved, turn on the host's
  snapshots, how to update. `docs/CLOUD.md` updated, with the data-location
  trade kept at the top.
- **A missing or too-short password must not crash-loop.** Today the app
  refuses to start, and a person who left the field empty sees only a
  failed deploy and a log. On a cloud host, start anyway and serve one
  plain page, and nothing else: "This dashboard needs a password before it
  can open. In Render: Environment, `APP_PASSWORD`, at least 12
  characters, Save." No data, no sign-in form, no API. `/healthz` answers
  so the host shows the deploy as live.
- **Executor to investigate and report:** how to tell reliably that
  `/app/data` survives a restart on each host. A mount check gives
  `likely`; seeing the app's own marker file survive a restart gives
  `verified`.
- **Accept when:** a fresh Render deploy reaches a signed-in dashboard with
  the password typed at deploy; a deploy with the password left empty
  shows the where-to-set-it page and serves nothing else; with no disk
  attached, real-bank setup is blocked with a plain explanation; the
  checklist appears once.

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
  PR-05, PR-09, PR-10 · **Priority:** P1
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
| M-1 | Set the repository's homepage to the live demo address (repository settings; the first checkbox of workstream 1). **Done on 2026-12-04.** |
| M-2 | Hold the Plaid Sandbox keys, and later Trial Production keys, and run the live checks in [acceptance.md](acceptance.md) with them on a test machine: typed into the wizard for the hand scripts (which start with no keys anywhere), and in `.env` only where a script says so and for `npm run plaid:linkcheck`. Never in a chat, an issue or a pull request. |
| M-3 | Run the usability test with one person who has never used GitHub; record how long it took and where they stopped. |
| M-4 | Decide the version number for each release (see the suggested points in [README.md](README.md#releases)). |
