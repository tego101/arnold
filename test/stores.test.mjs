// Stores other than Stripe. Payloads follow each store's published webhook format.
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { after, before, test } from "node:test";
import { start } from "./server.mjs";

let s;
before(async () => { s = await start({ bindings: {
  POLAR_WEBHOOK_SECRET: "whsec_" + Buffer.from("polar").toString("base64"), PADDLE_WEBHOOK_SECRET: "paddle", LEMONSQUEEZY_WEBHOOK_SECRET: "lemon",
  GUMROAD_SELLER_ID: "seller", GUMROAD_WEBHOOK_TOKEN: "tok", GUMROAD_SIGNING_SECRET: "sign",
} }); });
after(() => s.stop());

const now = () => String(Math.floor(Date.now() / 1000));
const hook = async (path, body, headers, ok = 200) => {
  const r = await fetch(s.url + "/webhook/" + path, { method: "POST", body, headers });
  assert.equal(r.status, ok, await r.text());
};
const polar = (type, data) => {
  const body = JSON.stringify({ type, data }), t = now();
  const sig = createHmac("sha256", "polar").update(`m.${t}.${body}`).digest("base64");
  return hook("polar", body, { "webhook-id": "m", "webhook-timestamp": t, "webhook-signature": "v1," + sig });
};
const paddle = (event_type, data) => {
  const body = JSON.stringify({ event_type, data }), t = now();
  return hook("paddle", body, { "paddle-signature": `ts=${t};h1=${createHmac("sha256", "paddle").update(`${t}:${body}`).digest("hex")}` });
};
const lemon = (event_name, id, attributes) => {
  const body = JSON.stringify({ meta: { event_name }, data: { id, attributes: { user_email: "a@b.co", ...attributes } } });
  return hook("lemonsqueezy", body, { "x-signature": createHmac("sha256", "lemon").update(body).digest("hex") });
};
const gumroad = (fields, { token = "tok", headers, ok } = {}) => hook("gumroad" + (token ? "?token=" + token : ""), new URLSearchParams(fields), headers, ok);
/** Is each license of this product paid? */
const paid = async (product) => (await s.db.prepare("SELECT paid, suspended FROM licenses WHERE product = ? ORDER BY id").bind(product).all())
  .results.map((l) => Boolean(l.paid && !l.suspended));

test("Polar: access lasts until the paid period ends", async () => {
  const product = { name: "P", metadata: { license_product: "polar-sub", max_machines: "7" } };
  const order = { id: "o1", subscription_id: "s1", metadata: {}, product, customer: { email: "a@b.co" } };
  const sub = { id: "s1", metadata: {}, product, customer: { email: "a@b.co" } };
  await polar("order.created", { ...order, status: "pending" });
  assert.deepEqual(await paid("polar-sub"), []);
  await polar("subscription.active", { ...sub, status: "active" });
  await polar("order.paid", { ...order, status: "paid" });
  assert.deepEqual(await paid("polar-sub"), [true]);
  assert.equal((await s.db.prepare("SELECT max_machines m FROM licenses WHERE product = 'polar-sub'").first()).m, 7);
  await polar("subscription.canceled", { ...sub, status: "active", cancel_at_period_end: true });
  assert.deepEqual(await paid("polar-sub"), [true]);
  await polar("order.refunded", { ...order, status: "partially_refunded" });
  assert.deepEqual(await paid("polar-sub"), [true]);
  await polar("subscription.revoked", { ...sub, status: "canceled" });
  assert.deepEqual(await paid("polar-sub"), [false]);
});

test("Paddle: only an approved full refund ends a license", async () => {
  await paddle("transaction.completed", { id: "t1", custom_data: { license_product: "paddle-app" } });
  const adjust = (event, fields) => paddle("adjustment." + event, { id: "adj", transaction_id: "t1", ...fields });
  await adjust("created", { action: "refund", type: "full", status: "pending_approval" });
  await adjust("created", { action: "refund", type: "partial", status: "approved" });
  await adjust("created", { action: "credit", type: "full", status: "approved" });
  assert.deepEqual(await paid("paddle-app"), [true]);
  await adjust("created", { action: "chargeback", type: "full", status: "approved" });
  assert.deepEqual(await paid("paddle-app"), [false]);
  await adjust("created", { action: "chargeback_reverse", type: "full", status: "approved" });
  assert.deepEqual(await paid("paddle-app"), [true]);
  await adjust("updated", { action: "refund", type: "full", status: "approved" });
  assert.deepEqual(await paid("paddle-app"), [false]);
});

test("Lemon Squeezy: a subscription and its order share one license", async () => {
  const sub = (event, status) => lemon("subscription_" + event, "sub9", { order_id: 5, product_name: "Lemon App", variant_name: "Pro", status });
  await lemon("order_created", "5", { status: "paid", first_order_item: { product_name: "Lemon App", variant_name: "Pro" } });
  await sub("created", "active");
  assert.deepEqual(await paid("lemon-app"), [true]);
  await sub("cancelled", "cancelled");
  await sub("updated", "cancelled");
  await lemon("order_refunded", "5", { status: "partial_refund", refunded: false });
  assert.deepEqual(await paid("lemon-app"), [true]);
  await sub("expired", "expired");
  assert.deepEqual(await paid("lemon-app"), [false]);
  await sub("resumed", "active");
  assert.deepEqual(await paid("lemon-app"), [true]);
  await lemon("order_refunded", "5", { status: "refunded", refunded: true });
  assert.deepEqual(await paid("lemon-app"), [false]);
});

test("Gumroad: one license per subscription, which ends when it ends", async () => {
  const sale = { seller_id: "seller", sale_id: "g1", subscription_id: "gs", permalink: "gum", product_permalink: "https://x.gumroad.com/l/gum", email: "a@b.co", refunded: "false", disputed: "false", dispute_won: "false" };
  await gumroad(sale);
  await gumroad({ ...sale, sale_id: "g2", is_recurring_charge: "true" });
  assert.deepEqual(await paid("gum"), [true]);
  await gumroad({ subscription_id: "gs", resource_name: "cancellation", cancelled: "true" });
  assert.deepEqual(await paid("gum"), [true]);
  await gumroad({ subscription_id: "gs", resource_name: "subscription_ended", ended_reason: "cancelled" });
  assert.deepEqual(await paid("gum"), [false]);
  await gumroad({ subscription_id: "gs", resource_name: "subscription_restarted" });
  assert.deepEqual(await paid("gum"), [true]);
  await gumroad({ ...sale, sale_id: "g2", is_recurring_charge: "true", resource_name: "refund", refunded: "true" });
  assert.deepEqual(await paid("gum"), [false]);
});

test("Gumroad: a seller ID alone can't create a license", async () => {
  const sale = { seller_id: "seller", sale_id: "f1", permalink: "forged" };
  await gumroad(sale, { token: "", ok: 400 });
  await gumroad(sale, { token: "wrong", ok: 400 });
  await gumroad({ ...sale, seller_id: "other" }, { ok: 400 });
  const sign = (t) => ({ "content-type": "application/x-www-form-urlencoded",
    "x-gumroad-signature": `t=${t},v1=${createHmac("sha256", "sign").update(`${t}.${new URLSearchParams(sale)}`).digest("hex")}` });
  await gumroad(sale, { token: "", headers: sign(Number(now()) - 3600), ok: 400 });
  assert.deepEqual(await paid("forged"), []);
  await gumroad(sale, { token: "", headers: sign(now()) });
  assert.deepEqual(await paid("forged"), [true]);

  const bare = await start({ bindings: { GUMROAD_SELLER_ID: "seller" } });
  try {
    const r = await fetch(bare.url + "/webhook/gumroad", { method: "POST", body: new URLSearchParams(sale) });
    assert.equal(r.status, 404);
  } finally { await bare.stop(); }
});
