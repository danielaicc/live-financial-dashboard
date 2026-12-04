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
| Plaid calls webhooks "the primary means" of delivery and names `/link/token/get` as the alternative. | plaid.com/docs/link/hosted-link |
| `hosted_link.completion_redirect_uri` sends the browser somewhere when the session ends, whether it succeeded or not. | same |
| The in-page SDK on desktop and mobile web opens the bank in a pop-up or new tab and works without a redirect address. In-app browsers ("webviews") often cannot open pop-ups and do need one. | plaid.com/docs/link/oauth |
| A redirect address must be https in Production, have no query string, and be registered in Plaid's dashboard. | SDK `LinkTokenCreateRequest.redirect_uri` |
| In-page events include `OPEN_OAUTH`, `CLOSE_OAUTH`, `FAIL_OAUTH`, `HANDOFF` (success) and `EXIT`. | plaid.com/docs/link/web |
| Update mode: pass the connection's `access_token`; such a link token lasts 30 minutes; no new public token is produced. | SDK `LinkTokenCreateRequest`, `LinkTokenCreateResponse` |

**Not confirmed, check with real Sandbox keys before building on it**
(these are items V1 to V4 in [acceptance.md](acceptance.md)):

- V1. Whether Plaid accepts an `http://localhost…` value for
  `completion_redirect_uri`. The design does not depend on it.
- V2. What `/link/token/get` returns for a finished **update mode** hosted
  session. The design does not depend on it either (see H6).
- V3. That the in-page SDK really does accept a link token created with
  `hosted_link` (documented, see above), and whether `/link/token/get` then
  reports that in-page session's result. The first half is assumed by H1;
  if it turns out false, see "If one token cannot serve both ways". The
  second half is a bonus only.
- V4. Any rate limit on `/link/token/get`. The polling below is slow enough
  to be safe either way.

## Decisions

### H1. Every link is a session the server tracks, and one session works both ways

A new table records each attempt, so the server always knows what is in
flight and can finish it without the browser.

Every link token is created with `hosted_link`, so a session has **both** a
link token (for opening Plaid in the page) and a hosted address (for opening
it in a new tab). Falling back from one to the other is the same session:
no second token, no second count against the limit.

`src/db/migrations/006_link_sessions.sql`:

```sql
CREATE TABLE link_sessions (
  id                   TEXT PRIMARY KEY,       -- random, the only handle the browser keeps
  environment          TEXT NOT NULL,          -- 'sandbox' | 'production'
  kind                 TEXT NOT NULL,          -- 'new' | 'update'
  connection_id        INTEGER REFERENCES connections(id) ON DELETE SET NULL,  -- for 'update'
  link_token           TEXT,                   -- cleared when the session ends
  hosted_url           TEXT,                   -- cleared when the session ends
  status               TEXT NOT NULL DEFAULT 'pending',
  opened_at            TEXT,                   -- set when the user actually goes to Plaid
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
CREATE INDEX link_sessions_pending ON link_sessions (status, environment);
```

Statuses: `pending`, `exchanging`, and the final ones `linked`, `repaired`,
`expired` and `failed`.

A session lasts as long as its link token. Leaving Plaid without finishing
does **not** end it: Plaid allows several attempts on one token, so the
exit is recorded (`last_exit_code`, `last_exit_at`) and the session stays
`pending`. That is what lets the user try again, or switch from the page to
a new tab, without a new session.

Rules:

- `id` is 128 random bits, base64url.
- **At most one pending `new` session per environment, and one pending
  `update` session per connection.** Asking for a session returns the
  pending one if it has at least 5 minutes left; otherwise a fresh one is
  made and the old one is left to run out (still watched, see H2).
- A session is **opened** when the user actually goes to Plaid: the page
  reports it at the click (`…/opened`, sent with `keepalive` so it survives
  the new tab opening). Only opened sessions count toward the connection
  limit and hold up a mode change.
- Moving out of `pending` is a guarded update
  (`UPDATE … SET status='exchanging' WHERE id=? AND status='pending'`), so a
  token is exchanged exactly once even if the poller and a browser request
  arrive together.
- `link_token` and `hosted_url` are set to `NULL` when a session reaches a
  final status. Rows older than 30 days are deleted at startup.
- Lifetime: `hosted_link.url_lifetime_seconds` of 1800 (30 minutes), for
  both kinds.

### H2. The server finishes sessions by itself

`src/services/linkSessions.js` runs a poller over pending sessions in the
current mode:

- **Opened** sessions: `/link/token/get` every 5 seconds for the first 3
  minutes, then every 15 seconds, until Plaid reports the session finished
  or `expires_at` plus one minute passes (one last check, then `expired`).
- **Never-opened** sessions: one check when they expire, as insurance.
- A browser request to "check now" triggers an immediate check (at most one
  every 2 seconds per session).
- An error from `/link/token/get` is not a failure of the session; it stays
  `pending` and is tried again.
- Finished with `item_add_results`: for each public token, exchange it,
  store the connection **immediately** (H5), sync it, schedule the follow-up
  syncs (`afterLink`), then mark `linked`.
- An attempt that ended in `exit` with no results: record the exit and stay
  `pending`. The page shows why (plain-language help for the code) and
  offers to try again or to open Plaid in a new tab.
- Out of time with nothing linked: `expired`.
- The exchange itself fails: `failed`, with Plaid's code.
- **Cancel never abandons a session.** "Cancel" in the page sets
  `cancel_requested` and stops the page waiting. The poller keeps watching
  until the session runs out; if the user finishes in the forgotten tab
  anyway, the connection is still saved and they are told. A slot Plaid has
  counted is never thrown away.
- At startup, pending sessions that have not expired are resumed.
- `runtime.reload()` refuses to change mode while an **opened** `new`
  Production session is pending (architecture D5).

The page's own report of success (`…/complete`, with the public token the
in-page SDK hands over) goes through the same guarded exchange. Whichever
arrives first, the poller or the page, does the work; the other finds the
session already done. If Plaid does not report in-page sessions through
`/link/token/get` (V3), the page's report is simply the one that arrives.
The page retries its report three times a few seconds apart and holds the
public token only in memory.

The clock and the timer are injected, so tests drive the poller by calling
`tick()`.

### H3. Which way to open Plaid

The page chooses which way to try first.

| Situation | Tries first |
| --- | --- |
| A phone or tablet; a dashboard pinned to the home screen (`display-mode: standalone`); a known in-app browser; a plain `http://` address that is not `localhost` | **Plaid in a new tab** (the session's hosted address) |
| A desktop browser on `https://…` or `http://localhost` | **Plaid in the page** (the session's link token, as today) |
| Setting `plaid.linkMode` is `hosted` or `embedded` (or `PLAID_LINK_MODE` in the environment) | What it says |

From the in-page way, the page offers the new-tab way, for the **same
session**, in every case where something may have gone wrong:

- the Plaid script fails to load (an ad blocker, a filtered network);
- `onExit` arrives with an error;
- `FAIL_OAUTH`, or `OPEN_OAUTH` followed by `CLOSE_OAUTH` or `EXIT`: "Your
  browser may have blocked the bank's sign-in window. **Open Plaid in a new
  tab instead**";
- always, as a small link under the confirmation dialog's main button.

Nothing fails silently: every exit either succeeds or shows a next step.

### H4. Opening the new tab so it is never blocked

The session is requested **before** the click that opens it: when the
confirmation dialog appears (real banks) or the Add account button is
pressed (practice mode). The control that opens the new tab is then a real
link:

```html
<a href="{hosted address}" target="_blank" rel="noopener">Continue to Plaid</a>
```

A click on a real link is never treated as a pop-up. Do not call
`window.open` after waiting for a network request; browsers block that.

After the click the page shows "Finish in the Plaid tab. This page updates
by itself.", with **Check now** and **Cancel**. It asks the server for the
session's status every 3 seconds while visible, and immediately when the
tab becomes visible again. Final statuses show the same success and failure
messages the in-page way shows today.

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
Whenever an attempt ends for any reason, or the page says the in-page
window closed, the server runs `syncConnection` with `forceLiabilities` and
reports **that** result. If the bank still needs a login, the sync says so.
Status becomes `repaired` when the sync succeeds; otherwise the session
stays `pending` so the user can try again until it runs out.

### H7. No redirect address in any default path

With H3, nobody needs `PLAID_REDIRECT_URI` to link from a phone. It stays
supported for people who already use it:

- If a redirect address is configured (environment or `settings.json`),
  link tokens include it and the existing resume logic (`oauth_state_id`,
  `public/app.js:1737`) stays.
- Under an "Advanced" heading in the wizard, when the dashboard has a known
  https address (`WEB_PUBLIC_URL`, or the address a cloud host reports), the
  app shows the exact value to register at Plaid (that address followed by
  `/`), a link to Plaid's page, and a switch "I have added it". Turning it
  on saves `plaid.redirectUri`.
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

Behind the sign-in guard and architecture D10. `no-store` responses.

| Route | Body | Returns |
| --- | --- | --- |
| `POST /api/link/sessions` | `{ connectionId?, addProducts?, acknowledgedSlot? }` | `{ sessionId, expiresAt, linkToken, url }`. With `connectionId` it is an `update` session. Returns the existing pending session when one qualifies (H1). |
| `POST /api/link/sessions/:id/opened` | | Marks the session opened |
| `GET /api/link/sessions/:id` | | `{ status, kind, connectionId?, sync?, lastExit?: { at, code, help }, help? }` |
| `POST /api/link/sessions/:id/check` | | Same, after an immediate check |
| `POST /api/link/sessions/:id/complete` | `{ publicToken? }` | In-page way: the page reports success. `new`: exchange (once) and sync. `update`: sync. |
| `POST /api/link/sessions/:id/cancel` | | Sets `cancel_requested` |

Only the first route ever returns a link token or a hosted address.

Asking for a `new` session in Production checks, in this order: Plaid is
on; `acknowledgedSlot` is `true` (else `409 SLOT_ACK_REQUIRED`); a pending
session qualifies for reuse (return it); connections used plus opened
pending `new` sessions is below the limit (else `409`: today's message when
all are used, or "a bank connection is still in progress; finish it in the
Plaid tab or wait a few minutes" when the last slot is held by a session
about to run out).

The three existing routes (`/api/link/token`, `/api/link/exchange`,
`/api/link/repaired`) keep working exactly as they do now, implemented on
top of sessions, so the current tests pass unchanged. The page stops using
them in PR-09; they can be removed in a later release.

New Plaid client methods (`src/plaid/client.js`, and the fake):

- `createLinkToken({ accessToken?, addProducts?, hosted? })`, where
  `hosted` is `{ completionRedirectUri?, lifetimeSeconds }`. Returns
  `{ linkToken, expiration, hostedLinkUrl? }`.
- `getLinkSession(linkToken)` returning
  `{ started, finished, publicTokens: [], exit: { code, status } | null }`,
  hiding Plaid's response shape (including the deprecated `on_success`,
  read only if `results` is absent).

## If one token cannot serve both ways

Only if V3 shows the in-page SDK rejects a link token created with
`hosted_link`: create in-page tokens without it, and make the fallback to a
new tab end the in-page session (`expired`) and start a hosted one. The
one-pending-session rule, the limit check and every other rule stay the
same. Record the finding here before changing the code.

## Tests required

All offline with the fake client and an injected clock.

- New session, new-tab way: created, opened, finished, exchanged once,
  synced, `linked`; the connection limit counts it once it is opened.
- Asking twice returns the same pending session; a nearly expired one is
  replaced and still watched.
- Falling back from the page to a new tab uses the same session and does
  not change the pending count.
- The poller and `complete` arriving together exchange exactly once.
- Browser never returns: the poller alone links the bank.
- Cancel, then the user finishes anyway: still `linked`.
- Expired without finishing: `expired`, nothing created.
- The user leaves Plaid with an error: the session stays `pending` with
  `lastExit` and plain-language help; a second attempt on the same session
  then links successfully.
- The exchange fails: `failed`, and no connection row is left half-made.
- Restart with a pending session: resumed and completed.
- Update mode, both ways: no exchange call is ever made; the
  connection count is unchanged; status follows the sync result.
- Production: refused without `acknowledgedSlot`; refused at the limit;
  `TRIAL_CONNECTION_LIMIT` from Plaid raises the stored count.
- Redirect address rejected by Plaid: retried without it.
- `runtime.reload()` refuses a mode change while an opened new Production
  session is pending, and allows it when the only pending session was never
  opened.
- An error from `/link/token/get` leaves the session pending.
- PR-00: the bank-name call failing after a successful exchange still
  leaves a stored, working connection.
- No log line or diagnostics output contains a link token, a hosted
  address, a public token or an access token, and no response does except
  the one that hands a session to the page.

Browser behaviour (the mode table in H3, the never-blocked link in H4) is
checked by hand with the script in [acceptance.md](acceptance.md), since the
project has no browser test runner.
