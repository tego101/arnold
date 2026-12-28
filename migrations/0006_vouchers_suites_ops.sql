-- Multi-product suites, domain locking, grace periods, anti-seat-cycling swap limits,
-- and promo/voucher redemption codes.

ALTER TABLE licenses ADD COLUMN extra_products TEXT NOT NULL DEFAULT '[]';
ALTER TABLE licenses ADD COLUMN allowed_domains TEXT NOT NULL DEFAULT '[]';
ALTER TABLE licenses ADD COLUMN grace_days INTEGER NOT NULL DEFAULT 0 CHECK (grace_days >= 0);
ALTER TABLE licenses ADD COLUMN max_swaps_per_month INTEGER CHECK (max_swaps_per_month IS NULL OR max_swaps_per_month >= 1);

CREATE TABLE vouchers (
  id INTEGER PRIMARY KEY,
  code_hash TEXT NOT NULL UNIQUE,
  label TEXT NOT NULL,
  product TEXT NOT NULL,
  extra_products TEXT NOT NULL DEFAULT '[]',
  mode TEXT NOT NULL DEFAULT 'node_locked' CHECK (mode IN ('node_locked', 'floating', 'trial', 'offline')),
  plan TEXT,
  features TEXT NOT NULL DEFAULT '[]',
  key_prefix TEXT,
  max_machines INTEGER NOT NULL DEFAULT 3 CHECK (max_machines >= 1),
  valid_days INTEGER CHECK (valid_days IS NULL OR valid_days >= 1),
  max_uses INTEGER NOT NULL DEFAULT 1 CHECK (max_uses >= 1),
  uses INTEGER NOT NULL DEFAULT 0 CHECK (uses >= 0),
  expires_at INTEGER,
  notes TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL DEFAULT (unixepoch())
);
