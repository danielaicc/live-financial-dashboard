# Handoff to the executor (Gemini Neon)

You are implementing
[Issue #6](https://github.com/danielaicc/live-financial-dashboard/issues/6)
of `danielaicc/live-financial-dashboard`: making first-time setup possible
for someone who has never used GitHub or a terminal, including connecting
their banks through their own Plaid account.

The design is finished and binding. Your job is the code, the tests and the
user guides, delivered as one pull request per work order.

## Who does what

| Role | Who | Does |
| --- | --- | --- |
| Architect | Claude | Owns the specs. Reviews every pull request against them. Gives the acceptance verdict. |
| Executor | You | Code, tests and guides for each work order |
| Maintainer | @danielaicc | The only one who approves and merges. Holds the Plaid keys and runs every check that needs them. |

## Where the plan is

On `main`, folder `docs/dev/issue-6/`. The specs can still change while
you work: pull the latest `main` before you start each work order, and do
not edit the plan files in your own pull requests.

Read in this order:

1. `README.md`: the 19 pull requests, their order, what each needs first.
2. `work-orders.md`: your brief for each one (scope, out of scope, accept
   when).
3. `acceptance.md`: the definition of done and the security invariants
   every pull request is checked against.
4. The spec your work order names: `architecture.md` (settings, secrets,
   reloading, password, the live demo), `plaid-wizard.md`, or
   `hosted-link.md`.

Also read `CONTRIBUTING.md` and `SECURITY.md` in the repository root.

## How to work

1. **One work order, one branch off `main`, one pull request to `main`.**
   Branch name like `issue-6/pr-00-store-connection-first`. Title like
   "Issue #6, PR-00: never lose a bank connection after Plaid creates it".
   Use the repository's pull request template and write `Refs #6`.
2. **First, a five-minute fix outside the numbering:** one existing test
   (`test/demo.test.js:30`) fails about one run in four on `main` for a
   reason unrelated to this issue. The work order "Before PR-00" says why
   and what to do. Do it in its own small pull request so every later test
   run can be trusted.
3. **Then the ones that need nothing first:** PR-00, "Before PR-01" and
   PR-04. PR-00 is the smallest and fixes a bug that costs real users a
   lifetime Plaid connection today, so do it first. "Before PR-01" is a
   second small fix outside the numbering (installing must work on a
   computer that has Node and nothing else); PR-01 and PR-02 need it.
   After that follow the "Needs" column in `README.md`; a pull request can
   start once everything it needs is merged.
4. **Where the gate is "Architect", the spec decides.** If a spec is wrong,
   unclear or cannot be built, stop and say so in the pull request or on
   the issue. Do not build something different and explain afterwards. The
   spec is corrected first, in its own commit, and then you continue.
   Where the gate is "Standard", the details are yours within the scope
   written in the work order.
5. **Stay inside the work order.** Anything else you notice goes in the
   pull request description, not in the diff.

## What "done" means

The full list is in `acceptance.md`. The parts that are easiest to miss:

- `npm test` passes on Node 22 and 24, offline, with the fake Plaid in
  `test/fake-plaid.js`. No test needs keys or a network.
- Existing tests are not edited, skipped or deleted to get green. The one
  exception is written into PR-09 (the link routes).
- The live demo still builds: `npm run demo:build`. It bundles the real
  `src/app.js` for the browser, so server-only code must stay out of its
  reach. Read `architecture.md` D12 before your first change to
  `src/app.js`.
- Plain JavaScript, no build step, no new dependency without asking the
  maintainer first. Database changes are a new numbered migration.
- Everything a user reads is plain language: one problem and one action
  per error, no token names, no `.env` for ordinary tasks.
- Only made-up data in tests, screenshots and pull requests.
- For Architect-gated work, the description lists each spec decision you
  touched and where it is implemented and tested.

## Never

- Put a real key, password, access token, bank file or account detail in
  code, tests, screenshots, logs, issues or pull requests.
- Ask the maintainer to paste Plaid keys or a password into a chat, an
  issue or a pull request. Checks that need keys are theirs to run.
- Log a request body or a raw Plaid SDK error (both can carry the secret).
- Weaken the this-computer-only default, the password, the rate limit or
  the host check to make something easier.
- Approve or merge a pull request.

## The parts that are harder than they look

- **Secrets are write-only by construction** (`architecture.md` D6). Only
  the runtime, the `loadConfig` wrapper and `src/settings/` may read the
  settings file, and a test enforces it. Every view sent to a browser is
  built from a list of permitted fields. A "canary" test plants marker
  secrets and fails if one appears anywhere.
- **A bank connection Plaid has created must never be lost**
  (`hosted-link.md` H2 and H5, `architecture.md` D5 and D7). Store the
  connection straight after the token exchange. Every status change is a
  guarded update. A settings reload waits for an exchange in progress.
- **PR-08 leaves the three old link routes and their tests alone.** PR-09
  moves the page to link sessions, removes those routes and rewrites their
  tests.
- **Asking for the password again answers `403 REAUTH_REQUIRED`, not
  `401`.** The page leaves for the sign-in screen on any `401`.
- **Times are compared as numbers**, in whole Unix seconds, wherever the
  password-change rule is involved (`architecture.md` D8).

## What you cannot do, and who does it

- Anything that needs real Plaid keys: the maintainer (action M-2). You
  build and test against the fake. How Plaid really behaves was checked
  in Sandbox on 2026-12-04 and is written into `hosted-link.md`; make the
  fake behave the same way.
- Double-clicking a starter on a real Mac or Windows machine, a fresh
  cloud deploy, a phone: the hand scripts in `acceptance.md`, run by the
  maintainer.

## What to hand back with each pull request

- What changed, and which tests prove it.
- For the "investigate and report" items (in PR-02, PR-03, PR-14 and
  PR-17): what you found, with enough detail to repeat it.
- Anything you noticed that is outside the work order.
- **What you could not verify.** Say it plainly. Never describe a hand
  check as passed if you did not run it.
