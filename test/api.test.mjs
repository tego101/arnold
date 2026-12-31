import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHmac, generateKeyPairSync } from "node:crypto";
import { after, before, test } from "node:test";
import { call, checkRelease, createGuard, guardMcpTool, hasFeature, isRevoked, pollDeviceFlow, recordUsage, startDeviceFlow, verify } from "../clients/js/license.mjs";
import { start } from "./server.mjs";

const prevPub = generateKeyPairSync("ed25519").publicKey.export({ format: "jwk" }).x;

let s;
before(async () => {
  s = await start({
    bindings: {
      LICENSE_PREVIOUS_PUBLIC_KEYS: prevPub,
      TRIAL_PRODUCTS: JSON.stringify({
        "my-app": { days: 7, plan: "trial", features: ["ai"], max_machines: 1 },
      }),
    },
  });
});
after(() => s.stop());

const KEY = /<code>([0-9A-Z-]{29})<\/code>/;
const keyOf = async (session) => (await s.send(`/success?session_id=${session}`)).text.match(KEY)?.[1];
const post = (action, key, machine_id, product = "my-app") => s.send(`/v1/${action}`, "POST", { key, machine_id, product });
const count = async (q) => (await s.admin("?q=" + q)).json.licenses.length;

test("purchase, webhook retries and success page give one license", async () => {
  s.purchase("cs_one");
  const before = await count("buyer");
  assert.equal(await s.webhook("checkout.session.completed", { id: "cs_one" }), 200);
  assert.equal(await s.webhook("checkout.session.completed", { id: "cs_one" }), 200);
  const page = await s.send("/success?session_id=cs_one");
  assert.match(page.text, KEY);
  assert.match(page.text, /My &lt;App&gt;/);
  assert.equal(await count("buyer"), before + 1);
});

test("forged webhook is refused", async () => {
  s.purchase("cs_forged");
  const before = await count("buyer");
  assert.equal(await s.webhook("checkout.session.completed", { id: "cs_forged" }, "whsec_wrong"), 400);
  assert.equal(await count("buyer"), before);
});

test("unpaid sessions and unrelated products give no key", async () => {
  s.purchase("cs_unpaid", { payment_status: "unpaid" });
  s.purchase("cs_other", { metadata: {} });
  assert.match((await s.send("/success?session_id=cs_unpaid")).text, /Payment processing/);
  assert.match((await s.send("/success?session_id=cs_other")).text, /No license found/);
  assert.match((await s.send("/success?session_id=cs_missing")).text, /No license found/);
});

test("activation limit, re-activation and deactivation", async () => {
  s.purchase("cs_limit");
  const key = await keyOf("cs_limit");
  assert.equal((await post("activate", key, "a")).status, 200);
  assert.equal((await post("activate", key.toLowerCase().replaceAll("-", ""), "b")).status, 200);
  assert.equal((await post("activate", key, "c")).json.error, "limit_reached");
  assert.equal((await post("activate", key, "a")).status, 200);
  assert.equal((await post("refresh", key, "c")).json.error, "not_activated");
  await post("deactivate", key, "a");
  assert.equal((await post("activate", key, "c")).status, 200);
});

test("simultaneous activations cannot exceed the limit", async () => {
  s.purchase("cs_race", { quantity: 2 }); // 2 x 2 machines
  const key = await keyOf("cs_race");
  const results = await Promise.all(Array.from({ length: 20 }, (_, i) => post("activate", key, "m" + i)));
  assert.equal(results.filter((r) => r.status === 200).length, 4);
});

test("wrong key, wrong product and missing fields", async () => {
  s.purchase("cs_wrong");
  const key = await keyOf("cs_wrong");
  assert.equal((await post("activate", "AAAAA-AAAAA", "a")).status, 404);
  assert.equal((await post("activate", key, "a", "other-app")).status, 404);
  assert.equal((await post("activate", key, "")).status, 400);
});

test("subscription syncs plan, features, quantity, and fallback window from Stripe", async () => {
  const periodEnd = Math.floor(Date.now() / 1000) + 30 * 86400;
  s.purchase("cs_sub", {
    subscription: { id: "sub_1", status: "active", current_period_end: periodEnd },
    metadata: { license_product: "my-app", max_machines: "2", license_plan: "pro", license_features: "sync,export", perpetual_fallback: "true" },
  });
  const key = await keyOf("cs_sub");
  const act = await post("activate", key, "a");
  assert.equal(act.status, 200);
  assert.equal(act.json.plan, "pro");
  assert.deepEqual(act.json.features, ["sync", "export"]);
  assert.equal(act.json.fallback_until, periodEnd);

  // Upgrade subscription quantity & tier via Stripe webhook
  const nextPeriodEnd = periodEnd + 30 * 86400;
  s.stripe["GET /v1/subscriptions/sub_1"] = {
    id: "sub_1", status: "active", current_period_end: nextPeriodEnd,
    items: {
      data: [{
        quantity: 3,
        price: {
          id: "price_team",
          metadata: { license_plan: "team", license_features: "sync,export,sso", max_machines: "2", perpetual_fallback: "true" },
          product: { id: "prod_1", metadata: { license_product: "my-app" } },
        },
      }],
    },
  };
  assert.equal(await s.webhook("customer.subscription.updated", { id: "sub_1" }), 200);
  const upgraded = await post("refresh", key, "a");
  assert.equal(upgraded.status, 200);
  assert.equal(upgraded.json.plan, "team");
  assert.deepEqual(upgraded.json.features, ["sync", "export", "sso"]);
  assert.equal(upgraded.json.fallback_until, nextPeriodEnd);

  // Cancel subscription: because perpetual_fallback is set, refresh returns fallback_only token
  s.stripe["GET /v1/subscriptions/sub_1"].status = "canceled";
  await s.webhook("customer.subscription.deleted", { id: "sub_1" });
  const fb = await post("refresh", key, "a");
  assert.equal(fb.status, 200);
  assert.equal(fb.json.fallback_only, true);
  assert.equal(fb.json.fallback_until, nextPeriodEnd);

  // Verify fallback token offline against releaseDate
  const okOld = await verify(fb.json.token, { publicKey: s.publicKey, product: "my-app", machineId: "a", releaseDate: nextPeriodEnd - 100 });
  assert.ok(okOld);
  assert.ok(hasFeature(okOld, "sso"));
  const badNew = await verify(fb.json.token, { publicKey: s.publicKey, product: "my-app", machineId: "a", releaseDate: nextPeriodEnd + 100 });
  assert.equal(badNew, null);
  const badNoDate = await verify(fb.json.token, { publicKey: s.publicKey, product: "my-app", machineId: "a" });
  assert.equal(badNoDate, null);

  // Resume subscription via past_due
  s.stripe["GET /v1/subscriptions/sub_1"].status = "past_due";
  await s.webhook("customer.subscription.updated", { id: "sub_1" });
  const resumed = await post("refresh", key, "a");
  assert.equal(resumed.status, 200);
  assert.equal(resumed.json.fallback_only, undefined);
});

test("full refund ends a license, partial does not, and disputes auto-suspend/restore", async () => {
  s.purchase("cs_refund");
  const key = await keyOf("cs_refund");
  await s.webhook("charge.refunded", { id: "ch_1", refunded: false, payment_intent: "pi_cs_refund" });
  assert.equal((await post("activate", key, "a")).status, 200);

  // Dispute created -> auto-suspended
  assert.equal(await s.webhook("charge.dispute.created", { id: "dp_1", payment_intent: "pi_cs_refund" }), 200);
  assert.equal((await post("refresh", key, "a")).json.error, "suspended");

  // Dispute won -> suspension lifted
  assert.equal(await s.webhook("charge.dispute.closed", { id: "dp_1", status: "won", payment_intent: "pi_cs_refund" }), 200);
  assert.equal((await post("refresh", key, "a")).status, 200);

  // Full refund -> not_paid
  await s.webhook("charge.refunded", { id: "ch_1", refunded: true, payment_intent: "pi_cs_refund" });
  assert.equal((await post("refresh", key, "a")).json.error, "not_paid");

  s.purchase("cs_early", { refunded: true });
  assert.equal((await post("activate", await keyOf("cs_early"), "a")).json.error, "not_paid");
});

test("floating licenses enforce concurrent leases, heartbeat, and auto-expiry", async () => {
  const made = await s.admin("", "POST", { product: "my-app", mode: "floating", max_machines: 1, lease_seconds: 120, plan: "ci" });
  assert.equal(made.status, 201);
  const { id, key } = made.json;

  const first = await post("activate", key, "runner-1");
  assert.equal(first.status, 200);
  assert.equal(first.json.mode, "floating");
  assert.equal(first.json.lease_seconds, 120);
  assert.equal((await post("activate", key, "runner-2")).json.error, "limit_reached");

  // Heartbeat renews lease
  assert.equal((await post("heartbeat", key, "runner-1")).status, 200);

  // Simulate expired lease in D1 -> runner-2 can immediately take the seat
  await s.db.prepare("UPDATE activations SET expires_at = unixepoch() - 10 WHERE license_id = ?").bind(id).run();
  assert.equal((await post("heartbeat", key, "runner-1")).json.error, "not_activated");
  assert.equal((await post("activate", key, "runner-2")).status, 200);

  // Release frees seat immediately
  assert.equal((await post("release", key, "runner-2")).status, 200);
  assert.equal((await post("activate", key, "runner-1")).status, 200);
});

test("stale machine auto-expiry and LRU seat eviction", async () => {
  // Stale auto-expiry
  const stale = await s.admin("", "POST", { product: "my-app", max_machines: 1, stale_days: 7 });
  assert.equal((await post("activate", stale.json.key, "old-pc")).status, 200);
  assert.equal((await post("activate", stale.json.key, "new-pc")).json.error, "limit_reached");
  await s.db.prepare("UPDATE activations SET last_seen = unixepoch() - 8 * 86400 WHERE license_id = ?").bind(stale.json.id).run();
  assert.equal((await post("activate", stale.json.key, "new-pc")).status, 200);

  // LRU eviction
  const lru = await s.admin("", "POST", { product: "my-app", max_machines: 2, evict_lru: true });
  assert.equal((await post("activate", lru.json.key, "m1")).status, 200);
  await s.db.prepare("UPDATE activations SET last_seen = unixepoch() - 100 WHERE license_id = ? AND machine_id = 'm1'").bind(lru.json.id).run();
  assert.equal((await post("activate", lru.json.key, "m2")).status, 200);
  assert.equal((await post("activate", lru.json.key, "m3")).status, 200); // evicts m1
  assert.equal((await post("refresh", lru.json.key, "m1")).json.error, "not_activated");
  assert.equal((await post("refresh", lru.json.key, "m2")).status, 200);
  assert.equal((await post("refresh", lru.json.key, "m3")).status, 200);
});

test("self-serve machine-bound trials", async () => {
  const disallowed = await s.send("/v1/trial", "POST", { product: "other-app", machine_id: "box-1" });
  assert.equal(disallowed.status, 403);
  assert.equal(disallowed.json.error, "trials_disabled");

  const t1 = await s.send("/v1/trial", "POST", { product: "my-app", machine_id: "box-1", email: "try@example.com" });
  assert.equal(t1.status, 201);
  assert.equal(t1.json.mode, "trial");
  assert.equal(t1.json.plan, "trial");
  assert.deepEqual(t1.json.features, ["ai"]);
  assert.ok(await verify(t1.json.token, { publicKey: s.publicKey, product: "my-app", machineId: "box-1", feature: "ai" }));

  // Requesting again while active returns the same trial
  const t2 = await s.send("/v1/trial", "POST", { product: "my-app", machine_id: "box-1" });
  assert.equal(t2.status, 200);
  assert.equal(t2.json.key, t1.json.key);
  assert.equal(t2.json.reused, true);

  // Once expired, the same machine cannot start another trial
  await s.db.prepare("UPDATE licenses SET expires_at = unixepoch() - 1 WHERE trial_machine = 'box-1'").run();
  const t3 = await s.send("/v1/trial", "POST", { product: "my-app", machine_id: "box-1" });
  assert.equal(t3.status, 409);
  assert.equal(t3.json.error, "trial_used");
});

test("customer self-service portal: view, deactivate machine, and Stripe billing portal", async () => {
  assert.equal((await s.send("/portal")).status, 200);
  s.purchase("cs_portal");
  const key = await keyOf("cs_portal");
  await post("activate", key, "laptop-1");

  const info = await s.send("/v1/portal/license", "POST", { key });
  assert.equal(info.status, 200);
  assert.equal(info.json.status, "active");
  assert.equal(info.json.has_billing_portal, true);
  assert.equal(info.json.activations.length, 1);

  assert.equal((await s.send("/v1/portal/deactivate", "POST", { key, machine_id: "laptop-1" })).status, 200);
  assert.equal((await post("refresh", key, "laptop-1")).json.error, "not_activated");

  s.stripe["POST /v1/billing_portal/sessions"] = { id: "bps_1", url: "https://billing.stripe.com/p/session/1" };
  const billing = await s.send("/v1/portal/billing", "POST", { key });
  assert.equal(billing.status, 200);
  assert.equal(billing.json.url, "https://billing.stripe.com/p/session/1");
});

test("admin API: auth, create, edit, rotate key, offline .lic, suspend, remove machine", async () => {
  assert.equal((await s.send("/testslug/admin/api/licenses")).status, 401);
  assert.equal((await s.send("/testslug/admin/api/licenses", "GET", undefined, { authorization: "Bearer nope" })).status, 401);
  const made = await s.admin("", "POST", {
    product: "my-app", email: "manual@example.com", max_machines: 1, plan: "pro", features: ["ai", "sync"],
  });
  assert.equal(made.status, 201);
  const { id, key } = made.json;
  await post("activate", key, "a");
  assert.equal((await s.admin("?q=" + key)).json.licenses[0].id, id);
  assert.equal((await s.admin("/" + id)).json.key, key);

  // Rotate key invalidates old key and clears activations when requested
  const rotated = await s.admin(`/${id}/rotate-key`, "POST", { clear_activations: true });
  assert.equal(rotated.status, 200);
  assert.notEqual(rotated.json.key, key);
  assert.equal(rotated.json.key_version, 2);
  assert.equal((await post("activate", key, "a")).status, 404);
  assert.equal((await post("activate", rotated.json.key, "a")).status, 200);
  assert.equal((await s.admin("/" + id)).json.key, rotated.json.key);

  // Offline .lic file generation (wildcard & machine-bound)
  const off = await s.admin(`/${id}/offline-file`, "POST", {});
  assert.equal(off.status, 200);
  assert.equal(off.json.machine_id, "*");
  const offClaims = await verify(off.json.license_file, { publicKey: s.publicKey, product: "my-app", machineId: "airgapped-1", feature: "ai" });
  assert.ok(offClaims && offClaims.offline === true && offClaims.plan === "pro");

  await s.admin("/" + id, "PATCH", { suspended: true });
  assert.equal((await post("refresh", rotated.json.key, "a")).json.error, "suspended");
  const soon = Math.floor(Date.now() / 1000) + 3600;
  await s.admin("/" + id, "PATCH", { suspended: false, expires_at: soon });
  assert.equal((await post("refresh", rotated.json.key, "a")).json.expires_at, soon);
  await s.admin(`/${id}/activations?machine_id=a`, "DELETE");
  assert.equal((await post("refresh", rotated.json.key, "a")).json.error, "not_activated");
  await s.admin("/" + id, "PATCH", { expires_at: 1 });
  assert.equal((await post("activate", rotated.json.key, "a")).json.error, "expired");
  assert.equal((await s.admin("/" + id, "PATCH", { max_machines: "9" })).status, 400);
});

test("the admin page is only at its secret address", async () => {
  const auth = { authorization: "Bearer admin-test-token" };
  assert.equal((await s.send("/testslug/admin")).status, 200);
  assert.equal((await s.send("/testslug/admin/api/licenses", "GET", undefined, auth)).status, 200);
  const unknown = await s.send("/nothing-here");
  for (const path of ["/admin", "/admin/api/licenses", "/wrong/admin", "/wrong/admin/api/licenses", "/wrong/admin/api/ai", "/undefined/admin"]) {
    const r = await s.send(path, "GET", undefined, auth);
    assert.deepEqual([r.status, r.text], [404, unknown.text], path);
  }
});

test("checkout only sells licensed prices", async () => {
  s.stripe["GET /v1/prices/price_ok"] = { id: "price_ok", active: true, type: "one_time", product: { metadata: { license_product: "my-app" } } };
  s.stripe["GET /v1/prices/price_no"] = { id: "price_no", active: true, type: "one_time", product: { metadata: {} } };
  s.stripe["POST /v1/checkout/sessions"] = { id: "cs_new", url: "https://checkout.stripe.com/x" };
  assert.equal((await s.send("/v1/checkout", "POST", { price_id: "price_ok" })).json.url, "https://checkout.stripe.com/x");
  assert.equal((await s.send("/v1/checkout", "POST", { price_id: "price_no" })).status, 404);
  assert.equal((await s.send("/v1/checkout", "POST", { price_id: "price_missing" })).status, 404);
});

test("JWKS key rotation, JS and Go clients verify tokens offline", async () => {
  const pubRes = await s.send("/v1/public-key");
  assert.equal(pubRes.status, 200);
  assert.equal(pubRes.json.x, s.publicKey);
  assert.ok(pubRes.json.kid);
  assert.equal(pubRes.json.keys.length, 2);
  const jwksRes = await s.send("/.well-known/jwks.json");
  assert.equal(jwksRes.status, 200);
  assert.equal(jwksRes.json.keys.length, 2);

  s.purchase("cs_client", { metadata: { license_product: "my-app", max_machines: "2", license_features: "ai" } });
  const key = await keyOf("cs_client");
  const { token } = await call(s.url, "activate", { key, product: "my-app", machineId: "pc" });
  const opts = { publicKeys: jwksRes.json, product: "my-app", machineId: "pc", feature: "ai" };
  assert.ok(await verify(token, opts));
  assert.equal(await verify(token, { ...opts, machineId: "other" }), null);
  assert.equal(await verify(token, { ...opts, feature: "missing" }), null);
  const [h, b, sig] = token.split(".");
  const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(b, "base64url")), exp: 9e9 })).toString("base64url");
  assert.equal(await verify(`${h}.${forged}.${sig}`, opts), null);
  await assert.rejects(call(s.url, "activate", { key: "nope", product: "my-app", machineId: "pc" }), { code: "invalid_key" });

  // Prepare an offline wildcard token and a fallback token for Go client tests too
  const cutoff = Math.floor(Date.now() / 1000) + 5000;
  const made = await s.admin("", "POST", { product: "my-app", features: ["ai"], expires_at: 1, fallback_until: cutoff });
  const off = await s.admin(`/${made.json.id}/offline-file`, "POST", { expires_at: cutoff });
  const fb = await post("activate", made.json.key, "pc");

  let go = true;
  try { execFileSync("go", ["version"]); } catch { go = false; }
  if (go) {
    execFileSync("go", ["test", "-count=1", "./..."], {
      cwd: "clients/go", stdio: "pipe",
      env: {
        ...process.env,
        TEST_TOKEN: token,
        TEST_PUB: s.publicKey,
        TEST_FORGED: `${h}.${forged}.${sig}`,
        TEST_OFFLINE: off.json.license_file,
        TEST_FALLBACK: fb.json.token,
        TEST_FALLBACK_CUTOFF: String(cutoff),
      },
    });
  }
});

test("home page and OpenAPI 3.1 spec are served", async () => {
  const home = await s.send("/");
  assert.equal(home.status, 200);
  assert.match(home.text, /Arnold/);
  const spec = await s.send("/v1/openapi.json");
  assert.equal(spec.status, 200);
  assert.equal(spec.json.openapi, "3.1.0");
  assert.ok(spec.json.paths["/v1/usage"]);
  assert.ok(spec.json.paths["/v1/releases/check"]);
});

test("metered usage quotas enforce monthly and lifetime limits", async () => {
  const made = await s.admin("", "POST", {
    product: "my-app",
    quotas: { api_calls: { limit: 5, period: "monthly" }, exports: { limit: 2, period: "lifetime" } },
  });
  const { key } = made.json;

  const u1 = await recordUsage(s.url, { key, product: "my-app", metric: "api_calls", amount: 3 });
  assert.deepEqual([u1.used, u1.limit, u1.remaining], [3, 5, 2]);
  const chk = await recordUsage(s.url, { key, product: "my-app", metric: "api_calls", checkOnly: true });
  assert.equal(chk.used, 3);
  await assert.rejects(recordUsage(s.url, { key, product: "my-app", metric: "api_calls", amount: 3 }), { code: "quota_exceeded" });

  const e1 = await recordUsage(s.url, { key, product: "my-app", metric: "exports", amount: 2 });
  assert.deepEqual([e1.period, e1.used, e1.remaining], ["lifetime", 2, 0]);
  await assert.rejects(recordUsage(s.url, { key, product: "my-app", metric: "exports", amount: 1 }), { code: "quota_exceeded" });
});

test("product releases and version gating respect perpetual fallback and plan", async () => {
  const base = Math.floor(Date.now() / 1000);
  assert.equal((await s.adminApi("releases", "", "POST", { product: "rel-app", version: "1.0.0", released_at: base - 2000, download_url: "https://dl.example/1.0.0" })).status, 201);
  assert.equal((await s.adminApi("releases", "", "POST", { product: "rel-app", version: "2.0.0", released_at: base - 500, download_url: "https://dl.example/2.0.0" })).status, 201);
  assert.equal((await s.adminApi("releases", "", "POST", { product: "rel-app", version: "2.1.0-ent", released_at: base - 100, download_url: "https://dl.example/2.1.0", required_plan: "enterprise" })).status, 201);

  const pubLatest = await s.send("/v1/releases/rel-app/latest");
  assert.equal(pubLatest.status, 200);
  assert.equal(pubLatest.json.version, "2.1.0-ent");
  assert.equal(pubLatest.json.download_url, null); // gated by required_plan

  // Expired license with fallback_until between 1.0.0 and 2.0.0 can only download 1.0.0
  const fbLic = await s.admin("", "POST", { product: "rel-app", expires_at: 1, fallback_until: base - 1000 });
  const check = await checkRelease(s.url, { key: fbLic.json.key, product: "rel-app", currentVersion: "0.9.0" });
  assert.equal(check.latest.version, "2.1.0-ent");
  assert.equal(check.eligible_latest.version, "1.0.0");
  assert.equal(check.eligible_latest.download_url, "https://dl.example/1.0.0");
  assert.equal(check.update_available, true);
});

test("bulk key generation and CSV export", async () => {
  const bulk = await s.admin("/bulk", "POST", { product: "promo-app", count: 5, plan: "indie", max_machines: 2 });
  assert.equal(bulk.status, 201);
  assert.equal(bulk.json.count, 5);
  assert.equal(bulk.json.licenses.length, 5);
  assert.equal((await post("activate", bulk.json.licenses[0].key, "pc", "promo-app")).status, 200);

  const csv = await s.admin("/export.csv?q=promo-app");
  assert.equal(csv.status, 200);
  assert.match(csv.headers.get("content-type"), /text\/csv/);
  assert.equal(csv.text.trim().split("\r\n").length, 6); // header + 5 rows
});

test("audit logs and HMAC-signed outbound webhooks", async () => {
  const hook = await s.adminApi("webhooks", "", "POST", { url: "https://hooks.test/events", events: ["license.created", "license.suspended"] });
  assert.equal(hook.status, 201);
  assert.match(hook.json.secret, /^whsec_arn_/);

  const testRes = await s.adminApi("webhooks", `/${hook.json.id}/test`, "POST", {});
  assert.equal(testRes.json.status, 200);

  const made = await s.admin("", "POST", { product: "hook-app" });
  await s.admin(`/${made.json.id}`, "PATCH", { suspended: true });

  // Verify audit log captured both events
  const audit = await s.adminApi("audit", `?license_id=${made.json.id}`);
  assert.equal(audit.status, 200);
  const names = audit.json.events.map((e) => e.event);
  assert.ok(names.includes("license.created"));
  assert.ok(names.includes("license.suspended"));

  // Verify outbound webhook received signed payloads
  const received = s.webhooksReceived.filter((w) => w.body.license_id === made.json.id);
  assert.ok(received.length >= 2);
  assert.match(received[0].signature, /^t=\d+,v1=[0-9a-f]{64}$/);
  await s.adminApi("webhooks", `/${hook.json.id}`, "DELETE");
});

test("D1 rate limiter returns 429 when limit is exceeded", async () => {
  const limited = await start({ bindings: { RATE_LIMIT_PER_MIN: "2" } });
  try {
    const r1 = await limited.send("/v1/activate", "POST", { key: "x", product: "p", machine_id: "m" });
    const r2 = await limited.send("/v1/activate", "POST", { key: "x", product: "p", machine_id: "m" });
    const r3 = await limited.send("/v1/activate", "POST", { key: "x", product: "p", machine_id: "m" });
    assert.equal(r1.status, 404);
    assert.equal(r2.status, 404);
    assert.equal(r3.status, 429);
    assert.equal(r3.json.error, "rate_limited");
    assert.ok(r3.headers.get("retry-after"));
  } finally {
    await limited.stop();
  }
});

test("security hardening: headers, SSRF protection, payload cap, alg confusion, and auth brute-force limit", async () => {
  // Security headers on responses & CSP on /success
  const home = await s.send("/");
  assert.equal(home.headers.get("x-content-type-options"), "nosniff");
  assert.equal(home.headers.get("x-frame-options"), "DENY");
  assert.equal(home.headers.get("referrer-policy"), "no-referrer");
  assert.ok(home.headers.get("permissions-policy"));
  const success = await s.send("/success");
  assert.match(success.headers.get("content-security-policy") ?? "", /default-src 'none'/);

  // SSRF blocked on webhook creation and release download URLs
  for (const badUrl of [
    "http://hooks.test/plain",
    "https://127.0.0.1/hook",
    "https://localhost/hook",
    "https://169.254.169.254/latest/meta-data",
    "https://10.0.0.1/internal",
    "https://192.168.1.1/router",
    "https://user:pass@hooks.test/creds",
    "https://[::1]/loopback",
  ]) {
    assert.equal((await s.adminApi("webhooks", "", "POST", { url: badUrl })).status, 400, badUrl);
  }
  assert.equal((await s.adminApi("releases", "", "POST", { product: "sec", version: "1.0", download_url: "javascript:alert(1)" })).status, 400);

  // Oversized payload rejected with 413
  const huge = await fetch(s.url + "/v1/activate", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ key: "x".repeat(70_000), product: "my-app", machine_id: "m" }),
  });
  assert.equal(huge.status, 413);

  // JWT alg:none rejected by client verifier
  const fakeHead = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
  const fakeBody = Buffer.from(JSON.stringify({ sub: "1", product: "my-app", machine: "pc", exp: 9e9 })).toString("base64url");
  assert.equal(await verify(`${fakeHead}.${fakeBody}.`, { publicKey: s.publicKey, product: "my-app", machineId: "pc" }), null);

  // Failed admin auth brute-force rate limit triggers 429 after 20 failures
  const rlServer = await start({ bindings: { RATE_LIMIT_PER_MIN: "120" } });
  try {
    let lastStatus = 0;
    for (let i = 0; i < 21; i++) {
      const r = await rlServer.send("/testslug/admin/api/licenses", "GET", undefined, { authorization: "Bearer wrong" });
      lastStatus = r.status;
    }
    assert.equal(lastStatus, 429);
  } finally {
    await rlServer.stop();
  }
});

test("demo mode is 404 by default, protected against abuse, and works end-to-end when DEMO_MODE=1", async () => {
  assert.equal((await s.send("/demo")).status, 404);
  assert.equal((await s.send("/v1/demo/issue", "POST", { mode: "node_locked" })).status, 404);

  const demoSrv = await start({ bindings: { DEMO_MODE: "1", HOME_PAGE: "landing" } });
  try {
    const home = await demoSrv.send("/");
    assert.match(home.text, /Try Live Demo/);
    const demoPageRes = await demoSrv.send("/demo");
    assert.equal(demoPageRes.status, 200);
    const pageToken = demoPageRes.text.match(/const DEMO_TOKEN = "([^"]+)"/)?.[1];
    assert.ok(pageToken);

    // Direct API calls without page token or from foreign Origin are blocked
    assert.equal((await demoSrv.send("/v1/demo/issue", "POST", { mode: "offline" })).status, 403);
    assert.equal((await demoSrv.send("/v1/demo/issue", "POST", { mode: "offline" }, { "x-demo-token": pageToken, origin: "https://evil.example" })).status, 403);
    assert.equal((await demoSrv.send("/v1/checkout", "POST", { price_id: "price_1" })).status, 403);

    const issued = await demoSrv.send("/v1/demo/issue", "POST", { mode: "offline" }, { "x-demo-token": pageToken });
    assert.equal(issued.status, 201);
    assert.equal(issued.json.product, "demo-app");
    assert.equal(issued.json.demo, true);
    assert.ok(issued.json.offline_file);
    const claims = await verify(issued.json.offline_file, { publicKey: demoSrv.publicKey, product: "demo-app", machineId: "any-box", feature: "ai" });
    assert.ok(claims && claims.demo === true);

    const rel = await checkRelease(demoSrv.url, { key: issued.json.key, product: "demo-app", currentVersion: "1.0.0" });
    assert.equal(rel.eligible_latest.version, "2.1.0-pro");

    const usage = await recordUsage(demoSrv.url, { key: issued.json.key, product: "demo-app", metric: "api_calls", amount: 1 });
    assert.deepEqual([usage.used, usage.limit], [1, 5]);
  } finally {
    await demoSrv.stop();
  }
});

test("prefixed keys, team sub-keys, and self-serve portal offline .lic files", async () => {
  const team = await s.admin("", "POST", { product: "team-app", max_machines: 2, plan: "team", features: ["sso"], key_prefix: "TEAM" });
  assert.equal(team.status, 201);
  assert.match(team.json.key, /^TEAM-[0-9A-Z]{5}-[0-9A-Z]{5}-[0-9A-Z]{5}-[0-9A-Z]{5}-[0-9A-Z]{5}$/);

  // Issue a member sub-key from /portal
  const sub = await s.send("/v1/portal/subkeys", "POST", { key: team.json.key, email: "dev@co.com", name: "Alice" });
  assert.equal(sub.status, 201);
  assert.match(sub.json.key, /^TEAM-/);
  assert.equal((await post("activate", sub.json.key, "alice-mac", "team-app")).status, 200);

  // Suspending parent immediately blocks the sub-key too
  await s.admin(`/${team.json.id}`, "PATCH", { suspended: true });
  assert.equal((await post("refresh", sub.json.key, "alice-mac", "team-app")).json.error, "suspended");
  await s.admin(`/${team.json.id}`, "PATCH", { suspended: false });
  assert.equal((await post("refresh", sub.json.key, "alice-mac", "team-app")).status, 200);

  // Revoke sub-key from /portal
  assert.equal((await s.send("/v1/portal/subkeys/revoke", "POST", { key: team.json.key, subkey_id: sub.json.id })).status, 200);
  assert.equal((await post("refresh", sub.json.key, "alice-mac", "team-app")).status, 404);

  // Self-serve offline .lic from /portal
  const offLic = await s.admin("", "POST", { product: "airgap-app", mode: "offline", max_machines: 1, features: ["pro"] });
  const dl = await s.send("/v1/portal/offline-file", "POST", { key: offLic.json.key, machine_id: "bunker-1" });
  assert.equal(dl.status, 200);
  const claims = await verify(dl.json.license_file, { publicKey: s.publicKey, product: "airgap-app", machineId: "bunker-1", feature: "pro" });
  assert.ok(claims && claims.offline === true);
});

test("multi-provider billing webhooks (Polar, Paddle, Lemon Squeezy, Gumroad)", async () => {
  const srv = await start({
    bindings: {
      POLAR_WEBHOOK_SECRET: "whsec_" + Buffer.from("polar-secret").toString("base64"),
      PADDLE_WEBHOOK_SECRET: "paddle-secret",
      LEMONSQUEEZY_WEBHOOK_SECRET: "ls-secret",
      GUMROAD_SELLER_ID: "seller_123",
      GUMROAD_WEBHOOK_TOKEN: "gum-token",
    },
  });
  try {
    const ts = String(Math.floor(Date.now() / 1000));

    // Polar.sh
    const polarBody = JSON.stringify({ type: "order.created", data: { id: "ord_1", metadata: { license_product: "polar-app", license_plan: "pro" }, customer: { email: "p@ex.com" } } });
    const polarSig = createHmac("sha256", Buffer.from("polar-secret")).update(`msg_1.${ts}.${polarBody}`).digest("base64");
    const rPolar = await fetch(srv.url + "/webhook/polar", {
      method: "POST", body: polarBody,
      headers: { "webhook-id": "msg_1", "webhook-timestamp": ts, "webhook-signature": `v1,${polarSig}` },
    });
    assert.equal(rPolar.status, 200);
    assert.equal((await srv.admin("?q=polar-app")).json.licenses.length, 1);

    // Paddle
    const paddleBody = JSON.stringify({ event_type: "transaction.completed", data: { id: "txn_1", custom_data: { license_product: "paddle-app", email: "pad@ex.com" } } });
    const paddleSig = createHmac("sha256", "paddle-secret").update(`${ts}:${paddleBody}`).digest("hex");
    const rPaddle = await fetch(srv.url + "/webhook/paddle", {
      method: "POST", body: paddleBody, headers: { "paddle-signature": `ts=${ts};h1=${paddleSig}` },
    });
    assert.equal(rPaddle.status, 200);
    assert.equal((await srv.admin("?q=paddle-app")).json.licenses.length, 1);

    // Lemon Squeezy
    const lsBody = JSON.stringify({ meta: { event_name: "order_created", custom_data: { license_product: "ls-app" } }, data: { id: "ls_1", attributes: { user_email: "ls@ex.com" } } });
    const lsSig = createHmac("sha256", "ls-secret").update(lsBody).digest("hex");
    const rLs = await fetch(srv.url + "/webhook/lemonsqueezy", {
      method: "POST", body: lsBody, headers: { "x-signature": lsSig },
    });
    assert.equal(rLs.status, 200);
    assert.equal((await srv.admin("?q=ls-app")).json.licenses.length, 1);

    // Gumroad
    const gumBody = new URLSearchParams({ seller_id: "seller_123", sale_id: "sale_1", product_permalink: "gum-app", email: "g@ex.com" });
    const rGum = await fetch(srv.url + "/webhook/gumroad?token=gum-token", { method: "POST", body: gumBody });
    assert.equal(rGum.status, 200);
    assert.equal((await srv.admin("?q=gum-app")).json.licenses.length, 1);

    // Buyer can claim their key at /claim + POST /v1/claim with order_id + email
    assert.equal((await srv.send("/claim")).status, 200);
    const claimed = await srv.send("/v1/claim", "POST", { provider: "polar", order_id: "ord_1", email: "p@ex.com" });
    assert.equal(claimed.status, 200);
    assert.equal(claimed.json.product, "polar-app");
    assert.equal((await srv.send("/v1/activate", "POST", { key: claimed.json.key, product: "polar-app", machine_id: "m1" })).status, 200);
    // Wrong email cannot claim
    assert.equal((await srv.send("/v1/claim", "POST", { provider: "polar", order_id: "ord_1", email: "wrong@ex.com" })).status, 404);

    // Polar refund revokes license and blocks /v1/claim
    const polarRef = JSON.stringify({ type: "order.refunded", data: { id: "ord_1" } });
    const polarRefSig = createHmac("sha256", Buffer.from("polar-secret")).update(`msg_2.${ts}.${polarRef}`).digest("base64");
    assert.equal((await fetch(srv.url + "/webhook/polar", {
      method: "POST", body: polarRef,
      headers: { "webhook-id": "msg_2", "webhook-timestamp": ts, "webhook-signature": `v1,${polarRefSig}` },
    })).status, 200);
    assert.equal((await srv.send("/v1/claim", "POST", { provider: "polar", order_id: "ord_1", email: "p@ex.com" })).status, 404);

    // Paddle chargeback suspends
    const padCb = JSON.stringify({ event_type: "adjustment.created", data: { transaction_id: "txn_1", action: "chargeback" } });
    const padCbSig = createHmac("sha256", "paddle-secret").update(`${ts}:${padCb}`).digest("hex");
    assert.equal((await fetch(srv.url + "/webhook/paddle", {
      method: "POST", body: padCb, headers: { "paddle-signature": `ts=${ts};h1=${padCbSig}` },
    })).status, 200);
    assert.equal((await srv.send("/v1/claim", "POST", { provider: "paddle", order_id: "txn_1", email: "pad@ex.com" })).status, 404);

    // Gumroad dispute suspends, dispute_won restores
    await fetch(srv.url + "/webhook/gumroad?token=gum-token", { method: "POST", body: new URLSearchParams({ seller_id: "seller_123", sale_id: "sale_1", disputed: "true" }) });
    assert.equal((await srv.send("/v1/claim", "POST", { provider: "gumroad", order_id: "sale_1", email: "g@ex.com" })).status, 404);
    await fetch(srv.url + "/webhook/gumroad?token=gum-token", { method: "POST", body: new URLSearchParams({ seller_id: "seller_123", sale_id: "sale_1", dispute_won: "true" }) });
    assert.equal((await srv.send("/v1/claim", "POST", { provider: "gumroad", order_id: "sale_1", email: "g@ex.com" })).status, 200);

    // Forged signature rejected
    const bad = await fetch(srv.url + "/webhook/lemonsqueezy", { method: "POST", body: lsBody, headers: { "x-signature": "bad" } });
    assert.equal(bad.status, 400);
  } finally {
    await srv.stop();
  }
});

test("native updater feeds (Tauri, Electron, Sparkle) and license-gated download", async () => {
  const base = Math.floor(Date.now() / 1000);
  await s.adminApi("releases", "", "POST", {
    product: "desk-app", version: "3.0.0", released_at: base - 10,
    download_url: "https://dl.example/desk-3.0.0.tar.gz", platform: "darwin-aarch64",
    signature: "dW50cnVzdGVkIGNvbW1lbnQ=", sha256: "abc123", file_size: 4096, notes: "Big release",
  });

  const tauri = await s.send("/v1/updates/tauri/desk-app/darwin-aarch64/2.0.0");
  assert.equal(tauri.status, 200);
  assert.equal(tauri.json.version, "3.0.0");
  assert.equal(tauri.json.platforms["darwin-aarch64"].url, "https://dl.example/desk-3.0.0.tar.gz");
  assert.equal((await s.send("/v1/updates/tauri/desk-app/darwin-aarch64/3.0.0")).status, 204);

  const elec = await s.send("/v1/updates/electron/desk-app/latest-mac.yml");
  assert.equal(elec.status, 200);
  assert.match(elec.text, /version: 3\.0\.0/);

  const sparkle = await s.send("/v1/updates/sparkle/desk-app/appcast.xml");
  assert.equal(sparkle.status, 200);
  assert.match(sparkle.text, /<sparkle:version>3\.0\.0<\/sparkle:version>/);

  const lic = await s.admin("", "POST", { product: "desk-app" });
  const dl = await s.send("/v1/releases/download", "POST", { key: lic.json.key, product: "desk-app" });
  assert.equal(dl.status, 200);
  assert.equal(dl.json.download_url, "https://dl.example/desk-3.0.0.tar.gz");
});

test("multi-product suites, domain locking, grace periods, swap caps, and license transfers", async () => {
  // Multi-product suite + domain locking
  const suite = await s.admin("", "POST", {
    product: "suite-core",
    extra_products: ["suite-cli", "suite-plugin"],
    allowed_domains: ["acme.com", "*.acme.com"],
    max_machines: 2,
  });
  assert.equal(suite.status, 201);
  // Missing or wrong domain rejected
  assert.equal((await s.send("/v1/activate", "POST", { key: suite.json.key, product: "suite-cli", machine_id: "srv1" })).json.error, "domain_not_allowed");
  assert.equal((await s.send("/v1/activate", "POST", { key: suite.json.key, product: "suite-cli", machine_id: "srv1", domain: "evil.com" })).json.error, "domain_not_allowed");
  // Valid wildcard domain + secondary suite product succeeds
  const act = await s.send("/v1/activate", "POST", { key: suite.json.key, product: "suite-cli", machine_id: "srv1", domain: "app.acme.com" });
  assert.equal(act.status, 200);
  assert.ok(await verify(act.json.token, { publicKey: s.publicKey, product: "suite-cli", machineId: "srv1", domain: "app.acme.com" }));
  assert.equal(await verify(act.json.token, { publicKey: s.publicKey, product: "suite-cli", machineId: "srv1", domain: "other.com" }), null);

  // Grace period allows soft renewal after expires_at
  const expiredYesterday = Math.floor(Date.now() / 1000) - 3600;
  const graced = await s.admin("", "POST", { product: "grace-app", expires_at: expiredYesterday, grace_days: 5 });
  const gAct = await post("activate", graced.json.key, "m1", "grace-app");
  assert.equal(gAct.status, 200);
  assert.equal(gAct.json.in_grace, true);
  assert.ok(gAct.json.grace_until > Math.floor(Date.now() / 1000));

  // Anti-seat-cycling monthly swap cap
  const capped = await s.admin("", "POST", { product: "swap-app", max_machines: 1, max_swaps_per_month: 1 });
  assert.equal((await post("activate", capped.json.key, "pc1", "swap-app")).status, 200);
  assert.equal((await post("deactivate", capped.json.key, "pc1", "swap-app")).status, 200);
  // 1 deactivation logged -> activating a brand-new machine hits swap_limit_reached
  const blocked = await post("activate", capped.json.key, "pc2", "swap-app");
  assert.equal(blocked.status, 429);
  assert.equal(blocked.json.error, "swap_limit_reached");

  // License transfer with key rotation
  const xfer = await s.admin(`/${suite.json.id}/transfer`, "POST", { email: "newowner@acme.com", rotate_key: true, clear_activations: true });
  assert.equal(xfer.status, 200);
  assert.equal(xfer.json.email, "newowner@acme.com");
  assert.ok(xfer.json.key && xfer.json.key !== suite.json.key);
  assert.equal((await s.send("/v1/activate", "POST", { key: suite.json.key, product: "suite-core", machine_id: "srv1", domain: "acme.com" })).status, 404);
  assert.equal((await s.send("/v1/activate", "POST", { key: xfer.json.key, product: "suite-core", machine_id: "srv1", domain: "acme.com" })).status, 200);
});

test("vouchers (/redeem), health, admin metrics, SVG badge, and CLI offline verify", async () => {
  assert.equal((await s.send("/redeem")).status, 200);
  const v = await s.adminApi("vouchers", "", "POST", { product: "promo-app", code: "SUMO-2026", plan: "lifetime", max_uses: 1, max_machines: 2 });
  assert.equal(v.status, 201);
  assert.equal(v.json.code, "SUMO-2026");

  const r1 = await s.send("/v1/redeem", "POST", { code: "sumo-2026", email: "winner@example.com" });
  assert.equal(r1.status, 201);
  assert.equal(r1.json.plan, "lifetime");
  const act = await post("activate", r1.json.key, "box-1", "promo-app");
  assert.equal(act.status, 200);
  // Second redemption fails because max_uses = 1
  assert.equal((await s.send("/v1/redeem", "POST", { code: "SUMO-2026", email: "second@example.com" })).status, 404);

  // Health, metrics, and SVG badge
  const health = await s.send("/v1/health");
  assert.equal(health.status, 200);
  assert.equal(health.json.ok, true);
  assert.equal(typeof health.json.db_ms, "number");

  const metrics = await s.adminApi("metrics");
  assert.equal(metrics.status, 200);
  assert.ok(metrics.json.total_licenses >= 1);

  const badge = await s.send("/v1/badge/desk-app");
  assert.equal(badge.status, 200);
  assert.match(badge.headers.get("content-type"), /image\/svg\+xml/);
  assert.match(badge.text, /v3\.0\.0/);

  // CLI offline verify
  const cliOut = execFileSync(process.execPath, [
    "bin/arnold.mjs", "verify", act.json.token, "--pub", s.publicKey, "--product", "promo-app", "--machine", "box-1",
  ], { encoding: "utf8" });
  assert.equal(JSON.parse(cliOut).product, "promo-app");
});

test("device-flow activation, smart seat handoff, active-days bank, and burst seats", async () => {
  // Device-Flow Activation (RFC 8628-style)
  assert.equal((await s.send("/device")).status, 200);
  const lic = await s.admin("", "POST", { product: "cli-app", max_machines: 1, burst_seats: 2, features: ["ai"] });
  const started = await startDeviceFlow(s.url, { product: "cli-app", machineId: "ssh-box", name: "Prod SSH" });
  assert.match(started.user_code, /^[0-9A-Z]{3}-[0-9A-Z]{4}$/);
  assert.equal((await pollDeviceFlow(s.url, started.device_code)).status, "pending");

  const appRes = await s.send("/v1/device/approve", "POST", { user_code: started.user_code, key: lic.json.key });
  assert.equal(appRes.status, 200);
  const claimed = await pollDeviceFlow(s.url, started.device_code);
  assert.equal(claimed.status, "approved");
  assert.ok(await verify(claimed.token, { publicKey: s.publicKey, product: "cli-app", machineId: "ssh-box", feature: "ai" }));
  // Re-polling a claimed code fails with 410
  await assert.rejects(pollDeviceFlow(s.url, started.device_code), { code: "expired_code" });

  // Smart Seat Handoff: 409 returns active_machines, and replace_machine_id swaps in 1 step
  const full = await post("activate", lic.json.key, "new-laptop", "cli-app");
  assert.equal(full.status, 409);
  assert.equal(full.json.active_machines[0].machine_id, "ssh-box");
  const swapped = await s.send("/v1/activate", "POST", {
    key: lic.json.key, product: "cli-app", machine_id: "new-laptop", replace_machine_id: "ssh-box",
  });
  assert.equal(swapped.status, 200);
  assert.equal((await post("refresh", lic.json.key, "ssh-box", "cli-app")).json.error, "not_activated");

  // AI-Agent Burst Seats: allow ephemeral 5m burst seats beyond max_machines
  const burst1 = await s.send("/v1/activate", "POST", { key: lic.json.key, product: "cli-app", machine_id: "agent-1", burst: true });
  assert.equal(burst1.status, 200);
  assert.equal(burst1.json.burst, true);

  // Active-Days Time-Bank
  const bank = await s.admin("", "POST", { product: "bank-app", active_days_total: 1 });
  const day1 = await post("activate", bank.json.key, "pc", "bank-app");
  assert.equal(day1.status, 200);
  assert.equal(day1.json.active_days_remaining, 0);
  // Same UTC day still works
  assert.equal((await post("refresh", bank.json.key, "pc", "bank-app")).status, 200);
  // Simulate next day -> exhausted
  await s.db.prepare("UPDATE licenses SET last_active_day = '2020-01-01' WHERE id = ?").bind(bank.json.id).run();
  assert.equal((await post("refresh", bank.json.key, "pc", "bank-app")).json.error, "active_days_exhausted");
});

test("zero-phone-home revocations, B2B compliance proofs, GitHub Sponsors, deep links, and MCP guard", async () => {
  // Revocation feed + offline isRevoked()
  const revLic = await s.admin("", "POST", { product: "priv-app", features: ["ai"] });
  const act = await post("activate", revLic.json.key, "pc", "priv-app");
  const claims = await verify(act.json.token, { publicKey: s.publicKey, product: "priv-app", machineId: "pc" });
  const beforeList = (await s.send("/v1/revocations")).json;
  assert.equal(await isRevoked(claims, beforeList), false);

  await s.admin(`/${revLic.json.id}`, "PATCH", { suspended: true });
  const afterList = (await s.send("/v1/revocations")).json;
  assert.equal(await isRevoked(claims, afterList), true);

  // Signed B2B Compliance Proof (zero secret key exposed)
  const proofLic = await s.admin("", "POST", { product: "b2b-app", plan: "enterprise", max_machines: 25, email: "it@acme.com" });
  const madeProof = await s.send("/v1/portal/proof", "POST", { key: proofLic.json.key, holder_name: "Acme Corp" });
  assert.equal(madeProof.status, 200);
  assert.ok(!madeProof.json.proof.includes(proofLic.json.key));
  const verified = await s.send("/v1/verify-proof", "POST", { proof: madeProof.json.proof });
  assert.equal(verified.status, 200);
  assert.equal(verified.json.valid, true);
  assert.equal(verified.json.proof.holder, "Acme Corp");
  assert.equal(verified.json.proof.max_machines, 25);

  // GitHub Sponsors webhook & Deep-Link Activation
  const srv = await start({
    bindings: {
      GITHUB_SPONSORS_WEBHOOK_SECRET: "gh-secret",
      GITHUB_SPONSORS_PRODUCT: "oss-pro",
      APP_SCHEMES: JSON.stringify({ "oss-pro": "osspro://activate?key={KEY}" }),
    },
  });
  try {
    const ghBody = JSON.stringify({
      action: "created",
      sponsorship: { sponsor: { login: "octocat", email: "octo@gh.com" }, tier: { name: "Gold Sponsor", monthly_price_in_dollars: 25 } },
    });
    const ghSig = "sha256=" + createHmac("sha256", "gh-secret").update(ghBody).digest("hex");
    const rGh = await fetch(srv.url + "/webhook/github-sponsors", {
      method: "POST", body: ghBody, headers: { "x-hub-signature-256": ghSig },
    });
    assert.equal(rGh.status, 200);
    const list = (await srv.admin("?q=oss-pro")).json.licenses;
    assert.equal(list.length, 1);
    const fullLic = (await srv.admin("/" + list[0].id)).json;
    const portalRes = await srv.send("/v1/portal/license", "POST", { key: fullLic.key });
    assert.equal(portalRes.json.deep_link, `osspro://activate?key=${encodeURIComponent(fullLic.key)}`);
  } finally {
    await srv.stop();
  }

  // MCP tool monetization guard (offline token + metered quota)
  const quotaLic = await s.admin("", "POST", { product: "mcp-tool", quotas: { calls: { limit: 1, period: "monthly" } } });
  const guarded = guardMcpTool({ server: s.url, product: "mcp-tool", metric: "calls", amount: 1 }, async () => ({ ok: true }));
  assert.deepEqual(await guarded({ license_key: quotaLic.json.key }), { ok: true });
  const second = await guarded({ license_key: quotaLic.json.key });
  assert.equal(second.isError, true);

  // Clock-rollback detection (lastSeen) & continuous runtime LicenseGuard
  const guardLic = await s.admin("", "POST", { product: "guard-app" });
  const gAct = await post("activate", guardLic.json.key, "pc", "guard-app");
  const futureSeen = Math.floor(Date.now() / 1000) + 3600;
  assert.equal(await verify(gAct.json.token, { publicKey: s.publicKey, product: "guard-app", machineId: "pc", lastSeen: futureSeen }), null);

  let savedToken = gAct.json.token;
  let savedSeen = Math.floor(Date.now() / 1000) - 10;
  const reasons = [];
  const guard = createGuard({
    server: s.url, key: guardLic.json.key, product: "guard-app", machineId: "pc", publicKey: s.publicKey,
    getToken: () => savedToken, setToken: (t) => { savedToken = t; },
    getLastSeen: () => savedSeen, setLastSeen: (t) => { savedSeen = t; },
    onInvalid: (reason) => reasons.push(reason),
    checkIntervalMs: 0, refreshIntervalMs: 0,
  });
  assert.ok(await guard.checkNow());
  await s.admin(`/${guardLic.json.id}`, "PATCH", { suspended: true });
  assert.equal(await guard.checkNow(), null);
  assert.equal(reasons[0], "suspended");
  guard.stop();
});
