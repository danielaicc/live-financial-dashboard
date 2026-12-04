# Plaid setup wizard: specification

Covers PR-06 (server) and PR-07 (screens and docs). Builds on
[architecture.md](architecture.md). Owner: the architect; any change to the
behaviour here is agreed first.

## The promise to the user

They copy two things from Plaid's website, a client_id and a secret, paste
them into the dashboard once each, and the app does everything else. They
never see the words link token, public token or access token, never open
`.env`, and never restart anything.

## Plaid facts this design relies on

Checked against Plaid's documentation on 2026-12-04. Re-check the ones
marked with a star when implementing; Plaid changes its plans.

| Fact | Source |
| --- | --- |
| Free Trial plans exist for new Plaid teams (US and Canada) created on or after 2026-04-15. Start one by creating a Dashboard account, verifying the email address, and filling in the form at `dashboard.plaid.com/trial-plan`. ★ | plaid.com/docs/account/billing (Trial plans) |
| A Trial plan allows 10 Production Items. Removing an Item with `/item/remove` does not give the slot back. Every access token created in Production counts. | same |
| Trial plans include Transactions and Liabilities. | same |
| On a Trial plan the OAuth registration requirements (application profile, company profile, MSA, security questionnaire) are not needed until upgrading to a paid plan. | plaid.com/docs/link/oauth (Prerequisites) |
| After a Trial plan or full Production is approved, some institutions can take 1 to 2 days to become available (`INSTITUTION_REGISTRATION_REQUIRED`). | plaid.com/docs/errors/institution |
| When the Trial limit is reached Plaid answers `TRIAL_CONNECTION_LIMIT` (HTTP 429, type `RATE_LIMIT_EXCEEDED`). | plaid.com/docs/errors/rate-limit-exceeded |
| On upgrading to a paid plan, Production access is kept only for products named in the Production request form, and subscription fees start for Transactions and Liabilities Items. Fidelity may need its own request. | plaid.com/docs/account/billing |
| "Limited Production" is no longer offered to teams created on or after 2026-04-15. | plaid.com/docs/quickstart/glossary |
| `INVALID_API_KEYS` (HTTP 400) is what Plaid returns when keys do not match the environment being called. | plaid.com/docs/errors/invalid-input |
| `UNAUTHORIZED_ENVIRONMENT`: the client_id has no access to that environment. | same |
| `INVALID_PRODUCT`: message `client is not authorized to access the following products: ["…"]`. | same |
| Sandbox test bank for automated tests: First Platypus Bank, `ins_109508`. OAuth test bank: Platypus OAuth Bank, `ins_127287`. Test login `user_good` / `pass_good`. | plaid.com/docs/sandbox/institutions |

Not stated in the documentation, so do not promise it to users: how long
Plaid takes to approve a Trial application.

Deep links the wizard uses (keep them in one place in the code so they are
easy to fix when Plaid moves a page):

| Purpose | Address |
| --- | --- |
| Create a Plaid account | `https://dashboard.plaid.com/signup` |
| Keys | `https://dashboard.plaid.com/developers/keys` |
| Trial plan application | `https://dashboard.plaid.com/trial-plan` |
| How many Production connections Plaid has counted | `https://dashboard.plaid.com/overview` |
| Bank (OAuth) access status | `https://dashboard.plaid.com/activity/status/oauth-institutions` |
| Paid plan: company and application profile | `https://dashboard.plaid.com/settings/company/compliance?tab=companyProfile` |
| Allowed redirect addresses (advanced only) | `https://dashboard.plaid.com/developers/api` |

## The steps the user sees

On **Banks & sync**, replacing today's "put keys in `.env`" note
(`public/index.html:415`). Each step shows done, current or locked, driven
only by `GET /api/setup/plaid`, so reloading the page or coming back next
week resumes at the right place.

1. **What this is.** Automatic syncing is optional and uses Plaid with your
   own free account. Takes about ten minutes. Real banks: Plaid's free Trial
   plan allows 10 bank logins for life.
2. **Create your Plaid account.** Link to sign-up. "Verify your email, then
   come back."
3. **Paste your keys.** Link to the keys page. Two fields: client_id, and
   Sandbox secret (hidden as typed). One button, **Check and save**. The
   result is a short checklist (see "Self-test"). On success the secret
   field empties and the step shows "Saved" with the last four characters of
   the client_id.
4. **Optional: try a pretend bank.** Switches to Sandbox mode behind a
   clear banner ("Practice mode: pretend banks, nothing here is real") with
   a **Back to my real data** button always visible. Shows `user_good` /
   `pass_good` at the moment they are needed.
5. **Get approved for real banks.** Link to the Trial application. Plain
   guidance for the form: it is for your own personal finances; ask for
   Transactions and Liabilities. "When Plaid approves it, a Production
   secret appears on your keys page." A separate, collapsed "I am on a paid
   plan" section lists what the paid path needs (see below).
6. **Paste your Production secret.** One field, **Check and save**. Checked
   against Production before saving.
7. **Turn on real banks.** Three things, then one button:
   - which plan (Trial: 10 lifetime connections, or paid: no limit in the
     app);
   - **Make a backup now** (calls `POST /api/backups`), or "skip", chosen
     explicitly;
   - a tick box for Trial users: each bank login uses one of 10 lifetime
     connections, removing one does not give it back, and one login can
     cover several accounts, so select every account you want.

After step 7, **Add account** works as today, with the per-connection
warning and a usage line: "This dashboard has used 3 of 10. Plaid's own
count is on your Plaid homepage; it can be higher if you linked banks from
another app or an earlier copy of this one."

Below the steps sits a collapsed **Advanced** section, built in PR-09: how
Plaid opens, and the redirect address (see the Hosted Link spec, H7).

When keys come from the environment (D2), the same steps render read-only
with "Your keys are set in your `.env` file" (or the cloud host's name) and
no input fields.

### The paid plan path (documentation and the collapsed section)

Separate from the Trial path, in `docs/PLAID.md` and in step 5:

1. In Plaid's dashboard, request Production access and name **both**
   Transactions and Liabilities in the form; access is kept only for the
   products you ask for.
2. Complete the compliance centre: application display information, company
   information, the Master Services Agreement, and the security
   questionnaire. Submit the questionnaire early; review takes time.
3. Add billing details. Transactions and Liabilities are charged per linked
   bank login from then on.
4. Most banks become available within hours; some (Plaid names Fidelity and
   Charles Schwab) take longer. Check the bank access status page.
5. Your keys do not change. In the dashboard, choose "paid plan" in step 7
   so the app stops counting toward 10.

## Server API (PR-06)

All routes sit behind the existing sign-in guard and the checks in
architecture D9 and D10. All responses are `Cache-Control: no-store`. No
route returns a secret, a link token or an access token. The routes are an
optional group the runtime hands to the app (architecture D12);
`/api/status` reports `capabilities.plaidSetup`.

| Route | Body | Does |
| --- | --- | --- |
| `GET /api/setup/plaid` | | Returns `SetupStatus` |
| `POST /api/setup/plaid/keys` | `{ clientId?, secret, expect }` with `expect` `"sandbox"` or `"production"` | Checks, and only if valid saves and reloads. `clientId` may be omitted for `production` when one is already saved. |
| `POST /api/setup/plaid/self-test` | | Runs the Sandbox self-test again |
| `POST /api/setup/plaid/plan` | `{ plan }` `"trial"` or `"paid"` | Saves the plan. The limit follows from it (architecture D1). |
| `POST /api/setup/plaid/go-live` | `{ plan, backup: "made" or "skipped", understoodLifetimeLimit }` | Sets `liveSince`, switches to `real` mode, reloads. Refused unless a verified Production secret is saved, and, for Trial, `understoodLifetimeLimit` is `true`. |
| `POST /api/setup/plaid/mode` | `{ mode }` `"real"` or `"sandbox"` | Switches mode and reloads |
| `POST /api/setup/plaid/remove` | `{ which, confirm }` with `which` `"sandbox"`, `"production"` or `"all"` | Removes saved keys (`"all"` removes the client_id too). Needs a recent sign-in from another device (`403 REAUTH_REQUIRED`, D9). Never touches connections. Removing the Production secret also clears `liveSince`. |
| `POST /api/setup/plaid/advanced` | `{ linkMode?, redirectUri? }` | Saves how Plaid opens (`auto`, `hosted`, `embedded`) and the redirect address (`null` clears it; must be https with no query string). Each is refused when the environment sets it (D2). The screen for it is in PR-09. |
| `POST /api/backups` | | Saves a local copy with `backupDatabase` (`src/db/index.js:40`) and returns its file name and time. Always a copy of the real-data file, whatever the mode. No download here; that is PR-12. |
| `GET /api/plaid/help/:code` | | Returns the plain-language entry for a Plaid error code |

**Saving (every route above that changes a setting).** From the PR-06
review:

- One save-and-reload at a time, for the whole app. A second save waits
  for the first to finish or fail. A change that was answered `ok` is still
  there afterwards; otherwise it was answered as failed.
- When the reload fails, the earlier settings come back through the
  store's own write (temporary file, then rename; architecture D1), and
  only what this request changed is undone. A connection count raised in
  the meantime is not lowered. If the roll-back itself fails, the answer
  does not say the settings were restored.
- Whether a request needs a recent sign-in (D9) is decided at the moment
  of saving, inside that queue, not before the Plaid check. Two requests
  sent together must not get past a check either would fail alone.
- Every answer of these routes carries `Cache-Control: no-store`,
  including the ones a guard gives first (`401`, `403`, `415`, a malformed
  body's `400`).
- The setup code is handed the Plaid group of the settings and nothing
  else. The password record never comes within its reach.

Codes the page must know, beyond the key-check outcomes below:
`INVALID_INPUT`, `SELF_TEST_FAILED`, `SANDBOX_KEYS_REQUIRED`,
`PRODUCTION_SECRET_REQUIRED`, `LIFETIME_LIMIT_ACK_REQUIRED`,
`MANAGED_BY_ENVIRONMENT`, `DATABASE_PATH_FIXED`, `RELOAD_FAILED`,
`REAUTH_REQUIRED`.

`SetupStatus`:

```json
{
  "managedBy": "app",
  "lockedReason": null,
  "mode": "real",
  "plaidEnabled": false,
  "clientIdHint": "a1b2",
  "keys": {
    "sandbox": { "saved": true, "verifiedAt": "2026-12-04T18:00:00Z" },
    "production": { "saved": false, "verifiedAt": null }
  },
  "products": {
    "sandbox": { "transactions": "ok", "liabilities": "ok" },
    "production": { "transactions": "unknown", "liabilities": "unknown" }
  },
  "plan": null,
  "liveSince": null,
  "connections": { "used": 0, "limit": 10, "pending": 0 },
  "advanced": {
    "linkMode": "auto", "linkModeManagedBy": "app",
    "redirectUri": null, "redirectUriManagedBy": "app",
    "redirectUriToRegister": null
  },
  "nextStep": "enter_production_secret",
  "links": { "signup": "…", "keys": "…", "trial": "…", "overview": "…", "oauthStatus": "…", "compliance": "…" }
}
```

`managedBy` is `"app"`, `"environment"` or `"none"`. `nextStep` is one of
`enter_keys`, `enter_production_secret`, `go_live`, `done`, decided only
from what is saved:

| Saved state | `nextStep` | Steps shown as current |
| --- | --- | --- |
| No verified Sandbox secret | `enter_keys` | 1 to 3 |
| Sandbox verified, no verified Production secret | `enter_production_secret` | 5 and 6 (4 is optional and always open) |
| Production secret verified, `liveSince` empty | `go_live` | 7 |
| `liveSince` set | `done` | |

The server cannot know whether someone has a Plaid account or has been
approved, so there is no step value for either. With keys from the
environment `nextStep` is `done` (architecture D4).

`advanced.redirectUriToRegister` is the dashboard's known https address
followed by `/`, or `null` when no https address is known. The two
`…ManagedBy` values are `"app"` or `"environment"`.

`connections.pending` is always `0` in PR-06. Link sessions fill it in from
PR-08.

`/api/status` keeps every field it has today (`environment`, `plaidEnabled`
and the rest) and gains `mode` and `capabilities` (architecture D12).

**Backups made here are kept apart from the automatic ones.**
`backupDatabase` keeps the newest five copies and deletes the rest. A
backup the user asked for before turning on real banks must not be pushed
out by five routine ones, so manual copies get their own name pattern and
their own newest-five rule. The copy is of the real-data file even in
practice mode (it is made before real banks are turned on, and that is the
file worth keeping). It holds access tokens: it is private (mode 600) from
its first byte, in a folder only the user can open (700, tightened if it
already exists), and the name in the answer is a file that exists.

### Checking keys

The check uses the exact request real linking uses: `/link/token/create`
with `products: ["transactions"]` and
`additional_consented_products: ["liabilities"]`. It costs nothing and
creates nothing.

Before any network call: trim whitespace and surrounding quotes; refuse
empty values, anything over 200 characters, and control characters. Do not
reject on length or character set (Plaid's formats are not documented); if
the two values look swapped, say so as a hint.

| Result against the expected environment | Then | Outcome | Saved |
| --- | --- | --- | --- |
| Accepted | | `VALID` | Yes |
| `INVALID_PRODUCT` naming only `liabilities` | Retry with Transactions only; accepted | `VALID_WITHOUT_CARD_DETAILS` (interest rates and due dates will be missing; say exactly where to turn Liabilities on) | Yes |
| `INVALID_PRODUCT` naming `transactions` | | `TRANSACTIONS_NOT_ENABLED` | No |
| `INVALID_API_KEYS` | Check the same pair against the *other* environment; accepted there | `SECRET_IS_FOR_OTHER_ENVIRONMENT` ("That is your Production secret. This step needs the one labelled Sandbox.") | No |
| `INVALID_API_KEYS` | Not accepted there either | `KEYS_NOT_RECOGNISED` | No |
| `UNAUTHORIZED_ENVIRONMENT` (Production) | | `PRODUCTION_NOT_APPROVED_YET` (link to the Trial application) | No |
| Could not reach Plaid | | `PLAID_UNREACHABLE` | No |
| Rate limited: Plaid's error *type* is `RATE_LIMIT_EXCEEDED` (the code varies, for example `RATE_LIMIT`) | | `TRY_AGAIN_LATER` | No |
| Anything else | | `PLAID_ERROR`, showing Plaid's code and `request_id` | No |

Notes:

- Sending a secret to Plaid's other environment is allowed. Both addresses
  are Plaid's own, and it is the only reliable way to tell the user *which*
  secret they pasted. Nothing else ever receives a secret.
- A wrong-environment secret is never saved "for later". Saving only what
  the user asked to save keeps the state predictable.
- At most 6 key checks per 10 minutes for the whole app; beyond that, `429`
  with the wait time. This protects the user's Plaid account from a flood of
  bad attempts.
- A key check is up to two requests to Plaid and has one time limit for
  both. When the second runs out of time, the answer is what the first one
  established (for example `KEYS_NOT_RECOGNISED` when the other
  environment could not be asked in time). The page's wording must not
  promise more than that.
- Text fields that arrive as something else (an object, a list) are bad
  input: `400 INVALID_INPUT`, never a `500`.
- Different client_id while Production connections exist: refuse with
  `KEYS_BELONG_TO_ANOTHER_ACCOUNT` unless the body carries
  `confirm: "REPLACE"` (architecture D7). Same client_id with a new secret
  (a rotated key) saves normally.
- **A different client_id is a different Plaid account, so nothing from
  the old one is kept as if it still applied.** There is one client_id for
  both secrets. Saving a different one clears the *other* environment's
  secret, its `verifiedAt` and its `products`, and always clears
  `liveSince` and `plan`: also when the new client_id arrives together
  with its own Production secret. Real banks are off until step 7 is done
  again for the new account. The response says what was cleared.
- Writing over a secret that is already saved, changing the client_id, or
  removing a key needs a recent sign-in from another device
  (`403 REAUTH_REQUIRED`, D9). Filling an empty slot does not, so the
  first Sandbox secret and the first Production secret save without it.
- From PR-08, a different client_id, or removing the Production secret, is
  also refused with `LINK_IN_PROGRESS` while a new real-bank link is in
  flight (architecture D5 step 3).
- **Interest rates not turned on at Plaid.** Today every new link asks
  for Liabilities as an extra (`additional_consented_products` in
  `src/plaid/client.js`). On an account without it that request is
  refused, so keys saved as `VALID_WITHOUT_CARD_DETAILS` would save and
  then fail on every **Add account**. So, for keys from either source:
  creating a link token for a new connection asks for Liabilities first;
  if Plaid answers `INVALID_PRODUCT` naming only `liabilities`, the server
  tries once more without it and records `"missing"` for that
  environment; a success with it records `"ok"`. Turning Liabilities on at
  Plaid later therefore heals by itself at the next link, and **Turn on
  interest rates** then works for banks linked before.
- Saving is atomic with the reload: write `settings.json`, then
  `runtime.reload()`. If the reload fails, restore the previous file and
  report the failure.

Response on success:

```json
{
  "ok": true,
  "outcome": "VALID",
  "environment": "sandbox",
  "checks": [
    { "id": "keys", "ok": true },
    { "id": "transactions", "ok": true },
    { "id": "liabilities", "ok": true },
    { "id": "test_bank", "ok": true },
    { "id": "read_accounts", "ok": true, "detail": "12 test accounts" },
    { "id": "clean_up", "ok": true }
  ],
  "status": { "…": "SetupStatus" }
}
```

On failure: `{ "ok": false, "outcome": "…", "help": { "title", "action", "link" } }`
with HTTP `422`.

### Self-test (Sandbox only)

Runs automatically after Sandbox keys are saved. Entirely on the server;
nothing is written to any database:

1. `/sandbox/public_token/create` for `ins_109508` with
   `initial_products: ["transactions"]`.
2. `/item/public_token/exchange`.
3. `/accounts/get`: count the accounts.
4. `/item/remove`: always attempted, even if step 3 failed.

Whole test limited to 30 seconds, clean-up included: the answer always
arrives within the limit, whatever Plaid does. Every Plaid request that
setup makes (the key checks too) has its own time limit, so none can hang.
Since PR-06 that holds for every Plaid request the app makes: the client
gives each one 30 seconds unless the caller sets less. A sync request that
runs out of time fails as `PLAID_UNREACHABLE` and runs again at the next
sync.
A test item that gets created is removed, also when it is created after
the limit has passed. At most 6 self-tests per 10 minutes for the whole
app, counted apart from key checks; beyond that, `429` with the wait time.
Each step becomes one line of the checklist. Success sets
`plaid.verifiedAt.sandbox`.

There is no equivalent for Production; the key check is the proof there.

### New methods on the Plaid client

Add to `src/plaid/client.js`, and to `test/fake-plaid.js`:

- `createSandboxPublicToken(institutionId, products)`
- `removeItem(accessToken)`

Setup code gets a `plaidFactory(credentials)` from the runtime rather than
importing the client, so tests pass a fake factory. Extend the fake with a
pretend Plaid account: one client_id, one Sandbox secret, one Production
secret, a flag for "Production approved", and the list of enabled products.
That is enough to drive every row of the table above offline.

## Plain-language Plaid errors (PR-06)

`src/plaid/errors.js` exports `explainPlaidError(code)` returning
`{ title, action, link? }`. One table, used by the wizard, the connections
list (which today shows `Error: CODE`), the link flow and the AI-app status
text. Unknown codes get a generic entry that shows the code.

| Code | Title shown | What the user is told to do |
| --- | --- | --- |
| `INVALID_API_KEYS` | Plaid did not accept your keys | Open Banks & sync and paste them again; check you used the secret for the right environment |
| `UNAUTHORIZED_ENVIRONMENT` | Your Plaid account is not approved for real banks yet | Finish the Trial plan application |
| `INVALID_PRODUCT` | A Plaid feature is not turned on for your account | Names the product and the Dashboard page |
| `TRIAL_CONNECTION_LIMIT` | You have used all the bank connections on Plaid's Trial plan | Import bank files for other banks, or upgrade your Plaid plan |
| `INSTITUTION_REGISTRATION_REQUIRED` | Plaid is still setting up this bank for your account | Usually 1 to 2 days after approval; link to the bank access status page |
| `UNAUTHORIZED_INSTITUTION` | This bank is not available to your Plaid account yet | Link to the bank access status page; the bank may also be having an outage |
| `INSTITUTION_NOT_RESPONDING`, `INSTITUTION_DOWN` | The bank is not answering right now | Try again later; nothing is wrong on your side |
| `ITEM_LOGIN_REQUIRED`, `PENDING_EXPIRATION`, `PENDING_DISCONNECT`, `INVALID_CREDENTIALS`, `INVALID_MFA`, `USER_SETUP_REQUIRED`, `ACCESS_NOT_GRANTED` | The bank needs you to sign in again | Click **Reconnect**. It does not use a new connection. |
| `NO_ACCOUNTS` | The bank shared no accounts | Click **Reconnect** and select the accounts |
| `ADDITIONAL_CONSENT_REQUIRED` | Needs a one-time OK for interest rates | Click **Turn on interest rates**. It does not use a new connection. |
| `INVALID_ACCESS_TOKEN`, `ITEM_NOT_FOUND` | This connection no longer matches your Plaid keys | Happens after switching to a different Plaid account; put the original keys back, or link the bank again (uses a new connection) |
| `PRODUCT_NOT_READY` | Plaid is still gathering your history | Wait a few minutes; it syncs again by itself |
| `INVALID_LINK_TOKEN` | That took too long | Start again; nothing was used |
| `RATE_LIMIT_EXCEEDED` | Too many requests | Wait a minute |
| `INVALID_FIELD` mentioning a redirect address | The saved redirect address is not registered with Plaid | The app falls back to "open Plaid in a new tab" by itself (see Hosted Link spec) |
| `PLAID_UNREACHABLE` | Could not reach Plaid | Check the internet connection |
| `PLAID_NOT_CONFIGURED` | Bank linking is not set up | Open Banks & sync and follow the steps (no mention of `.env`) |

API errors caused by Plaid keep `error` and `code` and gain `help`.
`REAUTH_ERROR_CODES` in the client stays the single list of "needs
Reconnect" codes; the table above must agree with it. Today the list lacks
`NO_ACCOUNTS`, so a bank that shared no accounts shows no **Reconnect**
button. PR-06 adds it.

Two codes are the app's own, not Plaid's, and are added with link sessions
in PR-08: `LINK_NOT_SAVED` and `OUTCOME_UNKNOWN`. Their wording is in the
Hosted Link spec (H2).

## Limits and the Trial counter

PR-06:

- A migration with the next free number (expected
  `006_connection_plaid_client.sql`) adds `connections.plaid_client`, the
  fingerprint of the Plaid account that made each connection (architecture
  D7). New rows record it; old rows are filled in when the database is
  opened with keys in use.
- `connections.used` is the larger of two numbers for the current Plaid
  account: its Production rows in the database (rows with its fingerprint
  or with none yet), and its high-water count in `settings.json`
  (`counters.productionConnections`). The count is raised whenever a
  Production connection is stored, including through today's link routes.
  The app gets the count as a function from the runtime; built without
  one, as the existing tests and the demo do, `used` is the plain row
  count (architecture D7).
- `connections.limit` is 10 for `plan` `"trial"` or not yet chosen, and `0`
  (none) for `"paid"`. With keys in the environment it is
  `PLAID_CONNECTION_LIMIT` exactly as today.
- Today's link routes use `used` and `limit` as defined here in place of
  the plain row count, and keep their present answers.
- If Plaid itself answers `TRIAL_CONNECTION_LIMIT`, raise the high-water
  count to the limit so the app stops offering new links.
- An install upgraded from a version without the count starts with the
  number of Production rows it already has, so deleting an old row does
  not lower `used`.
- Once a connection's row is stored, the answer is success. A count that
  cannot be written (a damaged `settings.json`) is logged by error type
  and never turns a stored link into an error: the person would link the
  same bank again and use a second slot. Reading `used` falls back to the
  row count the same way, and never opens a database per request.

PR-08 and PR-09 (the Hosted Link spec has the detail):

- `connections.pending` counts every link session for a new real-bank
  connection that is still in flight. `used + pending >= limit` refuses a
  new one.
- A new Production link must carry `acknowledgedSlot: true` from the
  dialog, otherwise the server answers `409` with code `SLOT_ACK_REQUIRED`.
  The warning before each real connection is therefore enforced by the
  server, not only by the page. This is complete once the page has moved to
  sessions and the old routes are gone (PR-09).
- If any connection needs a fresh login, the "Add account" dialog first
  offers **Reconnect** for it, because adding the same bank again would use
  a new slot.

## Documentation in PR-07

- Rewrite `docs/PLAID.md` around the in-app steps, with the Trial path and
  the paid path as separate sections. Move the `.env` method to an
  "Advanced" section at the end.
- `README.md` "First steps", `docs/CLOUD.md`, `docs/HOSTING.md`, the note
  in `.env.example`, and the AI-agent prompt in the README: point to the
  wizard instead of `.env`.
- `setup.sh` stops asking for Plaid keys.

## Tests required

- Every row of the key-check table, offline, with the fake factory.
- Self-test: success; failure at each step; clean-up still attempted.
- Sandbox keys saved while bank-file data exists in `real` mode: the mode
  does not change and the data is still there.
- Go-live refused without a verified Production secret, and without the
  Trial acknowledgement.
- Environment-managed keys: every write route refuses; status is correct.
- Different client_id with existing Production connections: refused, then
  accepted with `confirm`.
- Replacing or removing saved keys from another device with a sign-in
  older than 15 minutes: `403 REAUTH_REQUIRED`; allowed on this computer.
- The counter: `used` never drops when a connection row is deleted;
  connections made with another client_id are not counted; rows from before
  the migration are filled in and counted; `plan` `null` gives a limit of
  10 and `"paid"` gives none; `PLAID_CONNECTION_LIMIT` in the environment
  is ignored when the keys are app-managed.
- `NO_ACCOUNTS` on a connection offers Reconnect.
- `advanced`: saves and clears each value; refuses a value the environment
  sets; refuses an `http://` redirect address; `SetupStatus.advanced`
  reports each value, who manages it and the address to register.
- A different client_id clears the other environment's secret and, for
  Production, `liveSince`.
- Step-up: filling an empty slot needs none; overwriting, changing the
  client_id and removing do.
- Liabilities missing: a new link token is retried without it and
  `"missing"` is recorded; a later success records `"ok"`.
- `nextStep`: one test per row of its table.
- `used` with no count function, and with rows that have no fingerprint,
  equals the Production row count (the existing limit test is unchanged).
- Manual backups survive six automatic ones.
- The canary test (architecture D6) extended over every route above,
  including failures.
- Rate limit on key checks, and on self-tests; a rate limit from Plaid
  shaped the way Plaid sends it (type `RATE_LIMIT_EXCEEDED`, code
  `RATE_LIMIT`) gives `TRY_AGAIN_LATER`.
- Two saves at once: one whose reload fails does not undo the other; a
  link stored meanwhile keeps its count. The second request is inside the
  server before the first is released (acceptance rule 12); with the
  queue taken out, the test fails.
- The checks made at the moment of saving (a recent sign-in, another
  account's keys) are tested with two requests that overlap, so that
  removing the check inside the queue fails a test; and the `403` and
  `409` given from there are searched by the canary.
- The save callback is handed `mode` and the Plaid group only, tested
  through the runtime.
- A roll-back that itself fails: the answer does not say the settings were
  restored. A first save's roll-back does not delete a settings file that
  holds anything else.
- `no-store` from the guards on each group of paths: `/api/setup/…`,
  `/api/plaid/…` and `/api/backups`.
- The self-test answers within its limit when a step never answers, and
  removes an item created after the limit passed.
- An install with Production rows from before the count: `used` does not
  drop when one is deleted.
- A stored link is answered as stored with `settings.json` damaged.
- A backup made in practice mode is a copy of the real-data file, and is
  never readable by others.
- A different client_id saved with its Production secret clears
  `liveSince` and `plan`.
- The canary reaches the answers most likely to echo: bad input that
  carries the planted secret (each `400` of the `keys` route, not one of
  them), `403 REAUTH_REQUIRED`, the `429` of the key check and of the
  self-test, another account's `409`, `RELOAD_FAILED` on the `keys` route,
  a failed self-test (also when the keys were saved), and the log line
  written when a late test item is removed.
- With the setup routes absent, `/api/status` reports
  `capabilities.plaidSetup` as false and the demo build still passes.
