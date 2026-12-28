-- Ecosystem upgrades: key prefixes, team/org sub-keys, multi-provider billing,
-- Cloudflare geo metadata, R2 release artifacts, updater feeds, and expiry notifications.

ALTER TABLE licenses ADD COLUMN key_prefix TEXT;
ALTER TABLE licenses ADD COLUMN parent_id INTEGER REFERENCES licenses(id) ON DELETE CASCADE;
ALTER TABLE licenses ADD COLUMN provider TEXT NOT NULL DEFAULT 'stripe';
ALTER TABLE licenses ADD COLUMN expiring_notified INTEGER NOT NULL DEFAULT 0;

CREATE INDEX idx_licenses_parent ON licenses(parent_id);
CREATE INDEX idx_licenses_expires ON licenses(expires_at) WHERE expires_at IS NOT NULL;

-- Cloudflare request.cf geo metadata per activation
ALTER TABLE activations ADD COLUMN country TEXT;
ALTER TABLE activations ADD COLUMN city TEXT;
ALTER TABLE activations ADD COLUMN asn INTEGER;

-- R2-hosted release artifacts & native auto-updater metadata (Tauri, Electron, Sparkle)
ALTER TABLE releases ADD COLUMN r2_key TEXT;
ALTER TABLE releases ADD COLUMN platform TEXT;
ALTER TABLE releases ADD COLUMN signature TEXT;
ALTER TABLE releases ADD COLUMN sha256 TEXT;
ALTER TABLE releases ADD COLUMN file_size INTEGER;
