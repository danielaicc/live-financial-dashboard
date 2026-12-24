# Issue #6 acceptance

How each pull request is checked, and how the whole issue is signed off.
The architect owns this file and the final verdict; the maintainer is the
only one who approves and merges.

## Definition of done for every pull request

1. It does what its work order says and nothing outside it. Anything else
   noticed along the way is written in the pull request, not fixed in it.
2. `npm test` passes on Node 22 and 24. New behaviour has a test. Existing
   tests are not edited to make them pass unless the work order says the
   behaviour changes (PR-09 does, for the link routes); never skipped or
   deleted.
3. Tests run offline with the fake Plaid. No test needs keys or a network.
4. The live demo still builds and behaves as before: `npm run demo:build`
   succeeds and `test/demo.test.js` passes (architecture D12).
5. Plain JavaScript, no build step, no new dependency without asking the
   maintainer first (`CONTRIBUTING.md`).
6. Database changes are a new numbered migration; released migrations are
   never edited.
7. Everything a user reads is plain language: no token names, no `.env`
   for ordinary tasks, one problem and one action per error.
8. Only made-up data in tests, screenshots, examples and the pull request.
9. Guides are updated when a user would notice the change.
10. The pull request uses the repository's template, names its work order
    ("Issue #6, PR-06"), and says `Refs #6`. Only the last one says
    `Closes #6`.
11. The security invariants below still hold. For Architect-gated pull
    requests, the description lists each spec decision touched and where it
    is implemented and tested.
12. A test can fail. Removing the behaviour it names turns it red, every
    time and not one run in two; and a test that fails still closes what it
    opened (servers, databases, a browser), so the run ends instead of
    hanging. In practice (PR-06 review, round 2):
    - A test of two requests at once makes them overlap: the first is held
      inside the server until the second has arrived there. Sending both
      and releasing the first in the same step tests nothing, because the
      second arrives after the first has finished.
    - A test runs the real thing it names. Handing in its own stand-in for
      the function under test proves only the stand-in.
    - Clean-up is registered with `t.after(...)`, not left in a `finally`
      behind an `await`. A test that waits for something that never
      answers runs out of time; only `t.after` still runs then.
    - A rule that covers several groups of paths, or several kinds of
      answer, is asked on each of them, not on one.
13. Browser tests use the shared helper (`test/cdp-helper.js`), never skip
    in CI, wait for something the screen has drawn rather than for an
    element that is in the page from the start, and reach controls the way
    a person does (real key presses, focus before Enter).

## Security invariants

These hold from the pull request that introduces them until the issue is
closed. Each has an automated proof; a pull request that breaks one is not
accepted.

| # | Invariant | Introduced | Proof |
| --- | --- | --- | --- |
| I1 | A saved Plaid secret or password is never in any response, log line, diagnostics page or support bundle | PR-04 | Canary test, extended by every later pull request that adds a route |
| I2 | Access tokens and public tokens are never logged or returned. Link tokens and hosted Link addresses are never logged, and are returned only by the one route that hands a session to the page. | Today, PR-08; complete at PR-09, when the old link routes go | Canary test with planted tokens; "access tokens never leave the server" test |
| I3 | Only the runtime, the `loadConfig` wrapper in `src/config.js`, and `src/settings/` can read the settings file | PR-04 | Import-boundary test |
| I4 | A setting managed by the environment cannot be changed from the app | PR-04 | Precedence tests; write routes refuse |
| I5 | Every change needs a same-origin JSON request to an expected host | Today, PR-04 | Tests for `415`, `403` on host, `403` on cross-origin |
| I6 | From another device, nothing is readable or changeable without signing in; a password cannot be created remotely; changing the password ends every older session and every AI-app approval made through sign-in; a sign-out is never undone by a mode switch or a restore | Today, PR-05, PR-10, PR-12 | Existing sign-in tests; create-refused-remotely test; older-session and older-token tests in both database files, with an older database file put in place (PR-10) and through a restore (PR-12) |
| I7 | Changing the password, replacing or removing keys, and backup download or restore from another device need a sign-in within 15 minutes | Rule in PR-04; applied by PR-06, PR-10 and PR-12 as each action arrives | `403 REAUTH_REQUIRED` tests, one per action |
| I8 | A bank connection Plaid has created is stored before any other step can fail; a public token is exchanged exactly once; a link the user finished is still saved if Plaid was unreachable for a while, the page never came back, or the app was closed and reopened within the time Plaid allows | PR-00, PR-08 | Failing bank-name test; concurrent poller and browser test; retry tests; the startup and mode-entry tests |
| I9 | The Production connection count for a Plaid account never goes down, whatever is restored or deleted | PR-06, PR-12 | High-water tests; restore test |
| I10 | A new Production connection needs an explicit agreement and room under the limit, both enforced by the server, and every link in flight counts toward the limit. One exception, because the bank exists at Plaid before the app can know: a further bank linked by going back to a Plaid address that was already agreed to and used is saved and counted (hosted-link H2) | PR-08; complete at PR-09, when the old link routes go | `SLOT_ACK_REQUIRED`, limit and in-flight tests |
| I11 | Reconnect and "turn on interest rates" never create a connection | Today, PR-08 | No-exchange-in-update-mode test |
| I12 | A failed settings change leaves the app running as it was | PR-05, PR-06 | Failed-reload tests |
| I13 | Backups the app makes never contain the Plaid secret or the password hash; downloaded backups are encrypted unless the user explicitly chose otherwise | PR-12 | Backup-contents test |
| I14 | Without any environment settings the app listens on this computer only | Today | Existing configuration test |
| I15 | While a new real-bank link is in flight, nothing closes or replaces the real-bank database or makes its keys unusable | PR-08, PR-12 | `LINK_IN_PROGRESS` tests for mode, keys and restore |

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
   the maintainer; it is never an approval on GitHub. Since 2026-12-04 the
   maintainer has asked the architect to merge what passes review; how that
   review is run is in [REVIEW.md](REVIEW.md).
5. A disagreement about a spec is settled by changing the spec first, in
   its own commit, so the record stays true.

## Questions settled with real Sandbox keys

Five questions about Plaid's behaviour were open when PR-08 was planned.
All five were answered on 2026-12-04 by driving a browser through Plaid's
Sandbox, in the page and on the hosted address. The full findings are in
[hosted-link.md](hosted-link.md) ("Checked with real Sandbox keys").

| Id | Question | Answer | What it changed |
| --- | --- | --- | --- |
| V1 | Does Plaid accept `http://localhost:3000/link-done.html` as `completion_redirect_uri`? | Yes, and the browser lands there. Plaid adds nothing to the address, and sends the browser there after leaving without linking too. | The completion address is used on localhost as well; the landing page asks the server how the session ended (H8) |
| V2 | What does `/link/token/get` show for a finished update-mode session? | A finished attempt with a result and a public token; exchanging it gives back the same connection | Nothing; completion is judged by the sync, and nothing is exchanged (H6) |
| V3 | Does the in-page SDK accept a link token created with `hosted_link: {}`, and does `/link/token/get` then report that session's result? | Yes to both | Nothing; one session serves both ways, and the poller is a second safety net for in-page links |
| V4 | Is there a rate limit on `/link/token/get` near one call every 5 seconds? | No. 30,000 a minute by default; about 165 calls a few seconds apart were all answered | Nothing |
| V5 | After a hosted session ends in success, can the same address be used to link another bank before it expires? | Yes | A session that has linked is still watched until its address runs out, and any further bank is saved (H2) |

Sandbox is not Production. The hand scripts below repeat the parts that
matter with real banks.

## Hand scripts

Automated headless Chrome tests (`test/screens.test.js` plus per-feature browser tests) now run in CI on Linux, macOS, and Windows covering every menu screen at desktop and phone widths, zero console errors, CSV import/undo, adding accounts by hand, Reports date ranges and CSV export, password sign-in/sign-out, and the built live demo (with screenshots uploaded on each PR). Hand scripts below remain only for what requires a person: clean OS machines, real phones, and real Plaid connections. Each is recorded as pass or fail with the date, the browser and the system.

### Front door (PR-01 to PR-03, PR-15)

1. On a clean Windows machine and a clean Mac, with only a browser: from
   the repository page, download, start, and reach the dashboard following
   only the README. No terminal typed into. The system's own warning about
   downloaded files appears and the README's steps get past it. "Clean"
   means no Python, no Xcode command line tools, no Visual Studio and no
   Git: installing must work with Node alone.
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
8. New-tab path: stop the dashboard while the Plaid tab is open, finish at
   Plaid, start the dashboard again within a few minutes: the bank is
   linked.
9. Reload the dashboard page after the Plaid tab is open: the page picks
   the same link up again and no second one is started.
10. In-page path: cut the network just before finishing at the bank,
    finish, restore the network a minute later: the bank is linked. The
    same with a page reload in between.
11. Build the live demo and open it: **Add account** shows the same
    "turned off in this demo" message as before, and no other screen has
    changed.
12. New-tab path on `http://localhost`: after finishing, the Plaid tab
    lands on the dashboard's "link done" page and it says the bank is
    connected. Do it again and leave Plaid on its first screen: the same
    page says you left before finishing, and the dashboard offers to try
    again.
13. New-tab path: on one of Plaid's last screens, after choosing the
    accounts, close Plaid instead of pressing its final button: the bank
    is linked anyway and the dashboard shows it.
14. After a successful link in a new tab, go back to the Plaid page
    (browser Back, or open the same address again) and link a second test
    bank there: within a minute both banks are in the dashboard, each
    once.

### Real banks on a Trial plan (PR-07, PR-09, PR-12)

Trial Production keys needed (M-2). This uses real lifetime connections, so
it is run once, by the maintainer, on a bank they intend to keep. Steps 1
to 3 can be run as soon as PR-09 is merged; steps 4 to 6 need PR-12.

1. Paste the Production secret: accepted. Turn on real banks: backup
   offered, plan asked, agreement required. Make the backup ("backup A",
   before any bank).
2. Link one real bank: the warning names the count, and nothing opens at
   Plaid until it is agreed to; afterwards the dashboard says 1 of 10 and
   Plaid's homepage agrees.
3. Reconnect that bank through update mode: still 1 of 10 in both places.
4. Download a backup ("backup B", after linking). Restore backup B: the
   bank still syncs; still 1 of 10.
5. Restore backup A, which has no bank in it: the bank is **still there**
   and still syncs; still 1 of 10 in both places.
6. The limit guard, without using a connection: stop the app, put the same
   keys in `.env` with `PLAID_ENV=production` and
   `PLAID_CONNECTION_LIMIT=1`, start it: **Add account** is refused before
   Plaid is contacted. Remove the lines again afterwards.

### Upkeep without a terminal (PR-10 to PR-12, PR-17)

1. Set a password in the app; open the dashboard from a second device; sign
   in. Change it from the second device (needs the old one, and a sign-in
   within the last 15 minutes). A third browser that was signed in is now
   signed out, and a connected AI app has to be approved again. "Forget"
   the password and set a new one at the computer itself.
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
4. The real-bank steps work from the wizard on the cloud address: paste
   a Sandbox secret into the Production step and see the specific
   wrong-environment message; "turn on real banks" stays locked. With
   Trial keys to hand (M-2), paste the Production secret, reach the
   agreement, and stop there without linking.
5. A second deploy with the password left empty: the where-to-set-it page,
   and nothing else, is served.
6. Deploy a newer version from Render: data intact.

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
| **WS4.** Before the first real link: lifetime-slot warning and backup prompt | I10; go-live tests; Trial script 1 and 2 |
| **WS5.** Desktop localhost and phone users complete an OAuth link without a webhook or redirect address | Link script 1 to 3 |
| **WS5.** A blocked pop-up leads to an offer, not silence | Link script 2 |
| **WS5.** Reconnect does not use a new connection | I11; Link script 6; Trial script 3 |
| **WS6.** Fresh Render deploy reaches a signed-in dashboard without hunting for a password | Cloud script 1 |
| **WS6.** Persistent storage is verified before real banks | PR-14 tests; cloud script 2 |
| **WS6.** Sandbox and real-bank setup work from the wizard on a cloud host | Cloud script 3 and 4 |
| **WS7.** Update, backup, restore, password change and diagnostics without Git or a terminal | Upkeep script 1 to 4 |
| **WS7.** A restored backup keeps existing connections without using Trial slots | I9; PR-12 tests; Trial script 4 and 5 |
| **Security constraints** (all six) | I1 to I15 |
| **Verification plan:** clean Windows, clean macOS | Front-door script |
| **Verification plan:** fresh Render | Cloud script 1 to 6 |
| **Verification plan:** Sandbox invalid, mismatched, successful | Plaid script |
| **Verification plan:** OAuth Sandbox: pop-up, blocked, phone, reconnect | Link script |
| **Verification plan:** Trial-limit guard | I10 tests; Trial script 2, 3, 6 |
| **Verification plan:** backup and restore before and after linking | PR-12 tests; Trial script 4 and 5 |
| **Verification plan:** update and rollback | Upkeep script 4 |
| **Verification plan:** usability test with a nontechnical participant | Maintainer action M-3, with time taken and drop-off points recorded on the issue |

### Sign-off

The architect writes the final verdict on Issue #6 only when: every P0 work
order is merged; every invariant's proof is green on `main`; every hand
script has a dated pass; V1 to V5 are answered in the spec; and each P1
item is either merged or moved to its own issue with the maintainer's
agreement.
