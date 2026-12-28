import { Hono } from "hono";
import { trackMetric } from "./cf";
import { hashKey } from "./crypto";
import type { Env } from "./index";

export type ReleaseRow = {
  id: number; product: string; version: string; released_at: number;
  download_url: string | null; notes: string; required_plan: string | null;
  r2_key: string | null; platform: string | null; signature: string | null;
  sha256: string | null; file_size: number | null;
};

type LicenseCheck = {
  id: number; product: string; plan: string | null;
  suspended: number; paid: number; expires_at: number | null; fallback_until: number | null;
};

const now = () => Math.floor(Date.now() / 1000);
const xmlEsc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** SQL for releases that run on platform ?2. An empty ?2 means any. */
export const FOR_PLATFORM = "(?2 = '' OR platform IS NULL OR platform = ?2 OR platform = 'universal')";

/** The newest allowed release, preferring a file made for this exact platform over a universal one. */
export function pickRelease<R extends Pick<ReleaseRow, "version" | "platform">>(results: R[], platform: string, allowed: (r: R) => boolean = () => true): R | null {
  const newest = results.find(allowed);
  if (!newest) return null;
  return results.find((r) => r.version === newest.version && r.platform === platform && allowed(r)) ?? newest;
}

type Os = "mac" | "windows" | "linux";
/** Whether a file can run on this system. Platforms with other names are allowed everywhere. */
function runsOn(os: Os, platform: string | null) {
  const p = platform?.toLowerCase() ?? "";
  const its: Os | null = /^(darwin|mac|osx)/.test(p) ? "mac" : /^win/.test(p) ? "windows" : /^linux/.test(p) ? "linux" : null;
  return !its || its === os;
}

async function resolveLicenseForUpdates(env: Env, key: string, product: string) {
  const lic = await env.DB.prepare(
    `SELECT l.id, l.product, COALESCE(p.plan, l.plan) AS plan,
            CASE WHEN l.suspended = 1 OR COALESCE(p.suspended, 0) = 1 THEN 1 ELSE 0 END AS suspended,
            CASE WHEN l.paid = 1 AND COALESCE(p.paid, 1) = 1 THEN 1 ELSE 0 END AS paid,
            COALESCE(l.expires_at, p.expires_at) AS expires_at,
            COALESCE(l.fallback_until, p.fallback_until) AS fallback_until
     FROM licenses l LEFT JOIN licenses p ON p.id = l.parent_id
     WHERE l.key_hash = ? AND l.product = ?`,
  ).bind(await hashKey(key), product).first<LicenseCheck>();
  if (!lic) return { error: "invalid_key" as const, status: 404 as const };
  if (lic.suspended) return { error: "suspended" as const, status: 403 as const };
  const expired = Boolean(lic.expires_at && lic.expires_at <= now());
  if (!lic.paid || expired) {
    if (lic.fallback_until) return { lic, fallbackOnly: true };
    return { error: (!lic.paid ? "not_paid" : "expired") as "not_paid" | "expired", status: 403 as const };
  }
  return { lic, fallbackOnly: false };
}

function isEligible(rel: ReleaseRow, lic?: LicenseCheck, fallbackOnly = false): boolean {
  if (rel.required_plan) {
    if (!lic || lic.plan !== rel.required_plan) return false;
  }
  if (fallbackOnly && lic?.fallback_until && rel.released_at > lic.fallback_until) return false;
  return true;
}

export const updatesRouter = new Hono<{ Bindings: Env }>();

// License-gated binary download (streams from R2 if hosted there, otherwise returns download_url)
updatesRouter.post("/releases/download", async (c) => {
  const body = (await c.req.json<Record<string, unknown>>().catch(() => ({}))) as Record<string, unknown>;
  const key = typeof body.key === "string" ? body.key.trim() : "";
  const product = typeof body.product === "string" ? body.product.trim() : "";
  const version = typeof body.version === "string" ? body.version.trim() : "";
  const platform = typeof body.platform === "string" ? body.platform.trim() : "";
  if (!key || !product) return c.json({ error: "bad_request", message: "key and product are required" }, 400);

  const check = await resolveLicenseForUpdates(c.env, key, product);
  if ("error" in check) return c.json({ error: check.error, message: "License is not valid for downloads" }, check.status);

  const { results } = await c.env.DB.prepare(
    `SELECT * FROM releases WHERE product = ?1
       AND ${FOR_PLATFORM}
       AND (?3 = '' OR version = ?3)
     ORDER BY released_at DESC, id DESC LIMIT 50`,
  ).bind(product, platform, version).all<ReleaseRow>();

  const allowed = (r: ReleaseRow) => isEligible(r, check.lic, check.fallbackOnly);
  const target = pickRelease(results, platform, allowed);
  if (!target) return c.json({ error: "not_found", message: "No eligible release found for this license" }, 404);
  const files = results.filter((r) => r.version === target.version && allowed(r));
  if (!platform && files.length > 1) {
    return c.json({ error: "platform_required", message: `Say which platform to download: ${files.map((r) => r.platform ?? "universal").join(", ")}` }, 400);
  }

  trackMetric(c.env, "download", product, (c.req.raw as unknown as { cf?: { country?: string } }).cf?.country);

  if (target.r2_key && c.env.RELEASES_BUCKET) {
    const obj = await c.env.RELEASES_BUCKET.get(target.r2_key);
    if (!obj) return c.json({ error: "not_found", message: "Release artifact missing from storage" }, 404);
    const filename = target.r2_key.split("/").pop() || `${product}-${target.version}`;
    return new Response(obj.body, {
      headers: {
        "content-type": obj.httpMetadata?.contentType || "application/octet-stream",
        "content-disposition": `attachment; filename="${filename.replace(/"/g, "")}"`,
        "cache-control": "no-store",
        ...(target.sha256 ? { "x-checksum-sha256": target.sha256 } : {}),
        ...(obj.etag ? { etag: obj.etag } : {}),
      },
    });
  }

  return c.json({
    product: target.product,
    version: target.version,
    platform: target.platform,
    released_at: target.released_at,
    download_url: target.download_url,
    sha256: target.sha256,
    signature: target.signature,
    notes: target.notes,
  });
});

// Tauri native updater JSON feed: GET /v1/updates/tauri/:product/:target/:current_version
updatesRouter.get("/updates/tauri/:product/:target/:current_version", async (c) => {
  const product = c.req.param("product");
  const target = c.req.param("target");
  const current = c.req.param("current_version");
  const key = c.req.header("authorization")?.replace(/^Bearer /i, "").trim() || c.req.query("key")?.trim() || "";

  let lic: LicenseCheck | undefined;
  let fallbackOnly = false;
  if (key) {
    const check = await resolveLicenseForUpdates(c.env, key, product);
    if ("error" in check) return c.json({ error: check.error, message: "License check failed" }, check.status);
    lic = check.lic;
    fallbackOnly = check.fallbackOnly;
  }

  const { results } = await c.env.DB.prepare(
    `SELECT * FROM releases WHERE product = ?1
       AND ${FOR_PLATFORM}
     ORDER BY released_at DESC, id DESC LIMIT 50`,
  ).bind(product, target).all<ReleaseRow>();

  const rel = pickRelease(results, target, (r) => isEligible(r, lic, fallbackOnly));
  if (!rel || rel.version === current) return c.body(null, 204);

  return c.json({
    version: rel.version,
    notes: rel.notes,
    pub_date: new Date(rel.released_at * 1000).toISOString(),
    platforms: {
      [target]: {
        signature: rel.signature ?? "",
        url: rel.download_url ?? "",
      },
    },
  });
});

// Electron updater YAML feeds: GET /v1/updates/electron/:product/latest.yml (Windows), latest-mac.yml and latest-linux.yml
const ELECTRON_FEEDS: Record<string, Os> = { "latest.yml": "windows", "latest-mac.yml": "mac", "latest-linux.yml": "linux" };
updatesRouter.get("/updates/electron/:product/:feed", async (c) => {
  const product = c.req.param("product");
  const os = ELECTRON_FEEDS[c.req.param("feed")];
  if (!os) return c.json({ error: "not_found", message: "No such feed" }, 404);
  const platform = c.req.query("platform")?.trim() ?? "";
  const key = c.req.header("authorization")?.replace(/^Bearer /i, "").trim() || c.req.query("key")?.trim() || "";
  let lic: LicenseCheck | undefined;
  let fallbackOnly = false;
  if (key) {
    const check = await resolveLicenseForUpdates(c.env, key, product);
    if ("error" in check) return c.json({ error: check.error, message: "License check failed" }, check.status);
    lic = check.lic;
    fallbackOnly = check.fallbackOnly;
  }

  const { results } = await c.env.DB.prepare(
    `SELECT * FROM releases WHERE product = ?1 AND ${FOR_PLATFORM} ORDER BY released_at DESC, id DESC LIMIT 50`,
  ).bind(product, platform).all<ReleaseRow>();
  const rel = pickRelease(results, platform, (r) => runsOn(os, r.platform) && isEligible(r, lic, fallbackOnly));
  if (!rel) return c.json({ error: "not_found", message: "No eligible release found" }, 404);

  const yml = [
    `version: ${rel.version}`,
    `path: ${rel.download_url ?? ""}`,
    ...(rel.sha256 ? [`sha256: ${rel.sha256}`] : []),
    `releaseDate: '${new Date(rel.released_at * 1000).toISOString()}'`,
  ].join("\n") + "\n";
  return new Response(yml, { headers: { "content-type": "text/yaml; charset=utf-8" } });
});

// macOS Sparkle XML appcast: GET /v1/updates/sparkle/:product/appcast.xml
updatesRouter.get("/updates/sparkle/:product/appcast.xml", async (c) => {
  const product = c.req.param("product");
  const platform = c.req.query("platform")?.trim() ?? ""; // for separate Apple and Intel feeds
  const key = c.req.header("authorization")?.replace(/^Bearer /i, "").trim() || c.req.query("key")?.trim() || "";
  let lic: LicenseCheck | undefined;
  let fallbackOnly = false;
  if (key) {
    const check = await resolveLicenseForUpdates(c.env, key, product);
    if ("error" in check) return c.json({ error: check.error, message: "License check failed" }, check.status);
    lic = check.lic;
    fallbackOnly = check.fallbackOnly;
  }

  const { results } = await c.env.DB.prepare(
    `SELECT * FROM releases WHERE product = ?1 AND ${FOR_PLATFORM} ORDER BY released_at DESC, id DESC LIMIT 50`,
  ).bind(product, platform).all<ReleaseRow>();
  const eligible = results.filter((r) => runsOn("mac", r.platform) && isEligible(r, lic, fallbackOnly)).slice(0, 20);
  if (!eligible.length) return c.json({ error: "not_found", message: "No eligible releases found" }, 404);

  const items = eligible.map((r) => `    <item>
      <title>${xmlEsc(r.version)}</title>
      <sparkle:version>${xmlEsc(r.version)}</sparkle:version>
      <pubDate>${new Date(r.released_at * 1000).toUTCString()}</pubDate>
      <description>${xmlEsc(r.notes)}</description>
      <enclosure url="${xmlEsc(r.download_url ?? "")}" length="${r.file_size ?? 0}" type="application/octet-stream"${r.signature ? ` sparkle:edSignature="${xmlEsc(r.signature)}"` : ""}/>
    </item>`).join("\n");

  const xml = `<?xml version="1.0" encoding="utf-8"?>
<rss version="2.0" xmlns:sparkle="http://www.andymatuschak.org/xml-namespaces/sparkle">
  <channel>
    <title>${xmlEsc(product)} Releases</title>
${items}
  </channel>
</rss>\n`;
  return new Response(xml, { headers: { "content-type": "application/xml; charset=utf-8" } });
});
