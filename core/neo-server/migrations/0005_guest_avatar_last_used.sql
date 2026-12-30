-- 0005: when each guest avatar was last used (its guest joined, left or set
-- it), Unix nanoseconds. Avatars unused for -guest-avatar-retention are
-- forgotten, and past -guest-avatar-max the least recently used go first.
-- Existing rows count as used now, so nothing vanishes on upgrade.

ALTER TABLE guest_avatars ADD COLUMN last_used INTEGER NOT NULL DEFAULT 0;
UPDATE guest_avatars SET last_used = CAST(strftime('%s', 'now') AS INTEGER) * 1000000000;
CREATE INDEX guest_avatars_last_used ON guest_avatars(last_used);
