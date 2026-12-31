import { Hono } from "hono";
import { deriveKey, hashKey, normalizePrefix, secretEquals } from "./crypto";
import { hmacHex, recordEvent } from "./events";
import type { Env } from "./index";

const enc = new TextEncoder();

async function hmacBase64(secretBytes: Uint8Array, message: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", secretBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(message)));
  let bin = "";
  for (let i = 0; i < sig.length; i++) bin += String.fromCharCode(sig[i]);
  return btoa(bin);
}

/** Verifies Standard Webhooks (Polar.sh): `webhook-id`, `webhook-timestamp`, `webhook-signature`. */
async function verifyStandardWebhook(secret: string, rawBody: string, id: string, ts: string, sigHeader: string): Promise<boolean> {
  if (!id || !ts || !sigHeader || !/^\d+$/.test(ts)) return false;
  if (Math.abs(Math.floor(Date.now() / 1000) - Number(ts)) > 300) return false;
  const rawSecret = secret.startsWith("whsec_") ? secret.slice(6) : secret;
  let secretBytes: Uint8Array;
  try {
    const bin = atob(rawSecret);
    secretBytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
  } catch {
    secretBytes = enc.encode(secret);
  }
  const expected = await hmacBase64(secretBytes, `${id}.${ts}.${rawBody}`);
  const candidates = sigHeader.split(/\s+/).map((p) => p.replace(/^v1,/, ""));
  for (const cand of candidates) {
    if (await secretEquals(cand, expected)) return true;
  }
  return false;
}

/** Verifies Paddle `Paddle-Signature: ts=...;h1=...` header. */
async function verifyPaddleSignature(secret: string, rawBody: string, header: string): Promise<boolean> {
  const parts = Object.fromEntries(header.split(";").map((p) => p.trim().split("=", 2)));
  const ts = parts.ts, h1 = parts.h1;
  if (!ts || !h1 || !/^\d+$/.test(ts)) return false;
  if (Math.abs(Math.floor(Date.now() / 1000) - Number(ts)) > 300) return false;
  const expected = await hmacHex(secret, `${ts}:${rawBody}`);
  return secretEquals(h1, expected);
}

type ProviderLicenseInput = {
  provider: "polar" | "paddle" | "lemonsqueezy" | "gumroad" | "github_sponsors";
  sourceId: string;
  product: string;
  email: string | null;
  plan?: string | null;
  features?: string[];
  maxMachines?: number;
  prefix?: string | null;
  subscriptionId?: string | null;
  paid?: boolean;
};

async function upsertProviderLicense(env: Env, input: ProviderLicenseInput) {
  const prefix = normalizePrefix(input.prefix);
  const key = await deriveKey(env.KEY_SECRET, input.sourceId, 1, prefix);
  const paidInt = input.paid === false ? 0 : 1;
  const email = input.email ? input.email.trim().toLowerCase() : null;
  const row = await env.DB.prepare(
    `INSERT INTO licenses (key_hash, source_id, product, email, stripe_subscription, paid, max_machines, plan, features, key_prefix, provider)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (source_id) DO UPDATE SET
       paid = excluded.paid,
       email = COALESCE(excluded.email, email),
       plan = COALESCE(excluded.plan, plan),
       max_machines = excluded.max_machines
     RETURNING id`,
  ).bind(
    await hashKey(key), input.sourceId, input.product, email, input.subscriptionId ?? null,
    paidInt, input.maxMachines ?? 3, input.plan ?? null, JSON.stringify(input.features ?? []), prefix, input.provider,
  ).first<{ id: number }>();

  if (row) {
    await recordEvent(env, {
      licenseId: row.id,
      actor: input.provider,
      event: paidInt ? "license.created" : "license.canceled",
      details: { provider: input.provider, product: input.product, plan: input.plan ?? null },
    });
  }
  return { id: row?.id, key };
}

async function revokeBySource(env: Env, provider: string, sourceId: string, reason: "refunded" | "canceled" | "disputed" | "dispute_won"): Promise<boolean> {
  if (reason === "disputed") {
    const row = await env.DB.prepare(
      "UPDATE licenses SET suspended = 1 WHERE source_id = ? OR stripe_subscription = ? RETURNING id",
    ).bind(sourceId, sourceId).first<{ id: number }>();
    if (row) await recordEvent(env, { licenseId: row.id, actor: provider, event: "license.disputed", details: { source_id: sourceId } });
    return Boolean(row);
  }
  if (reason === "dispute_won") {
    const row = await env.DB.prepare(
      "UPDATE licenses SET suspended = 0 WHERE source_id = ? OR stripe_subscription = ? RETURNING id",
    ).bind(sourceId, sourceId).first<{ id: number }>();
    if (row) await recordEvent(env, { licenseId: row.id, actor: provider, event: "license.dispute_won", details: { source_id: sourceId } });
    return Boolean(row);
  }
  const clearFallback = reason === "refunded" ? ", fallback_until = NULL" : "";
  const row = await env.DB.prepare(
    `UPDATE licenses SET paid = 0${clearFallback} WHERE source_id = ? OR stripe_subscription = ? RETURNING id`,
  ).bind(sourceId, sourceId).first<{ id: number }>();
  if (row) {
    await recordEvent(env, { licenseId: row.id, actor: provider, event: `license.${reason}`, details: { source_id: sourceId } });
  }
  return Boolean(row);
}

const ACTIVE_SUB_STATUSES = new Set(["active", "trialing", "on_trial", "past_due"]);

export const providerWebhooks = new Hono<{ Bindings: Env }>();

// ------------------------------------------------------------------ Polar.sh

providerWebhooks.post("/polar", async (c) => {
  if (!c.env.POLAR_WEBHOOK_SECRET) return c.json({ error: "not_configured", message: "Polar webhook not configured" }, 404);
  const raw = await c.req.text();
  const ok = await verifyStandardWebhook(
    c.env.POLAR_WEBHOOK_SECRET, raw,
    c.req.header("webhook-id") ?? "", c.req.header("webhook-timestamp") ?? "", c.req.header("webhook-signature") ?? "",
  );
  if (!ok) return c.json({ error: "bad_signature", message: "Polar webhook signature check failed" }, 400);

  const event = JSON.parse(raw) as { type?: string; data?: Record<string, unknown> };
  const d = event.data ?? {};
  const meta = { ...(d.product as { metadata?: object } | undefined)?.metadata, ...(d.metadata as object | undefined) } as Record<string, string>;
  const product = meta.license_product ?? (d.product as { name?: string } | undefined)?.name;
  const email = (d.customer as { email?: string } | undefined)?.email ?? (d.user as { email?: string } | undefined)?.email ?? null;
  const externalId = String(d.subscription_id ?? d.id ?? "");

  if (!externalId) return c.json({ received: true });

  const status = typeof d.status === "string" ? d.status.toLowerCase() : "";

  switch (event.type) {
    case "order.created":
    case "order.paid":
    case "subscription.created":
    case "subscription.active":
    case "subscription.canceled": // Still "active" until the paid period ends, then subscription.revoked follows.
    case "subscription.uncanceled":
    case "subscription.resumed":
    case "subscription.paused":
    case "subscription.updated": {
      const isOrder = event.type.startsWith("order.");
      if (isOrder && status && status !== "paid") break; // order.created is also sent before the payment goes through
      const isPaid = isOrder || ACTIVE_SUB_STATUSES.has(status || (event.type === "subscription.canceled" ? "canceled" : "active"));
      if (product) {
        await upsertProviderLicense(c.env, {
          provider: "polar",
          sourceId: `polar:${externalId}`,
          product,
          email,
          plan: meta.license_plan ?? null,
          features: meta.license_features ? meta.license_features.split(",").map((s) => s.trim()).filter(Boolean) : [],
          maxMachines: Number(meta.max_machines) || 3,
          prefix: meta.key_prefix ?? null,
          subscriptionId: d.subscription_id ? `polar:${d.subscription_id}` : null,
          paid: isPaid,
        });
      } else if (!isPaid) {
        await revokeBySource(c.env, "polar", `polar:${externalId}`, "canceled");
      }
      break;
    }
    case "subscription.revoked":
    case "order.refunded":
      if (status === "partially_refunded") break;
      await revokeBySource(c.env, "polar", `polar:${externalId}`, event.type === "order.refunded" ? "refunded" : "canceled");
      break;
  }
  return c.json({ received: true });
});

// -------------------------------------------------------------------- Paddle

providerWebhooks.post("/paddle", async (c) => {
  if (!c.env.PADDLE_WEBHOOK_SECRET) return c.json({ error: "not_configured", message: "Paddle webhook not configured" }, 404);
  const raw = await c.req.text();
  if (!(await verifyPaddleSignature(c.env.PADDLE_WEBHOOK_SECRET, raw, c.req.header("paddle-signature") ?? ""))) {
    return c.json({ error: "bad_signature", message: "Paddle webhook signature check failed" }, 400);
  }
  const event = JSON.parse(raw) as { event_type?: string; data?: Record<string, unknown> };
  const d = event.data ?? {};
  const custom = (d.custom_data ?? {}) as Record<string, string>;
  const items = (d.items as Array<{ price?: { custom_data?: Record<string, string>; product_id?: string }; quantity?: number }>) ?? [];
  const priceCustom = items[0]?.price?.custom_data ?? {};
  const product = custom.license_product ?? priceCustom.license_product;
  const email = (d.customer as { email?: string } | undefined)?.email ?? custom.email ?? null;
  const externalId = String(d.subscription_id ?? d.transaction_id ?? d.id ?? "");

  if (!externalId) return c.json({ received: true });

  switch (event.event_type) {
    case "transaction.completed":
    case "transaction.paid":
    case "subscription.activated":
    case "subscription.updated":
    case "subscription.resumed":
    case "subscription.past_due": {
      const status = typeof d.status === "string" ? d.status.toLowerCase() : "active";
      const isPaid = event.event_type.startsWith("transaction.") ? true : ACTIVE_SUB_STATUSES.has(status);
      if (product) {
        const perUnit = Number(priceCustom.max_machines ?? custom.max_machines ?? 3) || 3;
        const qty = items[0]?.quantity ?? 1;
        await upsertProviderLicense(c.env, {
          provider: "paddle",
          sourceId: `paddle:${externalId}`,
          product,
          email,
          plan: priceCustom.license_plan ?? custom.license_plan ?? null,
          features: (priceCustom.license_features ?? custom.license_features ?? "").split(",").map((s) => s.trim()).filter(Boolean),
          maxMachines: perUnit * Math.max(1, qty),
          prefix: priceCustom.key_prefix ?? custom.key_prefix ?? null,
          subscriptionId: d.subscription_id ? `paddle:${d.subscription_id}` : null,
          paid: isPaid,
        });
      } else if (!isPaid) {
        await revokeBySource(c.env, "paddle", `paddle:${externalId}`, "canceled");
      }
      break;
    }
    case "subscription.canceled":
    case "subscription.paused":
      await revokeBySource(c.env, "paddle", `paddle:${externalId}`, "canceled");
      break;
    case "adjustment.created":
    case "adjustment.updated": {
      // Refunds usually wait for Paddle's approval first. Credits and partial refunds don't end a license.
      const { action = "refund", type = "full", status = "approved" } = d as { action?: string; type?: string; status?: string };
      if (status !== "approved") break;
      const reason = action === "refund" && type === "full" ? "refunded" : action === "chargeback" ? "disputed"
        : action === "chargeback_reverse" ? "dispute_won" : null;
      if (reason) await revokeBySource(c.env, "paddle", `paddle:${externalId}`, reason);
      break;
    }
  }
  return c.json({ received: true });
});

// ------------------------------------------------------------- Lemon Squeezy

providerWebhooks.post("/lemonsqueezy", async (c) => {
  if (!c.env.LEMONSQUEEZY_WEBHOOK_SECRET) {
    return c.json({ error: "not_configured", message: "Lemon Squeezy webhook not configured" }, 404);
  }
  const raw = await c.req.text();
  const given = c.req.header("x-signature") ?? "";
  const expected = await hmacHex(c.env.LEMONSQUEEZY_WEBHOOK_SECRET, raw);
  if (!given || !(await secretEquals(given, expected))) {
    return c.json({ error: "bad_signature", message: "Lemon Squeezy signature check failed" }, 400);
  }
  const payload = JSON.parse(raw) as { meta?: { event_name?: string; custom_data?: Record<string, string> }; data?: { id?: string; attributes?: Record<string, unknown> } };
  const eventName = payload.meta?.event_name ?? "";
  const custom = payload.meta?.custom_data ?? {};
  const attrs = payload.data?.attributes ?? {};
  // A subscription comes with an order, so both use the order's ID and share one license.
  const externalId = String((eventName.startsWith("subscription_") ? attrs.order_id : null) ?? payload.data?.id ?? "");
  const item = { ...(attrs.first_order_item as object | undefined), ...attrs } as { product_name?: string; variant_name?: string };
  const product = custom.license_product ?? (typeof item.product_name === "string" ? item.product_name.toLowerCase().replace(/\s+/g, "-") : null);
  const status = typeof attrs.status === "string" ? attrs.status.toLowerCase() : "";
  const email = typeof attrs.user_email === "string" ? attrs.user_email : null;

  if (!externalId) return c.json({ received: true });

  switch (eventName) {
    case "order_created":
    case "subscription_created":
    case "subscription_updated":
    case "subscription_resumed":
    case "subscription_unpaused":
    case "subscription_cancelled": {
      const isOrder = eventName === "order_created";
      if (isOrder && status && status !== "paid") break;
      // "cancelled" means it won't renew. The customer has paid until subscription_expired arrives.
      const isPaid = isOrder || !status || status === "cancelled" || ACTIVE_SUB_STATUSES.has(status);
      if (product) {
        await upsertProviderLicense(c.env, {
          provider: "lemonsqueezy",
          sourceId: `lemonsqueezy:${externalId}`,
          product,
          email,
          plan: custom.license_plan ?? (typeof item.variant_name === "string" ? item.variant_name.toLowerCase() : null),
          features: (custom.license_features ?? "").split(",").map((s) => s.trim()).filter(Boolean),
          maxMachines: Number(custom.max_machines) || 3,
          prefix: custom.key_prefix ?? null,
          paid: isPaid,
        });
      } else if (!isPaid) {
        await revokeBySource(c.env, "lemonsqueezy", `lemonsqueezy:${externalId}`, "canceled");
      }
      break;
    }
    case "order_refunded":
      if (attrs.refunded === false || status === "partial_refund") break;
      await revokeBySource(c.env, "lemonsqueezy", `lemonsqueezy:${externalId}`, "refunded");
      break;
    case "subscription_expired":
    case "subscription_paused":
      await revokeBySource(c.env, "lemonsqueezy", `lemonsqueezy:${externalId}`, "canceled");
      break;
  }
  return c.json({ received: true });
});

// ------------------------------------------------------------------- Gumroad

/** Verifies Gumroad's `X-Gumroad-Signature: t=...,v1=...` header, which it only sends for sales. */
async function verifyGumroadSignature(secret: string, rawBody: string, header: string): Promise<boolean> {
  const { t: ts = "", v1 = "" } = Object.fromEntries(header.split(",").map((p) => p.trim().split("=", 2)));
  if (!v1 || !/^\d+$/.test(ts) || Math.abs(Math.floor(Date.now() / 1000) - Number(ts)) > 300) return false;
  return secretEquals(v1, await hmacHex(secret, `${ts}.${rawBody}`));
}

providerWebhooks.post("/gumroad", async (c) => {
  const { GUMROAD_SELLER_ID: seller, GUMROAD_WEBHOOK_TOKEN: token, GUMROAD_SIGNING_SECRET: signing } = c.env;
  // A seller ID isn't a secret, so it can't be the only check.
  if (!seller || !(token || signing)) {
    return c.json({ error: "not_configured", message: "Gumroad needs GUMROAD_SELLER_ID, and GUMROAD_WEBHOOK_TOKEN or GUMROAD_SIGNING_SECRET" }, 404);
  }
  const raw = await c.req.text();
  const given = c.req.query("token") ?? c.req.header("x-gumroad-token") ?? "";
  const trusted = (token && await secretEquals(given, token))
    || (signing && await verifyGumroadSignature(signing, raw, c.req.header("x-gumroad-signature") ?? ""));
  if (!trusted) return c.json({ error: "bad_signature", message: "Gumroad token or signature check failed" }, 400);

  const form = new URLSearchParams(raw);
  const field = (k: string) => (form.get(k) ?? "").trim();
  // Subscription events don't say who the seller is.
  if (field("seller_id") && !(await secretEquals(field("seller_id"), seller))) {
    return c.json({ error: "bad_signature", message: "Gumroad seller_id mismatch" }, 400);
  }
  const sale = field("sale_id") ? `gumroad:${field("sale_id")}` : null;
  const subscription = field("subscription_id") ? `gumroad:sub:${field("subscription_id")}` : null;
  // A renewal is a new sale, but the license belongs to the first one.
  const end = async (reason: "refunded" | "canceled" | "disputed" | "dispute_won") => {
    if (!(sale && await revokeBySource(c.env, "gumroad", sale, reason)) && subscription) {
      await revokeBySource(c.env, "gumroad", subscription, reason);
    }
  };
  const event = field("resource_name");

  if (field("dispute_won") === "true") await end("dispute_won");
  else if (field("disputed") === "true") await end("disputed");
  else if (field("refunded") === "true") await end("refunded");
  else if (event === "subscription_ended" || field("ended_at") || field("access_revoked") === "true") await end("canceled");
  else if (event === "subscription_restarted" || event === "access_restored" || field("is_recurring_charge") === "true") {
    const row = await c.env.DB.prepare(
      "UPDATE licenses SET paid = 1 WHERE provider = 'gumroad' AND (source_id = ? OR stripe_subscription = ?) RETURNING id",
    ).bind(sale, subscription).first<{ id: number }>();
    if (row) await recordEvent(c.env, { licenseId: row.id, actor: "gumroad", event: "license.subscription_synced", details: { paid: true } });
  } else if (sale && (!event || event === "sale")) {
    // product_permalink is a full address, like https://seller.gumroad.com/l/my-app
    const product = field("permalink") || field("product_permalink").split("/").pop() || field("product_name").toLowerCase().replace(/\s+/g, "-");
    if (product) {
      await upsertProviderLicense(c.env, {
        provider: "gumroad",
        sourceId: sale,
        subscriptionId: subscription,
        product,
        email: field("email") || null,
        maxMachines: Math.max(1, Number(field("quantity")) || 1) * 3,
      });
    }
  }
  // "cancellation" needs nothing: the customer keeps access until subscription_ended.
  return c.json({ received: true });
});

// ------------------------------------------------------------ GitHub Sponsors

providerWebhooks.post("/github-sponsors", async (c) => {
  if (!c.env.GITHUB_SPONSORS_WEBHOOK_SECRET) {
    return c.json({ error: "not_configured", message: "GitHub Sponsors webhook not configured" }, 404);
  }
  const raw = await c.req.text();
  const given = (c.req.header("x-hub-signature-256") ?? "").replace(/^sha256=/, "");
  const expected = await hmacHex(c.env.GITHUB_SPONSORS_WEBHOOK_SECRET, raw);
  if (!given || !(await secretEquals(given, expected))) {
    return c.json({ error: "bad_signature", message: "GitHub Sponsors signature check failed" }, 400);
  }
  const payload = JSON.parse(raw) as {
    action?: string;
    sponsorship?: {
      sponsor?: { login?: string; email?: string | null };
      tier?: { name?: string; monthly_price_in_dollars?: number };
    };
  };
  const login = payload.sponsorship?.sponsor?.login;
  if (!login) return c.json({ received: true });
  const sourceId = `github:${login.toLowerCase()}`;
  const product = c.env.GITHUB_SPONSORS_PRODUCT?.trim() || "sponsor-app";

  if (payload.action === "created" || payload.action === "tier_changed") {
    const tierName = payload.sponsorship?.tier?.name?.toLowerCase().replace(/\s+/g, "-") || "sponsor";
    await upsertProviderLicense(c.env, {
      provider: "github_sponsors",
      sourceId,
      product,
      email: payload.sponsorship?.sponsor?.email ?? null,
      plan: tierName,
      features: ["sponsor"],
      maxMachines: 3,
    });
  } else if (payload.action === "cancelled") {
    await revokeBySource(c.env, "github_sponsors", sourceId, "canceled");
  }
  return c.json({ received: true });
});
