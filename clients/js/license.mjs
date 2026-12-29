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
export async function verify(token, { publicKey, publicKeys, product, machineId, domain, releaseDate, feature, lastSeen } = {}) {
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
    // Monotonic clock-rollback check: reject if system clock moved backwards past a saved lastSeen timestamp (>5m skew).
    if (typeof lastSeen === "number" && nowSec + 300 < lastSeen) return null;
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

/**
 * Zero-phone-home anonymous revocation check: checks whether `claims.sub` appears
 * in the list returned by `GET /v1/revocations` without ever sending user/machine data.
 */
export async function isRevoked(claims, revocationList) {
  if (!claims?.sub || !Array.isArray(revocationList?.revoked)) return false;
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`revoke:${claims.sub}`)));
  const hex16 = [...digest].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 16);
  return revocationList.revoked.includes(hex16);
}

/** Starts RFC 8628-style Device-Flow activation (returns user_code & verification_url). */
export async function startDeviceFlow(server, { product, machineId, name } = {}) {
  const res = await fetch(`${server}/v1/device/start`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ product, machine_id: machineId, name }),
  });
  const data = await res.json();
  if (!res.ok) throw Object.assign(new Error(data.message), { code: data.error });
  return data;
}

/** Polls /v1/device/poll once. Returns `{ status: "pending" }` or `{ status: "approved", token }`. */
export async function pollDeviceFlow(server, deviceCode) {
  const res = await fetch(`${server}/v1/device/poll`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ device_code: deviceCode }),
  });
  const data = await res.json();
  if (res.status === 202) return data;
  if (!res.ok) throw Object.assign(new Error(data.message), { code: data.error });
  return data;
}

/**
 * Continuous runtime license guard: re-verifies signature, machineId, exp, and monotonic
 * `lastSeen` on a timer while the app is running, and refreshes the token in the background.
 */
export function createGuard({
  server, key, product, machineId, domain, publicKey, publicKeys, releaseDate, feature,
  getToken, setToken, getLastSeen, setLastSeen,
  onValid, onInvalid,
  checkIntervalMs = 15 * 60_000,
  refreshIntervalMs = 24 * 60 * 60_000,
}) {
  let lastRefresh = 0;

  async function checkNow() {
    const token = await getToken();
    const lastSeen = getLastSeen ? await getLastSeen() : undefined;
    const nowSec = Math.floor(Date.now() / 1000);
    if (typeof lastSeen === "number" && nowSec + 300 < lastSeen) {
      onInvalid?.("clock_rollback");
      return null;
    }
    if (setLastSeen && (typeof lastSeen !== "number" || nowSec > lastSeen)) {
      await setLastSeen(nowSec);
    }
    const claims = token
      ? await verify(token, { publicKey, publicKeys, product, machineId, domain, releaseDate, feature, lastSeen })
      : null;
    if (!claims) {
      onInvalid?.("invalid_or_expired");
      return null;
    }
    onValid?.(claims);

    if (server && key && Date.now() - lastRefresh >= refreshIntervalMs) {
      try {
        const res = await call(server, "refresh", { key, product, machineId, domain });
        lastRefresh = Date.now();
        if (res.token) await setToken?.(res.token);
      } catch (err) {
        if (err?.code && !["server_error", "rate_limited"].includes(err.code)) {
          onInvalid?.(err.code);
          return null;
        }
      }
    }
    return claims;
  }

  const timer = checkIntervalMs > 0 ? setInterval(() => { checkNow().catch(() => {}); }, checkIntervalMs) : null;
  if (timer && typeof timer.unref === "function") timer.unref();
  return { checkNow, stop: () => { if (timer) clearInterval(timer); } };
}

/**
 * Drop-in AI-Agent / MCP monetization guard: wraps any MCP tool handler so it requires
 * a valid Arnold license key (or offline token), optional feature flag, and optional metered quota.
 */
export function guardMcpTool({ server, publicKey, publicKeys, product, feature, metric, amount = 1 }, handler) {
  return async (args, extra) => {
    const keyOrToken = args?.license_key || extra?.authInfo?.token;
    if (!keyOrToken) {
      return { isError: true, content: [{ type: "text", text: "A valid Arnold license key or token is required." }] };
    }
    if (keyOrToken.includes(".") && (publicKey || publicKeys)) {
      const claims = await verify(keyOrToken, { publicKey, publicKeys, product, machineId: "*", feature });
      if (!claims) return { isError: true, content: [{ type: "text", text: "License token is invalid or missing required feature." }] };
    } else if (server && metric) {
      try {
        await recordUsage(server, { key: keyOrToken, product, metric, amount });
      } catch (err) {
        return { isError: true, content: [{ type: "text", text: `License check failed: ${err.message}` }] };
      }
    }
    return handler(args, extra);
  };
}
