CREATE TABLE licenses (
  id INTEGER PRIMARY KEY,
  key_hash TEXT NOT NULL UNIQUE,
  -- What the key is derived from: "<checkout session>:<price id>" or "manual:<uuid>".
  -- UNIQUE makes Stripe retries harmless.
  source_id TEXT NOT NULL UNIQUE,
  product TEXT NOT NULL,
  email TEXT,
  stripe_customer TEXT,
  stripe_subscription TEXT,
  stripe_payment_intent TEXT,
  -- Set by admins. Stripe events never touch it, so a suspension sticks.
  suspended INTEGER NOT NULL DEFAULT 0,
  -- Set by Stripe events: 0 after a cancellation or full refund.
  paid INTEGER NOT NULL DEFAULT 1,
  max_machines INTEGER NOT NULL DEFAULT 3 CHECK (max_machines >= 0),
  expires_at INTEGER,          -- unix seconds, null = never
  notes TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL DEFAULT (unixepoch())
);
CREATE INDEX idx_licenses_sub ON licenses(stripe_subscription);
CREATE INDEX idx_licenses_pi ON licenses(stripe_payment_intent);

CREATE TABLE activations (
  license_id INTEGER NOT NULL REFERENCES licenses(id) ON DELETE CASCADE,
  machine_id TEXT NOT NULL,
  name TEXT,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  last_seen INTEGER NOT NULL DEFAULT (unixepoch()),
  PRIMARY KEY (license_id, machine_id)
) WITHOUT ROWID;
