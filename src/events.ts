import type { Env } from "./index";

const enc = new TextEncoder();

export async function hmacHex(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(message)));
  return [...sig].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Validates that an outbound URL is safe against SSRF:
 * - Must use https://
 * - Must not embed username/password credentials
 * - Must not target localhost, loopback, link-local, metadata, or RFC1918 private IPs/hosts
 */
export function isSafeExternalUrl(raw: string): boolean {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  if (u.protocol !== "https:") return false;
  if (u.username || u.password) return false;
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!host) return false;
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host === "metadata.google.internal"
  ) {
    return false;
  }
  // Block IPv6 loopback / unique-local / link-local
  if (host.includes(":")) {
    if (host === "::1" || host === "::" || host.startsWith("fe80:") || host.startsWith("fc") || host.startsWith("fd") || host.startsWith("::ffff:")) {
      return false;
    }
  }
  // Block IPv4 loopback, private, link-local (AWS/GCP/Cloudflare metadata), CGNAT, and 0.0.0.0
  const ipv4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4) {
    const [a, b] = [Number(ipv4[1]), Number(ipv4[2])];
    if (a === 0 || a === 10 || a === 127) return false;
    if (a === 169 && b === 254) return false;
    if (a === 172 && b >= 16 && b <= 31) return false;
    if (a === 192 && b === 168) return false;
    if (a === 100 && b >= 64 && b <= 127) return false;
  }
  return true;
}

type WebhookRow = { id: number; url: string; secret: string; events: string };

/**
 * Records an audit log entry in D1 and dispatches matching active outbound webhooks
 * signed with HMAC-SHA256 (`X-Arnold-Signature: t=<unix>,v1=<hex>`).
 */
export async function recordEvent(
  env: Env,
  opts: { licenseId?: number | null; actor: string; event: string; details?: Record<string, unknown> },
  ctx?: { waitUntil?: (p: Promise<unknown>) => void },
) {
  const detailsJson = JSON.stringify(opts.details ?? {});
  await env.DB.prepare(
    "INSERT INTO audit_logs (license_id, actor, event, details) VALUES (?, ?, ?, ?)",
  ).bind(opts.licenseId ?? null, opts.actor, opts.event, detailsJson).run();

  const dispatch = dispatchWebhooks(env, opts.event, {
    event: opts.event,
    actor: opts.actor,
    license_id: opts.licenseId ?? null,
    details: opts.details ?? {},
    created_at: Math.floor(Date.now() / 1000),
  });

  if (ctx?.waitUntil) {
    ctx.waitUntil(dispatch);
  } else {
    await dispatch;
  }
}

export async function sendWebhook(env: Env, hook: Pick<WebhookRow, "id" | "url" | "secret">, payload: object): Promise<number> {
  if (!isSafeExternalUrl(hook.url)) {
    await env.DB.prepare("UPDATE webhooks SET last_status = 0, last_triggered = unixepoch() WHERE id = ?")
      .bind(hook.id).run();
    return 0;
  }
  const ts = Math.floor(Date.now() / 1000);
  const body = JSON.stringify(payload);
  const sig = await hmacHex(hook.secret, `${ts}.${body}`);
  let status = 0;
  try {
    const res = await fetch(hook.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "user-agent": "Arnold-Webhooks/1.0",
        "x-arnold-signature": `t=${ts},v1=${sig}`,
      },
      body,
      redirect: "manual", // Never follow redirects to internal/private targets
      signal: AbortSignal.timeout(5000),
    });
    status = res.status;
  } catch {
    status = 0;
  }
  await env.DB.prepare("UPDATE webhooks SET last_status = ?, last_triggered = unixepoch() WHERE id = ?")
    .bind(status, hook.id).run();
  return status;
}

async function dispatchWebhooks(env: Env, event: string, payload: object) {
  const { results } = await env.DB.prepare(
    "SELECT id, url, secret, events FROM webhooks WHERE active = 1",
  ).all<WebhookRow>();
  if (!results.length) return;

  const matching = results.filter((w) => {
    try {
      const list = JSON.parse(w.events) as string[];
      return Array.isArray(list) && (list.includes("*") || list.includes(event));
    } catch {
      return false;
    }
  });
  await Promise.allSettled(matching.map((w) => sendWebhook(env, w, payload)));
}

/**
 * Lightweight fixed-window rate limiter backed by D1 (zero paid Cloudflare add-ons).
 * Opportunistically prunes expired rows without extra cron jobs.
 */
export async function checkRateLimit(
  db: D1Database,
  bucketKey: string,
  limit: number,
  windowSeconds = 60,
): Promise<{ allowed: boolean; count: number; resetAt: number }> {
  const nowSec = Math.floor(Date.now() / 1000);
  const slot = Math.floor(nowSec / windowSeconds);
  const resetAt = (slot + 1) * windowSeconds;
  const bucket = `${bucketKey}:${slot}`;

  const row = await db.prepare(
    `INSERT INTO rate_limits (bucket, count, expires_at) VALUES (?1, 1, ?2)
     ON CONFLICT (bucket) DO UPDATE SET count = count + 1
     RETURNING count`,
  ).bind(bucket, resetAt).first<{ count: number }>();

  // Opportunistic cleanup ~2% of requests to keep the table tiny.
  if (Math.random() < 0.02) {
    await db.prepare("DELETE FROM rate_limits WHERE expires_at <= ?").bind(nowSec).run();
  }

  const count = row?.count ?? 1;
  return { allowed: count <= limit, count, resetAt };
}
