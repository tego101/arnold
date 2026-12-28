// Cases where a mistake would cost money or hand out access.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { start } from "./server.mjs";

let s;
before(async () => { s = await start(); });
after(() => s.stop());

const KEY = /<code>([0-9A-Z-]{29})<\/code>/;
const buy = async (id, opts) => {
  s.purchase(id, opts);
  return (await s.send(`/success?session_id=${id}`)).text.match(KEY)[1];
};
const find = async (key) => (await s.admin("?q=" + key)).json.licenses[0];
const activate = (key) => s.send("/v1/activate", "POST", { key, product: "my-app", machine_id: "pc" });
const metadata = { license_product: "my-app", perpetual_fallback: "true" };
const DAY = 86400, NOW = Math.floor(Date.now() / 1000);

function subscription(id, status, current_period_end) {
  return (s.stripe[`GET /v1/subscriptions/${id}`] = { id, object: "subscription", status, current_period_end,
    items: { data: [{ quantity: 1, price: { id: "price_1", metadata: {}, product: { id: "prod_1", metadata } } }] } });
}

test("canceling a free trial doesn't leave a perpetual license", async () => {
  const sub = subscription("sub_trial", "trialing", NOW + 14 * DAY);
  const key = await buy("cs_trial", { subscription: sub, metadata });
  await s.webhook("customer.subscription.updated", { id: sub.id });
  assert.equal((await activate(key)).status, 200);
  assert.equal((await find(key)).fallback_until, null);
  subscription("sub_trial", "canceled", NOW + 14 * DAY);
  await s.webhook("customer.subscription.deleted", { id: sub.id });
  assert.equal((await activate(key)).json.error, "not_paid");
});

test("an unpaid renewal doesn't extend the fallback, a paid one does", async () => {
  const sub = subscription("sub_due", "active", NOW + 30 * DAY);
  const key = await buy("cs_due", { subscription: sub, metadata });
  assert.equal((await find(key)).fallback_until, NOW + 30 * DAY);
  subscription("sub_due", "past_due", NOW + 60 * DAY);
  await s.webhook("customer.subscription.updated", { id: sub.id });
  assert.equal((await find(key)).fallback_until, NOW + 30 * DAY);
  subscription("sub_due", "active", NOW + 60 * DAY);
  await s.webhook("customer.subscription.updated", { id: sub.id });
  assert.equal((await find(key)).fallback_until, NOW + 60 * DAY);
});

test("winning a dispute lifts its own suspension but never an admin's", async () => {
  const key = await buy("cs_dispute");
  const { id } = await find(key);
  const event = (type, dispute, status) => s.webhook(`charge.dispute.${type}`, { id: dispute, status, payment_intent: "pi_cs_dispute" });
  const suspended = async () => Boolean((await find(key)).suspended);
  await event("created", "dp_a"); assert.equal(await suspended(), true);
  await event("closed", "dp_a", "won"); assert.equal(await suspended(), false);
  await event("created", "dp_a"); assert.equal(await suspended(), false, "a late repeat must not suspend again");
  await event("created", "dp_q"); assert.equal(await suspended(), true);
  await event("closed", "dp_q", "warning_closed"); assert.equal(await suspended(), false);
  await s.admin("/" + id, "PATCH", { suspended: true });
  await event("created", "dp_b"); await event("closed", "dp_b", "won");
  assert.equal(await suspended(), true);
});

test("syncing never merges two licenses that share a subscription", async () => {
  const sub = subscription("sub_two", "active", NOW + 30 * DAY);
  const one = await buy("cs_two_a", { subscription: sub, metadata }), two = await buy("cs_two_b", { subscription: sub, metadata: { license_product: "other-app" } });
  await s.webhook("customer.subscription.updated", { id: sub.id });
  assert.deepEqual([(await find(one)).product, (await find(two)).product], ["my-app", "other-app"]);
});

test("an AI token can't read a key rotated after its own request", async () => {
  const { id } = (await s.admin("", "POST", { product: "my-app" })).json;
  const { token } = (await s.ai("/tokens", "POST", { name: "t", can_write: true })).json;
  const tool = async (name, args) => {
    const r = await s.send("/mcp", "POST", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
      { authorization: `Bearer ${token}`, accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18" });
    return JSON.parse(JSON.parse(r.text.match(/\{.*\}/s)[0]).result.content[0].text);
  };
  const { request_id } = await tool("request_key_rotation", { license_id: id, reason: "leaked" });
  await s.ai("/requests/" + request_id, "POST", { approve: true });
  const current = async () => (await s.admin("/" + id)).json.key;
  assert.equal((await tool("check_request", { request_id })).key, await current());
  await s.admin(`/${id}/rotate-key`, "POST", {});
  assert.equal((await tool("check_request", { request_id })).key, undefined);
});

test("customer text can't become a spreadsheet formula", async () => {
  await s.admin("", "POST", { product: "my-app", email: '=HYPERLINK("http://x")' });
  const csv = (await s.admin("/export.csv")).text;
  assert.ok(csv.includes(`"'=HYPERLINK(`));
});

test("the billing portal always returns to Arnold", async () => {
  s.stripe["POST /v1/billing_portal/sessions"] = { id: "bps_1", url: "https://billing.stripe.com/x" };
  const key = await buy("cs_billing");
  assert.equal((await s.send("/v1/portal/billing", "POST", { key, return_url: "https://evil.example" })).status, 200);
  assert.ok(decodeURIComponent(s.stripeBodies.at(-1)).endsWith(`return_url=${s.url}/portal`));
});
