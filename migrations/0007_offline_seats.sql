-- An offline license file can't be recalled, so its machine keeps its seat until the file expires.
ALTER TABLE activations ADD COLUMN offline_until INTEGER;

-- Files customers already downloaded from the portal, which named these machines "Offline machine".
UPDATE activations
SET offline_until = (SELECT COALESCE(l.expires_at, activations.last_seen + 315360000) FROM licenses l WHERE l.id = activations.license_id)
WHERE name = 'Offline machine'
  AND license_id IN (SELECT id FROM licenses WHERE mode = 'offline');
