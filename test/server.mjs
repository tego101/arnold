// Runs the real Worker and a real local D1, with api.stripe.com replaced by a fake.
import { build } from "esbuild";
import { convertV4MiniflareOptions, Miniflare, Response } from "miniflare";
import { generateKeyPairSync } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import Stripe from "stripe";

export const WEBHOOK_SECRET = "whsec_test";
export const ADMIN_PATH = "testslug";
export const ADMIN = "admin-test-token";

export async function start({ port, bindings = {}, r2 = false } = {}) {
  const out = await build({
    entryPoints: ["src/index.ts"], bundle: true, format: "esm", write: false, platform: "neutral",
    mainFields: ["module", "main"], conditions: ["workerd", "worker", "import"], loader: { ".html": "text" }, external: ["node:*"],
  });
  const jwk = generateKeyPairSync("ed25519").privateKey.export({ format: "jwk" });
  const stripe = {}; // "GET /v1/path" -> object, filled in by tests
  const webhooksReceived = [];
  const usedTokens = new Set();
  const unexpected = [], stripeBodies = [];
  const mf = new Miniflare(convertV4MiniflareOptions({
    modules: true, script: out.outputFiles[0].text, port, compatibilityDate: "2026-12-01", compatibilityFlags: ["nodejs_compat"],
    d1Databases: { DB: "test" }, r2Buckets: r2 ? { RELEASES_BUCKET: "files" } : undefined,
    bindings: {
      TOKEN_DAYS: "14", STRIPE_SECRET_KEY: "sk_test_x", STRIPE_WEBHOOK_SECRET: WEBHOOK_SECRET,
      LICENSE_PRIVATE_KEY: JSON.stringify(jwk), KEY_SECRET: "test-key-secret", ADMIN_TOKEN: ADMIN, ADMIN_PATH,
      RATE_LIMIT_PER_MIN: "0",
      ...bindings,
    },
    async outboundService(req) {
      const url = new URL(req.url), id = `${req.method} ${url.pathname}`;
      if (url.host === "api.stripe.com") stripeBodies.push(await req.clone().text());
      if (url.host === "api.stripe.com" && stripe[id]) return Response.json(stripe[id]);
      if (url.host === "challenges.cloudflare.com") { // Turnstile: "good-<action>-<anything>" passes, once
        const { response } = await req.json(), [good, action] = response.split("-");
        const success = !usedTokens.has(response) && (good === "good" || response.startsWith("XXXX.DUMMY"));
        if (good === "good") usedTokens.add(response);
        return Response.json({ success, ...(good === "good" ? { action } : {}) });
      }
      if (url.host === "hooks.test") {
        const body = await req.text();
        webhooksReceived.push({ url: req.url, signature: req.headers.get("x-arnold-signature"), body: JSON.parse(body), raw: body });
        return Response.json({ ok: true });
      }
      unexpected.push(id);
      return Response.json({ error: { type: "invalid_request_error", message: "No such object" } }, { status: 404 });
    },
  }));
  const url = (await mf.ready).origin;
  const db = await mf.getD1Database("DB");
  const sql = readdirSync("migrations").sort().map((f) => readFileSync("migrations/" + f, "utf8")).join("\n").replace(/--.*$/gm, "");
  for (const s of sql.split(";")) if (s.trim()) await db.prepare(s).run();

  const send = async (path, method = "GET", body, headers = {}) => {
    const r = await fetch(url + path, { method, headers: { "content-type": "application/json", ...headers }, body: body && JSON.stringify(body) });
    const text = await r.text();
    let json; try { json = JSON.parse(text); } catch {}
    return { status: r.status, text, json, headers: r.headers };
  };
  return {
    url, db, stripe, stripeBodies, webhooksReceived, unexpected, publicKey: jwk.x, send, stop: () => mf.dispose(),
    nightly: async () => (await mf.getWorker()).scheduled({ cron: "0 3 * * *" }),
    admin: (path, method, body) => send(`/${ADMIN_PATH}/admin/api/licenses` + path, method, body, { authorization: `Bearer ${ADMIN}` }),
    adminApi: (base, path = "", method = "GET", body) => send(`/${ADMIN_PATH}/admin/api/${base}${path}`, method, body, { authorization: `Bearer ${ADMIN}` }),
    ai: (path, method, body) => send(`/${ADMIN_PATH}/admin/api/ai` + path, method, body, { authorization: `Bearer ${ADMIN}` }),
    async webhook(type, object, secret = WEBHOOK_SECRET) {
      const payload = JSON.stringify({ id: "evt_1", object: "event", type, data: { object } });
      const signature = Stripe.webhooks.generateTestHeaderString({ payload, secret });
      const r = await fetch(url + "/webhook", { method: "POST", headers: { "stripe-signature": signature }, body: payload });
      return r.status;
    },
    /** Pretend a customer finished Checkout. */
    purchase(id, { subscription = null, quantity = 1, payment_status = "paid", refunded = false, metadata = { license_product: "my-app", max_machines: "2" }, priceMetadata = {} } = {}) {
      const product = { id: "prod_1", object: "product", name: "My <App>", metadata };
      stripe[`GET /v1/checkout/sessions/${id}`] = { id, object: "checkout.session", status: "complete", payment_status,
        customer: "cus_1", customer_details: { email: "buyer@example.com" }, subscription,
        payment_intent: subscription ? null : { id: `pi_${id}`, latest_charge: { id: "ch_1", refunded } } };
      stripe[`GET /v1/checkout/sessions/${id}/line_items`] = { object: "list", has_more: false,
        data: [{ id: "li_1", quantity, price: { id: "price_1", metadata: priceMetadata, product } }] };
    },
  };
}
