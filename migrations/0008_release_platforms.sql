-- One release per platform, so a version can have separate Mac, Windows and Linux files.
CREATE TABLE releases_new (
  id INTEGER PRIMARY KEY,
  product TEXT NOT NULL,
  version TEXT NOT NULL,
  released_at INTEGER NOT NULL,
  download_url TEXT,
  notes TEXT NOT NULL DEFAULT '',
  required_plan TEXT,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  r2_key TEXT,
  platform TEXT,
  signature TEXT,
  sha256 TEXT,
  file_size INTEGER
);
INSERT INTO releases_new (id, product, version, released_at, download_url, notes, required_plan, created_at, r2_key, platform, signature, sha256, file_size)
  SELECT id, product, version, released_at, download_url, notes, required_plan, created_at, r2_key, platform, signature, sha256, file_size FROM releases;
DROP TABLE releases;
ALTER TABLE releases_new RENAME TO releases;
CREATE INDEX idx_releases_product ON releases(product, released_at DESC);
CREATE UNIQUE INDEX idx_releases_version ON releases(product, version, COALESCE(platform, ''));
