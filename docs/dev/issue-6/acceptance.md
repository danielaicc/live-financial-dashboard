# Issue #6 acceptance

How each pull request is checked, and how the whole issue is signed off.
The architect owns this file and the final verdict; the maintainer is the
only one who approves and merges.

## Definition of done for every pull request

1. It does what its work order says and nothing outside it. Anything else
   noticed along the way is written in the pull request, not fixed in it.
2. `npm test` passes on Node 22 and 24. New behaviour has a test. Existing
   tests are not edited to make them pass unless the work order says the
   behaviour changes; never skipped or deleted.
3. Tests run offline with the fake Plaid. No test needs keys or a network.
4. Plain JavaScript, no build step, no new dependency without asking the
   maintainer first (`CONTRIBUTING.md`).
5. Database changes are a new numbered migration; released migrations are
   never edited.
6. Everything a user reads is plain language: no token names, no `.env`
   for ordinary tasks, one problem and one action per error.
7. Only made-up data in tests, screenshots, examples and the pull request.
8. Guides are updated when a user would notice the change.
9. The pull request uses the repository's template, names its work order
   ("Issue #6, PR-06"), and says `Refs #6`. Only the last one says
   `Closes #6`.
10. The security invariants below still hold. For Architect-gated pull
    requests, the description lists each spec decision touched and where it
    is implemented and tested.

## Security invariants

These hold from the pull request that introduces them until the issue is
closed. Each has an automated proof; a pull request that breaks one is not
accepted.

| # | Invariant | Introduced | Proof |
| --- | --- | --- | --- |
| I1 | A saved Plaid secret or password is never in any response, log line, diagnostics page or support bundle | PR-04 | Canary test, extended by every later pull request that adds a route |
| I2 | Access tokens and public tokens are never logged or returned. Link tokens and hosted Link addresses are never logged, and are returned only by the one route that hands a session to the page. | Today, PR-08 | Canary test with planted tokens; existing "access tokens never leave the server" test |
| I3 | Only the runtime and `src/settings/` can read the settings file | PR-04 | Import-boundary test |
| I4 | A setting managed by the environment cannot be changed from the app | PR-04 | Precedence tests; write routes refuse |
| I5 | Every change needs a same-site JSON request to an expected host | Today, PR-04 | Tests for `415`, `403` on host, `403` on cross-site |
| I6 | From another device, nothing is readable or changeable without signing in; a password cannot be created remotely | Today, PR-10 | Existing sign-in tests; create-refused-remotely test |
| I7 | Changing the password, replacing or removing keys, and backup download or restore from another device need a sign-in within 15 minutes | PR-10 | `REAUTH_REQUIRED` tests |
| I8 | A bank connection Plaid has created is stored before any other step can fail, and a public token is exchanged exactly once | PR-00, PR-08 | Failing bank-name test; concurrent poller and browser test |
| I9 | The Production connection count never goes down, whatever is restored or deleted | PR-06, PR-12 | High-water tests; restore test |
| I10 | A new Production connection needs an explicit acknowledgement and room under the limit, enforced by the server. At most one new connection is in progress at a time. | PR-06, PR-08 | `SLOT_ACK_REQUIRED`, limit and one-pending-session tests |
| I11 | Reconnect and "turn on interest rates" never create a connection | Today, PR-08 | No-exchange-in-update-mode test |
| I12 | A failed settings change leaves the app running as it was | PR-05, PR-06 | Failed-reload tests |
| I13 | Backups never contain the Plaid secret or the password hash; downloaded backups are encrypted unless the user explicitly chose otherwise | PR-12 | Backup-contents test |
| I14 | Without any environment settings the app listens on this computer only | Today | Existing configuration test |

## Review protocol

1. The executor opens the pull request and marks it ready when the
   definition of done is met.
2. **Architect-gated:** the architect reviews it against the spec and the
   invariants and writes one of: *Accept*; *Accept with follow-ups* (listed,
   each assigned to a later work order); *Changes needed* (each tied to a
   spec section or an invariant). The architect also runs the test suite on
   the branch.
3. **Standard:** the architect checks scope and invariants only.
4. The maintainer approves and merges. The architect's verdict is advice to
   the maintainer; it is never an approval on GitHub.
5. A disagreement about a spec is settled by changing the spec first, in
   its own commit, so the record stays true.

## Unknowns to settle with real Sandbox keys

Needed before or during PR-08. Run by whoever holds Sandbox keys (maintainer
action M-2), results written into [hosted-link.md](hosted-link.md).

| Id | Question | If yes | If no |
| --- | --- | --- | --- |
| V1 | Does Plaid accept `http://localhost:3000/link-done.html` as `completion_redirect_uri`? | Use it on localhost too | Leave it out on localhost (the default) |
| V2 | What does `/link/token/get` show for a finished update-mode hosted session? | Record it | Nothing changes; completion is judged by the sync |
| V3 | Does the in-page SDK accept a link token created with `hosted_link: {}` (documented), and does `/link/token/get` then report that session's result? | One session serves both ways (the design); the poller is a second safety net for in-page links | If the SDK rejects it: use the fallback written in the Hosted Link spec. If only the reporting is missing: nothing changes. |
| V4 | Is there a rate limit on `/link/token/get` near one call every 5 seconds? | Slow the poller | Nothing changes |

## Hand scripts

The project has no browser test runner, so screen behaviour is checked by
hand with these. Each is recorded as pass or fail with the date, the
browser and the system.

### Front door (PR-01 to PR-03, PR-15)

1. On a clean Windows machine and a clean Mac, with only a browser: from
   the repository page, download, start, and reach the dashboard following
   only the README. No terminal typed into.
2. Import a made-up CSV file.
3. Restart the computer; reach the dashboard again without a command.
4. Break each prerequisite in turn (no Node, old Node, port taken, read-only
   folder): one problem and one action each time.

### Plaid without `.env` (PR-06, PR-07)

Sandbox keys needed (M-2).

1. Start with no keys anywhere. Paste a client_id and a made-up secret:
   "not recognised", nothing saved.
2. Paste the real Sandbox pair: the checklist passes; the page shows the
   last four characters of the client_id and no secret; the imported data
   from the front-door script is still on screen.
3. Reload the page and restart the app: still saved, still not shown.
4. In the Production step paste the Sandbox secret: the specific
   wrong-environment message.
5. Open practice mode, link a pretend bank with `user_good` and
   `pass_good`, see accounts, go back to real data: real data intact.
6. Search the app's log output and the diagnostics bundle for the secret:
   not found.

### Link from anywhere (PR-08, PR-09)

Sandbox keys needed. Use Platypus OAuth Bank (`ins_127287`) for the OAuth
cases.

1. Desktop, pop-ups allowed, `http://localhost`: link an ordinary bank and
   the OAuth bank in the page.
2. Desktop, pop-ups blocked: the OAuth bank fails in the page; the app
   offers "open Plaid in a new tab"; that path succeeds.
3. Phone on the dashboard's https address, and the dashboard pinned to the
   home screen: the new-tab path is chosen by itself and succeeds for the
   OAuth bank, with no redirect address registered at Plaid.
4. New-tab path, close the dashboard tab before finishing at Plaid: reopen
   the dashboard; the bank is linked.
5. New-tab path, press Cancel, then finish at Plaid anyway: the bank is
   linked and the app says so.
6. Force a bank into "needs login" (Plaid's Sandbox reset): **Reconnect**
   in the page and in a new tab; the connection count is unchanged.
7. "Turn on interest rates" on a bank linked without it: no new connection.

### Real banks on a Trial plan (PR-07, PR-09)

Trial Production keys needed (M-2). This uses real lifetime connections, so
it is run once, by the maintainer, on a bank they intend to keep.

1. Paste the Production secret: accepted. Turn on real banks: backup
   offered, plan asked, acknowledgement required.
2. Link one real bank: the warning names the count before continuing;
   afterwards the dashboard says 1 of 10 and Plaid's homepage agrees.
3. Reconnect that bank through update mode: still 1 of 10 in both places.
4. Take a backup, link nothing further, restore the backup: the bank still
   syncs; still 1 of 10.
5. With the limit set to the number used (edit the plan for the test): the
   app refuses a new link before contacting Plaid.

### Upkeep without a terminal (PR-10 to PR-12, PR-17)

1. Set a password in the app; open the dashboard from a second device; sign
   in. Change it from the second device (needs the old one). "Forget" it
   and set a new one at the computer itself.
2. Copy the diagnostics text into a document: nothing private in it.
3. Download a backup, change some data, restore: the change is gone and the
   banks still sync.
4. Update, and a deliberately broken update: both end with a working
   dashboard.

### Cloud (PR-14)

1. Fresh Render deploy: the password typed during deploy signs in.
2. The checklist appears; storage shows as saved; a file imports.
3. Plaid Sandbox and the new-tab link path work on the `onrender.com`
   address.
4. Deploy a newer version from Render: data intact.

## Final acceptance against Issue #6

The issue is done when every line is *met* with the evidence named, or
*deferred* with the maintainer's agreement and a follow-up issue.

| Issue #6 criterion | Evidence |
| --- | --- |
| **WS1.** A first-time visitor can choose an install path without knowing Git, Docker or Node | README review; front-door script step 1 |
| **WS1.** The Windows path does not begin with WSL or Git Bash | README review |
| **WS1.** Every path states data location, cost, computer-on, phone access | README review |
| **WS2.** Clean Windows or macOS: double-click through to the dashboard and import a CSV, no terminal | Front-door script 1 and 2 on both systems |
| **WS2.** Setup succeeds or stops with one problem and one action | Front-door script 4; launcher tests |
| **WS2.** Restart after reboot without a command | Front-door script 3 |
| **WS3.** Normal local setup needs no `.env` editing | Front-door and Plaid scripts done with no `.env` file |
| **WS3.** A new user reaches a CSV import or Plaid Sandbox from the welcome | PR-13 tests; hand check |
| **WS3.** Diagnostics can be shared safely | I1, I2; upkeep script 2 |
| **WS4.** Keys entered once in the app, Sandbox succeeds, switch to real banks, link, with no `.env` and no restart | Plaid script 1 to 5; Trial script 1 and 2 |
| **WS4.** Invalid or mismatched keys give a specific recovery step | Key-check table tests; Plaid script 1 and 4 |
| **WS4.** Before the first real link: lifetime-slot warning and backup prompt | I10; go-live tests; Trial script 1 |
| **WS5.** Desktop localhost and phone users complete an OAuth link without a webhook or redirect address | Link script 1 to 3 |
| **WS5.** A blocked pop-up leads to an offer, not silence | Link script 2 |
| **WS5.** Reconnect does not use a new connection | I11; Link script 6; Trial script 3 |
| **WS6.** Fresh Render deploy reaches a signed-in dashboard without hunting for a password | Cloud script 1 |
| **WS6.** Persistent storage is verified before real banks | PR-14 tests; cloud script 2 |
| **WS6.** Sandbox and real-bank setup work from the wizard on a cloud host | Cloud script 3 |
| **WS7.** Update, backup, restore, password change and diagnostics without Git or a terminal | Upkeep script 1 to 4 |
| **WS7.** A restored backup keeps existing connections without using Trial slots | I9; PR-12 tests; Trial script 4 |
| **Security constraints** (all six) | I1 to I14 |
| **Verification plan:** clean Windows, clean macOS | Front-door script |
| **Verification plan:** fresh Render | Cloud script |
| **Verification plan:** Sandbox invalid, mismatched, successful | Plaid script |
| **Verification plan:** OAuth Sandbox: pop-up, blocked, phone, reconnect | Link script |
| **Verification plan:** Trial-limit guard | I10 tests; Trial script 2, 3, 5 |
| **Verification plan:** backup and restore before and after linking | PR-12 tests; Trial script 4 |
| **Verification plan:** update and rollback | Upkeep script 4 |
| **Verification plan:** usability test with a nontechnical participant | Maintainer action M-3, with time taken and drop-off points recorded on the issue |

### Sign-off

The architect writes the final verdict on Issue #6 only when: every P0 work
order is merged; every invariant's proof is green on `main`; every hand
script has a dated pass; V1 to V4 are answered in the spec; and each P1
item is either merged or moved to its own issue with the maintainer's
agreement.
