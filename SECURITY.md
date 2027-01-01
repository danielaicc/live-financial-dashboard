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
- Making the AI (MCP) server change data (it is meant to be read-only)
- Getting text from a bank, shop, file or note to an AI app without the « »
  label, or with a way out of it (see `src/mcp/untrusted.js`)
- A crafted bank file (CSV, QFX, OFX) that does more than import rows
- The weekly backup or watched folder reading, replacing or deleting any file
  it should not, or choosing a folder from another device without a recent
  sign-in
- Cross-site attacks against a signed-in browser

## What users are responsible for

The app runs on your own machine, so these are yours to protect:

- the `.env` file (Plaid keys and password) and the `data/` folder or Docker
  volume (the database, which contains bank access tokens)
- backups of those files
- the computer or server itself, and anything you put in front of it (a
  tunnel, a reverse proxy, a firewall)

See "Privacy and safety" in the [README](README.md) and
[docs/HOSTING.md](docs/HOSTING.md) for the safe ways to make it reachable
from other devices.

## Supported versions

Only the latest version on the `main` branch receives fixes.
