-- 0003: who made each ban (the admin's name at the time); older bans have ''.

ALTER TABLE bans ADD COLUMN banned_by TEXT NOT NULL DEFAULT '';
