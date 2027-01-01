# Updating

New versions bring new features and fixes. Updating never touches your
settings (`.env`) or your data (`data/`, or the Docker volume).

## How you find out

The dashboard tells you on every install type (local Mac/PC, Desktop app,
Docker, Cloudflare Workers, Render, Railway, and Fly.io). When a newer release
is out, a dismissible **Version X.Y.Z is available** banner pops up at the top
of the app with tailored update steps and direct links for however your copy
runs, alongside an **Update** badge in the sidebar (and mobile **More** sheet)
and a full card at the top of **Banks & sync**. Your installed version and a
**Check for updates** button sit at the bottom of **Banks & sync**.

To know this, the app asks GitHub at most once a day for this project's newest
release number (on Cloudflare Workers, the result is cached inside SQLite so
restarts do not repeat the check). That request contains nothing about you or
your data, and nothing is ever downloaded or installed by itself. To turn it
off, set `UPDATE_CHECK=false` in `.env` (or as a Cloudflare Worker variable)
and restart.

## Update right from the dashboard (1-click)

When a new release is out, you do not have to leave the app to update:

- **On your own computer (Mac, Linux, or Windows git clone or fork):** Click
  **Update now** on the top banner (or in **Banks & sync → Updates**). The
  dashboard saves a database backup first, pulls the published release directly
  from the parent repository (even if you forked it), installs updated packages,
  and restarts your Mac background service automatically before reloading the
  page.
- **On a cloud host (Cloudflare Workers, Railway, Render):** Open
  **Banks & sync → Updates** once and paste a fine-grained GitHub token scoped
  only to your fork repository (**Contents: Read and write** for forks, or
  **Actions: Read and write** to run the sync workflow). Your token is stored
  write-only (or set as a `GITHUB_UPDATE_TOKEN` environment secret). From then
  on, clicking **Update now** inside the app syncs your repository, triggers
  your host's automatic redeploy, and reloads the dashboard as soon as the new
  version is live.

## Update with one terminal command

In a terminal, in the app's folder:

```sh
./update.sh
```

It downloads the newest release directly from the parent repository (working for
both direct clones and forks), then:

- **Docker:** rebuilds and restarts the container for you.
- **Mac background service** (`npm run service:install`): installs what the
  new version needs and restarts the app for you.
- **Started by hand with `npm start`:** installs what the new version needs,
  then asks you to stop the app (Control C) and run `npm start` again.

Other options:

```sh
./update.sh --check     # only say whether an update is available
./update.sh --latest    # the very latest code, even if not released yet
```

## Docker, using the ready-made image

If you started the image with `docker run` instead of downloading the code:

```sh
docker pull ghcr.io/danielaicc/live-financial-dashboard:latest
docker rm -f finance-dashboard
```

Then run the same `docker run` command you started with. Your data is in the
`finance-data` volume, which this does not touch.

## Desktop app

If you installed the standalone Desktop app (`.dmg`, `.exe`, or `.AppImage`),
click **How to update** on the in-app banner (or **Check for Updates** from the
menu bar / tray) to download the latest installer from GitHub Releases and
install it over your current copy. Your private data folder stays untouched.

## Updating a cloud host without a GitHub token

If you prefer not to save a GitHub token inside the app, the update popup still
gives you direct links to update in a couple of clicks:

- **Cloudflare Workers:** open your copy on GitHub, go to **Actions**, and run
  **Sync upstream updates (PR)** (it also checks weekly), then merge the pull
  request it opens. The Deploy to Cloudflare button makes a copy, not a fork,
  so there is no **Sync fork** button. Red cross? See
  [If the update shows a red cross](CLOUDFLARE.md#if-the-update-shows-a-red-cross).
- **Railway forks:** click **Sync on GitHub** and use GitHub's **Sync fork →
  Update branch** button, or run the same workflow.
- Either way, your host rebuilds automatically and keeps your database.
- **Render:** click **Open Render**, then **Manual Deploy → Deploy latest
  commit**.
- **Fly.io:** run `git pull && fly deploy` from your copy's folder.

Full host steps are in [CLOUDFLARE.md](CLOUDFLARE.md) and [CLOUD.md](CLOUD.md).

## Your data is backed up first

When a new version needs to change the database, the app saves a full copy
before it changes anything, in `data/backups/` (inside the `finance-data`
volume with Docker), and says so in its log. The five newest copies are kept.

To go back to a backup: stop the app, copy the backup file over
`data/finance-production.db` (or `finance-sandbox.db`), return to the older
version of the app (below), and start it again.

## Going back to an older version

```sh
git checkout v1.1.0     # the version you want; see the Releases page for the list
```

Then restart the same way as after an update (`docker compose up -d --build`,
or `npm ci --omit=dev` and start the app). To return to normal updates later:
`git checkout main`, then `./update.sh`.

## Updating by itself on a schedule (optional)

Updates are not installed automatically, on purpose: this app holds your
financial data, so a new version should arrive when you choose. If you would
rather not think about it, schedule the same command. On a Mac or Linux, run
`crontab -e` and add one line (every Sunday at 4 in the morning):

```
0 4 * * 0 cd /path/to/live-financial-dashboard && ./update.sh >> logs/update.log 2>&1
```

This works for Docker and for the Mac background service. It only ever
installs published releases.

## If you changed the code

`./update.sh` stops when the app's own files were edited, so your edits are
never overwritten. Either undo them (`git checkout -- .`), or keep them the
git way: commit them on your own branch and merge new releases into it
(`git fetch --tags && git merge v1.2.0`).

## Without git

If you downloaded a ZIP instead of using `git clone`: download the new ZIP
from the Releases page, unpack it to a new folder, and copy your `.env` file
and your `data` folder into it. Then start it as usual.

## For maintainers: publishing a release

1. Open a pull request that raises `"version"` in `package.json` and
   `desktop/package.json` (and both `package-lock.json` files: run
   `npm install --package-lock-only` in each folder). Use
   1.**x**.0 for new features and 1.x.**y** for fixes.
2. In the same pull request, write what is new for the people using it in
   `docs/releases/<version>.md`. It goes at the top of the release page, above
   GitHub's list of merged pull requests. Leave it out for a small fix.
3. Merge it. The "Release" workflow builds the installers, opens each one to
   check it, and publishes the Docker image. Only then does it tag that commit
   `v<version>` and publish the release with its files and notes. If a step fails, no release appears: fix the cause,
   or choose **Re-run failed jobs**.

Running copies see the new release within a day. Changes merged without a
version bump stay unreleased: `./update.sh` skips them, `./update.sh --latest`
includes them. Database changes go in a new numbered file in
`src/db/migrations/`; never edit a migration that was already released.
