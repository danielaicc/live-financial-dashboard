# Issue #6 delivery plan

[Issue #6](https://github.com/danielaicc/live-financial-dashboard/issues/6)
asks that a person who has never used GitHub or a terminal can get from the
project page to a working dashboard, import bank files, and optionally
connect real banks with their own Plaid account. This folder turns that
issue into pull requests.

| File | What it is |
| --- | --- |
| This file | The pull requests, their order, who decides what, and where every checkbox of the issue went |
| [HANDOFF.md](HANDOFF.md) | The brief for the executor: where to start, how to work, what to hand back |
| [work-orders.md](work-orders.md) | One brief per pull request: scope, what is out of scope, and when it is accepted |
| [architecture.md](architecture.md) | Binding design: where settings and secrets live, how they take effect without a restart, the password |
| [plaid-wizard.md](plaid-wizard.md) | Binding design: entering and checking Plaid keys, Sandbox to real banks, error wording |
| [hosted-link.md](hosted-link.md) | Binding design: linking from a phone or behind a pop-up blocker, and never losing a connection |
| [acceptance.md](acceptance.md) | Definition of done, security invariants, hand test scripts, final sign-off |
| [REVIEW.md](REVIEW.md) | How the architect reviews a pull request, the tools used, and how to pick the review up again in a new session |

## Who does what

| Role | Who | Responsible for |
| --- | --- | --- |
| Architect and owner | Claude | The breakdown below; the three binding designs; reviewing every pull request against them; the final acceptance verdict |
| Executor | Gemini Neon | Writing the code, tests and guides for each work order |
| Maintainer | @danielaicc | Approving and merging every pull request (`.github/CODEOWNERS`); the actions marked M-1 to M-4; holding the Plaid keys used for live checks |

Ground rules for the executor:

1. Take work orders in the order below. One work order, one branch, one
   pull request. Suggested branch names: `issue-6/pr-06-plaid-setup-api`.
2. Where a work order's gate is **Architect**, the linked spec decides the
   design. If the spec is wrong, unclear or impossible, stop and say so in
   the pull request (or on the issue) before building something different.
   Where the gate is **Standard**, the details are yours.
3. Never put a real key, password, bank file or account detail in code,
   tests, screenshots, logs, issues or pull requests. Live checks that need
   Plaid keys are run by the maintainer.
4. Follow `CONTRIBUTING.md`: plain JavaScript, no build step, ask before
   adding a dependency, made-up test data, new numbered migrations.
5. Leave what is out of scope alone, and write down what you noticed.
6. Keep the live demo building. It runs the real `src/app.js` in a
   browser, so new server-only code must stay out of its reach
   ([architecture.md, D12](architecture.md#d12-the-live-demo-keeps-working)).

## The pull requests

P0 is what the issue calls P0: the front door, the starters, the Plaid
wizard and Hosted Link. P1 follows.

| # | Pull request | Gate | Size | Needs | Priority |
| --- | --- | --- | --- | --- | --- |
| PR-00 | Never lose a bank connection after Plaid creates it | Architect | S | | P0 |
| Before PR-01 | Install with nothing but Node | Standard | S | | P0 |
| PR-01 | README: three plain choices and a download without Git | Standard | M | Before PR-01 | P0 |
| PR-02 | One launcher that finishes the job, and the macOS starter | Standard | L | Before PR-01 | P0 |
| PR-03 | Windows starter, stop, and start-at-login | Standard | M | 02 | P0 |
| PR-04 | Settings file, one resolver, and request hardening | Architect | M | | P0 |
| PR-05 | Apply settings without a restart | Architect | L | 04 | P0 |
| Before PR-06 | The canary also checks answers that succeed | Architect | S | 04 | P0 |
| PR-06 | Plaid setup on the server | Architect | L | 05, Before PR-06 | P0 |
| PR-07 | Plaid setup wizard on screen, and the Plaid guide | Architect | L | 06 | P0 |
| PR-08 | Link sessions and Hosted Link on the server | Architect | L | 00, 06 | P0 |
| PR-09 | Choosing how Plaid opens, and falling back | Architect | M | 07, 08 | P0 |
| PR-10 | A password you set and change in the app | Architect | M | 05, 07 | P1 |
| PR-11 | Diagnostics page and a safe support bundle | Architect (redaction) | M | 05 | P1 |
| PR-12 | Download a backup, restore without losing banks | Architect | L | 07, 08 | P1 |
| PR-13 | First-run welcome, sample data, bank-file help | Standard | L | 07, 10 | P1 |
| PR-14 | Cloud hosts: password at deploy, checks after | Standard | M | 09, 11, 13 | P1 |
| PR-15 | Pictures: first run on Windows and macOS, short tour | Standard | M | 03, 07 | P1 |
| PR-16 | Phone access guided in the app (Tailscale) | Architect (review) | M | 05, 09, 10 | P1 |
| PR-17 | Restart, stop and update from inside the app | Architect (review) | L | 02, 12 | P1 |
| PR-18 | Guided recovery | Standard | S | 02, 09, 10, 11 | P1 |

Plus three written spikes (SP-1 installer, SP-2 system keychain, SP-3
home-server packaging) and four maintainer actions (M-1 to M-4), all in
[work-orders.md](work-orders.md).

### Order of work

Three lanes can run side by side. Within a lane, top to bottom; a pull
request can start once everything in its "Needs" column is merged.

| Lane | In order |
| --- | --- |
| A. Front door | "Before PR-01", then PR-01, PR-02, PR-03, then PR-15 once PR-07 is in |
| B. Plaid (the critical path) | PR-00, PR-04, then PR-05 with "Before PR-06" beside it, PR-06, then PR-07 and PR-08 side by side, then PR-09 |
| C. Upkeep (P1) | PR-11 (from PR-05 on), then after PR-07: PR-10, PR-12, PR-13, PR-14, then PR-16, PR-17, PR-18 |

Start with PR-00, "Before PR-01" and PR-04: none depends on anything.
PR-01 and PR-02 need only "Before PR-01", which is small. PR-07
(screens) and PR-08 (link sessions) can run side by side once PR-06 is
merged. PR-09 is the only pull request that rewrites existing tests: it
moves the page to link sessions and removes the three old link routes.

Five questions about Plaid's behaviour (V1 to V5 in
[acceptance.md](acceptance.md)) were open when this plan was written. All
five were answered with real Sandbox keys on 2026-12-04, and the Hosted
Link spec was updated to match.

### Releases

The release workflow publishes whenever `version` in `package.json` rises.
Suggested points, for the maintainer to decide (M-4):

| After | Users get |
| --- | --- |
| PR-00 to PR-03 | Download, double-click, dashboard |
| PR-07 | Plaid set up entirely in the app |
| PR-09 | Linking from a phone and behind pop-up blockers (no release between PR-08 and PR-09) |
| PR-14 | Password, backups, diagnostics, welcome, cloud checklist |

## Where the plan departs from the issue's wording

Each is a deliberate design decision. The issue's goals and acceptance
criteria are all still met.

| The issue says | The plan does | Why |
| --- | --- | --- |
| "Test Sandbox automatically after key entry", with the implication that the app then runs in Sandbox | An automatic self-test that stores nothing. The dashboard stays on the user's real data; practice mode is an explicit, optional step. | Today, adding Sandbox keys switches the app to a separate empty database. A user who imported bank files first would see their data vanish. |
| Preflight checks for Node and Docker, as equals | Starters use Node. Docker stays as the developer path, with its own checks in `setup.sh`. | Installing Node is a few clicks. Docker Desktop is the hardest prerequisite in the project for this persona. |
| "Make setup … create settings and password" | The launcher needs no settings at all. A password is created in the app at the moment remote access is first wanted. | On this computer only, no password is needed (as today). Fewer things to save and lose on day one. |
| "Derive `PLAID_REDIRECT_URI` from the configured public URL" | Hosted Link removes the need for a redirect address in every default path. Derivation and the exact value to register are offered under "Advanced". | The best redirect setup is none. |
| "Set `PLAID_ENV=sandbox` explicitly in the blueprint" | Done as written, and the blueprint also stops asking for Plaid keys. | With keys managed in the app, the environment value is only used by people who set keys in the host's settings. |
| "poll `/link/token/get`" (from the page, by implication) | The **server** polls and completes the link; the page only asks the server for status. | If the tab closes after the bank login, Plaid has already used a lifetime connection. Only the server can be relied on to save it. |
| "Move normal password creation/change into the app where the hosting model allows it" | In the app for local installs. On Docker and cloud hosts the password stays in the host's settings, and the app says where. | A remote first visitor must never be able to claim a fresh install. |
| "Evaluate OS credential storage or encrypted backups" | Encrypted downloaded backups are built (PR-12). The system keychain is a written evaluation (SP-2). | The backup is what leaves the machine. |
| The per-connection warning (implied to be a notice on screen) | The server refuses to start a real-bank link without the user's agreement, and counts every link in progress toward the limit. For up to about half an hour after agreeing, switching to practice mode, restoring a backup or changing to another Plaid account is refused with the time it frees up. | Plaid may count the connection the moment the user finishes at their bank. Closing the database under a link in progress would lose it for good. |
| A warning before **every** connection that uses a lifetime slot | One case gets no fresh warning: a Plaid address stays usable for 30 minutes after a bank is linked through it (seen in Sandbox). If the user goes back to that Plaid page and links another bank, the app saves it and counts it, without asking again. | The bank exists at Plaid before the app can know. The only choices are to save it or to lose the slot. The app takes the browser away from Plaid's page when a link ends, and says to use **Add account** for the next bank. |

Also found while reading the code, and fixed first because it costs real
users a lifetime Plaid connection today: PR-00.

## Where every checkbox of the issue went

### Workstream 1: GitHub landing and README

| Checkbox | Where |
| --- | --- |
| Set the repository homepage to the live demo | M-1 (done 2026-12-04) |
| Reorder the README around three plain-language choices | PR-01 |
| No-Git download path | PR-01 |
| Separate Windows and macOS first-run instructions with screenshots | PR-02 and PR-03 (the steps in words), PR-15 (pictures) |
| Short setup video or animated walkthrough | PR-15 |
| Define unavoidable terms on first use | PR-01 |
| State that no GitHub account is needed | PR-01 |
| CSV-first as the default recommendation | PR-01, PR-13 |

### Workstream 2: Local starters and installer

| Checkbox | Where |
| --- | --- |
| `setup.ps1` and a double-click Windows starter | PR-03 |
| macOS double-click starter | PR-02 |
| Preflight checks: Node version, Docker, port, write access | PR-02 |
| Setup finishes the job: start, health check, open browser, next action in the app | PR-02 (next action: PR-13) |
| Defer Plaid key entry until the app is running | PR-02 (launcher never asks), PR-07 (`setup.sh` stops asking) |
| Start and stop shortcuts, optional autostart | PR-03 |
| Local password save and reset without `.env` | PR-10 |
| Plain-language failures with a recovery action | PR-02, PR-18 |
| Evaluate a signed desktop installer | SP-1 |

### Workstream 3: First-run in-app onboarding

| Checkbox | Where |
| --- | --- |
| First-run wizard with three choices | PR-13 |
| Password creation and change in the app | PR-10 |
| Prompt for a backup before real-bank linking | PR-06 (backup action), PR-07 (prompt) |
| Guided bank-file download help by bank (screenshots where practical) | PR-13 |
| Redacted diagnostics page | PR-11 |

### Workstream 4: In-app Plaid setup wizard

| Checkbox | Where |
| --- | --- |
| Wizard with deep links to Plaid | PR-07 |
| Validate keys on the server before saving | PR-06 |
| Detect and explain Sandbox against Production mismatches | PR-06, PR-07 |
| Write-only masked field; reload without a restart | PR-04, PR-05, PR-06, PR-07 |
| Test Sandbox automatically after key entry | PR-06 |
| Guided switch to real banks | PR-06, PR-07 |
| Document and implement the exact Trial path | PR-07 |
| Document the paid Production path separately | PR-07 |
| Preflight Transactions and Liabilities | PR-06 |
| Show connection usage and remaining Trial slots | PR-06, PR-07 |
| Translate Plaid errors into next actions | PR-06 (table), PR-07 and PR-09 (where shown) |
| Never return, log or display a saved secret | PR-04, proven in every later pull request |

### Workstream 5: OAuth, Hosted Link and phone access

| Checkbox | Where |
| --- | --- |
| Hosted Link as a fallback | PR-08, PR-09 |
| Hosted address made on the server, new tab, poll, exchange, sync | PR-08, PR-09 |
| Keep the embedded SDK for HTTPS deployments | PR-09 |
| Derive the redirect address and show the exact value to register | PR-06 (saving it), PR-09 (the "Advanced" screen), PR-14 (the address on cloud hosts) |
| Phone-access wizard (Tailscale) | PR-16 |
| Verify OAuth update and reconnect flows | PR-08 tests, "Link from anywhere" hand script |

### Workstream 6: Render and cloud onboarding

| Checkbox | Where |
| --- | --- |
| Choose `APP_PASSWORD` during Render deployment | PR-14 |
| `PLAID_ENV=sandbox` explicit in the blueprint | PR-14 |
| Derive public URL, allowed host and redirect address from the host | PR-14 (address and allowed host), PR-09 (the redirect value shown from it) |
| Post-deploy in-app checklist (sign in, save password, import or Plaid, backups, updates) | PR-14 (on PR-13's checklist) |
| Make the update path obvious | PR-14 |
| Keep the data-location trade prominent | PR-01, PR-14 |

### Workstream 7: Maintenance and support

| Checkbox | Where |
| --- | --- |
| In-app update with backup and rollback | PR-17 |
| In-app backup download and restore | PR-12 |
| Password change and reset without `.env` | PR-10 |
| Start, stop and restart controls for local installs | PR-03 (shortcuts), PR-17 (in the app) |
| Support bundle redacted by design | PR-11 |
| Guided recovery | PR-18 |

### Security constraints and verification plan

Both map to [acceptance.md](acceptance.md): the constraints to invariants
I1 to I15, the verification plan to the hand scripts and the final table.

### Suggested sequencing in the issue (P1 items not listed above)

| Item | Where |
| --- | --- |
| Signed desktop installer and auto-update | SP-1, then its own issue if the answer is yes |
| Home-server app-store packaging | SP-3 |
