# Ways to host your dashboard

Pick where it runs, then (if you want) how you reach it from other devices.
Run `./setup.sh` first if you use Docker or need a password for other devices;
on your own computer with Node.js, `npm install` and `npm start` (or
`node src/cli/launch.js`) work with no `.env` file, and Plaid keys are set
inside **Banks & sync** once the dashboard opens.

| I want to... | Do this |
| --- | --- |
| Just use it on my own computer | [A. On your computer](#a-on-your-computer-nodejs) or [B. Docker](#b-docker) |
| Keep it running all the time | [C. Always on](#c-keep-it-running-all-the-time) |
| Open it from my phone or laptop | [D. From other devices](#d-open-it-from-other-devices) |
| Put it on a cloud server | [E. A cloud server](#e-a-cloud-server-vps) |

Whatever you choose, the rule is the same: on the computer it runs on, the
app answers at `http://localhost:3000`. As soon as it can be reached from
anywhere else, every page asks for your password (`APP_PASSWORD` in `.env`).

## A. On your computer (Node.js)

Needs [Node.js 22+](https://nodejs.org).

```sh
./setup.sh
npm install
npm start
```

Open http://localhost:3000. No password is asked, because only this computer
can reach it. Stop with **Control C**. Your data is in the `data/` folder.

To update later: `./update.sh` (see [UPDATING.md](UPDATING.md)).

## B. Docker

Needs [Docker](https://docs.docker.com/get-docker/). Nothing else to install.

```sh
./setup.sh
docker compose up -d --build
```

Open http://localhost:3000 and sign in with the password from setup. It
restarts by itself when the computer restarts.

```sh
docker compose logs -f                        # see what it is doing
docker compose down                           # stop (data is kept)
./update.sh                                   # update (see UPDATING.md)
docker compose exec -u node dashboard npm run status  # balances and counts
```

Prefer not to download the code? Start the ready-made image, for Intel/AMD and
ARM computers, with a password of your own (12 or more characters):

```sh
docker run -d --name finance-dashboard --restart unless-stopped \
  -p 127.0.0.1:3000:3000 -v finance-data:/app/data \
  -e APP_PASSWORD='choose-a-long-password' \
  ghcr.io/danielaicc/live-financial-dashboard:latest
```

Your data is in the Docker volume `finance-data`. After changing `.env`, run
`docker compose up -d` again to apply it.

## C. Keep it running all the time

Automatic syncing only happens while the app is running.

- **Docker:** already done (`restart: unless-stopped`).
- **macOS:** `npm run service:install` starts it now and at every login
  (`service:status`, `service:uninstall`). In System Settings, stop the Mac
  from sleeping if you want it reachable around the clock.
- **Linux (systemd):** save this as
  `/etc/systemd/system/finance-dashboard.service`, with your own user name
  and folder:

  ```ini
  [Unit]
  Description=Personal Finance Dashboard
  After=network-online.target

  [Service]
  User=YOUR_USER
  WorkingDirectory=/home/YOUR_USER/live-financial-dashboard
  ExecStart=/usr/bin/env node src/server.js
  Restart=always
  RestartSec=10

  [Install]
  WantedBy=multi-user.target
  ```

  Then `sudo systemctl enable --now finance-dashboard`.
- **Windows:** use Docker Desktop (option B).

## D. Open it from other devices

All of these keep the app on your own machine. They differ in who can reach
the sign-in page.

### D1. Tailscale, private to your own devices (recommended)

[Tailscale](https://tailscale.com) is a free private network between your
devices. Only devices signed in to your Tailscale account can even see the
dashboard.

1. Install Tailscale on the host computer and on your phone or laptop, and
   sign in to the same account on each.
2. On the host, share the dashboard's password-protected port inside your
   private network, with https:

   ```sh
   tailscale serve --bg 3200
   ```

   It prints an address like `https://my-computer.example.ts.net`.
3. Put that address in `.env` and restart the app:

   ```
   WEB_PUBLIC_URL=https://my-computer.example.ts.net
   ```

4. Open the address on your phone and sign in.

### D2. Tailscale Funnel, reachable from any browser

Same as D1, but with `tailscale funnel --bg 3200` instead of `serve`. The
address then works from any device without Tailscale installed, which also
means anyone on the internet can reach your sign-in page. Your password and
the rate limit are what protect it.

### D3. Cloudflare Tunnel

Needs a domain managed by Cloudflare (a free account is enough).

1. Install `cloudflared` and create a tunnel in the Cloudflare Zero Trust
   dashboard (Networks → Tunnels), following its instructions for your
   system.
2. Add a public hostname, for example `finance.example.com`, pointing to
   `http://localhost:3200`.
3. Set `WEB_PUBLIC_URL=https://finance.example.com` in `.env` and restart.

Adding a Cloudflare Access policy in front (for example, only your email
address) is a good extra lock.

### D4. Your home network only

No https, so only do this on a network you trust. The password travels
unencrypted between your devices and the host.

- **Node.js:** in `.env` set `HOST=0.0.0.0` and
  `ALLOWED_HOSTS=192.168.1.20` (the host computer's address on your network).
- **Docker:** in `docker-compose.yml` change `"127.0.0.1:3000:3000"` to
  `"3000:3000"`, and set `ALLOWED_HOSTS=192.168.1.20` in `.env`.

Restart, then open `http://192.168.1.20:3000` from another device.

### Which port is which

| Port | What | Password |
| --- | --- | --- |
| 3000 (`PORT`) | The dashboard on the host itself | Only when `HOST` is not `127.0.0.1` (always in Docker) |
| 3200 (`WEB_PUBLIC_PORT`) | The same dashboard for tunnels and proxies; on only when `WEB_PUBLIC_URL` is set | Always |
| 3100 (`MCP_PORT`) | AI apps, only when turned on ([MCP.md](MCP.md)) | Always |

Point tunnels and proxies at **3200**, never at 3000.

## E. A cloud server (VPS)

Want a host that sets everything up for you instead (Render, Railway,
Fly.io)? See [CLOUD.md](CLOUD.md). This part is for a server you manage.

Any small Linux server works. Remember your bank data will live on that
server: keep it updated, use SSH keys, and turn on its firewall.

1. Install Docker, clone the repo, run `./setup.sh`.
2. Point a domain (for example `finance.example.com`) at the server.
3. Set `WEB_PUBLIC_URL=https://finance.example.com` in `.env`.
4. `docker compose up -d --build`
5. Put a web server in front for https. With [Caddy](https://caddyserver.com),
   which gets the certificate by itself, the whole `/etc/caddy/Caddyfile` is:

   ```
   finance.example.com {
       reverse_proxy 127.0.0.1:3200
   }
   ```

   Then `sudo systemctl reload caddy`.
6. Open only ports 80 and 443 (and SSH) in the firewall. The compose file
   publishes the app's own ports on the server's localhost only, so they are
   not reachable from outside.

If you would rather not expose it at all, install Tailscale on the server and
use D1 instead of steps 2 to 6.

## Linking banks from a phone

No redirect address or extra Plaid setup is needed. On a phone, tablet,
home-screen app, or plain `http://` address, the dashboard opens Plaid in a
new tab automatically so your bank's sign-in works without pop-ups or
`PLAID_REDIRECT_URI`. See
[PLAID.md](PLAID.md#banks-that-log-in-on-their-own-website-oauth-and-linking-from-a-phone)
for details and optional advanced settings.

## Backups

**Hands-off:** open **Banks & sync → Weekly backup**, pick a folder and choose
a passphrase. Once a week the dashboard saves an encrypted backup in a
`Finance Dashboard backups` folder there.

- Pick a folder a cloud drive looks after (OneDrive, iCloud Drive, Dropbox) or
  a USB drive, so a lost computer does not take the backups with it.
- The newest 8 are kept. Only files the dashboard saved itself are removed.
- If the computer was off or the drive unplugged, it backs up as soon as it
  can, and **Needs attention** tells you if none has worked for 9 days.
- The passphrase is never stored. The key made from it is kept in the private
  `data/settings.json`, because nobody is there to type it each week. Save the
  passphrase in your password manager: without it the files cannot be opened.
- The files are restored like any other backup (below).
- It needs a computer with folders: Cloudflare and cloud hosts such as Render
  have none, so use the download below there.

### Folders in Docker

A container only sees folders shared with it. `docker-compose.yml` shares two
that sit next to it: `backups` (for the weekly backup) and `bank-files` (for
the watched folder on the Import page). To use others, change the part before
the colon, for example `"/Users/me/Dropbox:/backups"`, and run
`docker compose up -d` again.

### Downloading one yourself

Open **Banks & sync → Backups & restore** and click
**Download encrypted backup**. Choose a passphrase (at least 12 characters) and
save it in your password manager.

- The downloaded file is encrypted with `scrypt` and `AES-256-GCM`, so it is
  much safer to keep in a synced downloads folder or cloud drive than a raw
  copy. It still holds your bank access tokens, so it is only as safe as your
  passphrase — use a strong, unique passphrase stored in your password manager.
- It contains your accounts, transactions, manual entries, and bank
  connections. Your Plaid keys and sign-in password are left out, unless you
  tick **I'm moving to another copy** (see
  [Moving to another copy](#moving-to-another-copy)).
- To restore, open **Banks & sync → Backups & restore**, choose the backup file
  (or any automatic local copy in `data/backups/`), preview its contents, and
  confirm. The dashboard automatically saves a backup of your current database
  first, keeps any bank linked after the backup was taken (and re-syncs it),
  and keeps your current sign-in session.

### Moving to another copy

To go from Docker to the desktop app, from your computer to Cloudflare, or to a
new computer, without setting anything up again:

1. Update both copies to the same version.
2. In the old copy, open **Banks & sync → Backups & restore**, tick **I'm moving
   to another copy**, choose a passphrase and download the file.
3. In the new copy, open the same section, choose the file, enter the
   passphrase, check the preview and restore.
4. Look around in the new copy. Once it looks right, delete the file and stop
   the old copy, so two copies do not both ask your banks for updates.

| Moves with you | Set up again in the new copy |
|---|---|
| Accounts, transactions, budgets, goals and everything else you see | AI apps (each copy has its own address) |
| Plaid keys, SimpleFIN connection and home value key, also when they are in `.env` | Weekly backup and watched folder (they are folders on that computer) |
| Sign-in password, if the new copy has none | The web address, and any other lines in `.env` |

The new copy keeps its own password and any keys set in its `.env` or by its
host. Cloudflare always uses its own `APP_PASSWORD`, and that password is not in
a file made there. This file holds the keys **and** the bank access tokens, so
treat it like the key to your house and do not keep it as a backup.

> **Important warning about raw folder copies and disk snapshots:** a raw copy
> of the `data/` folder (or a host's disk snapshot) holds **both** your bank
> access tokens (`finance-production.db`) **and** your Plaid keys
> (`settings.json`) together. Anyone who reads that copy has both. Prefer the
> encrypted in-app download above for off-machine backups, and store any raw
> folder copy or disk snapshot somewhere strictly private.

If you ever need to copy the raw folder directly while the app is stopped:

- **Node.js:** stop the app and copy the `data/` folder.
- **Docker:**

  ```sh
  docker compose stop
  docker compose cp dashboard:/app/data ./backup-data
  docker compose start
  ```

To restore a raw copy, put the files back the same way before starting.

## Changing or resetting the password

### If you set the password in the app

Open **Banks & sync → Sign-in password**:

- **First time (setting a password):** must be done from the computer running
  the dashboard. Choose a password of at least 12 characters. Sign-in switches
  on without restarting the app.
- **Changing from another device:** enter your current password and a new one.
  If you signed in more than 15 minutes ago, the dashboard asks you to confirm
  your password first. Your current browser stays signed in.
- **Lost-password reset (no terminal needed):** sit at the computer running the
  dashboard, open **Banks & sync → Sign-in password**, and enter a new password
  (no current password is required on the computer itself). This works only
  when the dashboard listens on this computer only — if `HOST=0.0.0.0` or
  `REQUIRE_LOGIN` is set in `.env`, every request counts as remote; remove that
  line from `.env`, restart, and reset the password.

Changing an in-app password **immediately signs out every other browser and
disconnects every AI app that was approved through sign-in**, across both the
real and practice databases (and even if an older database backup is later
restored).

> **Fixed AI token note:** If you use a fixed `MCP_API_TOKEN` in `.env`
> (created by `npm run mcp:setup`), changing your password does **not** change
> or revoke that token. To replace or remove it, edit `MCP_API_TOKEN` in `.env`
> and restart the app.

### If `APP_PASSWORD` is set in `.env` or your host environment

When `APP_PASSWORD` is set in `.env`, Docker, or a cloud host's environment
variables, **Banks & sync** shows where to change it instead of a form. Edit
`APP_PASSWORD` there (12 or more characters) and restart. Signed-in browsers
stay signed in for up to 30 days; AI apps that were approved keep working until
you run `npm run mcp:revoke -- --all`.

## Troubleshooting

| What you see | What to do |
| --- | --- |
| `Host not allowed` | You opened the app by a name it does not expect. Set `WEB_PUBLIC_URL` to your https address, or add the name or address to `ALLOWED_HOSTS`, and restart. |
| `Cross-site request blocked` | Your reverse proxy or tunnel sent a different `Host` than the address in your browser. Set `WEB_PUBLIC_URL` to your https address (or add the public hostname to `ALLOWED_HOSTS`) and restart. |
| `HOST=... needs a password` at startup | Run `./setup.sh`, set `APP_PASSWORD` in `.env`, or start locally first and set a password in **Banks & sync → Sign-in password**. |
| `address already in use` / `Port ... is already being used` | Something else uses the port, or the app is already running. Close the other program, set `PORT=3002` in `.env`, or stop the other copy. |
| `The database library (better-sqlite3) failed to install` | Check your internet connection, confirm you have Node.js 22 or newer (`node -v`), and run `npm ci --omit=dev --ignore-scripts` in the dashboard folder. Once the dashboard opens, open **Banks & sync → Open diagnostics** and copy the support bundle if you need help. |
| `The dashboard stopped while starting up` | Check the startup message printed by the launcher (for example a bad `.env` value or a corrupt `settings.json`), fix it, and start again. Once running, open **Banks & sync → Open diagnostics** and copy the support bundle if you need help. |
| `The dashboard did not answer within 60 seconds` | Wait a moment and try opening `http://localhost:3000` in your browser. Once it loads, open **Banks & sync → Open diagnostics** and copy the support bundle if you need help. |
| "Too many wrong tries" | Wait 15 minutes. |
