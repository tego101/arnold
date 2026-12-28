-- Licensing methods, feature tiers, floating leases, stale/LRU eviction, perpetual fallback, and key rotation.
ALTER TABLE licenses ADD COLUMN mode TEXT NOT NULL DEFAULT 'node_locked'
  CHECK (mode IN ('node_locked', 'floating', 'trial', 'offline'));
ALTER TABLE licenses ADD COLUMN plan TEXT;
ALTER TABLE licenses ADD COLUMN features TEXT NOT NULL DEFAULT '[]';
ALTER TABLE licenses ADD COLUMN lease_seconds INTEGER CHECK (lease_seconds IS NULL OR lease_seconds >= 60);
ALTER TABLE licenses ADD COLUMN stale_days INTEGER CHECK (stale_days IS NULL OR stale_days >= 1);
ALTER TABLE licenses ADD COLUMN evict_lru INTEGER NOT NULL DEFAULT 0 CHECK (evict_lru IN (0, 1));
ALTER TABLE licenses ADD COLUMN fallback_until INTEGER;
ALTER TABLE licenses ADD COLUMN key_version INTEGER NOT NULL DEFAULT 1 CHECK (key_version >= 1);
ALTER TABLE licenses ADD COLUMN trial_machine TEXT;

CREATE UNIQUE INDEX idx_licenses_trial ON licenses(product, trial_machine) WHERE trial_machine IS NOT NULL;
CREATE INDEX idx_licenses_mode ON licenses(mode);

-- Floating lease expiration per activation (NULL for non-floating).
ALTER TABLE activations ADD COLUMN expires_at INTEGER;

-- Allow AI requests to also ask for license key rotation.
CREATE TABLE ai_requests_new (
  id INTEGER PRIMARY KEY,
  token_id INTEGER NOT NULL REFERENCES ai_tokens(id),
  action TEXT NOT NULL CHECK (action IN ('create', 'suspend', 'unsuspend', 'free_machine', 'rotate_key')),
  args TEXT NOT NULL,
  license_id INTEGER REFERENCES licenses(id) ON DELETE SET NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'done', 'rejected')),
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  decided_at INTEGER
);
INSERT INTO ai_requests_new (id, token_id, action, args, license_id, status, created_at, decided_at)
  SELECT id, token_id, action, args, license_id, status, created_at, decided_at FROM ai_requests;
DROP TABLE ai_requests;
ALTER TABLE ai_requests_new RENAME TO ai_requests;
CREATE INDEX idx_ai_requests_status ON ai_requests(status);
