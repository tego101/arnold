# Changelog

What changed in each version of Arnold. Versions follow [Semantic Versioning](https://semver.org). Features marked experimental can change in any release.

## Unreleased

## 2.1.0 - 2026-12-31

### Upgrading

- From 2.0.0, run `npm run db:migrate` and then `npm run deploy`.
- **Gumroad** now needs `GUMROAD_WEBHOOK_TOKEN` or `GUMROAD_SIGNING_SECRET`. Without one, its webhooks are refused.
- **Electron on Mac and Linux** now reads `latest-mac.yml` and `latest-linux.yml`.
- **Downloads** must name a `platform` when a version has several files.

### Added

- A version of your app can have a separate file for each platform.
- Burst seats and days of use can be set on the admin page.
- The Turnstile check on the portal, voucher and key pickup pages. It needs the new `TURNSTILE_SITE_KEY`.
- Gumroad's signed webhooks, with `GUMROAD_SIGNING_SECRET`.
- This changelog, version tags, and the real version number at `/v1/health`.

### Changed

- GitHub sponsors can't use `/claim`, because their username and email are often public. Send them their key instead.
- `PORTAL: "off"` also turns off the voucher, key pickup and device pages.

### Fixed

- Canceling a Polar or Lemon Squeezy subscription no longer cuts the customer off before the period they paid for ends.
- A Lemon Squeezy subscription makes one license instead of two.
- A Gumroad renewal no longer makes another license, ended subscriptions are no longer ignored, and the product name is no longer a web address.
- Unpaid Polar orders don't create licenses. Settings on a Polar product are used when the order has none of its own.
- Partial refunds, and Paddle credits or refunds waiting for approval, no longer end a license.
- Team keys follow their team's domains, products, grace period and swap limit.
- The voucher page shows your name instead of Arnold's.

### Security

- Device sign-in refuses `*` as a machine ID, which gave a license that worked on any computer. It also follows the seat, swap and day limits.
- A machine whose offline file still works can't be swapped out to free its seat.
- A burst seat can't be turned into an extra full seat.
- Keys of a suspended team can't record usage or get update links.

## 2.0.0 - 2026-12-28

### Added

- Guided setup, your own name, logo and color, and a choice of home page.
- Vouchers, bulk keys, license transfers, grace periods, swap limits, domain locks and several products on one key.
- Team keys that an owner can hand out and take back in the portal.
- Device sign-in, burst seats, licenses sold by days of use, and swapping out a machine in one step.
- Update feeds for Tauri, Electron and Sparkle, with app downloads from R2.
- Signed proof of license, and a public list of ended licenses.
- Experimental: Polar, Paddle, Lemon Squeezy, Gumroad and GitHub Sponsors, with key pickup at `/claim`.
- Clients for Swift, C# and C++, a command line tool, and a live demo.
- Clock rollback checks in the JavaScript, Go, Python and Rust clients, and `createGuard` in JavaScript.
- Optional Cloudflare Access sign-in, R2, Rate Limiting and Analytics Engine.

### Security

- Customers can no longer collect extra licenses with offline files or a `*` machine ID.

## 1.0.0 - 2026-12-27

First public version: license keys from Stripe, per-machine, floating, trial and offline licenses, plans and quotas, the admin page, the customer portal, the MCP server, and clients for JavaScript, Go, Python and Rust.
