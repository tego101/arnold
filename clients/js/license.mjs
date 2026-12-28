// No dependencies. Works in Node 20+, Bun, Deno, Electron and current browsers.
const bytes = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
const text = (s) => new TextDecoder().decode(bytes(s));

function toUnix(v) {
  if (v == null) return null;
  if (typeof v === "number") return v;
  if (v instanceof Date) return Math.floor(v.getTime() / 1000);
  if (typeof v === "string") {
    const ms = Date.parse(v);
    return Number.isNaN(ms) ? null : Math.floor(ms / 1000);
  }
  return null;
}

function normalizeKeys(publicKey, publicKeys) {
  const list = [];
  const add = (k) => {
    if (!k) return;
    if (typeof k === "string") list.push({ x: k });
    else if (typeof k === "object" && typeof k.x === "string") list.push({ x: k.x, kid: k.kid });
  };
  add(publicKey);
  if (Array.isArray(publicKeys)) publicKeys.forEach(add);
  else if (publicKeys && Array.isArray(publicKeys.keys)) publicKeys.keys.forEach(add);
  return list;
}

/**
 * Offline check. Returns the claims, or null if the token isn't valid on this machine right now.
 * Supports:
 * - Key rotation via `publicKeys` (array of `x` strings or JWKs / JWKS object)
 * - Wildcard offline `.lic` files (`machine: "*"`)
 * - Perpetual fallback via `releaseDate` (unix seconds, Date, or ISO date string)
 * - Optional `feature` check
 */
export async function verify(token, { publicKey, publicKeys, product, machineId, domain, releaseDate, feature } = {}) {
  try {
    const parts = token.split(".");
    if (parts.length !== 3) return null;
    const [head, body, sig] = parts;
    const header = JSON.parse(text(head));
    if (header.alg !== "EdDSA") return null;
    const candidates = normalizeKeys(publicKey, publicKeys);
    if (!candidates.length) return null;

    // Prefer exact kid match first when present, then fall back to trying remaining keys.
    const ordered = header.kid
      ? [...candidates.filter((k) => k.kid === header.kid), ...candidates.filter((k) => k.kid !== header.kid)]
      : candidates;

    const payloadBytes = new TextEncoder().encode(`${head}.${body}`);
    const sigBytes = bytes(sig);
    let verified = false;
    for (const c of ordered) {
      const key = await crypto.subtle.importKey("jwk", { kty: "OKP", crv: "Ed25519", x: c.x }, { name: "Ed25519" }, false, ["verify"]);
      if (await crypto.subtle.verify("Ed25519", key, sigBytes, payloadBytes)) {
        verified = true;
        break;
      }
    }
    if (!verified) return null;

    const claims = JSON.parse(text(body));
    const products = Array.isArray(claims.products) ? claims.products : [claims.product];
    if (!products.includes("*") && !products.includes(product)) return null;
    if (claims.machine !== "*" && claims.machine !== machineId) return null;

    if (Array.isArray(claims.allowed_domains) && claims.allowed_domains.length) {
      if (!domain) return null;
      const host = String(domain).toLowerCase().replace(/^https?:\/\//, "").split(/[/:]/)[0];
      const domainOk = claims.allowed_domains.some((rule) => {
        const r = String(rule).toLowerCase().trim();
        if (r === "*") return true;
        if (r.startsWith("*.")) return host.endsWith(r.slice(1)) && host.length > r.slice(1).length;
        return host === r;
      });
      if (!domainOk) return null;
    }

    const nowSec = Date.now() / 1000;
    if (typeof claims.exp !== "number" || (typeof claims.iat === "number" && claims.iat > nowSec + 300)) return null;
    const rel = toUnix(releaseDate);
    const inFallbackWindow = Boolean(claims.fallback_until && rel !== null && rel <= claims.fallback_until);
    const inGraceWindow = Boolean(claims.grace_until && nowSec <= claims.grace_until);

    if (claims.fallback_only) {
      if (claims.exp <= nowSec || !inFallbackWindow) return null;
    } else if (claims.exp <= nowSec) {
      if (!(claims.offline && inFallbackWindow) && !inGraceWindow) return null;
    }

    if (feature && !hasFeature(claims, feature)) return null;
    return claims;
  } catch {
    return null;
  }
}

/** Returns true if the verified token claims include the given feature entitlement. */
export function hasFeature(claims, feature) {
  return Boolean(claims && Array.isArray(claims.features) && claims.features.includes(feature));
}

/**
 * action: "activate" | "refresh" | "heartbeat" | "deactivate" | "release" | "trial"
 * Throws an Error with .code on refusal.
 */
export async function call(server, action, { key, product, machineId, domain, name, email } = {}) {
  const res = await fetch(`${server}/v1/${action}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ key, product, machine_id: machineId, domain, name, email }),
  });
  const data = await res.json();
  if (!res.ok) throw Object.assign(new Error(data.message), { code: data.error });
  return data;
}

/** Record or check metered usage against a license quota. */
export async function recordUsage(server, { key, product, metric, amount = 1, checkOnly = false } = {}) {
  const res = await fetch(`${server}/v1/usage`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ key, product, metric, amount, check_only: checkOnly }),
  });
  const data = await res.json();
  if (!res.ok) throw Object.assign(new Error(data.message), { code: data.error });
  return data;
}

/** Check release eligibility for a license (respects perpetual fallback and plan). */
export async function checkRelease(server, { key, product, currentVersion } = {}) {
  const res = await fetch(`${server}/v1/releases/check`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ key, product, current_version: currentVersion }),
  });
  const data = await res.json();
  if (!res.ok) throw Object.assign(new Error(data.message), { code: data.error });
  return data;
}
