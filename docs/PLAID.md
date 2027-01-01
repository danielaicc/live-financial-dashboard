# Linking banks with Plaid

Plaid is the service many finance apps use for the "connect your bank"
window. This dashboard can use it too, with **your own Plaid account and
keys**, so your bank data goes from Plaid straight to your own machine and
nowhere else.

Plaid is optional. Without it the dashboard works from bank files
([IMPORT.md](IMPORT.md)); you can turn Plaid on at any time without losing
anything you already imported.

You set everything up inside the dashboard on **Banks & sync** — no `.env`
editing and no restarting the app.

![Plaid setup wizard on Banks & sync](screenshots/plaid-wizard.png)

## 1. Create a Plaid account and paste your Sandbox keys

1. Open the dashboard and go to **Banks & sync**.
2. Create a free account at <https://dashboard.plaid.com/signup> and verify
   your email address.
3. Open <https://dashboard.plaid.com/developers/keys>, copy your
   **client_id** and **Sandbox secret**, and paste them into **Step 3** on
   **Banks & sync**.
4. Click **Check and save**. The dashboard checks your keys with Plaid and
   runs a quick automatic self-test against Plaid's test bank (writing
   nothing to your real data), then clears the secret box.

Keep your keys private. Never paste them into a chat, an email or a
screenshot. Keys saved in the app are stored privately in
`data/settings.json` (readable only by your user).

## 2. Optional: try a pretend bank in Practice mode

Once Step 3 passes, **Step 4** lets you click **Switch to practice mode** to
try linking Plaid's fake test banks safely:

- A **Practice mode** banner stays at the top of the app with a **Back to my
  real data** button.
- Click **Add account**, pick any bank, and sign in with username
  `user_good` and password `pass_good`.
- Practice data lives in its own separate database file
  (`data/finance-sandbox.db`), never touches your real data, and never counts
  against any Plaid limit.

## 3. Get approved for real banks — Trial plan (free)

For personal use, Plaid's free **Trial plan** allows up to **10 real bank
logins for life** (removing a connection does not give the slot back) and
includes **Transactions** and **Liabilities** (credit card interest rates and
due dates).

1. Open <https://dashboard.plaid.com/trial-plan> and fill in the form for
   your own personal finances. Ask for **Transactions** and **Liabilities**.
2. Once Plaid approves your account, a **Production secret** appears on
   <https://dashboard.plaid.com/developers/keys>.
3. Paste your **Production secret** into **Step 6** on **Banks & sync** and
   click **Check and save**.
4. In **Step 7**, pick **Trial plan**, choose **Make a backup now** (or skip
   explicitly), tick the lifetime-limit box, and click **Turn on real banks**.
5. Click **Add account** to link your first real bank.

### Making the 10 Trial connections go further

- **One login = one connection.** A checking account, savings account and
  credit card under the same bank login count as **one** connection. Select
  every account you want when Plaid asks.
- **Repairing never uses a new connection.** If a bank asks you to sign in
  again, click **Reconnect** next to it on **Banks & sync** instead of
  adding it again.
- **Check Plaid's own count** on your
  [Plaid homepage](https://dashboard.plaid.com/overview). The dashboard shows
  how many real connections this install has used (`This dashboard has used N
  of 10`); Plaid's own total can be higher if you linked banks from another
  app or an earlier copy of this one.
- **Keep experimenting in Practice mode.** You can switch to Practice mode
  and back at any time from **Banks & sync**.
- **Bank files are unlimited.** Import CSV or QFX/OFX files for any bank you
  prefer not to use a Plaid slot on ([IMPORT.md](IMPORT.md)).

## 4. Paid plan path (optional)

If you need more than 10 lifetime bank logins or already have a paid Plaid
plan:

1. In Plaid's dashboard, request Production access and name **both**
   **Transactions** and **Liabilities** in the form; Production access is
   kept only for the products you ask for.
2. Complete the
   [compliance centre](https://dashboard.plaid.com/settings/company/compliance?tab=companyProfile):
   application display information, company information, the Master Services
   Agreement, and the security questionnaire. Submit the questionnaire early;
   review takes time.
3. Add billing details. Transactions and Liabilities are charged per linked
   bank login from then on.
4. Most banks become available within hours; some (Plaid names Fidelity and
   Charles Schwab) take longer. Check the
   [bank access status page](https://dashboard.plaid.com/activity/status/oauth-institutions).
5. Your keys do not change. Choose **Paid plan** in **Step 7** (or switch
   from **Manage Plaid keys & setup steps**) so the dashboard stops counting
   toward 10.

## Interest rates (APR), minimum payment and due date

These come from Plaid's **Liabilities** product. Every new bank link asks for
it automatically. If Liabilities is not turned on for your Plaid account yet,
new links still succeed without it, and once you enable Liabilities in your
Plaid Dashboard, the next link picks it up automatically. For banks linked
earlier, **Banks & sync → Interest rates (APR)** shows a **Turn on interest
rates** button (a one-time OK that does **not** use a new connection).
Interest you were actually charged is always shown either way because it
comes from your transactions.

## Investments

What your brokerage and retirement accounts hold comes from Plaid's
**Investments** product. On a paid plan Plaid charges for it every month, for
each bank login, so it is off until you press **Get it from my bank** on the
Investments page and agree. Plaid keeps charging until that bank is removed
from the dashboard. You may first need to request Investments in your Plaid
Dashboard. A file from your broker, or typing holdings in, costs nothing.

## Banks that log in on their own website (OAuth) and linking from a phone

Many large banks send you to their own website to approve access. **No redirect
address is needed by default:**

- On a **phone, tablet, home-screen app, in-app browser, or plain `http://`
  address**, the dashboard automatically opens Plaid in a new tab (Hosted
  Link). Plaid handles the bank's own sign-in in that tab and returns to a
  confirmation page that checks the status and tells you to go back to your
  dashboard tab.
- On a **desktop computer** over `https://` or `http://localhost`, Plaid opens
  in the page. If a pop-up blocker or ad blocker stops it, the dashboard offers
  **Open Plaid in a new tab instead** for the same link session — no extra
  connection slot is used.
- You can change how Plaid opens at any time under **Banks & sync → Advanced**
  (or via `PLAID_LINK_MODE=auto|hosted|embedded`). If you prefer in-page OAuth
  on a public `https://` address, **Advanced** also shows the exact optional
  redirect address to add under <https://dashboard.plaid.com/developers/api>
  (**Allowed redirect URIs**).
- After Trial or Production approval, some OAuth banks take 1 to 2 days to
  become available. Check the
  [bank access status page](https://dashboard.plaid.com/activity/status/oauth-institutions).

## Troubleshooting

The dashboard explains Plaid errors in plain language on **Banks & sync**.
If you need to ask for help, open **Banks & sync → Open diagnostics** and
click **Copy** or **Download** for a safe plain-text support bundle (it
leaves out secrets, passwords, tokens, bank and account names, amounts, file
paths and device addresses).

| What you see | What to do |
| --- | --- |
| "That is your Production secret" / "That is your Sandbox secret" | Paste the secret labelled for the step you are on from <https://dashboard.plaid.com/developers/keys>. |
| "Plaid did not recognise those keys" | Copy both `client_id` and `secret` again and check they are not swapped or cut off. |
| "Your Plaid account is not approved for real banks yet" | Finish the Trial plan application at <https://dashboard.plaid.com/trial-plan> and wait for a Production secret to appear. |
| "Could not load Plaid" | Click **Open Plaid in a new tab instead**, or allow `cdn.plaid.com` in your ad blocker. |
| A bank shows **The bank needs you to sign in again** | Click **Reconnect**. It does not use a new connection. |
| A bank shows **The bank shared no accounts** | Click **Reconnect** and select the accounts you want to share. |
| Transactions missing right after linking | Plaid gathers history over a few minutes. The app syncs again after 1 and 5 minutes, or click **Sync now**. |
| "You have used all the bank connections on Plaid's Trial plan" | Import bank files ([IMPORT.md](IMPORT.md)) for additional banks, or upgrade your Plaid plan and switch to **Paid plan** in **Banks & sync**. |
| Anything else | Open **Banks & sync → Open diagnostics**, copy the support bundle, and share it when asking for help. |

## Advanced: setting keys in `.env` or host environment variables

You do not need `.env` to use Plaid — the in-app wizard handles it without
restarting. If you prefer to manage keys in `.env` or in a cloud host's
environment variables instead, set:

```sh
PLAID_CLIENT_ID=your_client_id
PLAID_SECRET=your_sandbox_or_production_secret
PLAID_ENV=sandbox          # or production
PLAID_CONNECTION_LIMIT=10  # 0 for no limit on a paid plan
```

When both `PLAID_CLIENT_ID` and `PLAID_SECRET` are set in the environment,
those values take precedence and the **Banks & sync** wizard switches to a
read-only view until you remove them from the environment.

Optional environment settings: `PLAID_COUNTRY_CODES=US,CA`,
`PLAID_LANGUAGE=en`, `PLAID_LINK_MODE=auto` (`auto`, `hosted`, or `embedded`),
and (only for optional in-page OAuth over https)
`PLAID_REDIRECT_URI=https://your-address/`.
Amounts are displayed in US dollars throughout the app for now.
