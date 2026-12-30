-- 0006: when each registered account was last used (registered, connected
-- or disconnected), Unix nanoseconds. Accounts unused for
-- -account-retention are deleted. Existing accounts count as used now, so
-- none is deleted by the first sweep after the upgrade.

ALTER TABLE users ADD COLUMN last_used INTEGER NOT NULL DEFAULT 0;
UPDATE users SET last_used = CAST(strftime('%s', 'now') AS INTEGER) * 1000000000;
CREATE INDEX users_last_used ON users(last_used);
