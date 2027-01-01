# Security

This app handles bank access tokens and personal financial data on the
machine of whoever runs it, so security reports are taken seriously.

## Reporting a vulnerability

**Please do not open a public issue for a security problem.**

Report it privately through GitHub: open the repository's **Security** tab
and click **Report a vulnerability**. That starts a private conversation
with the maintainer.

Please include what you found, how to reproduce it, and what an attacker
could do with it. Never include real keys, passwords or financial data in a
report; made-up values are enough.

This is a volunteer project with no bug bounty. You will get an
acknowledgement as soon as the maintainer is able, and credit in the fix if
you would like it.

## What is in scope

- Getting past the password sign-in, or reading data without signing in
- Reading the database, Plaid keys, the SimpleFIN access address, bank access tokens or the password
  through the web app or the AI (MCP) server
- Making the AI (MCP) server change anything by itself: see "What AI apps can
  do" below
- Getting text from a bank, shop, file or note to an AI app without the « »
  label, or with a way out of it (see `src/mcp/untrusted.js`)
- A crafted bank file (CSV, QFX, OFX, PDF) that does more than import rows
- The weekly backup or watched folder reading, replacing or deleting any file
  it should not, or choosing a folder from another device without a recent
  sign-in
- Cross-site attacks against a signed-in browser

## What AI apps can do

An AI app you connect can **read** your finances. That is all, unless you turn
on **Let AI apps suggest changes** (Banks & sync, Connect an AI app). It is off
by default.

With it on, an AI app can also **save a suggestion**: a new category, shop
name or note for transactions, or an "always do this" rule. The promise is:

- A suggestion changes nothing until you approve it in the dashboard, where
  you see the before and after. You can undo what you approved.
- An AI app cannot approve its own suggestion. Its access works on the AI
  address (`/mcp`) only, and approving needs the dashboard's own sign-in.
- What you approve is what you saw. A suggestion cannot be edited after it is
  saved, and a transaction that changed since then is left alone.
- No AI app can move money, delete anything, or read or change passwords,
  bank keys or settings, with or without your approval.

Any way around one of these is a vulnerability, so please report it. That
includes text in a bank transaction that gets something changed without your
approval. Text that only persuades an AI app to make a bad suggestion is the
reason approval exists, so read a suggestion before you approve it.

One limit: on the computer that runs the dashboard, if you open it without a
password, any program on that computer can open it too, including an AI app
that can control your browser or run commands. Set a password and turn on
`REQUIRE_LOGIN=true` in `.env` if you use one.

## What users are responsible for

The app runs on your own machine, so these are yours to protect:

- the `.env` file (Plaid keys and password) and the `data/` folder or Docker
  volume (the database, which contains bank access tokens)
- backups of those files, and the file you download when moving to another copy
  (it holds your bank keys too, locked only by your passphrase; delete it after
  the move)
- the computer or server itself, and anything you put in front of it (a
  tunnel, a reverse proxy, a firewall)

See "Privacy and safety" in the [README](README.md) and
[docs/HOSTING.md](docs/HOSTING.md) for the safe ways to make it reachable
from other devices.

## Supported versions

Only the latest version on the `main` branch receives fixes.
