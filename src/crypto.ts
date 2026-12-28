const enc = new TextEncoder();
const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"; // Crockford base32: no I, L, O, U

export const b64url = (data: ArrayBuffer | Uint8Array | string) => {
  const bytes = typeof data === "string" ? enc.encode(data) : new Uint8Array(data);
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};

export async function sha256Bytes(text: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(text)));
}

export async function sha256(text: string) {
  const digest = await sha256Bytes(text);
  return [...digest].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Constant-time comparison of two secrets.
 * Hashes both sides to fixed 32-byte SHA-256 digests first (preventing length leaks),
 * then compares every byte without short-circuiting.
 */
export async function secretEquals(a: string, b: string): Promise<boolean> {
  const [da, db] = await Promise.all([sha256Bytes(a), sha256Bytes(b)]);
  let diff = 0;
  for (let i = 0; i < da.length; i++) diff |= da[i] ^ db[i];
  return diff === 0;
}

/** Sanitizes an optional per-product key prefix (2–12 uppercase A-Z0-9 chars). */
export function normalizePrefix(prefix?: string | null): string | null {
  if (!prefix) return null;
  const clean = prefix.trim().toUpperCase().replace(/[^0-9A-Z]/g, "").slice(0, 12);
  return clean.length >= 2 ? clean : null;
}

/** Same source + version (+ optional prefix), same key: we can show a key again without ever storing it. */
export async function deriveKey(secret: string, sourceId: string, keyVersion = 1, prefix?: string | null) {
  const material = keyVersion > 1 ? `${sourceId}:v${keyVersion}` : sourceId;
  const k = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", k, enc.encode(material)));
  // 25 characters x 5 bits = 125 bits, far too many to guess.
  const chars = [...mac.slice(0, 25)].map((b) => ALPHABET[b & 31]).join("");
  const core = chars.match(/.{5}/g)!.join("-");
  const cleanPrefix = normalizePrefix(prefix);
  return cleanPrefix ? `${cleanPrefix}-${core}` : core;
}

/** Accept keys typed in lower case, without dashes, or with O/I/L for 0/1. */
export function hashKey(key: string) {
  return sha256(key.toUpperCase().replace(/O/g, "0").replace(/[IL]/g, "1").replace(/[^0-9A-Z]/g, ""));
}

/** Short stable key ID derived from the Ed25519 public key bytes. */
export async function keyIdFor(x: string) {
  return (await sha256(x)).slice(0, 12);
}

export async function publicJwk(privateJwk: string) {
  const { kty, crv, x } = JSON.parse(privateJwk);
  return { kty, crv, x, alg: "EdDSA", use: "sig", kid: await keyIdFor(x) };
}

/**
 * Returns the active public JWK plus any previous public keys configured in
 * LICENSE_PREVIOUS_PUBLIC_KEYS (comma-separated raw `x` values or a JSON array of strings/JWKs).
 */
export async function publicJwks(privateJwk: string, previous?: string) {
  const active = await publicJwk(privateJwk);
  const keys = [active];
  if (!previous?.trim()) return { ...active, keys };

  let extras: string[] = [];
  const trimmed = previous.trim();
  if (trimmed.startsWith("[")) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        extras = parsed.map((item) => (typeof item === "string" ? item : item?.x)).filter((v): v is string => typeof v === "string" && !!v);
      }
    } catch { /* ignore malformed optional config */ }
  } else {
    extras = trimmed.split(",").map((s) => s.trim()).filter(Boolean);
  }

  for (const x of extras) {
    if (x === active.x) continue;
    keys.push({ kty: "OKP", crv: "Ed25519", x, alg: "EdDSA", use: "sig", kid: await keyIdFor(x) });
  }
  return { ...active, keys };
}

export async function signJwt(privateJwk: string, claims: object) {
  const { kty, crv, x, d } = JSON.parse(privateJwk);
  const kid = await keyIdFor(x);
  const key = await crypto.subtle.importKey("jwk", { kty, crv, x, d }, { name: "Ed25519" }, false, ["sign"]);
  const body = `${b64url(JSON.stringify({ alg: "EdDSA", typ: "JWT", kid }))}.${b64url(JSON.stringify(claims))}`;
  return `${body}.${b64url(await crypto.subtle.sign("Ed25519", key, enc.encode(body)))}`;
}
