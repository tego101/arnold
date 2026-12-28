import { checkRateLimit, recordEvent } from "./events";
import type { Env } from "./index";

export type GeoInfo = { country: string | null; city: string | null; asn: number | null };

/** Reads free geo & ASN metadata attached by Cloudflare to every Worker request. */
export function geoFromRequest(req: Request): GeoInfo {
  const cf = (req as unknown as { cf?: Record<string, unknown> }).cf;
  if (!cf || typeof cf !== "object") return { country: null, city: null, asn: null };
  return {
    country: typeof cf.country === "string" ? cf.country : null,
    city: typeof cf.city === "string" ? cf.city : null,
    asn: typeof cf.asn === "number" ? cf.asn : null,
  };
}

/**
 * Flags potential license key sharing if a single license activates from >= 4
 * distinct countries within 24 hours.
 */
export async function checkGeoAnomaly(
  env: Env,
  licenseId: number,
  geo: GeoInfo,
  ctx?: { waitUntil?: (p: Promise<unknown>) => void },
) {
  if (!geo.country) return;
  const row = await env.DB.prepare(
    "SELECT COUNT(DISTINCT country) AS countries FROM activations WHERE license_id = ? AND country IS NOT NULL AND last_seen >= unixepoch() - 86400",
  ).bind(licenseId).first<{ countries: number }>();
  if ((row?.countries ?? 0) >= 4) {
    await recordEvent(env, {
      licenseId,
      actor: "system",
      event: "license.anomaly_detected",
      details: { reason: "multi_country_activations", distinct_countries_24h: row!.countries, latest_country: geo.country },
    }, ctx);
  }
}

/**
 * Verifies an optional Cloudflare Turnstile token when TURNSTILE_SECRET_KEY is configured.
 * Returns true if Turnstile is not configured or verification succeeds.
 */
export async function verifyTurnstile(env: Env, token: string | null | undefined, ip: string, action: string): Promise<boolean> {
  if (!env.TURNSTILE_SECRET_KEY?.trim()) return true;
  if (!token?.trim()) return false;
  try {
    const res = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ secret: env.TURNSTILE_SECRET_KEY, response: token.trim(), remoteip: ip }),
      signal: AbortSignal.timeout(5000),
    });
    const data = await res.json<{ success?: boolean; action?: string }>();
    return data.success === true && (!data.action || data.action === action); // no reusing another page's token
  } catch {
    return false;
  }
}

/**
 * Uses Cloudflare's free native edge Rate Limiter binding when available (0 D1 writes),
 * falling back cleanly to D1 fixed-window rate limiting.
 */
export async function enforceRateLimit(
  env: Env,
  bucketKey: string,
  limit: number,
  windowSeconds = 60,
): Promise<{ allowed: boolean; count: number; resetAt: number }> {
  if (env.RATE_LIMITER && windowSeconds === 60) {
    try {
      const { success } = await env.RATE_LIMITER.limit({ key: bucketKey });
      const nowSec = Math.floor(Date.now() / 1000);
      return { allowed: success, count: success ? 1 : limit + 1, resetAt: nowSec + windowSeconds };
    } catch { /* fall back to D1 */ }
  }
  return checkRateLimit(env.DB, bucketKey, limit, windowSeconds);
}

/** Writes a non-blocking metric point to Cloudflare Workers Analytics Engine when bound. */
export function trackMetric(env: Env, event: string, product: string, country?: string | null, value = 1) {
  if (!env.ANALYTICS) return;
  try {
    env.ANALYTICS.writeDataPoint({
      blobs: [event, product, country ?? "unknown"],
      doubles: [value],
      indexes: [product.slice(0, 32)],
    });
  } catch { /* never fail requests on analytics */ }
}

/**
 * Serves a JSON response backed by Cloudflare's free Edge Cache (`caches.default`)
 * so high-read public endpoints don't hit D1 on every request.
 */
export async function edgeCachedJson(
  req: Request,
  ttlSeconds: number,
  compute: () => Promise<unknown>,
  ctx?: { waitUntil?: (p: Promise<unknown>) => void },
): Promise<Response> {
  const cache = (caches as unknown as { default?: Cache }).default;
  const cacheKey = new Request(req.url, { method: "GET" });
  if (cache) {
    const hit = await cache.match(cacheKey);
    if (hit) return hit;
  }
  const data = await compute();
  const res = new Response(JSON.stringify(data), {
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": `public, max-age=${ttlSeconds}`,
    },
  });
  if (cache) {
    const put = cache.put(cacheKey, res.clone());
    if (ctx?.waitUntil) ctx.waitUntil(put);
    else await put;
  }
  return res;
}

/**
 * Cloudflare Cron Trigger handler (free tier):
 * 1. Purges expired rate_limits, expired floating leases, and expired demo licenses.
 * 2. Emits `license.expiring_soon` webhooks at 7 days and 1 day before expiry.
 * 3. Writes a daily JSON backup snapshot to R2 when RELEASES_BUCKET is bound.
 */
export async function handleScheduled(env: Env) {
  const nowSec = Math.floor(Date.now() / 1000);

  // 1. Cleanup expired transient rows
  await env.DB.batch([
    env.DB.prepare("DELETE FROM rate_limits WHERE expires_at <= ?").bind(nowSec),
    env.DB.prepare("DELETE FROM activations WHERE expires_at IS NOT NULL AND expires_at <= ?1 AND COALESCE(offline_until, 0) <= ?1").bind(nowSec),
    env.DB.prepare("DELETE FROM licenses WHERE source_id LIKE 'demo:%' AND expires_at IS NOT NULL AND expires_at <= ?").bind(nowSec),
  ]);

  // 2. Proactive expiry webhooks (7-day and 1-day warnings)
  for (const days of [1, 7]) {
    const cutoff = nowSec + days * 86400;
    const { results } = await env.DB.prepare(
      `SELECT id, product, email, expires_at FROM licenses
       WHERE suspended = 0 AND paid = 1 AND expires_at IS NOT NULL
         AND expires_at > ?1 AND expires_at <= ?2
         AND (expiring_notified = 0 OR expiring_notified > ?3)
         AND source_id NOT LIKE 'demo:%'
       LIMIT 100`,
    ).bind(nowSec, cutoff, days).all<{ id: number; product: string; email: string | null; expires_at: number }>();

    for (const lic of results) {
      await env.DB.prepare("UPDATE licenses SET expiring_notified = ? WHERE id = ?").bind(days, lic.id).run();
      await recordEvent(env, {
        licenseId: lic.id,
        actor: "cron",
        event: "license.expiring_soon",
        details: { product: lic.product, email: lic.email, expires_at: lic.expires_at, days_remaining: days },
      });
    }
  }

  // 3. Optional daily D1 backup snapshot to R2
  if (env.RELEASES_BUCKET) {
    const day = new Date().toISOString().slice(0, 10);
    const { results } = await env.DB.prepare(
      "SELECT id, product, email, mode, plan, features, max_machines, paid, suspended, expires_at, fallback_until, provider, created_at FROM licenses WHERE source_id NOT LIKE 'demo:%'",
    ).all();
    await env.RELEASES_BUCKET.put(
      `backups/licenses-${day}.json`,
      JSON.stringify({ exported_at: nowSec, count: results.length, licenses: results }),
      { httpMetadata: { contentType: "application/json" } },
    );
  }
}

/**
 * Verifies an optional Cloudflare Access / Zero Trust JWT (`Cf-Access-Jwt-Assertion`)
 * when CF_ACCESS_TEAM and CF_ACCESS_AUD are configured (free up to 50 users).
 */
export async function verifyCfAccessJwt(env: Env, req: Request): Promise<boolean> {
  const team = env.CF_ACCESS_TEAM?.trim();
  const aud = env.CF_ACCESS_AUD?.trim();
  if (!team || !aud) return false;
  const jwt = req.headers.get("cf-access-jwt-assertion")?.trim();
  if (!jwt) return false;

  try {
    const parts = jwt.split(".");
    if (parts.length !== 3) return false;
    const decode = (s: string) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
    const header = JSON.parse(new TextDecoder().decode(decode(parts[0]))) as { kid?: string; alg?: string };
    const claims = JSON.parse(new TextDecoder().decode(decode(parts[1]))) as { aud?: string[]; exp?: number; iss?: string };
    if (header.alg !== "RS256" || !header.kid) return false;
    if (!Array.isArray(claims.aud) || !claims.aud.includes(aud)) return false;
    if (typeof claims.exp !== "number" || claims.exp <= Math.floor(Date.now() / 1000)) return false;
    if (claims.iss !== `https://${team}.cloudflareaccess.com`) return false;

    const certRes = await fetch(`https://${team}.cloudflareaccess.com/cdn-cgi/access/certs`, {
      cf: { cacheTtl: 300, cacheEverything: true },
    } as RequestInit);
    if (!certRes.ok) return false;
    const { keys } = await certRes.json<{ keys?: Array<JsonWebKey & { kid?: string }> }>();
    const jwk = keys?.find((k) => k.kid === header.kid);
    if (!jwk) return false;

    const pub = await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
    return await crypto.subtle.verify(
      "RSASSA-PKCS1-v1_5",
      pub,
      decode(parts[2]),
      new TextEncoder().encode(`${parts[0]}.${parts[1]}`),
    );
  } catch {
    return false;
  }
}
