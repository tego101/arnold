import { Hono, type Context } from "hono";
import { cors } from "hono/cors";
import { html, raw } from "hono/html";
import Stripe from "stripe";
import { version } from "../package.json";
import adminPage from "./admin.html";
import { aiAdmin, mcp } from "./ai";
import { brandOf, brandPage } from "./brand";
import { checkGeoAnomaly, edgeCachedJson, enforceRateLimit, geoFromRequest, handleScheduled, trackMetric, verifyCfAccessJwt, verifyTurnstile } from "./cf";
import { b64url, deriveKey, hashKey, normalizePrefix, publicJwks, secretEquals, sha256, signJwt } from "./crypto";
import { checkRateLimit, hmacHex, isSafeExternalUrl, recordEvent, sendWebhook } from "./events";
import claimPage from "./claim.html";
import devicePage from "./device.html";
import homePage from "./home.html";
import demoPage from "./demo.html";
import { openApiSpec } from "./openapi";
import portalPage from "./portal.html";
import { providerWebhooks } from "./providers";
import redeemPage from "./redeem.html";
import { fulfill, handleEvent, stripeClient } from "./stripe";
import { FOR_PLATFORM, pickRelease, type ReleaseRow, updatesRouter } from "./updates";
import { turnstileCsp, turnstileSiteKey, withTurnstile } from "./turnstile";

export interface Env {
  DB: D1Database;
  RELEASES_BUCKET?: R2Bucket; // Optional free-tier R2 bucket for license-gated binaries & daily backups
  RATE_LIMITER?: { limit(opts: { key: string }): Promise<{ success: boolean }> }; // Optional native edge rate limiter
  ANALYTICS?: AnalyticsEngineDataset; // Optional Workers Analytics Engine
  TOKEN_DAYS: string;
  STRIPE_SECRET_KEY: string;
  STRIPE_WEBHOOK_SECRET: string;
  POLAR_WEBHOOK_SECRET?: string;
  PADDLE_WEBHOOK_SECRET?: string;
  LEMONSQUEEZY_WEBHOOK_SECRET?: string;
  GUMROAD_SELLER_ID?: string;
  GUMROAD_WEBHOOK_TOKEN?: string;
  GUMROAD_SIGNING_SECRET?: string;
  GITHUB_SPONSORS_WEBHOOK_SECRET?: string;
  GITHUB_SPONSORS_PRODUCT?: string;
  APP_SCHEMES?: string; // Optional JSON map: { "my-app": "myapp://activate?key={KEY}" }
  TURNSTILE_SECRET_KEY?: string; // Optional bot check on the portal and voucher page. Needs both keys.
  TURNSTILE_SITE_KEY?: string;
  CF_ACCESS_TEAM?: string; // Optional Cloudflare Access team name for Zero Trust SSO
  CF_ACCESS_AUD?: string; // Optional Cloudflare Access application AUD tag
  LICENSE_PRIVATE_KEY: string; // Ed25519 private key, as a JWK
  LICENSE_PREVIOUS_PUBLIC_KEYS?: string; // Optional rotated-out public keys (comma-separated x or JSON array)
  TRIAL_PRODUCTS?: string; // Optional JSON map: { "my-app": { days: 14, plan: "trial", features: ["pro"], max_machines: 1 } }
  TRIAL_DAYS?: string; // Optional default trial days when TRIAL_PRODUCTS is not set
  RATE_LIMIT_PER_MIN?: string; // Optional per-IP rate limit per minute on public POST endpoints (default 120, "0" disables)
  CORS_ORIGIN?: string; // Optional allowed CORS origin(s) for /v1/* (default "*")
  DEMO_MODE?: string; // Set to "1" to enable the public interactive /demo sandbox
  HOME_PAGE?: string; // What / shows: "portal" (default), "landing" (Arnold's own page), "off", or an https:// address to redirect to
  PORTAL?: string; // "off" removes the customer portal and its API
  BRAND_NAME?: string; // Shown instead of "Arnold"
  BRAND_ACCENT?: string; // "#rrggbb", or "#light,#dark"
  BRAND_LOGO?: string; // Set by the deploy script when branding/logo.png exists
  KEY_SECRET: string;
  ADMIN_TOKEN: string;
  ADMIN_PATH: string; // the admin page lives at /<ADMIN_PATH>/admin
}

export type LicenseMode = "node_locked" | "floating" | "trial" | "offline";
type QuotaRule = { limit: number; period: "monthly" | "lifetime" };

type License = {
  id: number; source_id: string; product: string; email: string | null;
  stripe_customer: string | null; suspended: number; paid: number;
  max_machines: number; expires_at: number | null;
  mode: LicenseMode; plan: string | null; features: string; quotas: string;
  lease_seconds: number | null; stale_days: number | null; evict_lru: number;
  fallback_until: number | null; key_version: number; trial_machine: string | null;
  key_prefix: string | null; parent_id: number | null; provider: string;
  extra_products: string; allowed_domains: string; grace_days: number; max_swaps_per_month: number | null;
  active_days_total: number | null; active_days_used: number; last_active_day: string | null; burst_seats: number;
};
type Release = {
  id: number; product: string; version: string; platform: string | null; released_at: number;
  download_url: string | null; notes: string; required_plan: string | null; created_at: number;
};
type C = Context<{ Bindings: Env }>;

const VALID_MODES = new Set<LicenseMode>(["node_locked", "floating", "trial", "offline"]);
const DEFAULT_LEASE_SECONDS = 900; // 15 minutes for floating seats
const BURST_SECONDS = 300; // a burst seat for an AI agent or CI job
const DEFAULT_RATE_LIMIT = 120;

const app = new Hono<{ Bindings: Env }>();
const now = () => Math.floor(Date.now() / 1000);
const fail = (c: C, status: 400 | 401 | 403 | 404 | 409 | 410 | 413 | 429, error: string, message: string) =>
  c.json({ error, message }, status);

function deepLinkFor(env: Env, product: string, key: string): string | null {
  if (!env.APP_SCHEMES?.trim()) return null;
  try {
    const map = JSON.parse(env.APP_SCHEMES) as Record<string, string>;
    const tpl = map?.[product];
    if (typeof tpl === "string" && /^[a-z][a-z0-9+.-]*:\/\//i.test(tpl) && !/^javascript:/i.test(tpl)) {
      return tpl.replaceAll("{KEY}", encodeURIComponent(key));
    }
  } catch { /* ignore */ }
  return null;
}

const MAX_JSON_BYTES = 65_536;
const MAX_WEBHOOK_BYTES = 262_144;

function clientIp(c: C): string {
  return c.req.header("cf-connecting-ip") ?? c.req.header("x-forwarded-for")?.split(",")[0]?.trim() ?? "local";
}

function positiveId(raw: string | undefined): number | null {
  if (!raw || !/^\d+$/.test(raw)) return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

// Global security headers & payload size guard.
app.use("*", async (c, next) => {
  const isArtifactUpload = c.req.method === "PUT" && c.req.path.endsWith("/artifact");
  if (!isArtifactUpload) {
    const maxBytes = c.req.path.startsWith("/webhook") ? MAX_WEBHOOK_BYTES : MAX_JSON_BYTES;
    const cl = Number(c.req.header("content-length"));
    if (Number.isFinite(cl) && cl > maxBytes) {
      return fail(c, 413, "payload_too_large", "Request body is too large");
    }
  }
  await next();
  c.header("X-Content-Type-Options", "nosniff");
  c.header("X-Frame-Options", "DENY");
  c.header("Referrer-Policy", "no-referrer");
  c.header("Permissions-Policy", "geolocation=(), microphone=(), camera=(), payment=()");
  if (c.req.url.startsWith("https://")) {
    c.header("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
  }
});

function execCtx(c: C) {
  try { return c.executionCtx; } catch { return undefined; }
}

async function readBody(c: C): Promise<Record<string, unknown>> {
  const body = await c.req.json().catch(() => null);
  return body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
}
const str = (v: unknown, max = 200) => (typeof v === "string" && v.trim() && v.length <= max ? v.trim() : null);

export function parseFeaturesJson(raw: unknown): string[] {
  if (Array.isArray(raw)) return raw.filter((v): v is string => typeof v === "string");
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) return parsed.filter((v): v is string => typeof v === "string");
    } catch { /* ignore */ }
  }
  return [];
}

function productMatches(l: Pick<License, "product" | "extra_products">, requested: string): boolean {
  if (l.product === requested) return true;
  const extras = parseFeaturesJson(l.extra_products);
  return extras.includes("*") || extras.includes(requested);
}

function domainMatches(allowed: string[], given: string | null): boolean {
  if (!allowed.length) return true;
  if (!given) return false;
  const host = given.toLowerCase().replace(/^https?:\/\//, "").split(/[/:]/)[0];
  return allowed.some((rule) => {
    const r = rule.toLowerCase().trim();
    if (r === "*") return true;
    if (r.startsWith("*.")) {
      const suffix = r.slice(1); // ".example.com"
      return host.endsWith(suffix) && host.length > suffix.length;
    }
    return host === r;
  });
}

function parseQuotasJson(raw: unknown): Record<string, QuotaRule> {
  const src = typeof raw === "string" ? (() => { try { return JSON.parse(raw); } catch { return {}; } })() : raw;
  if (!src || typeof src !== "object" || Array.isArray(src)) return {};
  const out: Record<string, QuotaRule> = {};
  for (const [k, v] of Object.entries(src as Record<string, unknown>)) {
    if (!k.trim() || k.length > 64 || !v || typeof v !== "object") continue;
    const rule = v as { limit?: unknown; period?: unknown };
    if (Number.isInteger(rule.limit) && (rule.limit as number) >= 0) {
      out[k.trim()] = {
        limit: rule.limit as number,
        period: rule.period === "lifetime" ? "lifetime" : "monthly",
      };
    }
  }
  return out;
}

/** Cleans up expired floating leases and stale node-locked activations for a license. */
async function cleanupActivations(db: D1Database, l: Pick<License, "id" | "stale_days">) {
  const stmts: D1PreparedStatement[] = [
    db.prepare("DELETE FROM activations WHERE license_id = ? AND expires_at IS NOT NULL AND expires_at <= unixepoch() AND COALESCE(offline_until, 0) <= unixepoch()").bind(l.id),
  ];
  if (l.stale_days && l.stale_days > 0) {
    stmts.push(
      db.prepare("DELETE FROM activations WHERE license_id = ? AND last_seen <= unixepoch() - ? AND COALESCE(offline_until, 0) <= unixepoch()").bind(l.id, l.stale_days * 86400),
    );
  }
  await db.batch(stmts);
}

// ----------------------------------------------------------------- home & docs

// With PORTAL=off, Arnold is just the API and the admin page.
const portalOff = (c: C) => c.env.PORTAL === "off";
app.use("/portal", (c, next) => (portalOff(c) ? Promise.resolve(c.notFound()) : next()));
app.use("/v1/portal/*", (c, next) => (portalOff(c) ? Promise.resolve(c.notFound()) : next()));

app.get("/", (c) => {
  // A landing page of your own, branding/index.html, is served before this runs.
  const home = c.env.HOME_PAGE?.trim() || "portal";
  if (home.startsWith("https://")) return c.redirect(home);
  if (home !== "landing") return home === "off" || portalOff(c) ? c.notFound() : c.redirect("/portal");
  const nonce = b64url(crypto.getRandomValues(new Uint8Array(16)));
  c.header("Content-Security-Policy",
    `default-src 'none'; style-src 'nonce-${nonce}'; img-src 'self'; base-uri 'none'; frame-ancestors 'none'`);
  const demoBanner = c.env.DEMO_MODE === "1"
    ? '<a class="btn primary" href="/demo">Try Live Demo</a>'
    : '<a class="btn primary" href="/portal">Customer Portal</a>';
  const portalSecondary = c.env.DEMO_MODE === "1"
    ? '<a class="btn" href="/portal">Customer Portal</a>'
    : "";
  return c.html(
    homePage
      .replaceAll("__NONCE__", nonce)
      .replace("__PRIMARY_CTA__", demoBanner)
      .replace("__SECONDARY_PORTAL__", portalSecondary),
  );
});

const DEMO_LICENSE_TTL = 900; // 15 minutes
const DEMO_TOKEN_TTL = 300;   // 5-minute JWT cap for demo licenses
const DEMO_PAGE_TOKEN_TTL = 600; // 10-minute page-bound token for /demo UI
const DEMO_MAX_ACTIVE = 50;   // Global cap on concurrent active demo licenses

async function makeDemoPageToken(secret: string, ts = now()): Promise<string> {
  const sig = await hmacHex(secret, `demo-page:${ts}`);
  return `${ts}.${sig}`;
}

async function verifyDemoPageToken(secret: string, raw: string | undefined): Promise<boolean> {
  if (!raw) return false;
  const [tsStr, sig] = raw.split(".");
  if (!tsStr || !sig || !/^\d+$/.test(tsStr)) return false;
  const ts = Number(tsStr);
  const age = now() - ts;
  if (age < -60 || age > DEMO_PAGE_TOKEN_TTL) return false;
  const expected = await hmacHex(secret, `demo-page:${ts}`);
  return secretEquals(sig, expected);
}

app.get("/demo", async (c) => {
  if (c.env.DEMO_MODE !== "1") return c.notFound();
  const nonce = b64url(crypto.getRandomValues(new Uint8Array(16)));
  const demoToken = await makeDemoPageToken(c.env.KEY_SECRET);
  c.header("Cache-Control", "no-store");
  c.header("Content-Security-Policy",
    `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; img-src 'self'; connect-src 'self'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'`);
  return c.html(demoPage.replaceAll("__NONCE__", nonce).replaceAll("__DEMO_TOKEN__", demoToken));
});

app.post("/v1/demo/issue", async (c) => {
  if (c.env.DEMO_MODE !== "1") return fail(c, 404, "not_found", "Demo mode is not enabled");

  // Require a fresh token embedded in GET /demo and reject cross-origin requests
  // so external apps cannot abuse the demo server as a free licensing backend.
  const reqOrigin = c.req.header("origin");
  if (reqOrigin && reqOrigin !== new URL(c.req.url).origin) {
    return fail(c, 403, "forbidden_origin", "Demo keys can only be minted from the demo page");
  }
  if (!(await verifyDemoPageToken(c.env.KEY_SECRET, c.req.header("x-demo-token")))) {
    return fail(c, 403, "demo_token_required", "Reload the /demo page to mint a sandbox license");
  }

  // Strict per-IP hourly limit (5 demo licenses/hour) when rate limiting is enabled.
  const rlEnabled = c.env.RATE_LIMIT_PER_MIN === undefined || Number(c.env.RATE_LIMIT_PER_MIN) > 0;
  if (rlEnabled) {
    const rl = await checkRateLimit(c.env.DB, `demo_issue_hr:${clientIp(c)}`, 5, 3600);
    if (!rl.allowed) {
      c.header("Retry-After", String(Math.max(1, rl.resetAt - now())));
      return fail(c, 429, "rate_limited", "Demo limit reached (5 sandbox keys per hour). Self-host Arnold for unlimited use.");
    }
  }

  const body = await readBody(c);
  const rawMode = str(body.mode) ?? "node_locked";
  const mode: LicenseMode = VALID_MODES.has(rawMode as LicenseMode) ? (rawMode as LicenseMode) : "node_locked";
  const product = "demo-app";
  const ts = now();

  // Purge expired demo licenses and ensure demo releases exist.
  await c.env.DB.batch([
    c.env.DB.prepare("DELETE FROM licenses WHERE source_id LIKE 'demo:%' AND expires_at IS NOT NULL AND expires_at <= ?").bind(ts),
    c.env.DB.prepare(
      "INSERT OR IGNORE INTO releases (product, version, released_at, download_url, notes, required_plan) VALUES (?, '1.0.0', ?, 'https://arnold.tego.dev/demo#dl-1.0.0', 'Initial LTS release (included in perpetual fallback)', NULL)",
    ).bind(product, ts - 86400 * 60),
    c.env.DB.prepare(
      "INSERT OR IGNORE INTO releases (product, version, released_at, download_url, notes, required_plan) VALUES (?, '2.0.0', ?, 'https://arnold.tego.dev/demo#dl-2.0.0', 'Major update with new engine', NULL)",
    ).bind(product, ts - 86400 * 10),
    c.env.DB.prepare(
      "INSERT OR IGNORE INTO releases (product, version, released_at, download_url, notes, required_plan) VALUES (?, '2.1.0-pro', ?, 'https://arnold.tego.dev/demo#dl-2.1.0', 'Pro-tier AI workflows & team sync', 'pro')",
    ).bind(product, ts - 86400),
  ]);

  // Global active demo license cap so D1 stays tiny even under distributed traffic.
  const activeCount = await c.env.DB.prepare(
    "SELECT COUNT(*) AS n FROM licenses WHERE source_id LIKE 'demo:%'",
  ).first<{ n: number }>();
  if ((activeCount?.n ?? 0) >= DEMO_MAX_ACTIVE) {
    return fail(c, 429, "demo_busy", "The public demo sandbox is currently at capacity. Please try again in a few minutes.");
  }

  const sourceId = `demo:${crypto.randomUUID()}`;
  const key = await deriveKey(c.env.KEY_SECRET, sourceId);
  const expiresAt = ts + DEMO_LICENSE_TTL; // 15-minute sandbox license
  const fallbackUntil = ts - 86400 * 30; // Between 1.0.0 and 2.0.0 to demonstrate perpetual fallback
  const leaseSeconds = mode === "floating" ? 120 : null;
  const maxMachines = mode === "floating" ? 1 : 2;
  const plan = mode === "trial" ? "trial" : "pro";
  const features = mode === "trial" ? ["sync"] : ["ai", "sync", "export"];
  const quotas = { api_calls: { limit: 5, period: "monthly" as const } };

  const created = await c.env.DB.prepare(
    `INSERT INTO licenses (key_hash, source_id, product, email, max_machines, expires_at, notes,
                           mode, plan, features, quotas, lease_seconds, fallback_until)
     VALUES (?, ?, ?, 'demo@arnold.tego.dev', ?, ?, 'Interactive 15m demo license', ?, ?, ?, ?, ?, ?) RETURNING *`,
  ).bind(
    await hashKey(key), sourceId, product, maxMachines, expiresAt,
    mode, plan, JSON.stringify(features), JSON.stringify(quotas), leaseSeconds, fallbackUntil,
  ).first<License>();

  let offlineFile: string | undefined;
  if (mode === "offline" && created) {
    const issued = await issueToken(c, created, "*", { offline: true, expOverride: expiresAt });
    offlineFile = issued.token;
  }

  return c.json({
    key,
    product,
    mode,
    plan,
    features,
    quotas,
    max_machines: maxMachines,
    lease_seconds: leaseSeconds,
    expires_at: expiresAt,
    fallback_until: fallbackUntil,
    demo: true,
    ...(offlineFile ? { offline_file: offlineFile } : {}),
  }, 201);
});

app.get("/v1/openapi.json", (c) =>
  edgeCachedJson(c.req.raw, 300, async () => openApiSpec(new URL(c.req.url).origin, brandOf(c.env).name), execCtx(c)));

  // Uptime & D1 latency health check
app.get("/v1/health", async (c) => {
  const start = Date.now();
  await c.env.DB.prepare("SELECT 1").first();
  return c.json({ ok: true, db_ms: Date.now() - start, version });
});

// Zero-phone-home anonymous revocation feed (16-hex SHA-256 hashes of revoked license IDs)
app.get("/v1/revocations", async (c) => {
  c.header("Cache-Control", "public, max-age=60");
  const { results } = await c.env.DB.prepare(
    "SELECT id FROM licenses WHERE (suspended = 1 OR paid = 0) AND source_id NOT LIKE 'demo:%' ORDER BY id DESC LIMIT 10000",
  ).all<{ id: number }>();
  const revoked = await Promise.all(results.map(async (r) => (await sha256(`revoke:${r.id}`)).slice(0, 16)));
  return c.json({ updated_at: now(), algorithm: "sha256-16hex", count: revoked.length, revoked });
});

// Verify a signed B2B compliance proof online (can also be verified offline with /v1/public-key)
app.post("/v1/verify-proof", async (c) => {
  const proof = str((await readBody(c)).proof, 4096);
  if (!proof) return fail(c, 400, "bad_request", "proof is required");
  try {
    const parts = proof.split(".");
    if (parts.length !== 3) return fail(c, 400, "invalid_proof", "Malformed proof token");
    const decode = (s: string) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (ch) => ch.charCodeAt(0));
    const head = JSON.parse(new TextDecoder().decode(decode(parts[0]))) as { alg?: string };
    if (head.alg !== "EdDSA") return fail(c, 400, "invalid_proof", "Unsupported algorithm");
    const { keys } = await publicJwks(c.env.LICENSE_PRIVATE_KEY, c.env.LICENSE_PREVIOUS_PUBLIC_KEYS);
    const msg = new TextEncoder().encode(`${parts[0]}.${parts[1]}`);
    const sig = decode(parts[2]);
    let ok = false;
    for (const k of keys) {
      const pub = await crypto.subtle.importKey("jwk", { kty: "OKP", crv: "Ed25519", x: k.x }, { name: "Ed25519" }, false, ["verify"]);
      if (await crypto.subtle.verify("Ed25519", pub, sig, msg)) { ok = true; break; }
    }
    if (!ok) return fail(c, 400, "invalid_proof", "Signature verification failed");
    const claims = JSON.parse(new TextDecoder().decode(decode(parts[1]))) as Record<string, unknown>;
    if (claims.type !== "compliance_proof" || typeof claims.exp !== "number" || claims.exp <= now()) {
      return fail(c, 400, "invalid_proof", "Proof is expired or not a compliance certificate");
    }
    return c.json({ valid: true, proof: claims });
  } catch {
    return fail(c, 400, "invalid_proof", "Could not verify compliance proof");
  }
});

// RFC 8628-style Device-Flow Activation (zero key typing for CLIs, TUIs, SSH, and desktop apps)
app.get("/device", (c) => {
  if (portalOff(c)) return c.notFound();
  const nonce = b64url(crypto.getRandomValues(new Uint8Array(16)));
  c.header("Referrer-Policy", "no-referrer");
  c.header("Content-Security-Policy",
    `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; img-src 'self'; connect-src 'self'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'`);
  return c.html(brandPage(devicePage, c.env, nonce));
});

app.post("/v1/device/start", async (c) => {
  const body = await readBody(c);
  const product = str(body.product);
  const machine = str(body.machine_id);
  const name = str(body.name);
  if (!product || !machine) return fail(c, 400, "bad_request", "product and machine_id are required");
  if (machine === ANY_MACHINE) return anyMachineError(c);

  const deviceCode = b64url(crypto.getRandomValues(new Uint8Array(24)));
  const rawUser = b64url(crypto.getRandomValues(new Uint8Array(6))).toUpperCase().replace(/[^0-9A-Z]/g, "").slice(0, 7).padEnd(7, "7");
  const userCode = `${rawUser.slice(0, 3)}-${rawUser.slice(3, 7)}`;
  const expiresAt = now() + 600;

  await c.env.DB.prepare(
    "INSERT INTO device_codes (device_code_hash, user_code, product, machine_id, name, expires_at) VALUES (?, ?, ?, ?, ?, ?)",
  ).bind(await sha256(deviceCode), userCode, product, machine, name, expiresAt).run();

  const origin = new URL(c.req.url).origin;
  return c.json({
    device_code: deviceCode,
    user_code: userCode,
    verification_url: `${origin}/device?code=${encodeURIComponent(userCode)}`,
    expires_in: 600,
    interval: 3,
  }, 201);
});

app.post("/v1/device/approve", async (c) => {
  const body = await readBody(c);
  const userCode = str(body.user_code, 20)?.toUpperCase();
  const key = str(body.key);
  const approve = body.approve !== false;
  if (!userCode) return fail(c, 400, "bad_request", "user_code is required");

  const dc = await c.env.DB.prepare(
    "SELECT * FROM device_codes WHERE user_code = ? AND status = 'pending' AND expires_at > unixepoch()",
  ).bind(userCode).first<{ id: number; product: string; machine_id: string; name: string | null }>();
  if (!dc) return fail(c, 404, "invalid_code", "Device code not found or expired");

  if (!approve) {
    await c.env.DB.prepare("UPDATE device_codes SET status = 'denied' WHERE id = ?").bind(dc.id).run();
    return c.json({ ok: true, status: "denied" });
  }
  if (!key) return fail(c, 400, "bad_request", "key is required to approve a device");

  const license = await c.env.DB.prepare(`${LICENSE_WITH_PARENT} WHERE l.key_hash = ?`).bind(await hashKey(key)).first<License>();
  if (!license || !productMatches(license, dc.product)) {
    return fail(c, 404, "invalid_key", "This license key is not valid for that product");
  }
  const state = accessState(c, license);
  if ("error" in state) return state.error;

  const taken = await takeSeat(c, license, dc.machine_id, dc.name);
  if ("error" in taken) return taken.error;

  const issued = await issueToken(c, taken.license, dc.machine_id, { fallbackOnly: state.fallbackOnly, inGrace: state.inGrace, productOverride: dc.product });
  await c.env.DB.prepare("UPDATE device_codes SET status = 'approved', license_id = ?, token = ? WHERE id = ?")
    .bind(license.id, issued.token, dc.id).run();
  await recordEvent(c.env, {
    licenseId: license.id, actor: "customer", event: "license.device_approved",
    details: { machine_id: dc.machine_id, user_code: userCode },
  }, execCtx(c));
  return c.json({ ok: true, status: "approved" });
});

app.post("/v1/device/poll", async (c) => {
  const deviceCode = str((await readBody(c)).device_code, 200);
  if (!deviceCode) return fail(c, 400, "bad_request", "device_code is required");
  const dc = await c.env.DB.prepare("SELECT * FROM device_codes WHERE device_code_hash = ?")
    .bind(await sha256(deviceCode)).first<{ id: number; status: string; token: string | null; expires_at: number; product: string; machine_id: string }>();
  if (!dc || dc.expires_at <= now()) return fail(c, 410, "expired_code", "Device authorization code has expired");
  if (dc.status === "pending") return c.json({ status: "pending" }, 202);
  if (dc.status === "denied") return fail(c, 403, "access_denied", "Device authorization was denied");
  if (dc.status === "claimed" || !dc.token) return fail(c, 410, "expired_code", "Device authorization already claimed");

  await c.env.DB.prepare("UPDATE device_codes SET status = 'claimed', token = NULL WHERE id = ?").bind(dc.id).run();
  return c.json({ status: "approved", token: dc.token, product: dc.product, machine_id: dc.machine_id });
});

// Edge-cached flat SVG release badge for GitHub READMEs
app.get("/v1/badge/:product", async (c) => {
  const product = c.req.param("product").slice(0, 48);
  const rel = await c.env.DB.prepare(
    "SELECT version FROM releases WHERE product = ? ORDER BY released_at DESC, id DESC LIMIT 1",
  ).bind(product).first<{ version: string }>();
  const label = product.replace(/[<>&"]/g, "");
  const val = (rel?.version ? (rel.version.startsWith("v") ? rel.version : `v${rel.version}`) : "no releases").replace(/[<>&"]/g, "");
  const lw = Math.max(48, label.length * 7 + 16);
  const vw = Math.max(48, val.length * 7 + 16);
  const total = lw + vw;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${total}" height="20" role="img" aria-label="${label}: ${val}">
  <rect width="${lw}" height="20" rx="3" fill="#111210"/>
  <rect x="${lw - 3}" width="${vw + 3}" height="20" rx="3" fill="${rel ? "#0a5c40" : "#5b5d58"}"/>
  <rect x="${lw - 3}" width="3" height="20" fill="${rel ? "#0a5c40" : "#5b5d58"}"/>
  <g fill="#fff" text-anchor="middle" font-family="ui-monospace,Menlo,monospace" font-size="11">
    <text x="${lw / 2}" y="14">${label}</text>
    <text x="${lw + vw / 2}" y="14">${val}</text>
  </g>
</svg>`;
  return new Response(svg, {
    headers: { "content-type": "image/svg+xml; charset=utf-8", "cache-control": "public, max-age=300" },
  });
});

const turnstileError = (c: C) => fail(c, 403, "turnstile_failed",
  turnstileSiteKey(c.env) ? "Human verification failed" : "The human check isn't finished being set up: TURNSTILE_SITE_KEY is missing");

// Self-serve key delivery for Polar, Paddle, Lemon Squeezy and Gumroad
app.get("/claim", (c) => {
  if (portalOff(c)) return c.notFound();
  const nonce = b64url(crypto.getRandomValues(new Uint8Array(16)));
  const human = turnstileCsp(c.env);
  c.header("Cache-Control", "no-store");
  c.header("Referrer-Policy", "no-referrer");
  c.header("Content-Security-Policy",
    `default-src 'none'; script-src 'nonce-${nonce}'${human.script};${human.frame} style-src 'nonce-${nonce}'; img-src 'self'; connect-src 'self'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'`);
  return c.html(withTurnstile(brandPage(claimPage, c.env, nonce), c.env, nonce, "claim"));
});

// Not GitHub Sponsors: a sponsor's username and email are often public, so they prove nothing.
const CLAIM_PROVIDERS: Record<string, string> = {
  polar: "polar",
  paddle: "paddle",
  lemonsqueezy: "lemonsqueezy",
  gumroad: "gumroad",
};

app.post("/v1/claim", async (c) => {
  const body = await readBody(c);
  if (!(await verifyTurnstile(c.env, str(body.turnstile_token, 2048), clientIp(c), "claim"))) return turnstileError(c);
  const provider = str(body.provider, 32)?.toLowerCase() ?? "";
  const orderId = str(body.order_id, 200);
  const email = str(body.email, 200)?.toLowerCase();
  const prefix = CLAIM_PROVIDERS[provider];
  if (!prefix || !orderId || !email) {
    return fail(c, 400, "bad_request", "provider, order_id, and email are required");
  }
  const sourceId = `${prefix}:${orderId}`;
  const lic = await c.env.DB.prepare(
    `SELECT * FROM licenses
     WHERE (source_id = ?1 OR stripe_subscription = ?1)
       AND lower(coalesce(email, '')) = ?2
       AND paid = 1 AND suspended = 0`,
  ).bind(sourceId, email).first<License>();
  if (!lic) {
    return fail(c, 404, "not_found", "No active license found for that order ID and email");
  }
  const key = await deriveKey(c.env.KEY_SECRET, lic.source_id, lic.key_version, lic.key_prefix);
  return c.json({
    key,
    product: lic.product,
    plan: lic.plan,
    mode: lic.mode,
    max_machines: lic.max_machines,
    features: parseFeaturesJson(lic.features),
    expires_at: lic.expires_at,
  });
});

// Self-serve voucher / promo code redemption UI & API
app.get("/redeem", (c) => {
  if (portalOff(c)) return c.notFound();
  const nonce = b64url(crypto.getRandomValues(new Uint8Array(16)));
  const human = turnstileCsp(c.env);
  c.header("Referrer-Policy", "no-referrer");
  c.header("Content-Security-Policy",
    `default-src 'none'; script-src 'nonce-${nonce}'${human.script};${human.frame} style-src 'nonce-${nonce}'; img-src 'self'; connect-src 'self'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'`);
  return c.html(withTurnstile(brandPage(redeemPage, c.env, nonce), c.env, nonce, "redeem"));
});

app.post("/v1/redeem", async (c) => {
  const body = await readBody(c);
  if (!(await verifyTurnstile(c.env, str(body.turnstile_token, 2048), clientIp(c), "redeem"))) {
    return turnstileError(c);
  }
  const code = str(body.code, 100);
  const email = str(body.email, 200);
  if (!code || !email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return fail(c, 400, "bad_request", "A valid voucher code and email are required");
  }
  const normalizedCode = code.toUpperCase().replace(/[^0-9A-Z]/g, "");
  const codeHash = await hashKey(normalizedCode);

  const voucher = await c.env.DB.prepare(
    `UPDATE vouchers SET uses = uses + 1
     WHERE code_hash = ?1 AND uses < max_uses AND (expires_at IS NULL OR expires_at > unixepoch())
     RETURNING *`,
  ).bind(codeHash).first<{
    id: number; label: string; product: string; extra_products: string; mode: LicenseMode;
    plan: string | null; features: string; key_prefix: string | null; max_machines: number;
    valid_days: number | null; uses: number; notes: string;
  }>();
  if (!voucher) {
    return fail(c, 404, "invalid_voucher", "This voucher code is invalid, expired, or already redeemed");
  }

  const sourceId = `voucher:${voucher.id}:${voucher.uses}`;
  const key = await deriveKey(c.env.KEY_SECRET, sourceId, 1, voucher.key_prefix);
  const expiresAt = voucher.valid_days ? now() + voucher.valid_days * 86400 : null;
  const created = await c.env.DB.prepare(
    `INSERT INTO licenses (key_hash, source_id, product, extra_products, email, max_machines, expires_at,
                           mode, plan, features, key_prefix, provider, notes)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'voucher', ?) RETURNING id`,
  ).bind(
    await hashKey(key), sourceId, voucher.product, voucher.extra_products, email.toLowerCase(),
    voucher.max_machines, expiresAt, voucher.mode, voucher.plan, voucher.features,
    voucher.key_prefix, voucher.notes || `Redeemed voucher: ${voucher.label}`,
  ).first<{ id: number }>();

  await recordEvent(c.env, {
    licenseId: created!.id, actor: "customer", event: "voucher.redeemed",
    details: { voucher_id: voucher.id, label: voucher.label, email: email.toLowerCase() },
  }, execCtx(c));

  return c.json({
    key,
    product: voucher.product,
    mode: voucher.mode,
    plan: voucher.plan,
    features: parseFeaturesJson(voucher.features),
    max_machines: voucher.max_machines,
    expires_at: expiresAt,
  }, 201);
});

// ---------------------------------------------------------------- public API

app.use("/v1/*", async (c, next) => {
  const origin = c.env.CORS_ORIGIN?.trim() || "*";
  return cors({ origin })(c, next);
});

// Mount R2 license-gated downloads & native auto-updater feeds (Tauri, Electron, Sparkle).
app.route("/v1", updatesRouter);

// Lightweight edge/D1 rate limiting on public POST endpoints.
app.use("/v1/*", async (c, next) => {
  if (c.req.method !== "POST") return next();
  c.header("Cache-Control", "no-store");
  const configured = c.env.RATE_LIMIT_PER_MIN !== undefined ? Number(c.env.RATE_LIMIT_PER_MIN) : DEFAULT_RATE_LIMIT;
  if (!Number.isFinite(configured) || configured <= 0) return next();
  const limit = (c.req.path === "/v1/trial" || c.req.path === "/v1/demo/issue" || c.req.path === "/v1/claim") ? Math.min(configured, 10)
    : c.req.path.startsWith("/v1/portal/") ? Math.min(configured, 30)
    : configured;
  const rl = await enforceRateLimit(c.env, `${c.req.path}:${clientIp(c)}`, limit, 60);
  c.header("X-RateLimit-Limit", String(limit));
  c.header("X-RateLimit-Remaining", String(Math.max(0, limit - rl.count)));
  c.header("X-RateLimit-Reset", String(rl.resetAt));
  if (!rl.allowed) {
    c.header("Retry-After", String(Math.max(1, rl.resetAt - now())));
    return fail(c, 429, "rate_limited", "Too many requests, please slow down");
  }
  return next();
});

app.get("/v1/public-key", (c) =>
  edgeCachedJson(c.req.raw, 300, () => publicJwks(c.env.LICENSE_PRIVATE_KEY, c.env.LICENSE_PREVIOUS_PUBLIC_KEYS), execCtx(c)));
app.get("/.well-known/jwks.json", (c) =>
  edgeCachedJson(c.req.raw, 300, async () => ({ keys: (await publicJwks(c.env.LICENSE_PRIVATE_KEY, c.env.LICENSE_PREVIOUS_PUBLIC_KEYS)).keys }), execCtx(c)));

// Sub-keys inherit billing/suspension/plan/features/fallback/products/domains/grace/swap limits from their parent team license.
const LICENSE_WITH_PARENT = `SELECT l.*,
            CASE WHEN l.suspended = 1 OR COALESCE(p.suspended, 0) = 1 THEN 1 ELSE 0 END AS suspended,
            CASE WHEN l.paid = 1 AND COALESCE(p.paid, 1) = 1 THEN 1 ELSE 0 END AS paid,
            COALESCE(l.expires_at, p.expires_at) AS expires_at,
            COALESCE(l.fallback_until, p.fallback_until) AS fallback_until,
            COALESCE(l.plan, p.plan) AS plan,
            CASE WHEN l.features = '[]' AND p.features IS NOT NULL THEN p.features ELSE l.features END AS features,
            CASE WHEN l.extra_products = '[]' THEN COALESCE(p.extra_products, '[]') ELSE l.extra_products END AS extra_products,
            CASE WHEN l.allowed_domains = '[]' THEN COALESCE(p.allowed_domains, '[]') ELSE l.allowed_domains END AS allowed_domains,
            CASE WHEN l.grace_days = 0 THEN COALESCE(p.grace_days, 0) ELSE l.grace_days END AS grace_days,
            COALESCE(l.max_swaps_per_month, p.max_swaps_per_month) AS max_swaps_per_month
     FROM licenses l LEFT JOIN licenses p ON p.id = l.parent_id`;

// Clients accept a token for machine "*" on any computer, so only an admin may ask for one.
const ANY_MACHINE = "*";
const anyMachineError = (c: C) => fail(c, 400, "bad_request", 'machine_id can\'t be "*"');

/** Frees a machine's seat, unless it holds an offline file that still works. Returns an error, or null. */
async function freeSeat(c: C, licenseId: number, machine: string, actor: "client" | "customer", replacedBy?: string) {
  const res = await c.env.DB.prepare(
    "DELETE FROM activations WHERE license_id = ? AND machine_id = ? AND COALESCE(offline_until, 0) <= unixepoch()",
  ).bind(licenseId, machine).run();
  if (res.meta.changes) {
    await recordEvent(c.env, {
      licenseId, actor, event: "license.deactivated",
      details: { machine_id: machine, ...(replacedBy ? { replaced_by: replacedBy } : {}) },
    }, execCtx(c));
    return null;
  }
  const locked = await c.env.DB.prepare("SELECT 1 FROM activations WHERE license_id = ? AND machine_id = ?")
    .bind(licenseId, machine).first();
  return locked
    ? fail(c, 409, "offline_locked", "This machine has an offline license file that still works, so it keeps its seat. Contact the seller to move it.")
    : null;
}

async function licenseRequest(c: C, preReadBody?: Record<string, unknown>) {
  const body = preReadBody ?? await readBody(c);
  const key = str(body.key);
  const machine = str(body.machine_id);
  const product = str(body.product);
  const domain = str(body.domain, 253);
  if (!key || !machine || !product) {
    return { error: fail(c, 400, "bad_request", "key, machine_id and product are required") };
  }
  if (machine === ANY_MACHINE) return { error: anyMachineError(c) };
  const license = await c.env.DB.prepare(`${LICENSE_WITH_PARENT} WHERE l.key_hash = ?`).bind(await hashKey(key)).first<License>();
  if (!license || !productMatches(license, product)) {
    return { error: fail(c, 404, "invalid_key", "This license key is not valid") };
  }
  const allowedDomains = parseFeaturesJson(license.allowed_domains);
  if (!domainMatches(allowedDomains, domain)) {
    return { error: fail(c, 403, "domain_not_allowed", "This license is not valid on this domain") };
  }
  return { license, product, machine, domain, name: str(body.name) };
}

/**
 * Checks whether a license is allowed to issue a token.
 * Suspended licenses are always blocked. Expired licenses within `grace_days`
 * receive an `inGrace` token; canceled/expired licenses with `fallback_until`
 * receive a `fallbackOnly` token.
 */
function accessState(c: C, l: License): { error: Response } | { fallbackOnly: boolean; inGrace?: boolean } {
  if (l.suspended) return { error: fail(c, 403, "suspended", "This license is suspended") };
  const ts = now();
  const expired = Boolean(l.expires_at && l.expires_at <= ts);
  if (l.paid && expired && l.grace_days > 0 && l.expires_at && ts <= l.expires_at + l.grace_days * 86400) {
    return { fallbackOnly: false, inGrace: true };
  }
  if (!l.paid || expired) {
    if (l.fallback_until) return { fallbackOnly: true };
    if (!l.paid) return { error: fail(c, 403, "not_paid", "This license was canceled or refunded") };
    return { error: fail(c, 403, "expired", "This license has expired") };
  }
  return { fallbackOnly: false };
}

async function issueToken(c: C, l: License, machine: string, opts: { fallbackOnly?: boolean; inGrace?: boolean; offline?: boolean; burst?: boolean; expOverride?: number | null; productOverride?: string } = {}) {
  const iat = now();
  const isFloating = l.mode === "floating" && !opts.offline;
  const leaseSeconds = isFloating ? (l.lease_seconds ?? DEFAULT_LEASE_SECONDS) : null;
  const defaultWindow = isFloating ? iat + leaseSeconds! : iat + Number(c.env.TOKEN_DAYS) * 86400;
  const graceUntil = l.expires_at && l.grace_days > 0 ? l.expires_at + l.grace_days * 86400 : null;

  let exp: number;
  if (opts.expOverride !== undefined && opts.expOverride !== null) {
    exp = opts.expOverride;
  } else if (opts.offline) {
    exp = l.expires_at ?? (iat + 3650 * 86400);
  } else if (opts.inGrace && graceUntil) {
    exp = Math.min(defaultWindow, graceUntil);
  } else if (opts.fallbackOnly) {
    exp = defaultWindow;
  } else {
    exp = l.expires_at ? Math.min(defaultWindow, l.expires_at) : defaultWindow;
  }

  const isDemo = l.source_id.startsWith("demo:");
  if (isDemo && !opts.offline) {
    exp = Math.min(exp, iat + DEMO_TOKEN_TTL);
  }
  if (opts.burst) {
    exp = Math.min(exp, iat + BURST_SECONDS); // AI/CI burst lease
  }
  // Active-days time-bank: cap token to end of current UTC day so offline use doesn't stretch 1 day into 14.
  let activeDaysRemaining: number | undefined;
  if (l.active_days_total && !opts.offline) {
    const todayEnd = Math.floor(Date.parse(new Date().toISOString().slice(0, 10) + "T23:59:59Z") / 1000);
    exp = Math.min(exp, todayEnd);
    activeDaysRemaining = Math.max(0, l.active_days_total - l.active_days_used);
  }

  const features = parseFeaturesJson(l.features);
  const extraProducts = parseFeaturesJson(l.extra_products);
  const allowedDomains = parseFeaturesJson(l.allowed_domains);
  const claims: Record<string, unknown> = {
    sub: String(l.id),
    product: opts.productOverride ?? l.product,
    machine,
    mode: l.mode,
    features,
    iat,
    exp,
  };
  if (l.plan) claims.plan = l.plan;
  if (extraProducts.length) claims.products = [l.product, ...extraProducts];
  if (allowedDomains.length) claims.allowed_domains = allowedDomains;
  if (graceUntil) claims.grace_until = graceUntil;
  if (opts.inGrace) claims.in_grace = true;
  if (l.fallback_until) claims.fallback_until = l.fallback_until;
  if (opts.fallbackOnly) claims.fallback_only = true;
  if (opts.offline) claims.offline = true;
  if (opts.burst) claims.burst = true;
  if (activeDaysRemaining !== undefined) claims.active_days_remaining = activeDaysRemaining;
  if (isDemo) claims.demo = true;

  const jwt = await signJwt(c.env.LICENSE_PRIVATE_KEY, claims);
  return {
    token: jwt,
    expires_at: exp,
    mode: l.mode,
    plan: l.plan,
    features,
    fallback_until: l.fallback_until,
    ...(graceUntil ? { grace_until: graceUntil } : {}),
    ...(opts.inGrace ? { in_grace: true } : {}),
    ...(opts.fallbackOnly ? { fallback_only: true } : {}),
    ...(opts.burst ? { burst: true } : {}),
    ...(activeDaysRemaining !== undefined ? { active_days_remaining: activeDaysRemaining } : {}),
    ...(leaseSeconds ? { lease_seconds: leaseSeconds } : {}),
  };
}

/** Deducts 1 active day per unique UTC date for time-bank licenses. */
async function consumeActiveDay(c: C, l: License): Promise<{ error: Response } | { license: License }> {
  if (!l.active_days_total) return { license: l };
  const today = new Date().toISOString().slice(0, 10);
  if (l.last_active_day === today) return { license: l };
  const updated = await c.env.DB.prepare(
    `UPDATE licenses SET active_days_used = active_days_used + 1, last_active_day = ?1
     WHERE id = ?2 AND active_days_used < active_days_total AND (last_active_day IS NULL OR last_active_day <> ?1)
     RETURNING active_days_used, last_active_day`,
  ).bind(today, l.id).first<{ active_days_used: number; last_active_day: string }>();
  if (updated) {
    return { license: { ...l, active_days_used: updated.active_days_used, last_active_day: updated.last_active_day } };
  }
  const fresh = await c.env.DB.prepare("SELECT active_days_used, last_active_day FROM licenses WHERE id = ?")
    .bind(l.id).first<{ active_days_used: number; last_active_day: string | null }>();
  if (fresh?.last_active_day === today) {
    return { license: { ...l, active_days_used: fresh.active_days_used, last_active_day: fresh.last_active_day } };
  }
  return { error: fail(c, 403, "active_days_exhausted", "All purchased active days have been used") };
}

/**
 * Puts a machine on a license, for every way an app can sign in. Applies active days, the swap limit and
 * the seat limits. A burst seat never counts as a normal one: that machine needs a free seat like any other.
 */
async function takeSeat(c: C, l: License, machine: string, name: string | null, opts: { burst?: boolean; replace?: string | null } = {}): Promise<{ error: Response } | { license: License }> {
  const dayCheck = await consumeActiveDay(c, l);
  if ("error" in dayCheck) return dayCheck;
  const lic = dayCheck.license;

  await cleanupActivations(c.env.DB, lic);

  // Smart Seat Handoff: allow the app to swap out a specific existing machine in 1 click.
  if (opts.replace && opts.replace !== machine) {
    const locked = await freeSeat(c, lic.id, opts.replace, "client", machine);
    if (locked) return { error: locked };
  }

  // Anti-seat-cycling cap: block activating a brand-new machine if monthly deactivation swaps exceed max_swaps_per_month.
  if (lic.max_swaps_per_month) {
    const alreadyActive = await c.env.DB.prepare("SELECT 1 FROM activations WHERE license_id = ? AND machine_id = ?")
      .bind(lic.id, machine).first();
    if (!alreadyActive) {
      const swaps = await c.env.DB.prepare(
        "SELECT COUNT(*) AS n FROM audit_logs WHERE license_id = ? AND event = 'license.deactivated' AND created_at >= unixepoch() - 2592000",
      ).bind(lic.id).first<{ n: number }>();
      if ((swaps?.n ?? 0) >= lic.max_swaps_per_month) {
        return { error: fail(c, 429, "swap_limit_reached", `Monthly machine swap limit (${lic.max_swaps_per_month}) reached`) };
      }
    }
  }

  if (!opts.burst && lic.evict_lru && lic.max_machines > 0) {
    await c.env.DB.prepare(
      `DELETE FROM activations
       WHERE license_id = ?1 AND is_burst = 0
         AND NOT EXISTS (SELECT 1 FROM activations WHERE license_id = ?1 AND machine_id = ?2 AND is_burst = 0)
         AND (SELECT COUNT(*) FROM activations WHERE license_id = ?1 AND is_burst = 0) >= ?3
         AND machine_id = (SELECT machine_id FROM activations WHERE license_id = ?1 AND is_burst = 0 AND COALESCE(offline_until, 0) <= unixepoch() ORDER BY last_seen ASC, created_at ASC LIMIT 1)`,
    ).bind(lic.id, machine, lic.max_machines).run();
  }

  const geo = geoFromRequest(c.req.raw);
  const seat = opts.burst
    ? await c.env.DB.prepare(
        `INSERT INTO activations (license_id, machine_id, name, expires_at, country, city, asn, is_burst)
         SELECT l.id, ?2, ?3, ?4, ?5, ?6, ?7, 1 FROM licenses l
         WHERE l.id = ?1
           AND ((SELECT COUNT(*) FROM activations WHERE license_id = l.id AND is_burst = 1) < l.burst_seats
             OR EXISTS (SELECT 1 FROM activations WHERE license_id = l.id AND machine_id = ?2))
         ON CONFLICT (license_id, machine_id)
           DO UPDATE SET last_seen = unixepoch(), expires_at = CASE WHEN is_burst = 1 THEN excluded.expires_at ELSE expires_at END
         RETURNING license_id`,
      ).bind(lic.id, machine, name ?? "Burst agent", now() + BURST_SECONDS, geo.country, geo.city, geo.asn).first()
    : await c.env.DB.prepare(
        `INSERT INTO activations (license_id, machine_id, name, expires_at, country, city, asn, is_burst)
         SELECT l.id, ?2, ?3, ?4, ?5, ?6, ?7, 0 FROM licenses l
         WHERE l.id = ?1
           AND (((SELECT COUNT(*) FROM activations WHERE license_id = l.id AND is_burst = 0) + (SELECT COUNT(*) FROM licenses WHERE parent_id = l.id)) < l.max_machines
             OR EXISTS (SELECT 1 FROM activations WHERE license_id = l.id AND machine_id = ?2 AND is_burst = 0))
         ON CONFLICT (license_id, machine_id)
           DO UPDATE SET last_seen = unixepoch(), name = COALESCE(excluded.name, name), expires_at = excluded.expires_at, is_burst = 0,
                         country = COALESCE(excluded.country, country), city = COALESCE(excluded.city, city), asn = COALESCE(excluded.asn, asn)
         RETURNING license_id`,
      ).bind(lic.id, machine, name, lic.mode === "floating" ? now() + (lic.lease_seconds ?? DEFAULT_LEASE_SECONDS) : null,
        geo.country, geo.city, geo.asn).first();

  if (!seat) {
    const { results: activeMachines } = await c.env.DB.prepare(
      "SELECT machine_id, name, last_seen, country, city FROM activations WHERE license_id = ? AND is_burst = 0 ORDER BY last_seen ASC",
    ).bind(lic.id).all();
    return { error: c.json({
      error: "limit_reached",
      message: `This license is already active on ${lic.max_machines} machine(s)`,
      active_machines: activeMachines,
    }, 409) };
  }
  trackMetric(c.env, opts.burst ? "burst_activate" : "activate", lic.product, geo.country);
  await checkGeoAnomaly(c.env, lic.id, geo, execCtx(c));
  return { license: lic };
}

app.post("/v1/activate", async (c) => {
  const rawBody = await readBody(c);
  const r = await licenseRequest(c, rawBody);
  if (r.error) return r.error;
  const state = accessState(c, r.license);
  if ("error" in state) return state.error;

  const isBurst = rawBody.burst === true && r.license.burst_seats > 0;
  const taken = await takeSeat(c, r.license, r.machine, r.name, { burst: isBurst, replace: str(rawBody.replace_machine_id) });
  if ("error" in taken) return taken.error;

  await recordEvent(c.env, {
    licenseId: r.license.id, actor: "client", event: "license.activated",
    details: { machine_id: r.machine, name: r.name, country: geoFromRequest(c.req.raw).country, ...(isBurst ? { burst: true } : {}) },
  }, execCtx(c));
  return c.json(await issueToken(c, taken.license, r.machine, { fallbackOnly: state.fallbackOnly, inGrace: state.inGrace, burst: isBurst, productOverride: r.product }));
});

async function handleRefresh(c: C) {
  const r = await licenseRequest(c);
  if (r.error) return r.error;
  const state = accessState(c, r.license);
  if ("error" in state) return state.error;

  const dayCheck = await consumeActiveDay(c, r.license);
  if ("error" in dayCheck) return dayCheck.error;
  const lic = dayCheck.license;

  await cleanupActivations(c.env.DB, lic);

  const leaseExpiresAt = lic.mode === "floating" ? now() + (lic.lease_seconds ?? DEFAULT_LEASE_SECONDS) : null;
  const seat = await c.env.DB.prepare(
    "UPDATE activations SET last_seen = unixepoch(), expires_at = CASE WHEN is_burst = 1 THEN ?4 ELSE ?3 END WHERE license_id = ?1 AND machine_id = ?2 RETURNING is_burst",
  ).bind(lic.id, r.machine, leaseExpiresAt, now() + BURST_SECONDS).first<{ is_burst: number }>();
  if (!seat) return fail(c, 403, "not_activated", "This machine is not activated");
  return c.json(await issueToken(c, lic, r.machine, { fallbackOnly: state.fallbackOnly, inGrace: state.inGrace, burst: seat.is_burst === 1, productOverride: r.product }));
}

app.post("/v1/refresh", handleRefresh);
app.post("/v1/heartbeat", handleRefresh);

async function handleDeactivate(c: C) {
  const r = await licenseRequest(c);
  if (r.error) return r.error;
  return (await freeSeat(c, r.license.id, r.machine, "client")) ?? c.json({ ok: true });
}

app.post("/v1/deactivate", handleDeactivate);
app.post("/v1/release", handleDeactivate);

// Metered usage & quotas
app.post("/v1/usage", async (c) => {
  const body = await readBody(c);
  const key = str(body.key);
  const product = str(body.product);
  const metric = str(body.metric, 64);
  const checkOnly = body.check_only === true;
  const amount = body.amount === undefined ? (checkOnly ? 0 : 1) : Number(body.amount);
  if (!key || !product || !metric || !Number.isInteger(amount) || amount < 0) {
    return fail(c, 400, "bad_request", "key, product, metric, and a non-negative integer amount are required");
  }
  const license = await c.env.DB.prepare(`${LICENSE_WITH_PARENT} WHERE l.key_hash = ? AND l.product = ?`)
    .bind(await hashKey(key), product).first<License>();
  if (!license) return fail(c, 404, "invalid_key", "This license key is not valid");
  if (license.suspended) return fail(c, 403, "suspended", "This license is suspended");
  if (!license.paid) return fail(c, 403, "not_paid", "This license was canceled or refunded");
  if (license.expires_at && license.expires_at <= now()) return fail(c, 403, "expired", "This license has expired");

  const quotas = parseQuotasJson(license.quotas);
  const rule = quotas[metric];
  const period = rule?.period === "lifetime" ? "lifetime" : new Date().toISOString().slice(0, 7);
  const limit = rule ? rule.limit : null;

  if (checkOnly || amount === 0) {
    const existing = await c.env.DB.prepare(
      "SELECT used FROM license_usage WHERE license_id = ? AND metric = ? AND period = ?",
    ).bind(license.id, metric, period).first<{ used: number }>();
    const used = existing?.used ?? 0;
    return c.json({ metric, period, used, limit, remaining: limit === null ? null : Math.max(0, limit - used) });
  }

  // Atomic check + increment when a limit is configured.
  const row = limit !== null
    ? await c.env.DB.prepare(
        `INSERT INTO license_usage (license_id, metric, period, used)
         SELECT ?1, ?2, ?3, ?4
         WHERE COALESCE((SELECT used FROM license_usage WHERE license_id = ?1 AND metric = ?2 AND period = ?3), 0) + ?4 <= ?5
         ON CONFLICT (license_id, metric, period)
           DO UPDATE SET used = used + excluded.used, updated_at = unixepoch()
           WHERE license_usage.used + excluded.used <= ?5
         RETURNING used`,
      ).bind(license.id, metric, period, amount, limit).first<{ used: number }>()
    : await c.env.DB.prepare(
        `INSERT INTO license_usage (license_id, metric, period, used) VALUES (?1, ?2, ?3, ?4)
         ON CONFLICT (license_id, metric, period)
           DO UPDATE SET used = used + excluded.used, updated_at = unixepoch()
         RETURNING used`,
      ).bind(license.id, metric, period, amount).first<{ used: number }>();

  if (!row) {
    return fail(c, 429, "quota_exceeded", `Usage quota exceeded for ${metric} (${limit} per ${period})`);
  }
  return c.json({ metric, period, used: row.used, limit, remaining: limit === null ? null : Math.max(0, limit - row.used) });
});

// Product releases & version gating
app.get("/v1/releases/:product/latest", async (c) => {
  const product = c.req.param("product");
  const platform = str(c.req.query("platform"), 64) ?? "";
  const { results } = await c.env.DB.prepare(`SELECT * FROM releases WHERE product = ?1 AND ${FOR_PLATFORM} ORDER BY released_at DESC, id DESC LIMIT 20`)
    .bind(product, platform).all<ReleaseRow>();
  const latest = pickRelease(results, platform);
  if (!latest) return fail(c, 404, "not_found", "No releases found for that product");
  // Hide download_url if gated by required_plan unless verified via /v1/releases/check.
  return c.json({
    product,
    version: latest.version,
    platform: latest.platform,
    released_at: latest.released_at,
    notes: latest.notes,
    required_plan: latest.required_plan,
    download_url: latest.required_plan ? null : latest.download_url,
  });
});

app.post("/v1/releases/check", async (c) => {
  const body = await readBody(c);
  const key = str(body.key);
  const product = str(body.product);
  const currentVersion = str(body.current_version, 64);
  const platform = str(body.platform, 64) ?? "";
  if (!key || !product) return fail(c, 400, "bad_request", "key and product are required");

  const license = await c.env.DB.prepare(`${LICENSE_WITH_PARENT} WHERE l.key_hash = ? AND l.product = ?`)
    .bind(await hashKey(key), product).first<License>();
  if (!license) return fail(c, 404, "invalid_key", "This license key is not valid");
  const state = accessState(c, license);
  if ("error" in state) return state.error;

  const { results } = await c.env.DB.prepare(
    `SELECT version, platform, released_at, download_url, notes, required_plan FROM releases WHERE product = ?1 AND ${FOR_PLATFORM} ORDER BY released_at DESC, id DESC LIMIT 100`,
  ).bind(product, platform).all<Omit<Release, "id" | "product" | "created_at">>();
  if (!results.length) return fail(c, 404, "not_found", "No releases found for that product");

  const latest = results[0];
  const eligible = pickRelease(results, platform, (rel) => {
    if (rel.required_plan && rel.required_plan !== license.plan) return false;
    if (state.fallbackOnly && license.fallback_until && rel.released_at > license.fallback_until) return false;
    return true;
  });

  return c.json({
    product,
    latest: { version: latest.version, released_at: latest.released_at, notes: latest.notes, required_plan: latest.required_plan },
    eligible_latest: eligible,
    update_available: Boolean(eligible && (!currentVersion || eligible.version !== currentVersion)),
    fallback_only: state.fallbackOnly,
    fallback_until: license.fallback_until,
  });
});

// Self-serve machine-bound trials
type TrialConfig = { days: number; plan?: string | null; features?: string[]; max_machines?: number };
function getTrialConfig(env: Env, product: string): TrialConfig | null {
  if (env.TRIAL_PRODUCTS?.trim()) {
    try {
      const map = JSON.parse(env.TRIAL_PRODUCTS) as Record<string, TrialConfig>;
      const cfg = map?.[product];
      if (cfg && Number.isInteger(cfg.days) && cfg.days >= 1) return cfg;
      return null;
    } catch {
      return null;
    }
  }
  const days = Number(env.TRIAL_DAYS);
  if (Number.isInteger(days) && days >= 1) return { days, plan: "trial", features: [], max_machines: 1 };
  return null;
}

app.post("/v1/trial", async (c) => {
  const body = await readBody(c);
  const product = str(body.product);
  const machine = str(body.machine_id);
  const email = str(body.email);
  const name = str(body.name);
  if (!product || !machine) {
    return fail(c, 400, "bad_request", "product and machine_id are required");
  }
  if (machine === ANY_MACHINE) return anyMachineError(c);
  const cfg = getTrialConfig(c.env, product);
  if (!cfg) return fail(c, 403, "trials_disabled", "Trials are not enabled for this product");

  const existing = await c.env.DB.prepare(
    "SELECT * FROM licenses WHERE product = ? AND trial_machine = ?",
  ).bind(product, machine).first<License>();

  if (existing) {
    const state = accessState(c, existing);
    if ("error" in state) return fail(c, 409, "trial_used", "A trial has already been used on this machine");
    await c.env.DB.prepare(
      `INSERT INTO activations (license_id, machine_id, name) VALUES (?, ?, ?)
       ON CONFLICT (license_id, machine_id) DO UPDATE SET last_seen = unixepoch(), name = COALESCE(excluded.name, name)`,
    ).bind(existing.id, machine, name).run();
    const key = await deriveKey(c.env.KEY_SECRET, existing.source_id, existing.key_version);
    const issued = await issueToken(c, existing, machine);
    return c.json({ key, ...issued, reused: true });
  }

  const sourceId = `trial:${crypto.randomUUID()}`;
  const key = await deriveKey(c.env.KEY_SECRET, sourceId);
  const expiresAt = now() + cfg.days * 86400;
  const maxMachines = Number.isInteger(cfg.max_machines) && (cfg.max_machines as number) >= 1 ? cfg.max_machines! : 1;
  const features = JSON.stringify(Array.isArray(cfg.features) ? cfg.features : []);
  const plan = cfg.plan ?? "trial";

  let created: License | null = null;
  try {
    created = await c.env.DB.prepare(
      `INSERT INTO licenses (key_hash, source_id, product, email, max_machines, expires_at, mode, plan, features, trial_machine)
       VALUES (?, ?, ?, ?, ?, ?, 'trial', ?, ?, ?) RETURNING *`,
    ).bind(await hashKey(key), sourceId, product, email, maxMachines, expiresAt, plan, features, machine).first<License>();
  } catch {
    return fail(c, 409, "trial_used", "A trial has already been used on this machine");
  }
  await c.env.DB.prepare("INSERT INTO activations (license_id, machine_id, name) VALUES (?, ?, ?)")
    .bind(created!.id, machine, name).run();
  await recordEvent(c.env, {
    licenseId: created!.id, actor: "client", event: "license.trial_started",
    details: { product, machine_id: machine, days: cfg.days },
  }, execCtx(c));
  const issued = await issueToken(c, created!, machine);
  return c.json({ key, ...issued }, 201);
});

app.post("/v1/checkout", async (c) => {
  if (c.env.DEMO_MODE === "1") return fail(c, 403, "demo_mode", "Checkout is disabled on the public demo");
  const priceId = str((await readBody(c)).price_id);
  if (!priceId) return fail(c, 400, "bad_request", "price_id is required");
  const stripe = stripeClient(c.env);
  const price = await stripe.prices.retrieve(priceId, { expand: ["product"] }).catch((e) => {
    if (e instanceof Stripe.errors.StripeInvalidRequestError) return null;
    throw e;
  });
  const product = price?.product as Stripe.Product | undefined;
  if (!price?.active || !product?.metadata?.license_product) {
    return fail(c, 404, "unknown_price", "That price is not for sale here");
  }
  const session = await stripe.checkout.sessions.create({
    mode: price.type === "recurring" ? "subscription" : "payment",
    line_items: [{ price: priceId, quantity: 1 }],
    success_url: `${new URL(c.req.url).origin}/success?session_id={CHECKOUT_SESSION_ID}`,
  });
  return c.json({ url: session.url });
});

// ------------------------------------------------------------ customer portal

app.get("/portal", (c) => {
  const nonce = b64url(crypto.getRandomValues(new Uint8Array(16)));
  const human = turnstileCsp(c.env);
  c.header("Referrer-Policy", "no-referrer");
  c.header("Content-Security-Policy",
    `default-src 'none'; script-src 'nonce-${nonce}'${human.script};${human.frame} style-src 'nonce-${nonce}'; img-src 'self'; connect-src 'self'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'`);
  return c.html(withTurnstile(brandPage(portalPage, c.env, nonce), c.env, nonce, "portal"));
});

async function portalLicense(c: C) {
  const key = str((await readBody(c)).key);
  if (!key) return { error: fail(c, 400, "bad_request", "key is required") };
  const license = await c.env.DB.prepare("SELECT * FROM licenses WHERE key_hash = ?")
    .bind(await hashKey(key)).first<License>();
  if (!license) return { error: fail(c, 404, "invalid_key", "This license key is not valid") };
  return { license };
}

app.post("/v1/portal/license", async (c) => {
  const body = await readBody(c);
  if (!(await verifyTurnstile(c.env, str(body.turnstile_token, 2048), clientIp(c), "portal"))) {
    return turnstileError(c);
  }
  const key = str(body.key);
  if (!key) return fail(c, 400, "bad_request", "key is required");
  const l = await c.env.DB.prepare(`${LICENSE_WITH_PARENT} WHERE l.key_hash = ?`).bind(await hashKey(key)).first<License>();
  if (!l) return fail(c, 404, "invalid_key", "This license key is not valid");
  await cleanupActivations(c.env.DB, l);
  const [actRes, subRes] = await c.env.DB.batch([
    c.env.DB.prepare("SELECT machine_id, name, country, city, created_at, last_seen, expires_at, offline_until FROM activations WHERE license_id = ? ORDER BY last_seen DESC").bind(l.id),
    c.env.DB.prepare("SELECT id, email, notes, created_at FROM licenses WHERE parent_id = ? ORDER BY id DESC").bind(l.id),
  ]);
  const expired = Boolean(l.expires_at && l.expires_at <= now());
  const status = l.suspended ? "suspended"
    : (!l.paid || expired) ? (l.fallback_until ? "fallback" : (!l.paid ? "not_paid" : "expired"))
    : "active";
  return c.json({
    product: l.product,
    mode: l.mode,
    plan: l.plan,
    features: parseFeaturesJson(l.features),
    status,
    max_machines: l.max_machines,
    expires_at: l.expires_at,
    fallback_until: l.fallback_until,
    lease_seconds: l.lease_seconds,
    active_days_total: l.active_days_total,
    active_days_used: l.active_days_used,
    has_billing_portal: Boolean(l.stripe_customer),
    is_subkey: Boolean(l.parent_id),
    deep_link: deepLinkFor(c.env, l.product, key),
    activations: actRes.results,
    subkeys: subRes.results,
  });
});

// Signed B2B Compliance Proof: proves license ownership & seat count without exposing the secret key.
app.post("/v1/portal/proof", async (c) => {
  const body = await readBody(c);
  const key = str(body.key);
  if (!key) return fail(c, 400, "bad_request", "key is required");
  const l = await c.env.DB.prepare("SELECT * FROM licenses WHERE key_hash = ?").bind(await hashKey(key)).first<License>();
  if (!l) return fail(c, 404, "invalid_key", "This license key is not valid");
  const expired = Boolean(l.expires_at && l.expires_at <= now());
  const status = l.suspended ? "suspended" : (!l.paid || expired) ? (l.fallback_until ? "fallback" : "inactive") : "active";
  const iat = now();
  const exp = iat + 30 * 86400;
  const claims = {
    type: "compliance_proof",
    sub: String(l.id),
    holder: str(body.holder_name, 120) ?? l.email ?? `License #${l.id}`,
    product: l.product,
    plan: l.plan,
    max_machines: l.max_machines,
    status,
    expires_at: l.expires_at,
    fallback_until: l.fallback_until,
    iat,
    exp,
  };
  const proof = await signJwt(c.env.LICENSE_PRIVATE_KEY, claims);
  return c.json({ proof, claims });
});

// Self-serve team sub-keys: issue a 1-seat member sub-key under a multi-seat parent license.
app.post("/v1/portal/subkeys", async (c) => {
  const body = await readBody(c);
  const key = str(body.key);
  if (!key) return fail(c, 400, "bad_request", "key is required");
  const parent = await c.env.DB.prepare("SELECT * FROM licenses WHERE key_hash = ?").bind(await hashKey(key)).first<License>();
  if (!parent) return fail(c, 404, "invalid_key", "This license key is not valid");
  if (parent.parent_id) return fail(c, 403, "subkey_forbidden", "Sub-keys cannot issue further sub-keys");
  const state = accessState(c, parent);
  if ("error" in state) return state.error;

  await cleanupActivations(c.env.DB, parent);
  const email = str(body.email);
  const label = str(body.name, 200) ?? "";
  const sourceId = `subkey:${parent.id}:${crypto.randomUUID()}`;
  const subKey = await deriveKey(c.env.KEY_SECRET, sourceId, 1, parent.key_prefix);
  const created = await c.env.DB.prepare(
    `INSERT INTO licenses (key_hash, source_id, product, email, max_machines, mode, plan, features, quotas,
                           lease_seconds, stale_days, evict_lru, key_prefix, parent_id, provider, notes)
     SELECT ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, l.id, ?, ? FROM licenses l
     WHERE l.id = ? AND ((SELECT COUNT(*) FROM activations WHERE license_id = l.id) + (SELECT COUNT(*) FROM licenses WHERE parent_id = l.id)) < l.max_machines
     RETURNING id`,
  ).bind(
    await hashKey(subKey), sourceId, parent.product, email, parent.mode, parent.plan, parent.features, parent.quotas,
    parent.lease_seconds, parent.stale_days, parent.evict_lru, parent.key_prefix, parent.provider, label, parent.id,
  ).first<{ id: number }>();
  if (!created) return fail(c, 409, "limit_reached", `All ${parent.max_machines} seat(s) are already allocated`);

  await recordEvent(c.env, {
    licenseId: parent.id, actor: "customer", event: "license.subkey_created",
    details: { subkey_id: created.id, email },
  }, execCtx(c));
  return c.json({ id: created.id, key: subKey, email, notes: label }, 201);
});

app.post("/v1/portal/subkeys/revoke", async (c) => {
  const body = await readBody(c);
  const key = str(body.key);
  const subkeyId = Number(body.subkey_id);
  if (!key || !Number.isSafeInteger(subkeyId) || subkeyId <= 0) {
    return fail(c, 400, "bad_request", "key and subkey_id are required");
  }
  const parent = await c.env.DB.prepare("SELECT id FROM licenses WHERE key_hash = ?").bind(await hashKey(key)).first<{ id: number }>();
  if (!parent) return fail(c, 404, "invalid_key", "This license key is not valid");
  const res = await c.env.DB.prepare(
    `DELETE FROM licenses WHERE id = ?1 AND parent_id = ?2
       AND NOT EXISTS (SELECT 1 FROM activations WHERE license_id = ?1 AND offline_until > unixepoch())`,
  ).bind(subkeyId, parent.id).run();
  if (!res.meta.changes) {
    const locked = await c.env.DB.prepare("SELECT 1 FROM licenses WHERE id = ? AND parent_id = ?").bind(subkeyId, parent.id).first();
    return locked
      ? fail(c, 409, "offline_locked", "This sub-key has an offline license file that still works, so it keeps its seat. Contact the seller to move it.")
      : fail(c, 404, "not_found", "No such sub-key under this license");
  }
  await recordEvent(c.env, {
    licenseId: parent.id, actor: "customer", event: "license.subkey_revoked",
    details: { subkey_id: subkeyId },
  }, execCtx(c));
  return c.json({ ok: true });
});

// Self-serve air-gapped .lic file generation from /portal for offline-mode licenses.
app.post("/v1/portal/offline-file", async (c) => {
  const body = await readBody(c);
  const key = str(body.key);
  const machine = str(body.machine_id);
  if (!key || !machine) return fail(c, 400, "bad_request", "key and machine_id are required");
  if (machine === ANY_MACHINE) return anyMachineError(c);
  const license = await c.env.DB.prepare(`${LICENSE_WITH_PARENT} WHERE l.key_hash = ?`).bind(await hashKey(key)).first<License>();
  if (!license) return fail(c, 404, "invalid_key", "This license key is not valid");
  if (license.mode !== "offline") return fail(c, 403, "not_offline_license", "Self-serve .lic files are only enabled for offline licenses");
  const state = accessState(c, license);
  if ("error" in state) return state.error;

  // The file can't be recalled, so its machine holds the seat until the file expires.
  const issued = await issueToken(c, license, machine, { offline: true, fallbackOnly: state.fallbackOnly });
  const seat = await c.env.DB.prepare(
    `INSERT INTO activations (license_id, machine_id, name, offline_until)
     SELECT l.id, ?2, ?3, ?4 FROM licenses l
     WHERE l.id = ?1
       AND (((SELECT COUNT(*) FROM activations WHERE license_id = l.id AND is_burst = 0) + (SELECT COUNT(*) FROM licenses WHERE parent_id = l.id)) < l.max_machines
         OR EXISTS (SELECT 1 FROM activations WHERE license_id = l.id AND machine_id = ?2 AND is_burst = 0))
     ON CONFLICT (license_id, machine_id)
       DO UPDATE SET last_seen = unixepoch(), is_burst = 0, offline_until = MAX(COALESCE(offline_until, 0), excluded.offline_until)
     RETURNING license_id`,
  ).bind(license.id, machine, str(body.name) ?? "Offline machine", issued.expires_at).first();
  if (!seat) return fail(c, 409, "limit_reached", `This license is already active on ${license.max_machines} machine(s)`);

  const safeProduct = license.product.replace(/[^a-zA-Z0-9._-]/g, "_");
  return c.json({
    license_file: issued.token,
    filename: `${safeProduct}-${machine.replace(/[^a-zA-Z0-9._-]/g, "_")}.lic`,
    machine_id: machine,
    expires_at: issued.expires_at,
  });
});

app.post("/v1/portal/deactivate", async (c) => {
  const body = await readBody(c);
  const key = str(body.key);
  const machine = str(body.machine_id);
  if (!key || !machine) return fail(c, 400, "bad_request", "key and machine_id are required");
  const license = await c.env.DB.prepare("SELECT id FROM licenses WHERE key_hash = ?")
    .bind(await hashKey(key)).first<{ id: number }>();
  if (!license) return fail(c, 404, "invalid_key", "This license key is not valid");
  return (await freeSeat(c, license.id, machine, "customer")) ?? c.json({ ok: true });
});

app.post("/v1/portal/billing", async (c) => {
  const body = await readBody(c);
  const key = str(body.key);
  if (!key) return fail(c, 400, "bad_request", "key is required");
  const license = await c.env.DB.prepare("SELECT stripe_customer FROM licenses WHERE key_hash = ?")
    .bind(await hashKey(key)).first<{ stripe_customer: string | null }>();
  if (!license) return fail(c, 404, "invalid_key", "This license key is not valid");
  if (!license.stripe_customer) return fail(c, 404, "no_billing", "This license is not linked to a Stripe billing account");
  const session = await stripeClient(c.env).billingPortal.sessions.create({
    customer: license.stripe_customer,
    return_url: `${new URL(c.req.url).origin}/portal`,
  });
  return c.json({ url: session.url });
});

// -------------------------------------------------------------------- Billing Webhooks

app.route("/webhook", providerWebhooks);

app.post("/webhook", async (c) => {
  let event: Stripe.Event;
  try {
    event = await stripeClient(c.env).webhooks.constructEventAsync(
      await c.req.text(), c.req.header("stripe-signature") ?? "", c.env.STRIPE_WEBHOOK_SECRET,
      undefined, Stripe.createSubtleCryptoProvider(),
    );
  } catch {
    return fail(c, 400, "bad_signature", "Webhook signature check failed");
  }
  await handleEvent(c.env, event);
  return c.json({ received: true });
});

app.get("/success", async (c) => {
  c.header("Cache-Control", "no-store");
  c.header("Referrer-Policy", "no-referrer");
  const id = c.req.query("session_id") ?? "";
  const keys = /^cs_\w+$/.test(id)
    ? await fulfill(c.env, id).catch((e) => {
        if (e instanceof Stripe.errors.StripeInvalidRequestError) return [];
        throw e;
      })
    : [];
  const body = keys === null
    ? html`<h1>Payment processing</h1><p>Your key will appear here once the payment clears. Save this page's address and check back.</p>`
    : keys.length === 0
      ? html`<h1>No license found</h1><p>Check that you opened the full link from your purchase.</p>`
      : html`<h1>Thanks for your purchase</h1>
          ${keys.map((k) => html`<p>${k.product}</p><code>${k.key}</code>`)}
          <p>Save your key somewhere safe. This page's address will also show it again, so keep the address private.</p>
          ${portalOff(c) ? "" : html`<p><a href="/portal">Manage machines &amp; billing →</a></p>`}`;
  const brand = brandOf(c.env);
  const nonce = b64url(crypto.getRandomValues(new Uint8Array(16)));
  c.header("Content-Security-Policy",
    `default-src 'none'; style-src 'nonce-${nonce}'; img-src 'self'; base-uri 'none'; frame-ancestors 'none'`);
  return c.html(html`<!doctype html><html lang="en"><meta charset="utf-8">
    <meta name="viewport" content="width=device-width"><title>Your license - ${brand.name}</title>
    <link rel="icon" href="/favicon.ico" sizes="any"><link rel="apple-touch-icon" href="/apple-touch-icon.png">
    <style nonce="${nonce}">:root{color-scheme:light dark;--bg:light-dark(#f4f3ef,#0e100f);--surface:light-dark(#fff,#141715);
    --line:light-dark(#e3e1da,#222624);--ink:light-dark(#111210,#ecebe6);--dim:light-dark(#5b5d58,#8c9088);
    --accent:light-dark(#0a5c40,#4fd1a1)}*{box-sizing:border-box}
    body{font:15px/1.5 "Helvetica Neue",ui-sans-serif,system-ui,sans-serif;background:var(--bg);color:var(--ink);
    max-width:34rem;margin:14vh auto;padding:24px 20px;border-top:1px solid var(--line)}
    h1{font-size:20px;margin:16px 0 12px;letter-spacing:-0.01em}
    code{display:block;padding:12px 14px;background:var(--surface);border:1px solid var(--line);border-radius:10px;
    font:16px ui-monospace,"SF Mono",Menlo,monospace;user-select:all;overflow-wrap:anywhere}
    a{color:var(--accent);font-weight:600;text-underline-offset:3px}
    .logo{display:block}@media (prefers-color-scheme:dark){.logo{filter:drop-shadow(0 0 .7px #fff3e2) drop-shadow(0 0 .7px #fff3e2) drop-shadow(0 0 .7px #fff3e2)}}${raw(brand.css)}</style>
    ${brand.showLogo ? html`<img class="logo" src="/logo.png" alt="${brand.name}" width="64" height="64">` : html`<p>${brand.name}</p>`}
    ${body}</html>`);
});

// ----------------------------------------------------------------------- MCP

app.route("/mcp", mcp);

// --------------------------------------------------------------------- admin

app.use("/:slug/admin/*", async (c, next) => {
  if (!c.env.ADMIN_PATH || !(await secretEquals(c.req.param("slug"), c.env.ADMIN_PATH))) return c.notFound();
  c.header("Referrer-Policy", "no-referrer");
  c.header("X-Robots-Tag", "noindex");
  await next();
});

app.use("/:slug/admin/api/*", async (c, next) => {
  const given = c.req.header("authorization")?.replace(/^Bearer /, "") ?? "";
  const tokenOk = Boolean(c.env.ADMIN_TOKEN && (await secretEquals(given, c.env.ADMIN_TOKEN)));
  const accessOk = tokenOk ? false : await verifyCfAccessJwt(c.env, c.req.raw);
  if (!tokenOk && !accessOk) {
    const rlEnabled = c.env.RATE_LIMIT_PER_MIN === undefined || Number(c.env.RATE_LIMIT_PER_MIN) > 0;
    if (rlEnabled) {
      const rl = await checkRateLimit(c.env.DB, `auth_fail:admin:${clientIp(c)}`, 20, 300);
      if (!rl.allowed) {
        c.header("Retry-After", String(Math.max(1, rl.resetAt - now())));
        return fail(c, 429, "rate_limited", "Too many failed authentication attempts");
      }
    }
    return fail(c, 401, "unauthorized", "Admin token missing or wrong");
  }
  c.header("Cache-Control", "no-store");
  await next();
});

app.route("/:slug/admin/api/ai", aiAdmin);

const COLUMNS = `l.id, l.product, l.extra_products, l.allowed_domains, l.grace_days, l.max_swaps_per_month,
  l.email, l.stripe_customer, l.stripe_subscription, l.suspended, l.paid,
  l.max_machines, l.expires_at, l.notes, l.created_at, l.provider, l.key_prefix, l.parent_id,
  l.mode, l.plan, l.features, l.quotas, l.lease_seconds, l.stale_days, l.evict_lru, l.fallback_until, l.key_version,
  l.burst_seats, l.active_days_total, l.active_days_used,
  (SELECT COUNT(*) FROM activations a WHERE a.license_id = l.id AND (a.expires_at IS NULL OR a.expires_at > unixepoch())) AS machines`;

function formatAdminLicense(row: Record<string, unknown>) {
  return {
    ...row,
    features: parseFeaturesJson(row.features),
    extra_products: parseFeaturesJson(row.extra_products),
    allowed_domains: parseFeaturesJson(row.allowed_domains),
    quotas: parseQuotasJson(row.quotas),
    evict_lru: Boolean(row.evict_lru),
  };
}

// Single-query overview metrics for Admin UI strip
app.get("/:slug/admin/api/metrics", async (c) => {
  const row = await c.env.DB.prepare(
    `SELECT
       (SELECT COUNT(*) FROM licenses WHERE source_id NOT LIKE 'demo:%') AS total_licenses,
       (SELECT COUNT(*) FROM licenses WHERE source_id NOT LIKE 'demo:%' AND suspended = 0 AND paid = 1 AND (expires_at IS NULL OR expires_at > unixepoch())) AS active_licenses,
       (SELECT COUNT(*) FROM activations WHERE expires_at IS NULL OR expires_at > unixepoch()) AS active_seats,
       (SELECT COUNT(*) FROM audit_logs WHERE event = 'license.activated' AND created_at >= unixepoch() - 86400) AS activations_24h,
       (SELECT COUNT(*) FROM licenses WHERE source_id NOT LIKE 'demo:%' AND suspended = 0 AND paid = 1 AND expires_at > unixepoch() AND expires_at <= unixepoch() + 604800) AS expiring_7d,
       (SELECT COUNT(*) FROM audit_logs WHERE event = 'license.anomaly_detected' AND created_at >= unixepoch() - 604800) AS anomalies_7d`,
  ).first();
  return c.json(row ?? {});
});

app.get("/:slug/admin/api/licenses", async (c) => {
  const q = (c.req.query("q") ?? "").trim();
  const mode = (c.req.query("mode") ?? "").trim();
  const before = Number(c.req.query("before")) || Number.MAX_SAFE_INTEGER;
  const { results } = await c.env.DB.prepare(
    `SELECT ${COLUMNS} FROM licenses l
     WHERE l.id < ?1
       AND (?2 = '' OR instr(lower(coalesce(l.email, '')), lower(?2)) OR instr(lower(l.product), lower(?2))
         OR instr(lower(coalesce(l.plan, '')), lower(?2)) OR l.stripe_customer = ?2 OR l.key_hash = ?3)
       AND (?4 = '' OR l.mode = ?4)
     ORDER BY l.id DESC LIMIT 50`,
  ).bind(before, q, await hashKey(q), mode).all<Record<string, unknown>>();
  return c.json({ licenses: results.map(formatAdminLicense), next: results.length === 50 ? results[49].id : null });
});

function csvCell(v: unknown): string {
  let s = v === null || v === undefined ? "" : String(v);
  if (typeof v === "string" && /^[=+\-@\t\r]/.test(s)) s = `'${s}`; // stop spreadsheets running customer text as a formula
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

app.get("/:slug/admin/api/licenses/export.csv", async (c) => {
  const q = (c.req.query("q") ?? "").trim();
  const mode = (c.req.query("mode") ?? "").trim();
  const { results } = await c.env.DB.prepare(
    `SELECT ${COLUMNS} FROM licenses l
     WHERE (?1 = '' OR instr(lower(coalesce(l.email, '')), lower(?1)) OR instr(lower(l.product), lower(?1))
         OR instr(lower(coalesce(l.plan, '')), lower(?1)) OR l.stripe_customer = ?1 OR l.key_hash = ?2)
       AND (?3 = '' OR l.mode = ?3)
     ORDER BY l.id DESC LIMIT 5000`,
  ).bind(q, await hashKey(q), mode).all<Record<string, unknown>>();

  const headers = ["id", "product", "email", "mode", "plan", "features", "machines", "max_machines", "paid", "suspended", "expires_at", "fallback_until", "created_at", "notes"];
  const lines = [
    headers.join(","),
    ...results.map((r) => [
      r.id, r.product, r.email ?? "", r.mode, r.plan ?? "",
      parseFeaturesJson(r.features).join(";"), r.machines, r.max_machines,
      r.paid ? "true" : "false", r.suspended ? "true" : "false",
      r.expires_at ?? "", r.fallback_until ?? "", r.created_at, r.notes ?? "",
    ].map(csvCell).join(",")),
  ];
  c.header("Content-Type", "text/csv; charset=utf-8");
  c.header("Content-Disposition", 'attachment; filename="arnold-licenses.csv"');
  return c.body(lines.join("\r\n"));
});

/** Validates the fields an admin may set. Returns a message when one is wrong. */
function adminFields(b: Record<string, unknown>) {
  const set: Record<string, string | number | null> = {};
  if ("max_machines" in b) {
    if (!Number.isInteger(b.max_machines) || (b.max_machines as number) < 0) return "max_machines must be a whole number";
    set.max_machines = b.max_machines as number;
  }
  if ("expires_at" in b) {
    if (b.expires_at !== null && !Number.isInteger(b.expires_at)) return "expires_at must be unix seconds or null";
    set.expires_at = b.expires_at as number | null;
  }
  if ("suspended" in b) {
    if (typeof b.suspended !== "boolean") return "suspended must be true or false";
    set.suspended = b.suspended ? 1 : 0;
  }
  if ("notes" in b) {
    if (typeof b.notes !== "string" || b.notes.length > 2000) return "notes must be text up to 2000 characters";
    set.notes = b.notes;
  }
  if ("mode" in b) {
    if (typeof b.mode !== "string" || !VALID_MODES.has(b.mode as LicenseMode)) {
      return "mode must be node_locked, floating, trial, or offline";
    }
    set.mode = b.mode;
  }
  if ("plan" in b) {
    if (b.plan !== null && (typeof b.plan !== "string" || b.plan.length > 100)) {
      return "plan must be text up to 100 characters or null";
    }
    set.plan = typeof b.plan === "string" && b.plan.trim() ? b.plan.trim() : null;
  }
  if ("features" in b) {
    let list: string[];
    if (Array.isArray(b.features)) {
      if (!b.features.every((f) => typeof f === "string" && f.trim().length > 0 && f.length <= 100)) {
        return "features must be an array of non-empty strings";
      }
      list = [...new Set(b.features.map((f) => (f as string).trim()))];
    } else if (typeof b.features === "string") {
      list = [...new Set(b.features.split(",").map((f) => f.trim()).filter(Boolean))];
    } else {
      return "features must be an array of strings or comma-separated text";
    }
    if (list.length > 50) return "at most 50 features are allowed";
    set.features = JSON.stringify(list);
  }
  if ("quotas" in b) {
    if (typeof b.quotas !== "object" || b.quotas === null || Array.isArray(b.quotas)) {
      return "quotas must be an object mapping metric names to { limit, period }";
    }
    set.quotas = JSON.stringify(parseQuotasJson(b.quotas));
  }
  if ("lease_seconds" in b) {
    if (b.lease_seconds !== null && (!Number.isInteger(b.lease_seconds) || (b.lease_seconds as number) < 60)) {
      return "lease_seconds must be at least 60 or null";
    }
    set.lease_seconds = b.lease_seconds as number | null;
  }
  if ("stale_days" in b) {
    if (b.stale_days !== null && (!Number.isInteger(b.stale_days) || (b.stale_days as number) < 1)) {
      return "stale_days must be at least 1 or null";
    }
    set.stale_days = b.stale_days as number | null;
  }
  if ("evict_lru" in b) {
    if (typeof b.evict_lru !== "boolean") return "evict_lru must be true or false";
    set.evict_lru = b.evict_lru ? 1 : 0;
  }
  if ("fallback_until" in b) {
    if (b.fallback_until !== null && !Number.isInteger(b.fallback_until)) {
      return "fallback_until must be unix seconds or null";
    }
    set.fallback_until = b.fallback_until as number | null;
  }
  if ("key_prefix" in b) {
    if (b.key_prefix !== null && typeof b.key_prefix !== "string") {
      return "key_prefix must be 2–12 alphanumeric characters or null";
    }
    set.key_prefix = normalizePrefix(b.key_prefix as string | null);
  }
  if ("extra_products" in b) {
    const list = Array.isArray(b.extra_products)
      ? b.extra_products.filter((v): v is string => typeof v === "string" && v.trim().length > 0).map((v) => v.trim())
      : typeof b.extra_products === "string"
        ? b.extra_products.split(",").map((s) => s.trim()).filter(Boolean)
        : null;
    if (!list) return "extra_products must be an array of strings or comma-separated text";
    set.extra_products = JSON.stringify([...new Set(list)].slice(0, 50));
  }
  if ("allowed_domains" in b) {
    const list = Array.isArray(b.allowed_domains)
      ? b.allowed_domains.filter((v): v is string => typeof v === "string" && v.trim().length > 0).map((v) => v.trim().toLowerCase())
      : typeof b.allowed_domains === "string"
        ? b.allowed_domains.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean)
        : null;
    if (!list) return "allowed_domains must be an array of hostnames or comma-separated text";
    set.allowed_domains = JSON.stringify([...new Set(list)].slice(0, 50));
  }
  if ("grace_days" in b) {
    if (!Number.isInteger(b.grace_days) || (b.grace_days as number) < 0 || (b.grace_days as number) > 365) {
      return "grace_days must be a whole number between 0 and 365";
    }
    set.grace_days = b.grace_days as number;
  }
  if ("max_swaps_per_month" in b) {
    if (b.max_swaps_per_month !== null && (!Number.isInteger(b.max_swaps_per_month) || (b.max_swaps_per_month as number) < 1)) {
      return "max_swaps_per_month must be at least 1 or null";
    }
    set.max_swaps_per_month = b.max_swaps_per_month as number | null;
  }
  if ("active_days_total" in b) {
    if (b.active_days_total !== null && (!Number.isInteger(b.active_days_total) || (b.active_days_total as number) < 1)) {
      return "active_days_total must be at least 1 or null";
    }
    set.active_days_total = b.active_days_total as number | null;
  }
  if ("burst_seats" in b) {
    if (!Number.isInteger(b.burst_seats) || (b.burst_seats as number) < 0 || (b.burst_seats as number) > 100) {
      return "burst_seats must be a whole number between 0 and 100";
    }
    set.burst_seats = b.burst_seats as number;
  }
  return set;
}

app.post("/:slug/admin/api/licenses", async (c) => {
  const body = await readBody(c);
  const product = str(body.product);
  if (!product) return fail(c, 400, "bad_request", "product is required");
  const fields = adminFields(body);
  if (typeof fields === "string") return fail(c, 400, "bad_request", fields);
  if (fields.mode === "floating" && !("lease_seconds" in fields)) fields.lease_seconds = DEFAULT_LEASE_SECONDS;
  const sourceId = `manual:${crypto.randomUUID()}`;
  const key = await deriveKey(c.env.KEY_SECRET, sourceId, 1, (fields.key_prefix as string | null) ?? null);
  const row = { ...fields, key_hash: await hashKey(key), source_id: sourceId, product, email: str(body.email), provider: "manual" };
  const names = Object.keys(row);
  const created = await c.env.DB.prepare(
    `INSERT INTO licenses (${names.join(", ")}) VALUES (${names.map(() => "?").join(", ")}) RETURNING id`,
  ).bind(...Object.values(row)).first<{ id: number }>();
  await recordEvent(c.env, {
    licenseId: created!.id, actor: "admin", event: "license.created",
    details: { product, mode: fields.mode ?? "node_locked", plan: fields.plan ?? null },
  }, execCtx(c));
  return c.json({ id: created!.id, key }, 201);
});

app.post("/:slug/admin/api/licenses/bulk", async (c) => {
  const body = await readBody(c);
  const product = str(body.product);
  const count = Number(body.count);
  if (!product) return fail(c, 400, "bad_request", "product is required");
  if (!Number.isInteger(count) || count < 1 || count > 200) {
    return fail(c, 400, "bad_request", "count must be a whole number between 1 and 200");
  }
  const fields = adminFields(body);
  if (typeof fields === "string") return fail(c, 400, "bad_request", fields);
  if (fields.mode === "floating" && !("lease_seconds" in fields)) fields.lease_seconds = DEFAULT_LEASE_SECONDS;

  const prepared: { key: string; stmt: D1PreparedStatement }[] = [];
  for (let i = 0; i < count; i++) {
    const sourceId = `bulk:${crypto.randomUUID()}`;
    const key = await deriveKey(c.env.KEY_SECRET, sourceId, 1, (fields.key_prefix as string | null) ?? null);
    const row = { ...fields, key_hash: await hashKey(key), source_id: sourceId, product, provider: "manual" };
    const names = Object.keys(row);
    prepared.push({
      key,
      stmt: c.env.DB.prepare(
        `INSERT INTO licenses (${names.join(", ")}) VALUES (${names.map(() => "?").join(", ")}) RETURNING id`,
      ).bind(...Object.values(row)),
    });
  }
  const batchRes = await c.env.DB.batch<{ id: number }>(prepared.map((p) => p.stmt));
  const licenses = batchRes.map((r, i) => ({ id: r.results[0].id, key: prepared[i].key }));
  await recordEvent(c.env, {
    actor: "admin", event: "license.bulk_created",
    details: { product, count, mode: fields.mode ?? "node_locked", plan: fields.plan ?? null },
  }, execCtx(c));
  return c.json({ count, licenses }, 201);
});

app.get("/:slug/admin/api/licenses/:id", async (c) => {
  const id = Number(c.req.param("id"));
  const license = await c.env.DB.prepare(`SELECT ${COLUMNS}, l.source_id FROM licenses l WHERE l.id = ?`)
    .bind(id).first<Record<string, unknown> & { source_id: string; key_version: number; key_prefix: string | null; stale_days: number | null }>();
  if (!license) return fail(c, 404, "not_found", "No such license");
  await cleanupActivations(c.env.DB, { id, stale_days: license.stale_days });
  const [activations, usage, audit] = await c.env.DB.batch<Record<string, unknown>>([
    c.env.DB.prepare("SELECT machine_id, name, country, city, created_at, last_seen, expires_at, offline_until FROM activations WHERE license_id = ? ORDER BY last_seen DESC").bind(id),
    c.env.DB.prepare("SELECT metric, period, used, updated_at FROM license_usage WHERE license_id = ? ORDER BY metric, period DESC").bind(id),
    c.env.DB.prepare("SELECT id, actor, event, details, created_at FROM audit_logs WHERE license_id = ? ORDER BY id DESC LIMIT 20").bind(id),
  ]);
  const { source_id, ...rest } = license;
  return c.json({
    ...formatAdminLicense(rest),
    machines: activations.results.length,
    key: await deriveKey(c.env.KEY_SECRET, source_id, license.key_version, license.key_prefix),
    activations: activations.results,
    usage: usage.results,
    audit: audit.results.map((r: Record<string, unknown>) => ({ ...r, details: JSON.parse(r.details as string) })),
  });
});

app.patch("/:slug/admin/api/licenses/:id", async (c) => {
  const id = Number(c.req.param("id"));
  const fields = adminFields(await readBody(c));
  if (typeof fields === "string") return fail(c, 400, "bad_request", fields);
  const names = Object.keys(fields);
  if (!names.length) return fail(c, 400, "bad_request", "Nothing to change");
  const row = await c.env.DB.prepare(
    `UPDATE licenses SET ${names.map((n) => `${n} = ?`).join(", ")} WHERE id = ? RETURNING id`,
  ).bind(...Object.values(fields), id).first();
  if (!row) return fail(c, 404, "not_found", "No such license");
  const event = "suspended" in fields
    ? (fields.suspended ? "license.suspended" : "license.unsuspended")
    : "license.updated";
  await recordEvent(c.env, { licenseId: id, actor: "admin", event, details: fields }, execCtx(c));
  return c.json({ ok: true });
});

app.post("/:slug/admin/api/licenses/:id/rotate-key", async (c) => {
  const id = Number(c.req.param("id"));
  const body = await readBody(c);
  const clearActivations = body.clear_activations === true;
  const license = await c.env.DB.prepare("SELECT id, source_id, key_version, key_prefix FROM licenses WHERE id = ?")
    .bind(id).first<{ id: number; source_id: string; key_version: number; key_prefix: string | null }>();
  if (!license) return fail(c, 404, "not_found", "No such license");

  const nextVersion = license.key_version + 1;
  const key = await deriveKey(c.env.KEY_SECRET, license.source_id, nextVersion, license.key_prefix);
  const stmts: D1PreparedStatement[] = [
    c.env.DB.prepare("UPDATE licenses SET key_version = ?, key_hash = ? WHERE id = ?")
      .bind(nextVersion, await hashKey(key), id),
  ];
  if (clearActivations) {
    stmts.push(c.env.DB.prepare("DELETE FROM activations WHERE license_id = ?").bind(id));
  }
  await c.env.DB.batch(stmts);
  await recordEvent(c.env, {
    licenseId: id, actor: "admin", event: "license.key_rotated",
    details: { key_version: nextVersion, clear_activations: clearActivations },
  }, execCtx(c));
  return c.json({ id, key, key_version: nextVersion });
});

// Admin: Transfer a license to a new owner email (with optional key rotation & seat wipe)
app.post("/:slug/admin/api/licenses/:id/transfer", async (c) => {
  const id = positiveId(c.req.param("id"));
  if (!id) return fail(c, 400, "bad_request", "Invalid license id");
  const body = await readBody(c);
  const newEmail = str(body.email, 200)?.toLowerCase();
  if (!newEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(newEmail)) {
    return fail(c, 400, "bad_request", "A valid destination email is required");
  }
  const rotate = body.rotate_key === true;
  const clearActs = body.clear_activations === true;
  const license = await c.env.DB.prepare("SELECT id, email, source_id, key_version, key_prefix FROM licenses WHERE id = ?")
    .bind(id).first<{ id: number; email: string | null; source_id: string; key_version: number; key_prefix: string | null }>();
  if (!license) return fail(c, 404, "not_found", "No such license");

  const stmts: D1PreparedStatement[] = [];
  let newKey: string | undefined;
  if (rotate) {
    const nextVersion = license.key_version + 1;
    newKey = await deriveKey(c.env.KEY_SECRET, license.source_id, nextVersion, license.key_prefix);
    stmts.push(
      c.env.DB.prepare("UPDATE licenses SET email = ?, key_version = ?, key_hash = ? WHERE id = ?")
        .bind(newEmail, nextVersion, await hashKey(newKey), id),
    );
  } else {
    stmts.push(c.env.DB.prepare("UPDATE licenses SET email = ? WHERE id = ?").bind(newEmail, id));
  }
  if (clearActs) stmts.push(c.env.DB.prepare("DELETE FROM activations WHERE license_id = ?").bind(id));
  await c.env.DB.batch(stmts);

  await recordEvent(c.env, {
    licenseId: id, actor: "admin", event: "license.transferred",
    details: { from: license.email, to: newEmail, rotated_key: rotate, cleared_activations: clearActs },
  }, execCtx(c));
  return c.json({ ok: true, id, email: newEmail, ...(newKey ? { key: newKey } : {}) });
});

// Admin: Vouchers / Promo redemption codes
app.get("/:slug/admin/api/vouchers", async (c) => {
  const { results } = await c.env.DB.prepare(
    "SELECT id, label, product, extra_products, mode, plan, features, key_prefix, max_machines, valid_days, max_uses, uses, expires_at, notes, created_at FROM vouchers ORDER BY id DESC LIMIT 100",
  ).all<Record<string, unknown>>();
  return c.json({
    vouchers: results.map((v) => ({ ...v, features: parseFeaturesJson(v.features), extra_products: parseFeaturesJson(v.extra_products) })),
  });
});

app.post("/:slug/admin/api/vouchers", async (c) => {
  const body = await readBody(c);
  const product = str(body.product);
  if (!product) return fail(c, 400, "bad_request", "product is required");
  const mode = (str(body.mode) ?? "node_locked") as LicenseMode;
  if (!VALID_MODES.has(mode)) return fail(c, 400, "bad_request", "Invalid mode");
  const maxUses = body.max_uses === undefined ? 1 : Number(body.max_uses);
  if (!Number.isInteger(maxUses) || maxUses < 1 || maxUses > 10000) return fail(c, 400, "bad_request", "max_uses must be 1–10000");
  const maxMachines = body.max_machines === undefined ? 3 : Number(body.max_machines);
  if (!Number.isInteger(maxMachines) || maxMachines < 1) return fail(c, 400, "bad_request", "max_machines must be >= 1");
  const validDays = body.valid_days !== undefined && body.valid_days !== null ? Number(body.valid_days) : null;
  if (validDays !== null && (!Number.isInteger(validDays) || validDays < 1)) return fail(c, 400, "bad_request", "valid_days must be >= 1 or null");
  const expiresAt = body.expires_at !== undefined && body.expires_at !== null ? Number(body.expires_at) : null;
  if (expiresAt !== null && !Number.isInteger(expiresAt)) return fail(c, 400, "bad_request", "expires_at must be unix seconds or null");

  const customCode = str(body.code, 64);
  const code = customCode
    ? customCode.toUpperCase().replace(/[^0-9A-Z-]/g, "")
    : `PROMO-${b64url(crypto.getRandomValues(new Uint8Array(6))).toUpperCase().replace(/[^0-9A-Z]/g, "").slice(0, 8)}`;
  const normalized = code.replace(/[^0-9A-Z]/g, "");
  if (normalized.length < 4) return fail(c, 400, "bad_request", "code must have at least 4 alphanumeric characters");
  const label = str(body.label, 100) ?? `${code.slice(0, 10)}…`;
  const features = Array.isArray(body.features) ? body.features : typeof body.features === "string" ? body.features.split(",").map((s) => s.trim()).filter(Boolean) : [];
  const extraProducts = Array.isArray(body.extra_products) ? body.extra_products : typeof body.extra_products === "string" ? body.extra_products.split(",").map((s) => s.trim()).filter(Boolean) : [];
  const keyPrefix = normalizePrefix(str(body.key_prefix, 12));

  try {
    const row = await c.env.DB.prepare(
      `INSERT INTO vouchers (code_hash, label, product, extra_products, mode, plan, features, key_prefix, max_machines, valid_days, max_uses, expires_at, notes)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
    ).bind(
      await hashKey(normalized), label, product, JSON.stringify(extraProducts), mode,
      str(body.plan, 100), JSON.stringify(features), keyPrefix, maxMachines, validDays, maxUses, expiresAt, str(body.notes, 500) ?? "",
    ).first<{ id: number }>();
    return c.json({ id: row!.id, code, label, product, max_uses: maxUses }, 201);
  } catch {
    return fail(c, 409, "duplicate_voucher", "That voucher code already exists");
  }
});

app.delete("/:slug/admin/api/vouchers/:id", async (c) => {
  const id = positiveId(c.req.param("id"));
  if (!id) return fail(c, 400, "bad_request", "Invalid voucher id");
  await c.env.DB.prepare("DELETE FROM vouchers WHERE id = ?").bind(id).run();
  return c.json({ ok: true });
});

app.post("/:slug/admin/api/licenses/:id/offline-file", async (c) => {
  const id = Number(c.req.param("id"));
  const body = await readBody(c);
  const license = await c.env.DB.prepare(`${LICENSE_WITH_PARENT} WHERE l.id = ?`).bind(id).first<License>();
  if (!license) return fail(c, 404, "not_found", "No such license");

  const machine = str(body.machine_id) ?? ANY_MACHINE;
  let expOverride: number | null | undefined;
  if ("expires_at" in body) {
    if (body.expires_at !== null && !Number.isInteger(body.expires_at)) {
      return fail(c, 400, "bad_request", "expires_at must be unix seconds or null");
    }
    expOverride = body.expires_at as number | null;
  }

  const issued = await issueToken(c, license, machine, { offline: true, expOverride });
  await c.env.DB.prepare(
    "UPDATE activations SET offline_until = MAX(COALESCE(offline_until, 0), ?) WHERE license_id = ? AND machine_id = ?",
  ).bind(issued.expires_at, id, machine).run();
  const safeProduct = license.product.replace(/[^a-zA-Z0-9._-]/g, "_");
  return c.json({
    license_file: issued.token,
    filename: `${safeProduct}-${license.id}.lic`,
    machine_id: machine,
    expires_at: issued.expires_at,
  });
});

app.delete("/:slug/admin/api/licenses/:id/activations", async (c) => {
  const id = Number(c.req.param("id"));
  const machine = str(c.req.query("machine_id"));
  if (!machine) return fail(c, 400, "bad_request", "machine_id is required");
  await c.env.DB.prepare("DELETE FROM activations WHERE license_id = ? AND machine_id = ?")
    .bind(id, machine).run();
  await recordEvent(c.env, {
    licenseId: id, actor: "admin", event: "license.deactivated",
    details: { machine_id: machine },
  }, execCtx(c));
  return c.json({ ok: true });
});

// Admin: Audit log
app.get("/:slug/admin/api/audit", async (c) => {
  const licenseId = Number(c.req.query("license_id")) || null;
  const before = Number(c.req.query("before")) || Number.MAX_SAFE_INTEGER;
  const { results } = await c.env.DB.prepare(
    `SELECT a.id, a.license_id, a.actor, a.event, a.details, a.created_at, l.product, l.email
     FROM audit_logs a LEFT JOIN licenses l ON l.id = a.license_id
     WHERE a.id < ?1 AND (?2 IS NULL OR a.license_id = ?2)
     ORDER BY a.id DESC LIMIT 50`,
  ).bind(before, licenseId).all<Record<string, unknown>>();
  return c.json({
    events: results.map((r) => ({ ...r, details: JSON.parse(r.details as string) })),
    next: results.length === 50 ? results[49].id : null,
  });
});

// Admin: Outbound Webhooks
app.get("/:slug/admin/api/webhooks", async (c) => {
  const { results } = await c.env.DB.prepare(
    "SELECT id, url, events, active, created_at, last_status, last_triggered FROM webhooks ORDER BY id DESC",
  ).all<Record<string, unknown>>();
  return c.json({
    webhooks: results.map((w) => ({ ...w, events: JSON.parse(w.events as string), active: Boolean(w.active) })),
  });
});

app.post("/:slug/admin/api/webhooks", async (c) => {
  const body = await readBody(c);
  const url = str(body.url, 500);
  if (!url || !isSafeExternalUrl(url)) {
    return fail(c, 400, "bad_request", "A valid public https:// url is required");
  }
  const events = Array.isArray(body.events)
    ? body.events.filter((e): e is string => typeof e === "string" && e.trim().length > 0).map((e) => e.trim())
    : ["*"];
  if (!events.length) return fail(c, 400, "bad_request", "At least one event (or '*') is required");
  const secret = `whsec_arn_${b64url(crypto.getRandomValues(new Uint8Array(24)))}`;
  const row = await c.env.DB.prepare(
    "INSERT INTO webhooks (url, secret, events) VALUES (?, ?, ?) RETURNING id",
  ).bind(url, secret, JSON.stringify([...new Set(events)])).first<{ id: number }>();
  return c.json({ id: row!.id, url, secret, events: [...new Set(events)], active: true }, 201);
});

app.patch("/:slug/admin/api/webhooks/:id", async (c) => {
  const id = positiveId(c.req.param("id"));
  if (!id) return fail(c, 400, "bad_request", "Invalid webhook id");
  const body = await readBody(c);
  const sets: string[] = [];
  const vals: unknown[] = [];
  if (typeof body.active === "boolean") { sets.push("active = ?"); vals.push(body.active ? 1 : 0); }
  if (Array.isArray(body.events)) { sets.push("events = ?"); vals.push(JSON.stringify(body.events)); }
  if ("url" in body) {
    const u = str(body.url, 500);
    if (!u || !isSafeExternalUrl(u)) return fail(c, 400, "bad_request", "A valid public https:// url is required");
    sets.push("url = ?"); vals.push(u);
  }
  if (!sets.length) return fail(c, 400, "bad_request", "Nothing to change");
  const row = await c.env.DB.prepare(`UPDATE webhooks SET ${sets.join(", ")} WHERE id = ? RETURNING id`)
    .bind(...vals, id).first();
  return row ? c.json({ ok: true }) : fail(c, 404, "not_found", "No such webhook");
});

app.delete("/:slug/admin/api/webhooks/:id", async (c) => {
  await c.env.DB.prepare("DELETE FROM webhooks WHERE id = ?").bind(Number(c.req.param("id"))).run();
  return c.json({ ok: true });
});

app.post("/:slug/admin/api/webhooks/:id/test", async (c) => {
  const hook = await c.env.DB.prepare("SELECT id, url, secret FROM webhooks WHERE id = ?")
    .bind(Number(c.req.param("id"))).first<{ id: number; url: string; secret: string }>();
  if (!hook) return fail(c, 404, "not_found", "No such webhook");
  const status = await sendWebhook(c.env, hook, { event: "webhook.test", created_at: now() });
  return c.json({ status });
});

// Admin: Releases
app.get("/:slug/admin/api/releases", async (c) => {
  const product = (c.req.query("product") ?? "").trim();
  const { results } = await c.env.DB.prepare(
    "SELECT id, product, version, released_at, download_url, notes, required_plan, r2_key, platform, signature, sha256, file_size, created_at FROM releases WHERE (?1 = '' OR product = ?1) ORDER BY released_at DESC, id DESC LIMIT 100",
  ).bind(product).all<Release>();
  return c.json({ releases: results });
});

app.post("/:slug/admin/api/releases", async (c) => {
  const body = await readBody(c);
  const product = str(body.product);
  const version = str(body.version, 64);
  if (!product || !version) return fail(c, 400, "bad_request", "product and version are required");
  const releasedAt = body.released_at !== undefined && Number.isInteger(body.released_at) ? (body.released_at as number) : now();
  const downloadUrl = str(body.download_url, 500);
  if (downloadUrl && !isSafeExternalUrl(downloadUrl)) {
    return fail(c, 400, "bad_request", "download_url must be a valid public https:// URL");
  }
  const notes = typeof body.notes === "string" ? body.notes.slice(0, 4000) : "";
  const requiredPlan = str(body.required_plan, 100);
  const platform = str(body.platform, 64);
  const signature = str(body.signature, 1000);
  const sha256Hex = str(body.sha256, 128);
  const fileSize = Number.isInteger(body.file_size) && (body.file_size as number) >= 0 ? (body.file_size as number) : null;
  try {
    const row = await c.env.DB.prepare(
      "INSERT INTO releases (product, version, released_at, download_url, notes, required_plan, platform, signature, sha256, file_size) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id",
    ).bind(product, version, releasedAt, downloadUrl, notes, requiredPlan, platform, signature, sha256Hex, fileSize).first<{ id: number }>();
    return c.json({ id: row!.id, product, version, released_at: releasedAt }, 201);
  } catch {
    return fail(c, 409, "duplicate_release", "That product version already exists for this platform");
  }
});

// Upload release binary to Cloudflare R2 (0 egress fees) for license-gated downloads.
app.put("/:slug/admin/api/releases/:id/artifact", async (c) => {
  if (!c.env.RELEASES_BUCKET) {
    return fail(c, 400, "r2_not_configured", "Bind a free Cloudflare R2 bucket as RELEASES_BUCKET in wrangler.jsonc to host artifacts");
  }
  const id = positiveId(c.req.param("id"));
  if (!id) return fail(c, 400, "bad_request", "Invalid release id");
  const rel = await c.env.DB.prepare("SELECT id, product, version, platform FROM releases WHERE id = ?").bind(id).first<{ id: number; product: string; version: string; platform: string | null }>();
  if (!rel) return fail(c, 404, "not_found", "No such release");

  const filename = (c.req.query("filename") ?? `${rel.product}-${rel.version}.bin`).replace(/[^a-zA-Z0-9._-]/g, "_");
  const folder = rel.platform ? `${rel.platform.replace(/[^a-zA-Z0-9._-]/g, "_")}/` : "";
  const r2Key = `releases/${rel.product}/${rel.version}/${folder}${filename}`;
  const bytes = await c.req.arrayBuffer();
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  const sha256Hex = [...digest].map((b) => b.toString(16).padStart(2, "0")).join("");

  await c.env.RELEASES_BUCKET.put(r2Key, bytes, {
    httpMetadata: { contentType: c.req.header("content-type") || "application/octet-stream" },
  });
  await c.env.DB.prepare("UPDATE releases SET r2_key = ?, sha256 = ?, file_size = ? WHERE id = ?")
    .bind(r2Key, sha256Hex, bytes.byteLength, id).run();
  return c.json({ ok: true, r2_key: r2Key, sha256: sha256Hex, file_size: bytes.byteLength });
});

app.delete("/:slug/admin/api/releases/:id", async (c) => {
  const id = positiveId(c.req.param("id"));
  if (!id) return fail(c, 400, "bad_request", "Invalid release id");
  const rel = await c.env.DB.prepare("SELECT r2_key FROM releases WHERE id = ?").bind(id).first<{ r2_key: string | null }>();
  if (rel?.r2_key && c.env.RELEASES_BUCKET) await c.env.RELEASES_BUCKET.delete(rel.r2_key);
  await c.env.DB.prepare("DELETE FROM releases WHERE id = ?").bind(id).run();
  return c.json({ ok: true });
});

app.get("/:slug/admin", (c) => {
  const nonce = b64url(crypto.getRandomValues(new Uint8Array(16)));
  c.header("Content-Security-Policy",
    `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; img-src 'self'; connect-src 'self'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'`);
  return c.html(brandPage(adminPage, c.env, nonce));
});

app.notFound((c) => fail(c, 404, "not_found", "No such endpoint"));
app.onError((err, c) => {
  console.error(err);
  return c.json({ error: "server_error", message: "Something went wrong" }, 500);
});

export default {
  fetch: app.fetch,
  scheduled(_event: ScheduledEvent, env: Env, ctx: ExecutionContext) {
    ctx.waitUntil(handleScheduled(env));
  },
};
