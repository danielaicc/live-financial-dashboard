# Linking banks with Plaid

Plaid is the service many finance apps use for the "connect your bank"
window. This dashboard can use it too, with **your own Plaid account and
keys**, so your bank data goes from Plaid straight to your own machine and
nowhere else.

Plaid is optional. Without it the dashboard works from bank files
([IMPORT.md](IMPORT.md)); you can add Plaid at any time.

## 1. Get your keys

1. Sign up at <https://dashboard.plaid.com/signup>. For yourself, choose the
   personal / trial option if it is offered. Plaid's plans and prices change;
   check what your plan includes before linking real banks.
2. Open <https://dashboard.plaid.com/developers/keys>. You need the
   **client_id** and the **Sandbox secret**.
3. Put them in your `.env` file. Either run `./setup.sh` again (it asks for
   them), or open `.env` in a text editor and fill in:

   ```
   PLAID_CLIENT_ID=your client_id
   PLAID_SECRET=your Sandbox secret
   PLAID_ENV=sandbox
   ```

4. Restart the app (`docker compose up -d` or stop and `npm start`).

Keep the keys on your machine. Don't paste them into a chat, an email or a
screenshot. If a key ever leaks, rotate it in the Plaid dashboard.

## 2. Try it in Sandbox

Sandbox uses Plaid's fake banks. It is free, unlimited, and never touches
real accounts or any plan limit.

1. Open the app. The badge at the top says **Sandbox: test data**.
2. Go to **Banks & sync → Add account**, pick any bank, and log in with
   username `user_good` and password `pass_good`.
3. Test accounts and transactions appear within a minute.

## 3. Switch to your real banks

1. In the Plaid dashboard, finish whatever it asks for to turn on
   **Production**, then copy your **Production secret**.
2. Edit `.env`:

   ```
   PLAID_SECRET=your Production secret
   PLAID_ENV=production
   ```

3. Restart. The badge now says **Real accounts**. Sandbox data stays in its
   own database file and does not appear here.
4. **Banks & sync → Add account**, find your bank, and log in.

After that the app pulls new data every 6 hours (change with
`SYNC_INTERVAL_HOURS`), and **Sync now** does it on demand. Plaid provides up
to about 2 years of history when a bank is first linked; for older history
use [bank files](IMPORT.md).

## Connection limits

Some Plaid plans, including the free trial plan at the time of writing, allow
a fixed number of real bank logins **for life**: removing a connection does
not give the slot back. To protect you from wasting them, set in `.env`:

```
PLAID_CONNECTION_LIMIT=10
```

(`.env.example` ships with 10.) The app then shows how many are used, asks
before each new one, and refuses to go over. Set it to `0` if your plan has
no such limit.

Tips:

- One connection is one login at one bank. A checking account and a credit
  card under the same login are **one** connection; select all the accounts
  you want when Plaid asks.
- If a bank later needs you to log in again, use **Reconnect** next to it.
  That repairs the existing connection and does not use a new one.
- Do all your experimenting in Sandbox.

## Interest rates (APR), minimum payment, due date

These come from Plaid's "Liabilities" data. New links ask for it up front. If
it is not enabled for your Plaid account, turn on the Liabilities product in
the Plaid dashboard; the app shows "Turn on interest rates" in Banks & sync when
a bank needs a one-time OK. Interest you were actually charged is always
shown either way, because it comes from your transactions.

## Banks that log in on their own website (OAuth)

Many large banks send you to their own site to approve access.

- On a computer this normally opens in a pop-up and just works. If nothing
  appears, allow pop-ups for the dashboard's address.
- On a phone, or when the pop-up is blocked, the bank needs to send you back
  to your dashboard. That requires an **https** address
  ([HOSTING.md](HOSTING.md)):
  1. In the Plaid dashboard, under **Developers → API → Allowed redirect
     URIs**, add your dashboard's address, for example
     `https://finance.example.com/`.
  2. Put the same address in `.env` as `PLAID_REDIRECT_URI=` and restart.
- Some banks also need Plaid to approve your Plaid account for them first.
  The Plaid dashboard lists these and their status.

## Other countries and languages

`PLAID_COUNTRY_CODES=US,CA` and `PLAID_LANGUAGE=en` in `.env` are passed to
Plaid Link. Amounts are shown as US dollars throughout the app for now.

## Troubleshooting

| What you see | What to do |
| --- | --- |
| Badge says **Bank files only** | No keys in `.env`, or the app was not restarted after adding them. |
| `INVALID_API_KEYS` | The secret does not match `PLAID_ENV`. Sandbox needs the Sandbox secret; production needs the Production secret. |
| "Could not load Plaid" | An ad blocker or network filter is blocking `cdn.plaid.com`. Allow it for your dashboard. |
| A bank shows **Needs login** | Click **Reconnect**. It does not use a new connection. |
| Transactions missing right after linking | Plaid gathers history over a few minutes. The app syncs again after 1 and 5 minutes, or click **Sync now**. |
| "All N Plaid connections on your plan are used" | You reached `PLAID_CONNECTION_LIMIT`. Import files for further banks, or change the limit if your plan allows more. |
