# Cloudflare free-tier features

Arnold runs on one Cloudflare Worker and one D1 database out of the box, and takes advantage of several free Cloudflare primitives automatically or via optional bindings in `wrangler.jsonc` / `deploy.json`.

## Built-in (zero config)

- **Daily Cron Trigger (`0 3 * * *`)**: Configured in `wrangler.jsonc`. Automatically purges expired `rate_limits`, floating leases, and expired demo keys, and fires `license.expiring_soon` outbound webhooks at 7 days and 1 day before a license expires.
- **`request.cf` Geo & Anomaly Detection**: Every activation records `country`, `city`, and `asn` (shown in the Admin UI and Customer Portal). If a single license activates across 4+ distinct countries within 24 hours, Arnold logs and dispatches a `license.anomaly_detected` event.
- **Edge Caching (`caches.default`)**: `/v1/public-key`, `/.well-known/jwks.json`, and `/v1/openapi.json` are cached at the Cloudflare edge for 5 minutes so public reads don't hit D1.

## Optional free-tier bindings

### 1. Cloudflare R2 (`RELEASES_BUCKET`) — License-gated binaries & daily backups

Cloudflare R2 includes 10 GB storage, 10M reads/month, and **$0 egress**. Bind an R2 bucket as `RELEASES_BUCKET` in `wrangler.jsonc`:

```jsonc
"r2_buckets": [
  { "binding": "RELEASES_BUCKET", "bucket_name": "arnold-releases" }
]
```

Once bound:
- Upload release binaries with `PUT /<ADMIN_PATH>/admin/api/releases/:id/artifact?filename=app-2.0.0.dmg`.
- Apps download binaries via `POST /v1/releases/download` (validates license, `required_plan`, and perpetual `fallback_until`, then streams straight from R2).
- The daily Cron Trigger automatically writes a D1 license snapshot to `backups/licenses-YYYY-MM-DD.json`.

### 2. Native Edge Rate Limiter (`RATE_LIMITER`)

To avoid D1 writes on rate-limited endpoints under high traffic, bind Cloudflare's native edge rate limiter as `RATE_LIMITER`. When unbound, Arnold falls back to D1 fixed-window rate limiting (`RATE_LIMIT_PER_MIN`, default `120`, `"0"` disables).

### 3. Workers Analytics Engine (`ANALYTICS`)

Bind an Analytics Engine dataset as `ANALYTICS` to record non-blocking metrics for activations, downloads, and usage without adding rows to D1.

### 4. Cloudflare Turnstile (`TURNSTILE_SITE_KEY` + `TURNSTILE_SECRET_KEY`)

Keeps bots off the customer portal, the voucher page and the key pickup page. Most visitors never see it.

1. Create a widget in the Cloudflare dashboard under **Turnstile**, with your server's address as its hostname.
2. Add `"TURNSTILE_SITE_KEY": "..."` to `vars` in `deploy.json`, then run `npm run deploy`.
3. Add `TURNSTILE_SECRET_KEY=...` to `.prod.vars`, then run `npm run secrets`.

Do them in that order. With only the secret key, customers can't sign in. If you call `/v1/portal/license`, `/v1/redeem` or `/v1/claim` from your own page, send a fresh token as `turnstile_token` each time, with the action `portal`, `redeem` or `claim`.

### 5. Cloudflare Access / Zero Trust SSO (`CF_ACCESS_TEAM` + `CF_ACCESS_AUD`)

Free for up to 50 users. Put a Cloudflare Access application in front of `/<ADMIN_PATH>/admin*`, then set `CF_ACCESS_TEAM` and `CF_ACCESS_AUD` in `deploy.json` vars. Arnold verifies the `Cf-Access-Jwt-Assertion` RS256 JWT automatically so you can sign in with GitHub, Google, or a hardware key without pasting `ADMIN_TOKEN`.

### 6. Public Demo Mode (`DEMO_MODE=1`)

Set `"DEMO_MODE": "1"` in `deploy.json` vars to enable the interactive `/demo` sandbox (like [arnold.tego.dev/demo](https://arnold.tego.dev/demo)). Demo keys expire in 15 minutes, JWTs are capped at 5 minutes with `"demo": true`, minting requires a page-bound HMAC token + same-origin check, and caps are enforced at 5 keys/IP/hour and 50 active demo licenses globally.
