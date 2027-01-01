# Connect your banks with SimpleFIN

SimpleFIN is a separate service that keeps your accounts up to date. You link
your banks on its site, copy one token, and paste it into the dashboard. There
are no developer keys, no files to edit and nothing to restart.

## Which way is right for me?

You can use more than one, and change your mind later.

| | Bank files | SimpleFIN | Plaid |
| --- | --- | --- | --- |
| **Cost** | Free | $1.50 a month or $15 a year plus tax, paid to SimpleFIN | Free Trial plan for up to 10 bank logins |
| **Setup** | None | Sign up and paste one token | A developer account and keys, then wait for approval ([guide](PLAID.md)) |
| **Updates** | When you add a file | By itself, about once a day | By itself, every few hours |
| **Banks** | Any bank that lets you download | Most US and Canadian banks, cards, loans and brokerages, up to 25 | Most US banks |
| **Card interest rates and due dates** | No | No | Yes, for many cards |
| **Who else sees the data** | Nobody | SimpleFIN, and any service it uses to reach your banks | Plaid |

Prices and limits were checked on SimpleFIN's site in December 2026.

## Set it up

1. Open **Banks & sync** and choose **Open SimpleFIN**. Make an account there
   and add your banks. You sign in to each bank there, so this dashboard never
   sees a bank password.
   [Check that your banks are covered](https://beta-bridge.simplefin.org/search-institutions)
   before you pay.
2. On SimpleFIN's site, add this dashboard as a new app and copy the **setup
   token**. Each token works once.
3. Paste it into **Banks & sync** and press **Connect**.
4. Say what each account is. SimpleFIN doesn't tell us whether an account is a
   checking account or a card, so the dashboard guesses and you check.

**Already using bank files?** Pick your existing account instead of adding a
new one. Its history, corrections and notes stay, and a transaction you already
have (same amount, within three days) is not added again. You can also go on
adding files to it.

**Already using Plaid?** An account that looks like one Plaid brings in starts
as **Leave it out**, so it isn't counted twice.

## Good to know

- **How often:** SimpleFIN gets new data from most banks about once a day and
  allows about 24 requests a day. The dashboard uses at most 20, and asking
  again within half an hour does nothing.
- **How far back:** about six months at first, if the bank gives that much.
  Many give three. **Pull history** tries for a year.
- **Cards:** SimpleFIN doesn't send interest rates, credit limits or due dates.
  You can add due dates yourself on the Calendar.
- **Investments:** you get each account's total value, and what it holds when
  the bank shares that. If yours doesn't, add a file or type it in on the
  Investments page.
- **Points and miles** are left out, because they aren't money.
- **A card shows what you owe as money you have?** Open **Choose accounts** and
  tick "is what I owe".

## If something stops working

| You see | Do this |
| --- | --- |
| This setup token was already used | Make a new one on SimpleFIN's site and paste it. If you never used the first one, remove it there too. |
| SimpleFIN needs a new setup token | The connection was removed on SimpleFIN's side. Paste a new token. Your accounts and history stay. |
| A bank needs you to sign in again | Sign in to that bank on SimpleFIN's site. The other banks keep updating. |
| Your SimpleFIN subscription has ended | Renew it on SimpleFIN's site. |

**To stop:** choose **Disconnect** in Banks & sync and keep or delete the
history. Then remove the app on SimpleFIN's site, and cancel your subscription
there if you no longer want it.

## Safety

SimpleFIN only gives read access: it can't move money. The token is swapped for
a private access address, which is kept in `data/settings.json` with your other
keys (on Cloudflare, in your own Worker's storage). It is never shown again,
logged, or put in a backup or a diagnostics file. The dashboard only sends it to
SimpleFIN's own servers.

## For developers

`src/providers/simplefin.js` is the only file that talks to SimpleFIN. It turns
answers into the plain shape that `src/services/bankFeeds.js` saves, so another
service like it needs one file with the same functions. Tests use
`test/fake-simplefin.js` and never go online.

SimpleFIN's server also sends an undocumented `holdings` list for some
investment accounts (symbol, shares, cost basis and market value). It is not in
the [protocol](https://www.simplefin.org/protocol.html), so it may change. `readHoldings`
skips any row it can't read, and a missing list changes nothing.
