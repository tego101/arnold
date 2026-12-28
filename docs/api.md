# API reference

Every Arnold also serves an OpenAPI 3.1 description of its public API at `/v1/openapi.json`.

## Public API

Send JSON. Errors look like `{ "error": "limit_reached", "message": "..." }`.

| Endpoint | Body | Returns |
|---|---|---|
| `POST /v1/activate` | `key`, `product`, `machine_id`, optional `name` | `token`, `expires_at`, `mode`, `plan`, `features`, `fallback_until` |
| `POST /v1/refresh` / `/v1/heartbeat` | `key`, `product`, `machine_id` | Fresh `token`, `expires_at`, and claims metadata |
| `POST /v1/deactivate` / `/v1/release` | `key`, `product`, `machine_id` | `ok` |
| `POST /v1/trial` | `product`, `machine_id`, optional `email`, `name` | `key`, `token`, `expires_at`, `mode`, `plan`, `features` |
| `POST /v1/usage` | `key`, `product`, `metric`, optional `amount`, `check_only` | `metric`, `period`, `used`, `limit`, `remaining` |
| `GET /v1/releases/:product/latest` | | Latest release metadata (`version`, `released_at`, `notes`) |
| `POST /v1/releases/check` | `key`, `product`, optional `current_version` | `latest`, `eligible_latest`, `update_available`, `fallback_until` |
| `POST /v1/checkout` | `price_id` | `url` of the Stripe payment page |
| `GET /v1/public-key` | | Active Ed25519 public key (JWK with `kid`) plus `keys` array |
| `GET /.well-known/jwks.json` | | Standard JWKS (`{ keys: [...] }`) for Ed25519 key rotation |
| `GET /v1/openapi.json` | | OpenAPI 3.1 specification |
| `GET /` & `GET /portal` | | Landing page & self-service customer portal UI |
| `POST /v1/portal/license` | `key` | License status, features, active machines, billing availability |
| `POST /v1/portal/deactivate` | `key`, `machine_id` | `ok` |
| `POST /v1/portal/billing` | `key`, optional `return_url` | `url` of the Stripe Customer Billing Portal |

Error codes: `bad_request`, `invalid_key`, `limit_reached`, `not_activated`, `suspended`, `not_paid`, `expired`, `unknown_price`, `trials_disabled`, `trial_used`, `no_billing`, `quota_exceeded`, `rate_limited`.

## Admin API

Send `Authorization: Bearer <ADMIN_TOKEN>`. Paths start with `/<ADMIN_PATH>`.

| Endpoint | Purpose |
|---|---|
| `GET /admin/api/licenses?q=&mode=&before=` | Search by email, product, plan, Stripe customer or full key; filter by mode |
| `GET /admin/api/licenses/export.csv` | Export filtered licenses as CSV |
| `POST /admin/api/licenses` | Create one: `product`, optional `email`, `mode`, `plan`, `features`, `quotas`, `max_machines`, `lease_seconds`, `stale_days`, `evict_lru`, `expires_at`, `fallback_until`, `notes` |
| `POST /admin/api/licenses/bulk` | Batch-generate 1–200 license keys |
| `GET /admin/api/licenses/:id` | Details, key, active machines, metered usage, and recent audit log |
| `PATCH /admin/api/licenses/:id` | Edit licensing settings, entitlements, quotas, expiry, suspension, notes |
| `POST /admin/api/licenses/:id/rotate-key` | Rotate the license key (`clear_activations?: boolean`) |
| `POST /admin/api/licenses/:id/offline-file` | Generate a signed `.lic` token (`machine_id?`, `expires_at?`) |
| `DELETE /admin/api/licenses/:id/activations?machine_id=` | Free up a seat |
| `GET /admin/api/audit?license_id=&before=` | Global or per-license audit log |
| `GET/POST/PATCH/DELETE /admin/api/webhooks` | Manage HMAC-SHA256 outbound webhooks (+ `POST /:id/test`) |
| `GET/POST/DELETE /admin/api/releases` | Manage product releases and plan/fallback version gating |
