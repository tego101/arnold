<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="brand/arnold-logo-dark.png">
  <img src="public/logo.png" alt="Arnold" width="220">
</picture>

# Arnold

**An open-source software licensing server that runs on your own Cloudflare account.**

Stripe handles the payments. Arnold handles the keys.

[![CI](https://github.com/tego101/arnold/actions/workflows/ci.yml/badge.svg)](https://github.com/tego101/arnold/actions/workflows/ci.yml)
[![Version](https://img.shields.io/github/v/tag/tego101/arnold?label=version&color=0a5c40)](CHANGELOG.md)
[![License: MIT](https://img.shields.io/badge/license-MIT-0a5c40.svg)](LICENSE)
[![Live Demo](https://img.shields.io/badge/demo-arnold.tego.dev-111210.svg)](https://arnold.tego.dev/demo)

[**Live Demo**](https://arnold.tego.dev/demo) · [Quick start](#quick-start) · [Add it to your app](#add-it-to-your-app) · [Use it from Claude](#manage-it-from-an-ai-app) · [API](docs/api.md) · [Billing](docs/stripe.md) · [Branding](docs/branding.md) · [Cloudflare](docs/cloudflare.md)

</div>

![Arnold's admin page, listing five licenses with their plan, status and machines](docs/images/admin.png)

## Why Arnold

You built an app and want to sell it. Arnold issues a key when someone pays, limits how many machines it works on, and lets your app check it **without an internet connection**. You own the server, the data and the signing key.

- **Paid for by Stripe:** a purchase or subscription becomes a license key. Refunds, disputes and cancellations update it for you.
- **Other stores (experimental):** Polar, Paddle, Lemon Squeezy, Gumroad and GitHub Sponsors can create licenses too. [Read the limits](docs/stripe.md#other-stores-experimental) before you sell with them.
- **Every common license type:** per machine, floating seats, free trials, team keys, several products on one key, locked to a domain, or fully offline. There are also 5-minute burst seats for AI agents and CI jobs, and licenses sold by days of use.
- **Easy activation:** approve a command-line app with a short code at `/device`, swap out an old machine in one step, or open your app straight from the portal.
- **Plans, features and quotas:** sell Basic and Pro from one app, with feature flags signed into the license and monthly or lifetime usage limits. You can also charge for your own MCP tools.
- **Promo codes:** customers trade a voucher for a license at `/redeem`.
- **Proof of license:** customers can give an auditor a signed certificate without sharing their key.
- **Private:** apps can check a public list of ended licenses (`/v1/revocations`) without sending anything about the customer.
- **Control when you need it:** grace periods, limits on swapping machines, license transfers, bulk keys and CSV export.
- **Perpetual fallback:** canceled subscribers can keep the versions they paid for.
- **Updates for your app:** feeds for Tauri, Electron and Sparkle, with downloads only for licensed customers.
- **Works offline:** licenses are signed with Ed25519 and checked on the customer's machine, with clients for 7 languages.
- **Customers help themselves:** they see their license, free up machines and manage team keys in the portal.
- **Manage it by chatting:** connect Claude Code or another MCP app. Creating, suspending or replacing a license waits for your approval.
- **Your name on it:** use your own logo, color and home page, or run just the API.

## Live demo

Try Arnold without deploying anything at **[arnold.tego.dev/demo](https://arnold.tego.dev/demo)**:

- Create a 15-minute license: per machine, floating, trial or offline.
- Activate and free up machines, and watch your browser check the signed license by itself.
- Try usage limits, update rules, the [customer portal](https://arnold.tego.dev/portal) and the [API description](https://arnold.tego.dev/v1/openapi.json).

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
> Back up `.prod.vars` and `deploy.json` in a password manager. If you lose `LICENSE_PRIVATE_KEY`, every app you shipped needs a new public key. If you lose `KEY_SECRET`, you can't show customers their keys again.

You can create licenses by hand right away. To sell them, [connect Stripe](docs/stripe.md).

## Make it yours

Your server doesn't show Arnold's landing page. Visitors go straight to the customer portal, with your name on it.

- **Name, logo and color:** set them once, and they apply to every page your customers see, and to the admin page.
- **Home page:** use your own landing page, redirect to your site, or turn it off.
- **API only:** switch off the customer portal too, and keep the API and the admin page.

Your changes live outside Git, so updates never overwrite them. See [docs/branding.md](docs/branding.md).

## Add it to your app

There are small clients for [JavaScript](clients/js), [Go](clients/go), [Python](clients/python), [Rust](clients/rust), [Swift](clients/swift), [C#](clients/csharp) and [C++](clients/cpp). They aren't on package registries yet, so copy the one you need. The Rust and C++ clients only check licenses offline; make server calls with any HTTP library. For licenses locked to a domain, only the JavaScript client checks the domain offline.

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

- **Per machine:** call `refresh` about once a day and save the new token. On `409 limit_reached`, the response lists `active_machines`. Send `activate` again with `replace_machine_id` to swap one out. A machine with an offline file that still works can't be swapped out (`409 offline_locked`).
- **Floating:** call `heartbeat` before the lease runs out (15 minutes by default) and `release` when the app closes.
- **Server unreachable, or a 5xx error:** carry on with the saved token until it expires, after 14 days by default.
- **A 403 or 404:** the license has ended.

A canceled license can keep working offline until its last token expires.

### More ways to use it

The functions named here are in the [JavaScript client](clients/js/license.mjs). From other languages, call the [API](docs/api.md) directly.

- **Sign in with a short code:** call `startDeviceFlow`, show the code and link, then call `pollDeviceFlow` until the customer approves it in a browser. It follows the same seat limits as `activate`.
- **Burst seats:** set **Burst seats** on a license, then send `burst: true` to `activate`. The seat lasts 5 minutes, and `refresh` renews it. To stay longer, the machine needs a free normal seat.
- **Days of use:** set **Days of use** on a license. Each UTC day the app goes online to activate or refresh uses one, however many machines it's on.
- **Check while running:** `createGuard` checks the license on a timer and refreshes it in the background.
- **Clock turned back:** save the latest time your app has seen and pass it to `verify` as `lastSeen`. The JavaScript, Go, Python and Rust clients support this.
- **Ended licenses:** fetch `/v1/revocations` and pass it to `isRevoked`.
- **Charge for an MCP tool:** wrap its handler with `guardMcpTool`.

For computers that never go online, use an **offline** license. The customer downloads a `.lic` file for one machine ID, and it works until the license expires, or for 10 years if it never does. You can't take a file back, so that machine keeps its seat until the file expires. Only you can free it sooner, on the admin page.

`machine_id` can be any stable ID for the computer except `*`, which is reserved for files you create yourself that work on any machine.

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
| Free up a machine | No | Yes, right away, unless it has an offline file |
| Create or suspend a license, or replace its key | No | Only after you approve it |

Approval happens inside Arnold, so an AI app set to auto-approve can't skip it. An AI never sees existing keys, but it can see customer emails, notes and machine names. Apps that need an OAuth sign-in can't connect yet.

## The customer portal

![The customer portal, showing a Pro license, its features and two active machines](docs/images/portal.png)

Customers sign in with their license key. They can see their plan and machines, free up an old machine, download offline files, get a signed proof of license for an auditor, and open Stripe to manage billing. You can also add a button that [opens your app with the key filled in](docs/branding.md#open-your-app-from-the-portal).

On a license with several seats, the owner can give each teammate their own key and revoke it later, instead of sharing one key.

## Command line

[`bin/arnold.mjs`](bin/arnold.mjs) does the same jobs from a terminal or CI. Your admin path and token are in `.prod.vars`.

```sh
export ARNOLD_URL=https://licenses.example.com
export ARNOLD_ADMIN_PATH=...
export ARNOLD_ADMIN_TOKEN=...

node bin/arnold.mjs licenses create my-app --email ada@example.com --plan pro --seats 3
node bin/arnold.mjs vouchers create my-app --code LAUNCH2026 --uses 50 --plan pro
node bin/arnold.mjs releases push my-app 2.4.0 ./dist/app.dmg --platform darwin-aarch64
```

Uploading a file needs a Cloudflare R2 bucket. Push once per platform to give a version Mac, Windows and Linux files. Run it with `--help` to see every command.

## Cloudflare extras

Arnold cleans up old data every night, warns your webhooks before a license expires, and flags a license used in 4 or more countries in a day. There's a health check at `/v1/health` and a version badge for your README at `/v1/badge/my-app`.

You can also connect these, which all have a free tier:

- **R2:** store app downloads and a nightly list of your licenses. The list isn't a full backup.
- **Cloudflare Access:** sign in to the admin page with Google or GitHub.
- **Turnstile:** keep bots off the portal, voucher and key pickup pages.
- **Rate Limiting and Analytics Engine:** for busier servers.

See [docs/cloudflare.md](docs/cloudflare.md).

## Projected hosting cost

Because apps verify Ed25519 tokens offline on startup and only refresh about once a day (~30 requests/seat/month), Arnold fits Cloudflare's free tier at indie scale and stays pennies at high scale — with zero VPS patching, backups, or egress bills:

| Scale (active seats) | API calls / mo | Cloudflare (Workers + D1) | Self-hosted VPS | Difference |
|---|---:|---|---|---|
| **Indie** · up to 2,500 | ~75k | **$0 / mo** | $6–$12 / mo | Free tier + zero ops |
| **Growing** · 25,000 | ~750k | **$0–$5 / mo** | $20–$45 / mo | ~85–100% cheaper |
| **Scale** · 250,000 | ~7.5M | **$5 / mo** | $80–$180 / mo | Global edge, no HA cluster |
| **High-volume** · 1,000,000 | ~30M | **~$12 / mo** | $200–$450 / mo | ~$188–$438/mo saved |

Cloudflare Free includes 100k requests/day and 100k D1 writes/day; Workers Paid ($5/mo) includes 10M requests/mo and 50M D1 writes/mo. Optional R2 release hosting includes 10 GB and $0 egress.

![Arnold — Open-source software licensing on Cloudflare for $0/mo](brand/arnold-social.png)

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

Read the [changelog](CHANGELOG.md) first: anything you need to do is listed under **Upgrading**. Your server shows its version at `/v1/health`.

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
