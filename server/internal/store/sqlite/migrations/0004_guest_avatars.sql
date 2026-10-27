-- 0004: avatars of guests (keys not linked to a registered user), by key
-- fingerprint, so a guest's avatar survives reconnects. A registered user's
-- lives on users.avatar_hash instead.

CREATE TABLE guest_avatars (
	fingerprint TEXT PRIMARY KEY,
	avatar_hash BLOB NOT NULL,
	updated     INTEGER NOT NULL
) WITHOUT ROWID;
