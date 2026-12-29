"""Arnold License Server Python client.

Zero-dependency HTTP client (stdlib urllib) + Ed25519 offline token verification
using `cryptography` (or `PyNaCl` if installed).
"""

from __future__ import annotations

import base64
import json
import time
import urllib.error
import urllib.request
from typing import Any


class ArnoldError(Exception):
    def __init__(self, code: str, message: str, status: int = 0) -> None:
        super().__init__(message)
        self.code = code
        self.status = status


def _b64url_decode(data: str) -> bytes:
    pad = "=" * ((4 - len(data) % 4) % 4)
    return base64.urlsafe_b64decode(data + pad)


def _verify_ed25519(pub_bytes: bytes, message: bytes, signature: bytes) -> bool:
    try:
        from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey
        Ed25519PublicKey.from_public_bytes(pub_bytes).verify(signature, message)
        return True
    except ImportError:
        pass
    except Exception:
        return False

    try:
        from nacl.signing import VerifyKey  # type: ignore
        VerifyKey(pub_bytes).verify(message, signature)
        return True
    except ImportError as exc:
        raise RuntimeError("Install `cryptography` or `pynacl` to verify Ed25519 tokens offline") from exc
    except Exception:
        return False


def _normalize_keys(public_key: str | None, public_keys: Any) -> list[dict[str, str]]:
    out: list[dict[str, str]] = []
    def add(item: Any) -> None:
        if isinstance(item, str) and item:
            out.append({"x": item})
        elif isinstance(item, dict) and isinstance(item.get("x"), str):
            out.append({"x": item["x"], "kid": item.get("kid", "")})
    add(public_key)
    if isinstance(public_keys, dict) and isinstance(public_keys.get("keys"), list):
        for k in public_keys["keys"]:
            add(k)
    elif isinstance(public_keys, list):
        for k in public_keys:
            add(k)
    return out


def verify(
    token: str,
    *,
    product: str,
    machine_id: str,
    public_key: str | None = None,
    public_keys: Any = None,
    release_date: int | None = None,
    feature: str | None = None,
    last_seen: int | None = None,
) -> dict[str, Any] | None:
    """Offline Ed25519 verification. Returns JWT claims dict or None if invalid."""
    try:
        parts = token.split(".")
        if len(parts) != 3:
            return None
        head_b64, body_b64, sig_b64 = parts
        header = json.loads(_b64url_decode(head_b64))
        if header.get("alg") != "EdDSA":
            return None
        candidates = _normalize_keys(public_key, public_keys)
        if not candidates:
            return None

        kid = header.get("kid")
        if kid:
            candidates = [k for k in candidates if k.get("kid") == kid] + [k for k in candidates if k.get("kid") != kid]

        message = f"{head_b64}.{body_b64}".encode("ascii")
        sig = _b64url_decode(sig_b64)
        if not any(_verify_ed25519(_b64url_decode(c["x"]), message, sig) for c in candidates):
            return None

        claims = json.loads(_b64url_decode(body_b64))
        if claims.get("product") != product:
            return None
        if claims.get("machine") != "*" and claims.get("machine") != machine_id:
            return None

        now = time.time()
        if claims.get("iat", 0) > now + 300:
            return None
        if last_seen is not None and now + 300 < last_seen:
            return None
        fb_until = claims.get("fallback_until")
        in_fallback = bool(fb_until and release_date is not None and release_date <= fb_until)

        if claims.get("fallback_only"):
            if claims.get("exp", 0) <= now or not in_fallback:
                return None
        elif claims.get("exp", 0) <= now:
            if not (claims.get("offline") and in_fallback):
                return None

        if feature and not has_feature(claims, feature):
            return None
        return claims
    except RuntimeError:
        raise
    except Exception:
        return None


def has_feature(claims: dict[str, Any] | None, feature: str) -> bool:
    return bool(claims and isinstance(claims.get("features"), list) and feature in claims["features"])


def _post(server: str, path: str, payload: dict[str, Any], timeout: float = 10.0) -> dict[str, Any]:
    body = json.dumps({k: v for k, v in payload.items() if v is not None}).encode("utf-8")
    req = urllib.request.Request(
        f"{server.rstrip('/')}{path}",
        data=body,
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        raw = e.read().decode("utf-8", errors="replace")
        try:
            data = json.loads(raw)
        except Exception:
            data = {"error": "http_error", "message": raw or str(e)}
        raise ArnoldError(data.get("error", "http_error"), data.get("message", str(e)), e.code) from e


def call(
    server: str,
    action: str,
    *,
    product: str,
    machine_id: str,
    key: str | None = None,
    name: str | None = None,
    email: str | None = None,
) -> dict[str, Any]:
    """action: activate | refresh | heartbeat | deactivate | release | trial"""
    return _post(server, f"/v1/{action}", {
        "key": key, "product": product, "machine_id": machine_id, "name": name, "email": email,
    })


def record_usage(
    server: str,
    *,
    key: str,
    product: str,
    metric: str,
    amount: int = 1,
    check_only: bool = False,
) -> dict[str, Any]:
    return _post(server, "/v1/usage", {
        "key": key, "product": product, "metric": metric, "amount": amount, "check_only": check_only,
    })


def check_release(
    server: str,
    *,
    key: str,
    product: str,
    current_version: str | None = None,
) -> dict[str, Any]:
    return _post(server, "/v1/releases/check", {
        "key": key, "product": product, "current_version": current_version,
    })
