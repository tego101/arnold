# Make it yours

Everything here lives in `deploy.json` and a `branding/` folder. Git ignores both, so your changes stay private and `git pull` never conflicts with them.

After any change, run `npm run deploy`. To look at it first, run `npm run keygen` once, then `npm run dev`.

## Name and color

Set these under `vars` in `deploy.json`:

```json
{
  "vars": {
    "HOME_PAGE": "portal",
    "BRAND_NAME": "Acme",
    "BRAND_ACCENT": "#0a5c40,#4fd1a1"
  }
}
```

| Setting | What it does |
|---|---|
| `BRAND_NAME` | Replaces "Arnold" on the customer portal, the page buyers see after paying, the admin page and the API description. It also removes Arnold's logo and icons. |
| `BRAND_ACCENT` | Your color as `#rrggbb`. Add a second one after a comma for dark mode. |

The setup wizard asks for these the first time. Edit them here to change them later.

## Logo and icons

Create a `branding/` folder and add any of these:

| File | Used for |
|---|---|
| `branding/logo.png` | The logo on every page. Use a square image with a transparent background that works in light and dark mode. |
| `branding/favicon.ico` | The browser tab icon |
| `branding/apple-touch-icon.png` | The icon when someone saves the page to a phone, 180 × 180 |

Without a logo, pages show just your name. Everything in this folder is public, so don't keep private files in it.

## What people see at `/`

Set `HOME_PAGE`:

| Value | Result |
|---|---|
| `portal` | Goes to the customer portal. This is the default. |
| `off` | Nothing: a plain 404 |
| `https://...` | Redirects to your own site |
| `landing` | Arnold's own landing page, as on arnold.tego.dev |

**To use your own landing page**, put it at `branding/index.html`. It replaces whatever `HOME_PAGE` says. Its images and styles can go in the same folder, but avoid the names `portal`, `success`, `demo`, `mcp`, `webhook` and `v1`, which Arnold uses.

## API only

To run just the API and the admin page:

```json
{ "vars": { "HOME_PAGE": "off", "PORTAL": "off" } }
```

`PORTAL: "off"` removes the customer portal and its API, and the voucher, key pickup and device pages. Your own pages can still use `POST /v1/redeem`, `/v1/claim` and `/v1/device/approve`. Customers then can't free up a machine themselves unless your app does it with `/v1/deactivate`.

## The admin address

Setup picks 6 random characters and puts your admin page behind them, like `https://licenses.example.com/k3x9qa/admin`. Anywhere else, including `/admin`, gives the same 404 as a page that doesn't exist.

- **Open it:** run `npm run admin`. It opens the page already signed in.
- **Find it:** it's `ADMIN_PATH` in `.prod.vars`.
- **Change it:** edit `ADMIN_PATH`, then run `npm run secrets`. The old address stops working.

It keeps the page out of sight, but `ADMIN_TOKEN` is what protects it. Keep both private.

## What still says Arnold

Your customers don't see these, but developers might:

- Outbound webhooks use the `X-Arnold-Signature` header and an `Arnold-Webhooks` user agent.
- AI apps connected to `/mcp` see a server named `arnold`.
- The client libraries have Arnold in some of their names.

Arnold is [MIT licensed](../LICENSE), so you can use it under your own name. If you redistribute the code itself, keep the license file with it.

## Open your app from the portal

Add `APP_SCHEMES` to `vars` in `deploy.json`, then run `npm run deploy`. The portal then shows an **Open in App** button for that product. The value is JSON inside a string:

```json
{ "vars": { "APP_SCHEMES": "{\"my-app\":\"myapp://activate?key={KEY}\"}" } }
```
