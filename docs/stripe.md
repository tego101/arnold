# Selling with Stripe

## 1. Add the webhook

In Stripe, add a webhook endpoint at `https://licenses.example.com/webhook` with these events:

- `checkout.session.completed`
- `checkout.session.async_payment_succeeded`
- `customer.subscription.updated`
- `customer.subscription.deleted`
- `charge.refunded`
- `charge.dispute.created`
- `charge.dispute.closed`

Put its signing secret and your Stripe secret key in `.prod.vars`, then run `npm run secrets`.

## 2. Mark what you sell

Add metadata to each Stripe product you want licensed. Products without `license_product` are ignored. Every other key can also go on a price, which overrides the product.

| Key | Example | Meaning |
|---|---|---|
| `license_product` | `my-app` | The product name your app sends |
| `key_prefix` | `MYAPP` | Optional 2–12 char uppercase prefix (e.g. `MYAPP-XXXXX-...`) |
| `max_machines` | `3` | Machines per unit bought. Default `3` |
| `license_mode` | `floating` | `node_locked` (default), `floating`, `trial`, or `offline` |
| `license_plan` | `pro` | Optional plan/tier name signed into the JWT |
| `license_features` | `ai,sync,export` | Comma-separated feature flags signed into the JWT |
| `license_quotas` | `{"exports":{"limit":100,"period":"monthly"}}` | Usage limits, `monthly` or `lifetime`, counted by `POST /v1/usage` |
| `lease_seconds` | `900` | Floating seat lease TTL in seconds (min 60, default 900) |
| `stale_days` | `30` | Auto-expire inactive machines after N days |
| `evict_lru` | `true` | Auto-evict the least-recently-seen machine when full |
| `perpetual_fallback` | `true` | Subscription keeps working on versions released before period end |
| `fallback_months` | `12` | One-time purchase updates window in months |

## 3. Sell

Use a Stripe Payment Link whose confirmation page redirects to
`https://licenses.example.com/success?session_id={CHECKOUT_SESSION_ID}`, or call `POST /v1/checkout` with a `price_id`. The buyer sees their key on the success page.

## Free trials without Stripe

Set `TRIAL_PRODUCTS`, as text under `vars` in `deploy.json`, then run `npm run deploy`:

```json
{
  "vars": {
    "TRIAL_PRODUCTS": "{\"my-app\":{\"days\":14,\"plan\":\"trial\",\"features\":[\"pro\"]}}"
  }
}
```

Your app starts a trial with `POST /v1/trial`, one per machine. The app picks its own `machine_id`, so a determined user can start another.

## Good to know

- Suspending is separate from billing, so a Stripe renewal never lifts a suspension.
- A `past_due` subscription keeps working while Stripe retries the card.
- Changing a subscription's plan, tier metadata, or quantity automatically syncs `max_machines`, `plan`, `features`, and `fallback_until` via `customer.subscription.updated`.
- That sync also replaces limits you edited by hand on subscription licenses. Change the subscription or its metadata instead.
- A perpetual fallback is only earned by paid periods, not by a free trial or an unpaid renewal.
- A dispute on a one-time purchase suspends the license. Winning lifts that suspension, but never one you set yourself. Disputes on subscriptions aren't handled: cancel or suspend those yourself.
- Anyone with a license key can open its page on `/portal`, free up its machines and reach the Stripe billing page. Keep that in mind when a whole team shares a key.
- A full refund ends a one-time license and revokes perpetual fallback. A partial refund doesn't.
- No email service is required: customers get their key on `/success` and manage machines or billing at `/portal`.

## Other stores (experimental)

Arnold also accepts signed webhooks from Merchant-of-Record and indie billing providers. Put the provider's secret in `.prod.vars` and run `npm run secrets`:

| Provider | Webhook URL | Secret env var(s) |
|---|---|---|
| **Polar.sh** | `https://licenses.example.com/webhook/polar` | `POLAR_WEBHOOK_SECRET` |
| **Paddle** | `https://licenses.example.com/webhook/paddle` | `PADDLE_WEBHOOK_SECRET` |
| **Lemon Squeezy** | `https://licenses.example.com/webhook/lemonsqueezy` | `LEMONSQUEEZY_WEBHOOK_SECRET` |
| **Gumroad** | `https://licenses.example.com/webhook/gumroad?token=...` | `GUMROAD_SELLER_ID` and `GUMROAD_WEBHOOK_TOKEN`, optional `GUMROAD_SIGNING_SECRET` |
| **GitHub Sponsors** | `https://licenses.example.com/webhook/github-sponsors` | `GITHUB_SPONSORS_WEBHOOK_SECRET`, optional `GITHUB_SPONSORS_PRODUCT` |

Pass `license_product` (and optionally `license_plan`, `license_features`, `max_machines`, `key_prefix`) in the provider's product/price metadata or `custom_data`. A canceled subscription keeps working until the end of the period the customer paid for. A full refund ends the license, and a partial refund doesn't.

### Giving buyers their key

Buyers from Polar, Paddle, Lemon Squeezy and Gumroad get their key at `https://licenses.example.com/claim`, with their order ID and purchase email. You can also send them there after checkout with `/claim?provider=polar&id={ORDER_ID}&email={EMAIL}`. The page turns off with `PORTAL: "off"`.

GitHub sponsors can't use this page, because their username and email are often public and anyone could enter them. Copy the key from the admin page and send it to them.

### Known limits

- **Not tested with real stores.** The tests use made-up webhooks. Make a test purchase and a refund before you sell.
- **Paddle** webhooks don't include the buyer's email, which `/claim` needs. Pass it as `email` in `custom_data` at checkout.
- **Lemon Squeezy** says on its [docs](https://docs.lemonsqueezy.com/help/webhooks/event-types) that it no longer takes new sellers and shuts down on March 31, 2027.
- **Gumroad** sends only sales to the Ping address in its settings. To hear about refunds, disputes and ended subscriptions, also [subscribe the same address](https://gumroad.com/api) to `refund`, `dispute`, `dispute_won`, `subscription_ended` and `subscription_restarted`. Those aren't signed, so they need `GUMROAD_WEBHOOK_TOKEN`: make up a long random value and put it in the address, as in the table.
- **On `/claim`,** Polar and Paddle subscribers enter their subscription ID, and Gumroad buyers enter their sale ID. Send them a link with it filled in, because it may not be on their receipt.
