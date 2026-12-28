import Stripe from "stripe";
import { deriveKey, hashKey, normalizePrefix } from "./crypto";
import { recordEvent } from "./events";
import type { Env } from "./index";

export const stripeClient = (env: Env) =>
  new Stripe(env.STRIPE_SECRET_KEY, { httpClient: Stripe.createFetchHttpClient() });

const idOf = (v: string | { id: string } | null | undefined) => (typeof v === "string" ? v : v?.id ?? null);

// past_due keeps working while Stripe retries the card.
const subscriptionPaid = (status: string) => ["active", "trialing", "past_due"].includes(status);

export type IssuedKey = { product: string; key: string };

const VALID_MODES = new Set(["node_locked", "floating", "trial", "offline"]);

function parseFeatures(raw?: string): string[] {
  if (!raw?.trim()) return [];
  return [...new Set(raw.split(",").map((s) => s.trim()).filter(Boolean))];
}

function parseBool(raw?: string): number {
  if (!raw) return 0;
  return ["1", "true", "yes"].includes(raw.trim().toLowerCase()) ? 1 : 0;
}

function parseOptionalInt(raw: string | undefined, min: number, label: string, productId: string): number | null {
  if (raw === undefined || raw === "") return null;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min) throw new Error(`Bad ${label} metadata on ${productId}`);
  return n;
}

/** Extracts licensing settings from Stripe price metadata (overriding product metadata). */
function readLicenseConfig(price: Stripe.Price, product: Stripe.Product, quantity: number, periodEnd?: number | null) {
  const meta = (k: string) => price.metadata?.[k] ?? product.metadata?.[k];
  const slug = product.metadata?.license_product;
  if (!slug) return null;

  const perUnit = Number(meta("max_machines") ?? 3);
  if (!Number.isInteger(perUnit) || perUnit < 0) throw new Error(`Bad max_machines metadata on ${product.id}`);

  const mode = (meta("license_mode") ?? "node_locked").trim();
  if (!VALID_MODES.has(mode)) throw new Error(`Bad license_mode metadata on ${product.id}`);

  const plan = meta("license_plan")?.trim() || null;
  const keyPrefix = normalizePrefix(meta("key_prefix"));
  const features = parseFeatures(meta("license_features"));
  let quotas = "{}";
  const rawQuotas = meta("license_quotas");
  if (rawQuotas?.trim()) {
    try {
      const parsed = JSON.parse(rawQuotas);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) quotas = JSON.stringify(parsed);
    } catch {
      throw new Error(`Bad license_quotas metadata on ${product.id}`);
    }
  }
  const leaseSeconds = parseOptionalInt(meta("lease_seconds"), 60, "lease_seconds", product.id);
  const staleDays = parseOptionalInt(meta("stale_days"), 1, "stale_days", product.id);
  const evictLru = parseBool(meta("evict_lru"));

  let fallbackUntil: number | null = null;
  const fallbackMonths = parseOptionalInt(meta("fallback_months"), 1, "fallback_months", product.id);
  if (parseBool(meta("perpetual_fallback")) && periodEnd) {
    fallbackUntil = periodEnd;
  } else if (fallbackMonths) {
    fallbackUntil = Math.floor(Date.now() / 1000) + fallbackMonths * 30 * 86400;
  }

  return {
    slug,
    mode,
    plan,
    keyPrefix,
    features: JSON.stringify(features),
    quotas,
    maxMachines: perUnit * Math.max(1, quantity),
    leaseSeconds: mode === "floating" ? (leaseSeconds ?? 900) : leaseSeconds,
    staleDays,
    evictLru,
    fallbackUntil,
  };
}

/** Extracts current period end from a Stripe subscription (supports both legacy and 2025+ item-level fields). */
function subscriptionPeriodEnd(sub: Stripe.Subscription): number | null {
  const topLevel = (sub as unknown as { current_period_end?: number }).current_period_end;
  if (typeof topLevel === "number" && topLevel > 0) return topLevel;
  const itemEnds = (sub.items?.data ?? [])
    .map((it) => (it as unknown as { current_period_end?: number }).current_period_end)
    .filter((v): v is number => typeof v === "number" && v > 0);
  return itemEnds.length ? Math.max(...itemEnds) : null;
}

/**
 * Issue the licenses for a Checkout Session. Safe to call any number of times:
 * the webhook and the success page both do. Returns null while payment is pending.
 */
export async function fulfill(env: Env, sessionId: string): Promise<IssuedKey[] | null> {
  const stripe = stripeClient(env);
  const session = await stripe.checkout.sessions.retrieve(sessionId, {
    expand: ["subscription", "payment_intent.latest_charge"],
  });
  if (session.status !== "complete" || session.payment_status === "unpaid") return null;

  const items = await stripe.checkout.sessions.listLineItems(sessionId, {
    limit: 100,
    expand: ["data.price.product"],
  });

  // Read the current state, since a refund or cancellation may have arrived before us.
  let paid = true;
  let earnsFallback = true;
  let periodEnd: number | null = null;
  if (session.subscription && typeof session.subscription === "object") {
    paid = subscriptionPaid(session.subscription.status);
    earnsFallback = session.subscription.status === "active";
    periodEnd = subscriptionPeriodEnd(session.subscription);
  }
  const pi = session.payment_intent;
  if (pi && typeof pi === "object" && pi.latest_charge && typeof pi.latest_charge === "object") {
    paid = paid && !pi.latest_charge.refunded;
  }

  const issued: IssuedKey[] = [];
  for (const item of items.data) {
    const product = item.price?.product as Stripe.Product | undefined;
    if (!item.price || !product) continue;
    const cfg = readLicenseConfig(item.price, product, item.quantity ?? 1, periodEnd);
    if (!cfg) continue; // not something we license

    const sourceId = `${sessionId}:${item.price.id}`;
    const key = await deriveKey(env.KEY_SECRET, sourceId, 1, cfg.keyPrefix);
    const inserted = await env.DB.prepare(
      `INSERT INTO licenses (key_hash, source_id, product, email, stripe_customer, stripe_subscription,
                             stripe_payment_intent, paid, max_machines, mode, plan, features, quotas,
                             lease_seconds, stale_days, evict_lru, fallback_until, key_prefix, provider)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'stripe') ON CONFLICT (source_id) DO NOTHING RETURNING id`,
    )
      .bind(
        await hashKey(key), sourceId, cfg.slug, session.customer_details?.email ?? null, idOf(session.customer),
        idOf(session.subscription), idOf(pi), paid ? 1 : 0, cfg.maxMachines, cfg.mode, cfg.plan, cfg.features, cfg.quotas,
        cfg.leaseSeconds, cfg.staleDays, cfg.evictLru, paid && earnsFallback ? cfg.fallbackUntil : null, cfg.keyPrefix,
      )
      .first<{ id: number }>();
    if (inserted) {
      await recordEvent(env, {
        licenseId: inserted.id,
        actor: "stripe",
        event: "license.created",
        details: { product: cfg.slug, mode: cfg.mode, plan: cfg.plan, max_machines: cfg.maxMachines },
      });
    }
    issued.push({ product: product.name, key });
  }
  return issued;
}

export async function handleEvent(env: Env, event: Stripe.Event) {
  switch (event.type) {
    case "checkout.session.completed":
    case "checkout.session.async_payment_succeeded":
      await fulfill(env, event.data.object.id);
      return;

    case "customer.subscription.updated":
    case "customer.subscription.deleted": {
      // Events can arrive out of order, so ask Stripe for the state as of now.
      const sub = await stripeClient(env).subscriptions.retrieve(event.data.object.id, {
        expand: ["items.data.price.product"],
      });
      const paid = subscriptionPaid(sub.status) ? 1 : 0;
      // Only a paid-up period earns a perpetual fallback. A free trial or an unpaid
      // renewal (past_due) keeps the license working, but must not extend it forever.
      const earnsFallback = sub.status === "active" ? 1 : 0;
      const periodEnd = subscriptionPeriodEnd(sub);
      const items = sub.items?.data ?? [];

      // Sync seat quantity, plan, features, and perpetual fallback window for licensed items.
      const licensed = items
        .map((it) => {
          const product = it.price?.product;
          if (!it.price || !product || typeof product === "string" || product.deleted) return null;
          return readLicenseConfig(it.price, product, it.quantity ?? 1, periodEnd);
        })
        .filter((v): v is NonNullable<typeof v> => v !== null);

      // With several licenses on one subscription we can't tell which is which, so only sync payment.
      const count = await env.DB.prepare("SELECT COUNT(*) AS n FROM licenses WHERE stripe_subscription = ?")
        .bind(sub.id).first<{ n: number }>();
      if (licensed.length === 1 && count?.n === 1) {
        const cfg = licensed[0];
        // Only advance fallback_until while active; keep existing fallback_until on cancellation.
        const updated = await env.DB.prepare(
          `UPDATE licenses
           SET paid = ?, product = ?, max_machines = ?, mode = ?, plan = ?, features = ?, quotas = ?,
               lease_seconds = ?, stale_days = ?, evict_lru = ?,
               fallback_until = CASE
                 WHEN ? = 1 AND ? IS NOT NULL THEN max(coalesce(fallback_until, 0), ?)
                 ELSE fallback_until
               END
           WHERE stripe_subscription = ? RETURNING id`,
        )
          .bind(
            paid, cfg.slug, cfg.maxMachines, cfg.mode, cfg.plan, cfg.features, cfg.quotas,
            cfg.leaseSeconds, cfg.staleDays, cfg.evictLru,
            earnsFallback, cfg.fallbackUntil, cfg.fallbackUntil, sub.id,
          )
          .first<{ id: number }>();
        if (updated) {
          await recordEvent(env, {
            licenseId: updated.id,
            actor: "stripe",
            event: "license.subscription_synced",
            details: { status: sub.status, paid: Boolean(paid), plan: cfg.plan, max_machines: cfg.maxMachines },
          });
        }
      } else {
        await env.DB.prepare("UPDATE licenses SET paid = ? WHERE stripe_subscription = ?")
          .bind(paid, sub.id)
          .run();
      }
      return;
    }

    case "charge.refunded": {
      // Full refunds of one-time purchases end the license and revoke perpetual fallback.
      // Partial refunds keep the license, and subscriptions end when the subscription is canceled.
      const charge = event.data.object;
      const pi = idOf(charge.payment_intent);
      if (charge.refunded && pi) {
        const row = await env.DB.prepare(
          "UPDATE licenses SET paid = 0, fallback_until = NULL WHERE stripe_payment_intent = ? RETURNING id",
        ).bind(pi).first<{ id: number }>();
        if (row) {
          await recordEvent(env, { licenseId: row.id, actor: "stripe", event: "license.refunded", details: { charge: charge.id } });
        }
      }
      return;
    }

    // A note records which dispute did the suspending. It makes repeated or late events harmless,
    // and means winning a dispute never lifts a suspension that an admin put there.
    case "charge.dispute.created": {
      const dispute = event.data.object;
      const pi = idOf(dispute.payment_intent);
      if (pi) {
        const row = await env.DB.prepare(
          `UPDATE licenses
           SET notes = notes || CASE WHEN notes = '' THEN '' ELSE char(10) END
                 || CASE WHEN suspended THEN ?1 ELSE ?2 END,
               suspended = 1
           WHERE stripe_payment_intent = ?3 AND NOT instr(notes, ?4) RETURNING id`,
        ).bind(`[Dispute ${dispute.id} opened]`, `[Dispute ${dispute.id} suspended this license]`, pi, `[Dispute ${dispute.id} `)
          .first<{ id: number }>();
        if (row) {
          await recordEvent(env, { licenseId: row.id, actor: "stripe", event: "license.disputed", details: { dispute: dispute.id } });
        }
      }
      return;
    }

    case "charge.dispute.closed": {
      const dispute = event.data.object;
      const pi = idOf(dispute.payment_intent);
      if (!pi) return;
      // warning_closed: the bank asked a question but never took the money back.
      if (dispute.status === "won" || dispute.status === "warning_closed") {
        const note = `[Dispute ${dispute.id} won]`;
        const row = await env.DB.prepare(
          `UPDATE licenses
           SET suspended = CASE WHEN instr(notes, ?2) THEN 0 ELSE suspended END,
               notes = notes || CASE WHEN notes = '' THEN '' ELSE char(10) END || ?1
           WHERE stripe_payment_intent = ?3 AND NOT instr(notes, ?1) RETURNING id`,
        ).bind(note, `[Dispute ${dispute.id} suspended this license]`, pi).first<{ id: number }>();
        if (row) {
          await recordEvent(env, { licenseId: row.id, actor: "stripe", event: "license.dispute_won", details: { dispute: dispute.id } });
        }
      } else if (dispute.status === "lost") {
        const note = `[Dispute ${dispute.id} lost]`;
        const row = await env.DB.prepare(
          `UPDATE licenses
           SET suspended = 1, paid = 0, fallback_until = NULL,
               notes = CASE WHEN notes = '' THEN ? ELSE notes || char(10) || ? END
           WHERE stripe_payment_intent = ? RETURNING id`,
        ).bind(note, note, pi).first<{ id: number }>();
        if (row) {
          await recordEvent(env, { licenseId: row.id, actor: "stripe", event: "license.dispute_lost", details: { dispute: dispute.id } });
        }
      }
      return;
    }
  }
}
