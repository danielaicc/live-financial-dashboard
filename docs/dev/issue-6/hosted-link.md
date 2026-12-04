# Linking from anywhere: link sessions and Hosted Link

Covers PR-00 (a fix that stands alone), PR-08 (server) and PR-09 (screens).
Builds on [architecture.md](architecture.md). Owner: the architect.

## The problem

Today the dashboard opens Plaid's window inside the page
(`public/app.js:1479`). That fails for banks that send you to their own site
(OAuth) whenever the browser cannot open a second window: a blocked pop-up,
an in-app browser on a phone, or a dashboard pinned to a phone's home
screen. The only fix today is an https address, a redirect address
registered at Plaid, and `PLAID_REDIRECT_URI` in `.env`.

There is a second, quieter problem: the browser carries the result back to
the server. If the tab closes or the request fails after the bank login
succeeded, Plaid has created the connection and the app never stores it. On
a Trial plan that is a lifetime slot gone.

## Plaid facts this design relies on

Checked against Plaid's documentation and the type definitions in the
pinned SDK (`plaid` 49.0.0) on 2026-12-04.

| Fact | Source |
| --- | --- |
| Sending a `hosted_link` object (it may be empty) to `/link/token/create` returns `hosted_link_url`. It no longer has to be enabled by an account manager. | plaid.com/docs/link/hosted-link |
| A link token created with `hosted_link` can also be opened with the in-page SDK ("you can start a non-Hosted Link session using the `link_token` instead"). | same |
| A hosted address not delivered by Plaid lasts 30 minutes by default; `hosted_link.url_lifetime_seconds` changes that. The link token expires with it. | same; SDK `LinkTokenCreateHostedLink`, `LinkTokenCreateResponse` |
| With Hosted Link in an ordinary browser, Plaid handles the bank's OAuth step itself. No re-opening of Link is needed, and `redirect_uri` is required only when `hosted_link.is_mobile_app` is true (a native app). | plaid.com/docs/link/oauth (Reinitializing Link table); hosted-link (mobile section) |
| The result can be read with `/link/token/get`: `link_sessions[].finished_at`, `results.item_add_results[].public_token`, and `exit` (error and status) when the user left without linking. Session data is kept for six hours after the session ends. `on_success` and `on_exit` are deprecated. | SDK `LinkTokenGetSessionsResponse`, `LinkSessionResults`, `LinkSessionExit` |
| A public token "is ephemeral and expires after 30 minutes". Link hands it over "once a user has successfully created an Item". | SDK, the description of `itemPublicTokenExchange` |
| Plaid calls webhooks "the primary means" of delivery and names `/link/token/get` as the alternative. | plaid.com/docs/link/hosted-link |
| `hosted_link.completion_redirect_uri` sends the browser somewhere when the session ends, whether it succeeded or not. Unlike `redirect_uri` it "does not need to be registered with the Plaid Dashboard". | same |
| `/link/token/get` is rate-limited at 30,000 requests a minute by default. | plaid.com/docs/errors/rate-limit-exceeded |
| The in-page SDK on desktop and mobile web opens the bank in a pop-up or new tab and works without a redirect address. In-app browsers ("webviews") often cannot open pop-ups and do need one. | plaid.com/docs/link/oauth |
| A redirect address must be https in Production, have no query string, and be registered in Plaid's dashboard. | SDK `LinkTokenCreateRequest.redirect_uri` |
| In-page events include `OPEN_OAUTH`, `CLOSE_OAUTH`, `FAIL_OAUTH`, `HANDOFF` (success) and `EXIT`. | plaid.com/docs/link/web |
| Update mode: pass the connection's `access_token`; such a link token lasts 30 minutes; no new public token is produced. | SDK `LinkTokenCreateRequest`, `LinkTokenCreateResponse` |

**Assumed, because Plaid does not say it outright.** Plaid's billing page
says every access token created in Production counts toward a Trial plan's
ten. It does not say whether a connection is counted when the user finishes
in Plaid or only when the app exchanges the token; the SDK's wording above
("once a user has successfully created an Item") points to the earlier
moment. This design takes that cautious reading everywhere: once the user
has finished in Plaid, the connection is treated as counted, so the app
does everything it can to store it and adds one to its own count if it
could not. If the cautious reading is wrong the only effect is that the
app's count can be one higher than Plaid's; Plaid enforces the real limit
either way.

**Not confirmed, to be checked with real Sandbox keys** (items V1 to V5 in
[acceptance.md](acceptance.md)). PR-08 is built and tested against the fake
Plaid and does not wait for these. They must be answered, and this file
updated, before PR-09 is accepted.

- V1. Whether Plaid accepts an `http://localhost…` value for
  `completion_redirect_uri`. The design does not depend on it.
  **First half answered in Sandbox on 2026-12-04: yes.**
  `/link/token/create` accepted
  `http://localhost:3000/link-done.html` and returned a hosted address.
  Still to see: that the browser really lands there when a session ends.
- V2. What `/link/token/get` returns for a finished **update mode** hosted
  session. The design does not depend on it either (see H6).
- V3. That the in-page SDK really does accept a link token created with
  `hosted_link` (documented, see above), and whether `/link/token/get` then
  reports that in-page session's result. The first half is assumed by H1;
  if it turns out false, see "If one token cannot serve both ways". If the
  second half is false, the page's own report is the only way an in-page
  link is saved, which is why that report is made as sturdy as it is (H2,
  "The page's own report").
- V4. Whether there is a rate limit on `/link/token/get` near one call
  every 5 seconds. **Answered from Plaid's documentation on 2026-12-04:**
  the limit is 30,000 requests a minute by default, so the poller is
  nowhere near it and nothing changes. **Confirmed in Sandbox on
  2026-12-04:** 15 calls one second apart, all answered, none refused.
- V5. Whether a hosted address can be used to link **again** after it has
  already ended in success (the user going back to the Plaid tab before
  the 30 minutes are up). The design assumes it cannot. If it can, a
  second bank could be linked that nobody is watching for, so: keep the
  link token until it expires even after `linked`, keep checking once a
  minute, store any further result as its own connection, and count the
  session toward the limit until it expires. Record the finding here
  before changing the code.

**Seen in Sandbox on 2026-12-04** (with the checks above):

- The hosted address is on `secure.plaid.com`, path `/hl/<id>`, and a
  token made with `url_lifetime_seconds: 1800` expires in 30 minutes.
- Before anyone opens the address, `/link/token/get` has **no
  `link_sessions` key at all** (not an empty list). `getLinkSession` must
  treat a missing key and an empty list the same way: not started.

## Decisions

### H1. Every link is a session the server tracks, and one session works both ways

A new table records each attempt, so the server always knows what is in
flight and can finish it without the browser.

Every link token is created with `hosted_link`, so a session has **both** a
link token (for opening Plaid in the page) and a hosted address (for opening
it in a new tab). Falling back from one to the other is the same session:
no second token, no second count against the limit.

A new migration with the next free number (expected
`007_link_sessions.sql`, after PR-06's):

```sql
CREATE TABLE link_sessions (
  id                   TEXT PRIMARY KEY,       -- random, the only handle the browser keeps
  environment          TEXT NOT NULL,          -- 'sandbox' | 'production'
  kind                 TEXT NOT NULL,          -- 'new' | 'update'
  connection_id        INTEGER REFERENCES connections(id) ON DELETE SET NULL,  -- for 'update'
  add_products         TEXT NOT NULL DEFAULT '',  -- for 'update': extra products asked for, sorted, comma-separated
  link_token           TEXT,                   -- cleared when the session ends
  hosted_url           TEXT,                   -- cleared when the session ends
  public_token         TEXT,                   -- held only while saving is being retried (H2); cleared when the session ends
  status               TEXT NOT NULL DEFAULT 'pending',
  cancel_requested     INTEGER NOT NULL DEFAULT 0,
  result_connection_id INTEGER,
  last_exit_code       TEXT,                   -- the user left Plaid without finishing; they may try again
  last_exit_at         TEXT,
  error_code           TEXT,                   -- for 'failed'
  error_message        TEXT,
  created_at           TEXT NOT NULL DEFAULT (datetime('now')),
  expires_at           TEXT NOT NULL,
  finished_at          TEXT
);
CREATE INDEX link_sessions_status ON link_sessions (status, environment);
```

Statuses: `pending`, `exchanging`, and the final ones `linked`, `repaired`,
`expired` and `failed`. A session is **in flight** until it reaches a final
status.

A session lasts as long as its link token. Leaving Plaid without finishing
does **not** end it: Plaid allows several attempts on one token, so the
exit is recorded (`last_exit_code`, `last_exit_at`) and the session stays
`pending`. That is what lets the user try again, or switch from the page to
a new tab, without a new session.

Rules:

- `id` is 128 random bits, base64url.
- **One current `new` session per environment.** Asking for a session
  returns the one in flight if it has at least 5 minutes left. Otherwise,
  and only if there is room under the limit, a fresh one is made; the old
  one is left to run out, still watched and still counted.
- **One current `update` session per connection and set of products.** The
  one in flight is reused only when it has at least 5 minutes left **and**
  its `add_products` equals what is being asked for now. A Reconnect
  session is never handed out for "turn on interest rates", or the other
  way round.
- **Every in-flight `new` session for real banks counts toward the
  connection limit and holds up changes that could orphan it** (see "What a
  session in flight holds up"). The server does not rely on the page saying
  "the user has gone to Plaid": that message can be lost at exactly the
  moment it matters.
- Moving out of `pending` is a guarded update
  (`UPDATE … SET status='exchanging' WHERE id=? AND status='pending'`), so a
  token is exchanged exactly once even if the poller and a browser request
  arrive together.
- `link_token`, `hosted_url` and `public_token` are set to `NULL` when a
  session reaches a final status. Rows older than 30 days are deleted at
  startup.
- Lifetime: `hosted_link.url_lifetime_seconds` of 1800 (30 minutes), for
  both kinds.
- The app does not turn on Plaid's several-banks-in-one-session option, so
  a session is expected to produce one connection. If one report from
  Plaid carries more than one result, every one is stored. Whether the
  address can be used again after a success is question V5.

### H2. The server finishes sessions by itself

`src/services/linkSessions.js` runs a poller over every in-flight session
in the current mode's environment:

- `/link/token/get` every 5 seconds for the first 3 minutes after the
  session is created, then every 15 seconds.
- A browser request to "check now" triggers an immediate check (at most one
  every 2 seconds per session).
- An attempt that ended in `exit` with no results: record the exit and stay
  `pending`. The page shows why (plain-language help for the code) and
  offers to try again or to open Plaid in a new tab.
- **How a session with no result ends.** Only a check that Plaid
  *answered* can end it. The first answered check after `expires_at` plus
  one minute that still shows no result makes it `expired`.
- **A check that fails is not an answer.** An error from `/link/token/get`
  (no network, a Plaid error) leaves the session `pending` and it is tried
  again. If no check has been answered by 30 minutes after `expires_at`,
  the session ends `failed` with code `OUTCOME_UNKNOWN` (wording below).
  Nothing could still be saved by then, so nothing is held up any longer.
- **A session that holds a result never becomes `expired` or
  `OUTCOME_UNKNOWN`.** It is either saved or ends `LINK_NOT_SAVED` (below).
- **Cancel never abandons a session.** "Cancel" in the page sets
  `cancel_requested` and stops the page waiting. The poller keeps watching
  until the session runs out; if the user finishes in the forgotten tab
  anyway, the connection is still saved and they are told. A slot Plaid has
  counted is never thrown away.

**Saving a finished link.** When Plaid reports a result, or the page hands
one over (below):

1. Move the session to `exchanging` with the guarded update, keeping the
   public token in the row.
2. Exchange the token.
3. On success: write the connection **immediately** (H5) and mark the
   session `linked` in the same database transaction. Then sync the
   connection and schedule the follow-up syncs (`afterLink`). A sync that
   fails does not undo the link.
4. If the exchange could not be completed for a reason that may pass
   (Plaid cannot be reached, a rate limit, a Plaid server error, or Plaid
   not accepting the keys at that moment): the session goes back to
   `pending` with the public token kept, and the exchange is tried again on
   every poll until 30 minutes after `expires_at` (a public token cannot
   outlive that). The page shows "saving your bank…".
5. If Plaid says the public token is no longer valid, or step 4 runs out of
   time: `failed` with code `LINK_NOT_SAVED` and this help: "Plaid created
   this connection, but the dashboard could not save it in time. It may
   count toward your Plaid limit. Link the bank again when you are ready."
6. Any other error from the exchange: `failed`, with Plaid's code and its
   plain-language help.

Two rules apply to all six steps:

- Every write that takes a session out of `exchanging` (to `linked`, back
  to `pending`, or to `failed`) is itself guarded:
  `… WHERE id=? AND status='exchanging'`.
- Whenever a session for real banks that had a result ends `failed`
  (step 5 or step 6), the app adds one to its own Production count
  (architecture D7): the user finished at Plaid, so the cautious reading is
  that Plaid counted it.

**The page's own report.** With the in-page way the SDK hands the page a
public token. The page sends it to `…/complete`, which goes through the
same six steps. Whichever arrives first, the poller or the page, does the
work; the other finds the session already taken. Once the server has the
token it keeps it while saving is being retried, so from then on the page
does not have to stay open.

If Plaid does not report in-page sessions through `/link/token/get` (V3),
this report is the **only** way an in-page link reaches the server, so
getting it there must survive ordinary trouble:

- The page keeps trying for as long as it is open, with growing waits (2,
  4, 8 seconds, then every 15), until the server answers. It does not give
  up after a few tries.
- Until the server has answered, the page keeps the public token and the
  session id in `sessionStorage` as well as in memory, and looks there when
  it loads. A reload, or being sent to the sign-in screen because the
  session ran out (the page leaves on any `401`), then does not lose it.
  The entry is removed as soon as the server answers. A public token is
  useless without the Plaid secret and dies in 30 minutes; this is the one
  thing the page may put in storage.
- `…/complete` with a public token is accepted for a `new` session that is
  `pending`, and also for one the poller has already ended as `expired` or
  `OUTCOME_UNKNOWN`, until 30 minutes after `expires_at`. The guarded
  update for this case is `… WHERE id=? AND status IN ('pending',
  'expired', 'failed') AND result_connection_id IS NULL`, and a `failed`
  session is taken only when its code is `OUTCOME_UNKNOWN`.

**Starting up, and entering a mode.** The app may have been closed, or
showing the other mode, while the user was at their bank. So whenever a
database is opened for use (startup, switching mode), the service looks at
every session in it that is not final. The first row that matches applies:

| Found | Then |
| --- | --- |
| `exchanging` | A process stopped in the middle of saving. Back to `pending` with its token, then the rows below. (A reload waits for any exchange to finish before it swaps, architecture D5, so this can only be left by a process that stopped.) |
| Holds a public token, and it is not yet 30 minutes after `expires_at` | The exchange is tried again as in step 4 |
| Holds a public token, later than that | `failed` with `LINK_NOT_SAVED` (count goes up) |
| No token, not yet 30 minutes after `expires_at` | Watched as normal, by the rules above |
| No token, later than that, but `expires_at` less than six hours ago | One check with `/link/token/get`. A result goes through "Saving a finished link" (the token will normally be too old: `LINK_NOT_SAVED`). Answered with no result: `expired`. Not answered: `OUTCOME_UNKNOWN`. |
| No token, `expires_at` more than six hours ago | Plaid no longer has the answer. `OUTCOME_UNKNOWN` without asking. |

`OUTCOME_UNKNOWN` is a `failed` session with this help: "The dashboard
could not find out how this link ended. If you finished signing in at your
bank, Plaid may have counted a connection; compare with the number on your
Plaid homepage." The app's count is not changed.

A restore is different: sessions that arrive **inside a restored backup**
are closed as `expired` before this look-over runs and are never checked
with Plaid (PR-12). They were settled in the database that was replaced.

**What a session in flight holds up.** While a `new` session for real banks
is in flight, the runtime refuses, with code `LINK_IN_PROGRESS` and the
time the session will be over, anything that would close or replace the
real-bank database or make its tokens unusable (architecture D5):

- leaving `real` mode;
- restoring a backup over the real-bank database;
- removing the Production secret, or replacing the keys with those of a
  different Plaid account (a different client_id).

Never held up: leaving practice mode; anything in Sandbox, including
removing the Sandbox secret; saving a new secret for the same client_id (a
rotated key), which is exactly what unblocks step 4 above when Plaid stops
accepting the old one; `update` sessions of either kind.

The message names the time: "A bank link is still in progress. Finish it in
the Plaid tab, or try again after 3:42 pm." That is normally 31 minutes
after the session was made at most, and never more than an hour (a
30-minute session plus the 30 minutes in which a finished link can still
be saved).

A reload that *is* allowed still never cuts across link work: before it
checks the rule above it stops new link sessions and new exchanges from
starting, and waits for an exchange already under way to finish
(architecture D5 step 3). Requests that arrive in that short window wait
and are answered by the new generation.

The clock and the timer are injected, so tests drive the poller by calling
`tick()`. The poller's timers belong to the runtime generation that started
them and are cancelled when it is replaced (architecture D5).

### H3. Which way to open Plaid

The page chooses which way to try first.

| Situation | Tries first |
| --- | --- |
| A phone or tablet; a dashboard pinned to the home screen (`display-mode: standalone`); a known in-app browser; a plain `http://` address that is not `localhost` | **Plaid in a new tab** (the session's hosted address) |
| A desktop browser on `https://…` or `http://localhost` | **Plaid in the page** (the session's link token, as today) |
| The "how Plaid opens" setting is `hosted` or `embedded` (`plaid.linkMode`, or `PLAID_LINK_MODE` in the environment; architecture D2) | What it says |

From the in-page way, the page offers the new-tab way, for the **same
session**, in every case where something may have gone wrong:

- the Plaid script fails to load (an ad blocker, a filtered network);
- `onExit` arrives with an error;
- `FAIL_OAUTH`, or `OPEN_OAUTH` followed by `CLOSE_OAUTH` or `EXIT`: "Your
  browser may have blocked the bank's sign-in window. **Open Plaid in a new
  tab instead**";
- always, as a second, smaller choice in the dialog before Plaid opens (H4).

Nothing fails silently: every exit either succeeds or shows a next step.

### H4. Agree first, then open Plaid with a real link

Nothing is created at Plaid, and nothing counts toward the limit, until the
user has agreed. For a new real bank the order is:

1. **Add account** opens a dialog. It shows the warning with the count
   ("This will use 4 of your 10 lifetime connections"), offers
   **Reconnect** first if a bank needs a fresh login (adding the same bank
   again would use a new connection), and has two choices that both carry
   the same agreement: the main button (the way H3 chose) and a smaller
   "Open Plaid in a new tab instead".
2. Either choice asks the server for the session, sending
   `acknowledgedSlot: true`. This is the first moment a session exists.
3. Then:
   - **In the page:** the Plaid window opens in the page at once. Nothing
     is being opened as a pop-up at this point, so nothing is blocked.
   - **In a new tab:** the dialog moves to a second step with one button,
     which is a real link:

     ```html
     <a href="{hosted address}" target="_blank" rel="noopener">Open Plaid</a>
     ```

     A click on a real link is never treated as a pop-up. Do not call
     `window.open` after waiting for a network request; browsers block
     that. The extra click is the price of never being blocked.

In practice mode there is no warning: **Add account** asks for the session
directly, then step 3. **Reconnect** and **Turn on interest rates** ask for
their `update` session when clicked, then step 3.

After Plaid is open in a new tab the page shows "Finish in the Plaid tab.
This page updates by itself.", with **Check now** and **Cancel**. It asks
the server for the session's status every 3 seconds while visible, and
immediately when the tab becomes visible again. Final statuses show the
same success and failure messages the in-page way shows today.

If the page is reloaded it has lost the token and the address. Asking for
the session again (with the agreement, for a real bank) returns the same
one while it has 5 minutes left (H1).

### H5. Store the connection before anything else can fail

PR-00, independent of everything else. Today `addPlaidConnection`
(`src/services/connections.js:5`) exchanges the token, then asks Plaid for
the bank's name, then writes the row. If the second call fails, the access
token is lost. Change it to: exchange, **write the row at once** (bank name
empty), then fetch the name and update the row, ignoring a failure. A later
sync fills in a missing name.

### H6. Reconnect and "turn on interest rates" (update mode)

Same session mechanics with `kind: 'update'` and the connection's access
token. No token is exchanged, so no connection is created and no slot is
used; the server simply never calls the exchange for an `update` session.

Completion does not rely on what Plaid reports for update sessions (V2).
Each time an attempt ends for any reason, or the page says the in-page
window closed, the server runs `syncConnection` with `forceLiabilities`
**once** and reports that result. If the bank still needs a login, the sync
says so. Status becomes `repaired` when the sync succeeds; otherwise the
session stays `pending` so the user can try again until it runs out.

"Once" matters: a session that stays `pending` after a failed attempt is
polled every few seconds, and must not sync on every poll. Remember the
finish time of the last attempt that was synced for (in memory is enough)
and sync again only for a later one.

### H7. No redirect address in any default path

With H3, nobody needs `PLAID_REDIRECT_URI` to link from a phone. It stays
supported for people who already use it:

- If a redirect address is configured (environment or `settings.json`),
  link tokens include it and the existing resume logic (`oauth_state_id`,
  `public/app.js:1739`) stays.
- Under an "Advanced" heading in the wizard, when the dashboard has a known
  https address (`WEB_PUBLIC_URL`, the saved public address, or the address
  a cloud host reports, which PR-14 supplies), the app shows the exact
  value to register at Plaid (that address followed by `/`), a link to
  Plaid's page, and a switch "I have added it". Turning it on saves
  `plaid.redirectUri` through `POST /api/setup/plaid/advanced` (the route
  is in PR-06; this screen is in PR-09). The same section holds the "how
  Plaid opens" choice.
- If Plaid rejects a link token because of the redirect address, the server
  retries once without it, the page opens Plaid in a new tab, and the wizard
  shows that the address is not registered.

### H8. Returning to the dashboard after the Plaid tab

When the dashboard is on https, sessions set
`completion_redirect_uri` to `<that address>/link-done.html?s=<session id>`:
a small static page that says "All done. Go back to your dashboard tab" with
a button to open the dashboard, and that asks the server to check now.
On `http://localhost` it is left out unless V1 shows Plaid accepts it; the
Plaid tab then ends on Plaid's own "you can close this" screen while the
dashboard tab updates itself.

The address used is the configured public one, or else the request's
scheme and `Host` (already checked against the allow-list). It is never
taken from anything the page sends.

### H9. No webhooks

A computer at home cannot receive them, and the scheduled sync already
picks up new transactions. Polling `/link/token/get` covers linking. A
webhook receiver for cloud installs (with Plaid's signature check) is a
possible later addition and is not part of this issue.

## Server API (PR-08)

Behind the sign-in guard and architecture D10. `no-store` responses. The
routes are registered by the runtime as an optional group, so the live demo
is unaffected (architecture D12); `/api/status` reports
`capabilities.linkSessions`.

| Route | Body | Returns |
| --- | --- | --- |
| `POST /api/link/sessions` | `{ connectionId?, addProducts?, acknowledgedSlot? }` | `{ sessionId, expiresAt, linkToken, url }`. With `connectionId` it is an `update` session. Returns the session already in flight when one qualifies (H1). |
| `GET /api/link/sessions/:id` | | `{ status, kind, connectionId?, saving?, sync?, lastExit?: { at, code, help }, help? }` |
| `POST /api/link/sessions/:id/check` | | Same, after an immediate check |
| `POST /api/link/sessions/:id/complete` | `{ publicToken? }` | In-page way: the page reports success. `new`: save the link (H2). `update`: sync. |
| `POST /api/link/sessions/:id/cancel` | | Sets `cancel_requested` |

Only the first route ever returns a link token or a hosted address.

Asking for a `new` session for real banks checks, in this order:

1. Real banks are turned on.
2. `acknowledgedSlot` is `true`, else `409 SLOT_ACK_REQUIRED`. This holds
   even when an existing session would be returned.
3. A session in flight qualifies for reuse: return it.
4. Connections used, plus every in-flight `new` session, is below the
   limit. Otherwise `409`: `CONNECTION_LIMIT` with today's message when all
   connections are used, or `LINK_IN_PROGRESS` ("A bank link is still in
   progress. Finish it in the Plaid tab, or try again after 3:42 pm.") when
   the last one is held by a session about to run out.

"Used" and "limit" are defined in the wizard spec ("Limits and the Trial
counter") and come from PR-06.

### The three existing link routes

`/api/link/token`, `/api/link/exchange` and `/api/link/repaired` are **not
touched by PR-08**: the page still uses them, on the old code path, and
their tests in `test/app.test.js` stay as they are.

PR-09 moves the page to sessions and **removes** the three routes in the
same pull request, rewriting those tests against the session routes. That
rewrite is part of the work order, so it is an allowed change to existing
tests. Until PR-09 is merged the old routes still hand out a link token
without the agreement, so invariants I2 and I10 are complete only at PR-09
([acceptance.md](acceptance.md)). No release is cut between PR-08 and
PR-09.

### New Plaid client methods

In `src/plaid/client.js`, and the fake:

- `createLinkToken({ accessToken?, addProducts?, hosted? })`, where
  `hosted` is `{ completionRedirectUri?, lifetimeSeconds }`. Returns
  `{ linkToken, expiration, hostedLinkUrl? }`. Callers that do not pass
  `hosted` (the old routes, until PR-09) get exactly today's behaviour.
- `getLinkSession(linkToken)` returning
  `{ started, finished, publicTokens: [], exit: { code, status } | null }`,
  hiding Plaid's response shape (including the deprecated `on_success`,
  read only if `results` is absent).

## If one token cannot serve both ways

Only if V3 shows the in-page SDK rejects a link token created with
`hosted_link`: create in-page tokens without it, and make the fallback to a
new tab end the in-page session (`expired`) and start a hosted one. The
one-current-session rule, the limit check and every other rule stay the
same. Record the finding here before changing the code.

## Tests required

All offline with the fake client and an injected clock.

PR-08:

- New session, new-tab way: created, finished, exchanged once, stored and
  marked `linked` together, then synced.
- Every in-flight `new` Production session counts toward the limit from the
  moment it is created, whether or not anyone went to Plaid.
- Asking twice returns the same session; a nearly expired one is replaced
  only when there is room, and is still watched and counted.
- Falling back from the page to a new tab uses the same session and does
  not change the count.
- The poller and `complete` arriving together exchange exactly once.
- Browser never returns: the poller alone links the bank.
- Cancel, then the user finishes anyway: still `linked`.
- Expired without finishing: `expired`, nothing created.
- The user leaves Plaid with an error: the session stays `pending` with
  `lastExit` and plain-language help; a second attempt on the same session
  then links successfully.
- Plaid unreachable during the exchange: the session returns to `pending`
  with the token kept, and the next poll links the bank. The same when
  `complete` delivered the token and the page never comes back.
- The exchange keeps failing until the time runs out, and the exchange
  answers that the token is no longer valid: `failed` with
  `LINK_NOT_SAVED`; the Production count goes up by one; no connection row
  is left half-made.
- Another exchange error: `failed` with Plaid's code, and the Production
  count goes up by one.
- Checks that fail: errors from `/link/token/get` past the expiry do not
  make the session `expired`; an answered empty check does; unanswered
  until 30 minutes after `expires_at` gives `OUTCOME_UNKNOWN` with the
  count unchanged.
- A late report: `complete` with a public token for a session already
  `expired` or `OUTCOME_UNKNOWN` still links the bank inside the 30
  minutes, exactly once, and is refused after them.
- Startup and mode entry, one test per row of the table in H2.
- A reload while an exchange is under way (a new secret for the same
  client_id): the reload waits, the token is exchanged exactly once, and
  the connection is stored. A session cannot be created between the
  reload's check and its swap.
- Update mode syncs once per ended attempt, not once per poll.
- Update mode, both ways: no exchange call is ever made; the connection
  count is unchanged; status follows the sync result. A Reconnect session
  is not reused for "turn on interest rates".
- Production: refused without `acknowledgedSlot`, also when a session
  already exists; refused at the limit; `TRIAL_CONNECTION_LIMIT` from Plaid
  raises the stored count.
- Redirect address rejected by Plaid: retried without it.
- `LINK_IN_PROGRESS`: with a `new` Production session in flight, leaving
  `real` mode, removing Production keys and saving keys with another
  client_id are each refused with the time; saving a new secret for the
  same client_id is allowed; leaving practice mode with a Sandbox session
  in flight is allowed.
- An error from `/link/token/get` leaves the session pending.
- Replacing the runtime generation stops the old poller: no call to Plaid
  and no database use after the swap.
- No log line or diagnostics output contains a link token, a hosted
  address, a public token or an access token, and no response does except
  the one that hands a session to the page.
- The three old link routes and their tests are unchanged.

PR-00:

- The bank-name call failing after a successful exchange still leaves a
  stored, working connection.

PR-09:

- The link tests in `test/app.test.js` rewritten against the session
  routes: a new link, the limit, the agreement, Reconnect, "turn on
  interest rates", access tokens never leaving the server.
- The three old routes answer `404`.
- With the session routes absent (as in the live demo), `/api/status` says
  so and the demo build still passes.

Browser behaviour (the table in H3, the agree-then-open order and the
never-blocked link in H4) is checked by hand with the script in
[acceptance.md](acceptance.md), since the project has no browser test
runner.
