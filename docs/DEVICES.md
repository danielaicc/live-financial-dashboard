# One dashboard on all your devices

Keep **one** dashboard, and open it from everywhere. Your phone, your laptop and
the desktop app then always show the same numbers, and there is nothing to copy
back and forth.

Two separate copies do not stay in step. Each would have its own data and ask
your banks for updates on its own.

## 1. Pick where your one dashboard runs

| It runs | Good when | Phone | Your computer must stay on |
| --- | --- | --- | --- |
| [On Cloudflare](CLOUDFLARE.md) (easiest for several devices) | You want it everywhere, for free, with nothing to keep running | Yes | No |
| [On a computer or server at home](HOSTING.md#d-open-it-from-other-devices), with a private connection such as Tailscale | You want the data to stay at home | Yes, after the one-time setup | Yes |
| [In the desktop app](DESKTOP.md) | You only use this one computer | No | While you use it |

On Cloudflare, your data is stored in your own Cloudflare account, behind your
dashboard password.

Already have data in another copy? Bring all of it along, bank keys included:
[Moving to another copy](HOSTING.md#moving-to-another-copy).

## 2. Open it on each device

Use the same address and password everywhere. You stay signed in on each device
for 30 days.

- **Mac, Windows or Linux, as an app:** install the [desktop app](DESKTOP.md).
  At the first start, choose **I already have one** and type your dashboard's
  address. Using the app already? Choose **Choose Another Dashboard…** in its
  **Dashboard** menu.
- **Android:** open the address in Chrome, tap the **⋮** menu, then **Add to
  Home screen** (or **Install app**).
- **iPhone or iPad:** open the address in Safari, tap **Share**, then **Add to
  Home Screen**.
- **Any other computer:** open the address in a browser.

On a phone it then has its own icon and opens without the browser's bars, like
an app from a store.

## Good to know

- All devices need to be online to reach the dashboard.
- If you protect the address with an extra sign-in page such as
  [Cloudflare Access](CLOUDFLARE.md#step-7-optional-extra-lock--cloudflare-access-zero-trust),
  use a browser; the desktop app cannot pass that page.
- The desktop app refuses addresses on the internet that start with `http:`
  instead of `https:`, because your password would travel unprotected.
