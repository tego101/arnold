<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="brand/arnold-logo-dark.png">
  <img src="public/logo.png" alt="Arnold" width="220">
</picture>

# Arnold

**An open-source software licensing server that runs on your own Cloudflare account.**

Stripe handles the payments. Arnold handles the keys.

[![CI](https://github.com/tego101/arnold/actions/workflows/ci.yml/badge.svg)](https://github.com/tego101/arnold/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-0a5c40.svg)](LICENSE)
[![Live Demo](https://img.shields.io/badge/demo-arnold.tego.dev-111210.svg)](https://arnold.tego.dev/demo)

[**Live Demo**](https://arnold.tego.dev/demo) · [Quick start](#quick-start) · [Add it to your app](#add-it-to-your-app) · [Use it from Claude](#manage-it-from-an-ai-app) · [API](docs/api.md) · [Billing](docs/stripe.md) · [Branding](docs/branding.md) · [Cloudflare](docs/cloudflare.md)

</div>

![Arnold's admin page, listing five licenses with their plan, status and machines](docs/images/admin.png)

## Why Arnold

You built an app and want to sell it. Arnold issues a key when someone pays, limits how many machines it works on, and lets your app check it **without an internet connection**. You own the server, the data and the signing key.

- **Sell with any provider:** Stripe, Polar.sh, Paddle, Lemon Squeezy, and Gumroad webhooks turn purchases and subscriptions into license keys. Refunds, disputes, and cancellations are handled automatically.
- **Every common license type:** per machine, floating seats, free trials, multi-product suites, domain-locked licenses, team sub-keys, custom key prefixes, and self-serve offline `.lic` files.
- **Promo codes & lifecycle:** voucher redemption at `/redeem`, grace periods, monthly machine-swap caps, license transfers, and bulk key generation / CSV export.
- **Plans, features & quotas:** sell Basic and Pro from one app, with feature flags signed into the license and optional monthly/lifetime usage quotas.
- **Perpetual fallback & auto-updates:** canceled subscribers keep the versions they paid for, with native Tauri, Electron, and Sparkle updater feeds, SVG version badges, and free Cloudflare R2 license-gated binary downloads.
- **Works offline:** licenses are signed with Ed25519 and checked on the customer's machine with 7 SDKs (JS, Go, Python, Rust, Swift, C#, C++) plus a zero-dep CLI (`bin/arnold.mjs`).
- **Customers help themselves:** view entitlements, see activation locations, manage team sub-keys, download offline `.lic` files, redeem vouchers, and free up machines at `/portal` and `/redeem`.
- **Manage it by chatting:** connect Claude Code or another MCP app. Creating, suspending, or rotating a license waits for your approval.
- **Free Cloudflare stack:** one Worker, one D1 database, daily Cron triggers, edge caching, `request.cf` geo/anomaly detection, `/v1/health`, and optional free R2, Turnstile, Analytics Engine, and Cloudflare Access SSO.

## Live demo

Try Arnold without deploying anything at **[arnold.tego.dev/demo](https://arnold.tego.dev/demo)**:

- Mint a 15-minute sandbox license for `demo-app` in **node-locked**, **floating**, **trial**, or **offline `.lic`** mode.
- Activate, heartbeat, and deactivate machines live and verify the returned **Ed25519 JWT** offline right in your browser.
- Test **metered quotas** (`5 api_calls / month`), **release & perpetual fallback gating**, the **[Customer Portal](https://arnold.tego.dev/portal)**, and the **[OpenAPI 3.1 spec](https://arnold.tego.dev/v1/openapi.json)**.

## Quick start

You need [Node 22+](https://nodejs.org) and a [Cloudflare](https://dash.cloudflare.com/sign-up) account.

```sh
git clone https://github.com/tego101/arnold.git
cd arnold
npm install
npm run setup
```

Setup is a short wizard. It logs you in to Cloudflare, then asks for your name, web address, home page, color and logo. Nothing is created until you confirm. Then it makes the database and signing keys, deploys, and opens your admin page already signed in. The first steps are waiting for you there.

Your admin address has 6 random characters in it, and `/admin` alone shows nothing. Run `npm run admin` whenever you want to open it.

You can use a domain that's on your Cloudflare account or get a free `workers.dev` address. To skip the questions, run `npm run setup -- licenses.example.com --name "Your Company"`.

> [!IMPORTANT]
> Back up `.prod.vars` in a password manager. If you lose `LICENSE_PRIVATE_KEY`, every app you shipped needs a new public key. If you lose `KEY_SECRET`, you can't show customers their keys again.

You can create licenses by hand right away. To sell them, [connect Stripe](docs/stripe.md).

## Make it yours

Your server doesn't show Arnold's landing page. Visitors go straight to the customer portal, with your name on it.

- **Name, logo and color:** set them once, and they apply to every page your customers see.
- **Home page:** use your own landing page, redirect to your site, or turn it off.
- **API only:** switch off the customer portal too, and keep just the API and the admin page.

Your changes live outside Git, so updates never overwrite them. See [docs/branding.md](docs/branding.md).

## Add it to your app

There are small clients for [JavaScript](clients/js), [Go](clients/go), [Python](clients/python), [Rust](clients/rust), [Swift](clients/swift), [C#](clients/csharp) and [C++](clients/cpp). They aren't on package registries yet, so copy the one you need. The Rust and C++ clients only check licenses offline; make server calls with any HTTP library.

```js
import { call, hasFeature, verify } from "./license.mjs";

const SERVER = "https://licenses.example.com";
const publicKey = "..."; // the "x" value from /v1/public-key. Build it into your app.
const product = "my-app";

// Once, when the customer enters their key. Save the token.
const { token } = await call(SERVER, "activate", { key, product, machineId });

// Every time the app starts. No network needed.
const license = await verify(token, { publicKey, product, machineId });
if (!license) showActivationScreen();
if (hasFeature(license, "export")) enableExport();
```

Then keep the token fresh:

- **Per machine:** call `refresh` about once a day and save the new token.
- **Floating seats:** call `heartbeat` before the lease runs out (15 minutes by default) and `release` when the app closes.
- **Server unreachable, or a 5xx error:** carry on with the saved token until it expires, after 14 days by default.
- **A 403 or 404:** the license has ended.

That also means a canceled license can keep working offline until its last token expires.

## Manage it from an AI app

Arnold is also an [MCP](https://modelcontextprotocol.io) server. Open **AI access** on the admin page, create a token, and connect any MCP app that can send a bearer token. For Claude Code:

```sh
claude mcp add --transport http arnold https://licenses.example.com/mcp --header "Authorization: Bearer arn_..."
```

Then ask things like *"who's at their machine limit?"* or *"make a one-year Pro license for beta@example.com."*

![Two requests from an AI app waiting for approval, each with Reject and Approve buttons](docs/images/ai.png)

| The AI can | Read-only token | Full token |
|---|---|---|
| Search licenses and see their machines | Yes | Yes |
| Free up a machine | No | Yes, right away |
| Create or suspend a license, or replace its key | No | Only after you approve it |

Approval happens inside Arnold, so an AI app set to auto-approve can't skip it. An AI never sees existing keys, but it can see customer emails, notes and machine names. Apps that need an OAuth sign-in can't connect yet.

## The customer portal

![The customer portal, showing a Pro license, its features and two active machines](docs/images/portal.png)

Customers sign in with their license key to view entitlements, see activation locations, free up old machines, download self-serve offline `.lic` files, or open the Stripe billing portal. An offline file can't be recalled, so its machine keeps its seat until the file expires, unless you free it on the admin page. For multi-seat team licenses, the owner can issue and revoke individual 1-seat member sub-keys right in `/portal` instead of sharing one master key across the team.

## CLI

Arnold includes a zero-dependency CLI ([bin/arnold.mjs](bin/arnold.mjs)) for terminal and CI/CD workflows:

```sh
# Verify any Ed25519 token offline
node bin/arnold.mjs verify <token> --pub <x> --product my-app --machine pc-1

# Publish a release and upload its binary to Cloudflare R2 in one step
node bin/arnold.mjs releases push my-app 2.4.0 ./dist/app.dmg --platform darwin-aarch64

# Create a promo voucher, transfer a license, or check server health
node bin/arnold.mjs vouchers create my-app --code LAUNCH2026 --uses 50 --plan pro
node bin/arnold.mjs health --url https://arnold.tego.dev
```

## Cloudflare free-tier extras

Out of the box, Arnold uses a daily Cron trigger (cleanup + `license.expiring_soon` webhooks), free `request.cf` geo/anomaly detection, `/v1/health`, dynamic SVG release badges (`/v1/badge/:product`), and edge caching. You can also bind optional free-tier **Cloudflare R2** (for $0-egress license-gated binary downloads & nightly backups), **Cloudflare Access SSO** (free up to 50 users), native **Rate Limiting**, **Analytics Engine**, and **Turnstile** — see [docs/cloudflare.md](docs/cloudflare.md).

## How it works

```mermaid
flowchart LR
  Buyer -->|pays| Stripe
  Stripe -->|webhook| Arnold["Arnold (Worker + D1)"]
  Arnold -->|license key| Buyer
  App["Your app"] -->|key + machine| Arnold
  Arnold -->|signed token| App
  App -->|checks offline| App
```

Arnold stores a hash of each key, never the key itself. It works keys out again from `KEY_SECRET` when you need to see one.

No client-side check can stop someone who is willing to modify your app. Arnold keeps honest customers honest and makes paying easy.

## Update

```sh
git pull && npm install && npm run db:migrate && npm run deploy
```

Your settings live in `deploy.json`, `.prod.vars` and `branding/`. Git ignores all three, so updating never touches them.

## Develop

```sh
npm install
npm run keygen    # writes .dev.vars
npm run dev       # http://localhost:8787
npm run check
npm test          # needs Go; runs the real Worker and D1 against a fake Stripe
```

See [CONTRIBUTING.md](CONTRIBUTING.md). Found a security problem? Please [report it privately](https://github.com/tego101/arnold/security/advisories/new) instead of opening an issue.

## License

[MIT](LICENSE)
