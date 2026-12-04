# Updating

New versions bring new features and fixes. Updating never touches your
settings (`.env`) or your data (`data/`, or the Docker volume).

## How you find out

The dashboard tells you. When a newer release is out, an **Update available**
note appears in the sidebar and on the **Banks & sync** page, with a link to
what changed. Your installed version is shown at the bottom of that page.

To know this, the app asks GitHub once a day for this project's newest
release number. That request contains nothing about you or your data, and
nothing is ever downloaded or installed by itself. To turn it off, add
`UPDATE_CHECK=false` to `.env` and restart.

## Update with one command

In a terminal, in the app's folder:

```sh
./update.sh
```

It downloads the newest release, then:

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

## On a cloud host

`./update.sh` is for copies on your own computer or server. On Render,
Railway or Fly.io you update from the host instead; each one's steps are in
[CLOUD.md](CLOUD.md). The update note in the dashboard tells you the same.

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

1. Open a pull request that raises `"version"` in `package.json` (and
   `package-lock.json`: run `npm install --package-lock-only`). Use
   1.**x**.0 for new features and 1.x.**y** for fixes.
2. Merge it. The "Release" workflow tags that commit `v<version>` and
   publishes a release with notes made from the merged pull requests.

Running copies see the new release within a day. Changes merged without a
version bump stay unreleased: `./update.sh` skips them, `./update.sh --latest`
includes them. Database changes go in a new numbered file in
`src/db/migrations/`; never edit a migration that was already released.
