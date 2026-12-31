# API reference

Every Arnold also serves an OpenAPI 3.1 description of its public API at `/v1/openapi.json`.

## Public API

Send JSON. Errors look like `{ "error": "limit_reached", "message": "..." }`.

| Endpoint | Body / Auth | Returns |
|---|---|---|
| `POST /v1/activate` | `key`, `product`, `machine_id` (anything but `*`), optional `name`, `domain`, `replace_machine_id`, `burst` | `token`, `expires_at`, `mode`, `plan`, `features`, `fallback_until` |
| `POST /v1/refresh` / `/v1/heartbeat` | `key`, `product`, `machine_id` | Fresh `token`, `expires_at`, and claims metadata |
| `POST /v1/deactivate` / `/v1/release` | `key`, `product`, `machine_id` | `ok` |
| `POST /v1/trial` | `product`, `machine_id`, optional `email`, `name` | `key`, `token`, `expires_at`, `mode`, `plan`, `features` |
| `POST /v1/usage` | `key`, `product`, `metric`, optional `amount`, `check_only` | `metric`, `period`, `used`, `limit`, `remaining` |
| `GET /v1/releases/:product/latest` | Optional `?platform=` | Latest release metadata (`version`, `released_at`, `notes`) |
| `POST /v1/releases/check` | `key`, `product`, optional `current_version`, `platform` | `latest`, `eligible_latest`, `update_available`, `fallback_until` |
| `POST /v1/releases/download` | `key`, `product`, optional `version`, `platform` | Streams binary from R2 if hosted there, or returns `download_url`, `sha256`, `signature`. `platform` is required when a version has several files |
| `GET /v1/updates/tauri/:product/:target/:current_version` | Optional `Bearer <key>` or `?key=` | Tauri updater JSON (`204` if up to date) |
| `GET /v1/updates/electron/:product/latest.yml`, `latest-mac.yml`, `latest-linux.yml` | Optional `Bearer <key>` or `?key=`, `?platform=` | Electron updater YAML manifest for Windows, Mac or Linux |
| `GET /v1/updates/sparkle/:product/appcast.xml` | Optional `Bearer <key>` or `?key=`, `?platform=` | macOS Sparkle RSS/XML appcast |
| `POST /v1/checkout` | `price_id` | `url` of the Stripe payment page |
| `GET /v1/public-key` | | Active Ed25519 public key (JWK with `kid`) plus `keys` array (edge-cached) |
| `GET /.well-known/jwks.json` | | Standard JWKS (`{ keys: [...] }`) for Ed25519 key rotation (edge-cached) |
| `GET /v1/openapi.json` | | OpenAPI 3.1 specification (edge-cached) |
| `GET /v1/health` | | Health check and D1 latency (`{ ok, db_ms, version }`) |
| `GET /v1/badge/:product` | | Dynamic flat SVG latest-release badge for READMEs |
| `GET /redeem` & `POST /v1/redeem` | `code`, `email`, optional `turnstile_token` | Redeem a voucher/promo code for a real license key |
| `GET /claim` & `POST /v1/claim` | `provider` (`polar`, `paddle`, `lemonsqueezy`, `gumroad`), `order_id`, `email`, optional `turnstile_token` | The buyer's `key`, if the order ID and email match |
| `GET /device` & `POST /v1/device/start` | `product`, `machine_id` (anything but `*`), optional `name` | RFC 8628-style device-flow activation (`device_code`, `user_code`, `verification_url`) |
| `POST /v1/device/approve` / `/v1/device/poll` | `user_code` + `key` / `device_code` | Approve the device in a browser; the app polls for its signed token. Follows the same seat, swap and active-day limits as `/v1/activate` |
| `GET /v1/revocations` | | Edge-cached anonymous 16-hex SHA-256 hashes of revoked license IDs (zero-phone-home) |
| `POST /v1/portal/proof` & `POST /v1/verify-proof` | `key` / `proof` | Issue and verify signed B2B compliance certificates without exposing secret keys |
| `GET /` & `GET /portal` | | Home page ([your choice](branding.md)) & self-service customer portal UI |
| `POST /v1/portal/license` | `key`, optional `turnstile_token` | License status, features, active machines (with geo), team sub-keys, billing flag |
| `POST /v1/portal/deactivate` | `key`, `machine_id` | `ok` |
| `POST /v1/portal/billing` | `key` | `url` of the Stripe Customer Billing Portal |
| `POST /v1/portal/subkeys` | `key`, optional `email`, `name` | Issues a 1-seat team member sub-key (`id`, `key`) |
| `POST /v1/portal/subkeys/revoke` | `key`, `subkey_id` | Revokes a member sub-key (`ok`) |
| `POST /v1/portal/offline-file` | `key`, `machine_id` | Generates a signed machine-bound `.lic` file for `offline`-mode licenses. The machine keeps its seat until the file expires; only an admin can free it sooner |

Error codes: `bad_request`, `invalid_key`, `limit_reached`, `not_activated`, `suspended`, `not_paid`, `expired`, `unknown_price`, `trials_disabled`, `trial_used`, `no_billing`, `quota_exceeded`, `rate_limited`, `payload_too_large`, `subkey_forbidden`, `not_offline_license`, `offline_locked`, `turnstile_failed`, `domain_not_allowed`, `swap_limit_reached`, `invalid_voucher`, `platform_required`, `active_days_exhausted`, `invalid_code`, `expired_code`, `access_denied`, `invalid_proof`, `not_found`.

## Billing webhooks

| Endpoint | Provider | Verification |
|---|---|---|
| `POST /webhook` | Stripe | `Stripe-Signature` (`STRIPE_WEBHOOK_SECRET`) |
| `POST /webhook/polar` | Polar.sh | Standard Webhooks HMAC-SHA256 (`POLAR_WEBHOOK_SECRET`) |
| `POST /webhook/paddle` | Paddle | `Paddle-Signature` HMAC-SHA256 (`PADDLE_WEBHOOK_SECRET`) |
| `POST /webhook/lemonsqueezy` | Lemon Squeezy | `X-Signature` HMAC-SHA256 (`LEMONSQUEEZY_WEBHOOK_SECRET`) |
| `POST /webhook/gumroad` | Gumroad | `GUMROAD_SELLER_ID`, and `?token=` (`GUMROAD_WEBHOOK_TOKEN`) or `X-Gumroad-Signature` (`GUMROAD_SIGNING_SECRET`) |
| `POST /webhook/github-sponsors` | GitHub Sponsors | `X-Hub-Signature-256` (`GITHUB_SPONSORS_WEBHOOK_SECRET`) |

## Admin API

Send `Authorization: Bearer <ADMIN_TOKEN>`. Paths start with `/<ADMIN_PATH>`.

| Endpoint | Purpose |
|---|---|
| `GET /admin/api/licenses?q=&mode=&before=` | Search by email, product, plan, Stripe customer or full key; filter by mode |
| `GET /admin/api/licenses/export.csv` | Export filtered licenses as CSV |
| `POST /admin/api/licenses` | Create one: `product`, optional `email`, `mode`, `plan`, `key_prefix`, `features`, `quotas`, `max_machines`, `lease_seconds`, `stale_days`, `evict_lru`, `burst_seats`, `active_days_total`, `expires_at`, `fallback_until`, `notes` |
| `POST /admin/api/licenses/bulk` | Batch-generate 1–200 license keys |
| `GET /admin/api/licenses/:id` | Details, key, active machines (with geo), metered usage, and recent audit log |
| `PATCH /admin/api/licenses/:id` | Edit licensing settings, entitlements, quotas, expiry, suspension, notes |
| `POST /admin/api/licenses/:id/rotate-key` | Rotate the license key (`clear_activations?: boolean`) |
| `POST /admin/api/licenses/:id/offline-file` | Generate a signed `.lic` token (`machine_id?`, `expires_at?`) |
| `DELETE /admin/api/licenses/:id/activations?machine_id=` | Free up a seat |
| `GET /admin/api/audit?license_id=&before=` | Global or per-license audit log |
| `GET/POST/PATCH/DELETE /admin/api/webhooks` | Manage HMAC-SHA256 outbound webhooks (+ `POST /:id/test`) |
| `GET/POST/DELETE /admin/api/releases` | Manage product releases (`platform`, `signature`, `sha256`, `required_plan`, `download_url`) |
| `GET /admin/api/metrics` | Single-query overview metrics (`active_licenses`, `active_seats`, `activations_24h`, `expiring_7d`, `anomalies_7d`) |
| `POST /admin/api/licenses/:id/transfer` | Transfer license to a new email (`email`, optional `rotate_key`, `clear_activations`) |
| `GET/POST/DELETE /admin/api/vouchers` | Manage promo / bundle redemption codes |
| `PUT /admin/api/releases/:id/artifact?filename=` | Upload a release binary to Cloudflare R2 (`RELEASES_BUCKET`) for license-gated downloads |

## Outbound webhooks

Arnold signs every outbound webhook delivery with HMAC-SHA256 in `X-Arnold-Signature: t=<unix>,v1=<hex>` over `<unix>.<raw_body>`.

Events include: `license.created`, `license.bulk_created`, `license.updated`, `license.activated`, `license.deactivated`, `license.suspended`, `license.unsuspended`, `license.key_rotated`, `license.trial_started`, `license.subkey_created`, `license.subkey_revoked`, `license.subscription_synced`, `license.refunded`, `license.disputed`, `license.dispute_won`, `license.dispute_lost`, `license.expiring_soon` (fired by Cron at 7 days & 1 day), `license.anomaly_detected` (4+ distinct countries in 24h), and `webhook.test`.
