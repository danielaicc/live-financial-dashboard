# Desktop App (Mac, Windows & Linux)

The desktop app runs Personal Finance Dashboard directly on your computer as a regular application. You do not need Docker, Node.js, Git, or a terminal.

- **Where your data lives:** Strictly on your computer, inside your operating system's standard app data folder (outside Desktop, Documents, Downloads, OneDrive, and iCloud Drive).
- **What it costs:** \$0/month forever.
- **Computer stays on?** Only while you want automatic Plaid bank syncs to run in the background. You can close the window and leave the tray icon running, or quit completely at any time.
- **Phone access:** Not by itself — its own dashboard listens only on `127.0.0.1` (this computer). To share one dashboard with your phone, see [One dashboard on all your devices](DEVICES.md).

---

## Download and install

Download the file for your computer (no GitHub account required):

| Your computer | Download |
| --- | --- |
| **Mac with an Apple chip** (M1 or newer) | [Mac installer, Apple chip (.dmg)](https://github.com/danielaicc/live-financial-dashboard/releases/latest/download/Personal-Finance-Dashboard-mac-arm64.dmg) |
| **Mac with an Intel chip** | [Mac installer, Intel (.dmg)](https://github.com/danielaicc/live-financial-dashboard/releases/latest/download/Personal-Finance-Dashboard-mac-x64.dmg) |
| **Windows 10 or 11** (64-bit) | [Windows installer (.exe)](https://github.com/danielaicc/live-financial-dashboard/releases/latest/download/Personal-Finance-Dashboard-win-x64.exe) |
| **Ubuntu or Debian** (64-bit) | [Linux package (.deb)](https://github.com/danielaicc/live-financial-dashboard/releases/latest/download/Personal-Finance-Dashboard-linux-amd64.deb) |
| **Other Linux** (64-bit) | [Portable app (.AppImage)](https://github.com/danielaicc/live-financial-dashboard/releases/latest/download/Personal-Finance-Dashboard-linux-x86_64.AppImage) |

Not sure which Mac you have? Open the Apple menu and choose **About This Mac**:
it says either "Chip: Apple" or "Processor: Intel".

The Windows installer is per-user, so it does not ask for an Administrator password. Every file, including a `.zip` of the Mac app, is on the [Releases](https://github.com/danielaicc/live-financial-dashboard/releases/latest) page.

### macOS: first-time launch (unsigned build)

Until code signing is configured on releases, macOS Gatekeeper warns the first time you open an app downloaded from the internet.

1. Open the downloaded `.dmg` and drag **Personal Finance Dashboard** into **Applications**.
2. Try to open **Personal Finance Dashboard** from **Applications** once. macOS will display a warning saying it cannot verify the developer. Click **Done** (or **OK**).
3. Open **System Settings** → **Privacy & Security**, scroll down to the **Security** section, and click **Open Anyway** next to *Personal Finance Dashboard*.
4. Confirm by clicking **Open**. After that first launch, macOS opens the app normally every time.

*(On older macOS versions, you can also Control-click the app in **Applications**, choose **Open**, and click **Open** in the dialog.)*

### Windows: first-time launch (unsigned build)

1. Double-click the downloaded `.exe` installer. It installs directly into your user account with desktop and Start Menu shortcuts — no Administrator password needed.
2. If Windows Defender SmartScreen shows **"Windows protected your PC"**, click **More info**, then click **Run anyway**.
3. The dashboard opens automatically in its own window and adds an icon to your system tray (near the clock).

### Linux: first-time launch

- **AppImage:** On Ubuntu and Debian, use the `.deb` instead, because recent versions block AppImages from starting without extra setup. Elsewhere, right-click the `.AppImage` file → **Properties** → **Permissions** → enable **Allow executing file as program** (or run `chmod +x Personal-Finance-Dashboard-linux-x86_64.AppImage`), then double-click to launch.
- **Debian/Ubuntu (`.deb`):** Double-click the `.deb` file to open it in your software installer, or run `sudo apt install ./Personal-Finance-Dashboard-linux-amd64.deb`.

---

## Open a dashboard you already have

The app can also show a dashboard that runs somewhere else, such as on Cloudflare, in Docker or on a home server. At the first start, choose **I already have one** and type its address. To switch later, choose **Dashboard → Choose Another Dashboard…**, or the same item in the tray menu.

- The app then runs no dashboard of its own. Data that was already on this computer stays there, but its banks stop updating.
- **Sync Banks Now** and **Open Data Folder** are hidden, because the other dashboard takes care of those.
- On Windows and Linux, closing the window quits the app, as nothing has to run in the background.

---

## Using the desktop app

- **Closing the window keeps background sync running:** Clicking the window close button hides the dashboard to your menu bar (macOS) or system tray (Windows/Linux) so scheduled bank syncs keep running. Click the tray icon to bring the window back.
- **Menu & tray actions:**
  - **Show Dashboard** — brings the app window to the front.
  - **Open in Default Browser** — opens the local dashboard URL in Chrome, Safari, Firefox, or Edge.
  - **Sync Banks Now** — triggers an immediate sync across linked Plaid connections.
  - **Open Data Folder** — opens the folder holding your SQLite database, settings, and backups.
  - **Start at Login** — checkbox (macOS and Windows) to start the app automatically when you sign in.
  - **Check for Updates** — checks GitHub Releases for a newer version without sending any personal or financial data.
  - **Quit Personal Finance Dashboard** — stops the local server cleanly, flushes SQLite, and exits.
- **External links:** Clicking external links (Plaid Hosted Link, Zillow/Redfin, AnnualCreditReport.com, or GitHub Releases) opens them safely in your default web browser rather than inside the app window.

---

## Where your private data lives

By default, the desktop app stores everything in a `data/` folder inside your OS standard app data location — **never** inside Desktop, Documents, Downloads, OneDrive, or iCloud Drive:

| OS | Default data folder |
| --- | --- |
| **macOS** | `~/Library/Application Support/Personal Finance Dashboard/data` |
| **Windows** | `%APPDATA%\Personal Finance Dashboard\data` |
| **Linux** | `~/.config/Personal Finance Dashboard/data` |

You can open this folder directly from the menu bar or tray via **Open Data Folder**.

- **Updating:** Install a newer release over the existing app. Your `data/` folder is stored separately and stays untouched.
- **Uninstalling:** Removing the app leaves your `data/` folder intact so you never lose financial history by accident. To permanently delete your data, delete that folder manually after quitting the app.
- **Advanced override:** Setting the `PFD_DATA_DIR` environment variable overrides the default data folder path. Keep any custom folder outside cloud-synced folders (OneDrive, iCloud Drive, Dropbox, Google Drive) to prevent database corruption or unintended uploads.

---

## Moving between Desktop and Cloudflare (or another computer)

Everything can move in one file: your data, your bank keys and your password.
In the copy you are leaving, open **Banks & sync → Backups & restore**, tick
**I'm moving to another copy** and download the file. In the new copy, restore
it in the same section. The full steps, and the few things to set up again, are
in [HOSTING.md](HOSTING.md#moving-to-another-copy).

---

## Troubleshooting

- **App won't start / startup error dialog:** Use **Open Data Folder** in the error dialog to inspect your data directory, confirm the folder is writable, and check **View Desktop Guide** for updates. Your database is never deleted on a startup error.
- **Port 3000 is already in use:** The desktop app automatically picks a free local port on `127.0.0.1` when port `3000` is occupied, so you can run it alongside other local tools without changing settings.
- **Already running:** Launching the app a second time focuses the existing window instead of starting a second server or locking your SQLite database.

---

## Maintainer notes (Issue #6 spike SP-1)

### Decision: Go (desktop packaging in isolated `desktop/` workspace)

- **Why isolated `desktop/`:** Keeping Electron and `electron-builder` strictly inside `desktop/package.json` keeps root `package.json`, `npm ci`, Docker images, cloud builds, and the `bare-install` CI job 100% free of Electron download bloat.
- **How the server is bundled:** `desktop/scripts/stage.mjs` copies `src/`, `public/`, `package.json`, `package-lock.json`, and `.npmrc` into `desktop/app-bundle/` and runs `npm ci --omit=dev --ignore-scripts`. `better-sqlite3` ships ready-made Node-API builds that load in Electron as they are, so nothing is compiled; `stage.mjs` keeps only the builds for the current OS. The bundle ships in `extraResources` (outside `app.asar`) so native bindings, SQLite files, SQL migrations, and Express static assets load straight from disk. `electron-builder` drops a `node_modules` folder at the top of an `extraResources` copy, so `electron-builder.yml` copies it by name.
- **How it is checked:** `.github/workflows/desktop.yml` installs and opens every installer except the Mac `.zip` files on real Mac (Apple and Intel), Windows and Linux machines, and `desktop/scripts/smoke-test.mjs` confirms the dashboard shows in the window. It runs on pull requests that touch packaging and before every release. To check a build by hand, copy the unpacked app outside this repository first: inside it, a broken app borrows the repository's `node_modules` and seems to work.
- **Security posture:** `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`, `webSecurity: true`, `allowRunningInsecureContent: false`, minimal frozen `window.desktopApp` bridge (version passed via `additionalArguments`), strict origin equality checks on `will-navigate` and `will-redirect`, `http:`/`https:` external-only allow-list on `setWindowOpenHandler`, single-instance lock, and loopback-only binding (`127.0.0.1`) with `.env` loading disabled by default.
- **Approximate installer size:** ~95–120 MB compressed per platform (Electron Chromium + Node runtime + app bundle + `better-sqlite3`).

### Code signing & notarization costs

The `.github/workflows/desktop.yml` workflow builds installers without a certificate when no secrets are set (Mac apps get a free "ad-hoc" signature, because macOS calls an app with no valid signature "damaged" and offers no way to open it), and automatically signs/notarizes once repository secrets are added:

- **macOS (Apple Developer Program):** **\$99/year.** Required for Developer ID Application signing + notarization (removes the Gatekeeper "Open Anyway" step). Configure GitHub secrets: `CSC_LINK` (base64 `.p12`), `CSC_KEY_PASSWORD`, `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD`, `APPLE_TEAM_ID`. `desktop/assets/entitlements.mac.plist` already grants `allow-jit`, `allow-unsigned-executable-memory`, and `disable-library-validation` required for Electron + `better-sqlite3` under Hardened Runtime.
- **Windows (Code Signing):**
  - *Azure Trusted Signing (Recommended for individuals/small orgs where eligible):* **~\$10/month** (replaces SmartScreen warnings over time and integrates cleanly with GitHub Actions).
  - *Traditional OV/EV Certificate:* **~\$150–\$500/year** (configure `CSC_LINK` + `CSC_KEY_PASSWORD`). Note that since 2023 CA/Browser Forum rules require cloud HSM or hardware tokens for most certificates.
- **Linux:** No commercial signing fee required. `.AppImage` and `.deb` install directly without OS warnings.

### Auto-update strategy

- Today, **Check for Updates** performs a read-only public request to `api.github.com/repos/danielaicc/live-financial-dashboard/releases/latest` (matching `src/updates.js`) and sends users to GitHub Releases. That works cleanly for unsigned builds with zero extra risk.
- Once macOS and Windows signing certificates are active, `electron-updater` can be enabled using the existing `publish: { provider: github }` configuration in `desktop/electron-builder.yml` (note: Squirrel.Mac requires signed `.zip` artifacts and Windows requires signed NSIS installers, which the workflow already builds).

### Local maintainer commands

```bash
cd desktop
npm ci             # installs Electron and electron-builder locally
npm run icons      # regenerates desktop/assets/*.png and icon.svg via pure Node zlib
npm run stage      # stages ../src, ../public, manifests, and prod node_modules into app-bundle/
npm start          # runs the Electron shell locally against the staged app-bundle/
npm run dist:mac   # builds macOS .dmg + .zip (arm64 + x64)
npm run dist:mac:unsigned # the same without a certificate (ad-hoc signature)
npm run dist:win   # builds Windows per-user NSIS .exe
npm run dist:linux # builds Linux .AppImage + .deb
```
