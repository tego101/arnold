//! Offline Ed25519 license verification for Arnold License Server.

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use ed25519_dalek::{Signature, Verifier, VerifyingKey};
use serde::Deserialize;
use std::time::{SystemTime, UNIX_EPOCH};

#[derive(Debug, Clone, Deserialize)]
pub struct Claims {
    pub sub: String,
    pub product: String,
    pub machine: String,
    #[serde(default)]
    pub mode: Option<String>,
    #[serde(default)]
    pub plan: Option<String>,
    #[serde(default)]
    pub features: Vec<String>,
    #[serde(default)]
    pub fallback_until: Option<i64>,
    #[serde(default)]
    pub fallback_only: bool,
    #[serde(default)]
    pub offline: bool,
    pub iat: i64,
    pub exp: i64,
}

impl Claims {
    pub fn has_feature(&self, name: &str) -> bool {
        self.features.iter().any(|f| f == name)
    }
}

#[derive(Debug, Clone, Deserialize)]
pub struct PublicKey {
    pub x: String,
    #[serde(default)]
    pub kid: Option<String>,
}

#[derive(Debug, Clone)]
pub struct VerifyOptions<'a> {
    pub public_keys: &'a [PublicKey],
    pub product: &'a str,
    pub machine_id: &'a str,
    pub release_date: Option<i64>,
    pub feature: Option<&'a str>,
    pub last_seen: Option<i64>,
}

#[derive(Debug, Deserialize)]
struct JwtHeader {
    #[serde(default)]
    alg: Option<String>,
    #[serde(default)]
    kid: Option<String>,
}

/// Verifies an Arnold Ed25519 license JWT offline.
pub fn verify(token: &str, opts: &VerifyOptions<'_>) -> Result<Claims, &'static str> {
    if opts.public_keys.is_empty() {
        return Err("no public keys provided");
    }
    let mut parts = token.split('.');
    let head = parts.next().ok_or("malformed token")?;
    let body = parts.next().ok_or("malformed token")?;
    let sig_b64 = parts.next().ok_or("malformed token")?;
    if parts.next().is_some() {
        return Err("malformed token");
    }

    let sig_bytes = URL_SAFE_NO_PAD.decode(sig_b64).map_err(|_| "invalid signature encoding")?;
    let sig = Signature::from_slice(&sig_bytes).map_err(|_| "invalid signature length")?;
    let header: JwtHeader = URL_SAFE_NO_PAD
        .decode(head)
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
        .ok_or("invalid jwt header")?;
    if header.alg.as_deref() != Some("EdDSA") {
        return Err("unsupported algorithm");
    }

    let signed_input = format!("{head}.{body}");

    // Prefer matching kid first, then fall back to remaining keys.
    let mut ordered: Vec<&PublicKey> = Vec::with_capacity(opts.public_keys.len());
    for k in opts.public_keys {
        if header.kid.is_some() && k.kid == header.kid {
            ordered.push(k);
        }
    }
    for k in opts.public_keys {
        if header.kid.is_none() || k.kid != header.kid {
            ordered.push(k);
        }
    }

    let mut verified = false;
    for k in ordered {
        let key_bytes = URL_SAFE_NO_PAD.decode(&k.x).map_err(|_| "bad public key")?;
        let key_arr: [u8; 32] = key_bytes.try_into().map_err(|_| "bad public key length")?;
        let vk = VerifyingKey::from_bytes(&key_arr).map_err(|_| "invalid ed25519 key")?;
        if vk.verify(signed_input.as_bytes(), &sig).is_ok() {
            verified = true;
            break;
        }
    }
    if !verified {
        return Err("invalid signature");
    }

    let body_bytes = URL_SAFE_NO_PAD.decode(body).map_err(|_| "invalid payload encoding")?;
    let claims: Claims = serde_json::from_slice(&body_bytes).map_err(|_| "invalid claims json")?;

    if claims.product != opts.product {
        return Err("wrong product");
    }
    if claims.machine != "*" && claims.machine != opts.machine_id {
        return Err("wrong machine");
    }

    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);
    if claims.iat > now + 300 {
        return Err("token issued in the future");
    }
    if let Some(seen) = opts.last_seen {
        if now + 300 < seen {
            return Err("clock rollback detected");
        }
    }
    let in_fallback = match (claims.fallback_until, opts.release_date) {
        (Some(cutoff), Some(rel)) => rel <= cutoff,
        _ => false,
    };

    if claims.fallback_only {
        if claims.exp <= now || !in_fallback {
            return Err("outside perpetual fallback window");
        }
    } else if claims.exp <= now && !(claims.offline && in_fallback) {
        return Err("token expired");
    }

    if let Some(feat) = opts.feature {
        if !claims.has_feature(feat) {
            return Err("missing required feature");
        }
    }
    Ok(claims)
}
