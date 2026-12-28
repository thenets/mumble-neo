-- 0001: initial schema. Times are Unix nanoseconds (0 = unset); hashes are
-- 32-byte BLOBs (NULL = none); permission masks are model.Perm as INTEGER.

CREATE TABLE meta (
	key   TEXT PRIMARY KEY,
	value TEXT NOT NULL
) WITHOUT ROWID;

CREATE TABLE config (
	key   TEXT PRIMARY KEY,
	value TEXT NOT NULL
) WITHOUT ROWID;

CREATE TABLE channels (
	id               INTEGER PRIMARY KEY,
	parent           INTEGER NOT NULL,
	name             TEXT    NOT NULL,
	description      TEXT    NOT NULL DEFAULT '',
	description_hash BLOB,
	position         INTEGER NOT NULL DEFAULT 0,
	max_users        INTEGER NOT NULL DEFAULT 0,
	inherit_acl      INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE channel_links (
	a INTEGER NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
	b INTEGER NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
	PRIMARY KEY (a, b),
	CHECK (a < b)
) WITHOUT ROWID;
CREATE INDEX channel_links_b ON channel_links(b);

CREATE TABLE groups (
	id          INTEGER PRIMARY KEY,
	channel_id  INTEGER NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
	position    INTEGER NOT NULL,
	name        TEXT    NOT NULL,
	inherit     INTEGER NOT NULL,
	inheritable INTEGER NOT NULL,
	UNIQUE (channel_id, name)
);

-- member = 1: listed in Group.Add; member = 0: listed in Group.Remove.
-- user_id is not a foreign key: DeleteUser removes memberships itself, and
-- the ACL editor may name ids the store has not seen.
CREATE TABLE group_members (
	group_id INTEGER NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
	user_id  INTEGER NOT NULL,
	member   INTEGER NOT NULL,
	position INTEGER NOT NULL,
	PRIMARY KEY (group_id, member, user_id)
) WITHOUT ROWID;
CREATE INDEX group_members_user ON group_members(user_id);

CREATE TABLE acls (
	channel_id INTEGER NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
	priority   INTEGER NOT NULL,
	apply_here INTEGER NOT NULL,
	apply_subs INTEGER NOT NULL,
	user_id    INTEGER,          -- set when the entry names a user
	group_name TEXT,             -- set otherwise
	grant_mask INTEGER NOT NULL,
	deny_mask  INTEGER NOT NULL,
	PRIMARY KEY (channel_id, priority)
) WITHOUT ROWID;
CREATE INDEX acls_user ON acls(user_id) WHERE user_id IS NOT NULL;

-- name_fold is store.FoldName(name): the case-insensitive uniqueness key.
CREATE TABLE users (
	id           INTEGER PRIMARY KEY AUTOINCREMENT,
	name         TEXT    NOT NULL COLLATE NOCASE,
	name_fold    TEXT    NOT NULL UNIQUE,
	comment      TEXT    NOT NULL DEFAULT '',
	comment_hash BLOB,
	avatar_hash  BLOB,
	created      INTEGER NOT NULL DEFAULT 0,
	last_seen    INTEGER NOT NULL DEFAULT 0,
	last_channel INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE user_keys (
	fingerprint TEXT    PRIMARY KEY,
	user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
	spki        BLOB,
	added       INTEGER NOT NULL DEFAULT 0,
	last_used   INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID;
CREATE INDEX user_keys_user ON user_keys(user_id);

-- Kept in list order (id); SetBans rewrites the table.
CREATE TABLE bans (
	id          INTEGER PRIMARY KEY,
	address     TEXT    NOT NULL DEFAULT '', -- netip.Prefix text, '' = none
	fingerprint TEXT    NOT NULL DEFAULT '',
	name        TEXT    NOT NULL DEFAULT '',
	reason      TEXT    NOT NULL DEFAULT '',
	start       INTEGER NOT NULL DEFAULT 0,
	duration    INTEGER NOT NULL DEFAULT 0,  -- nanoseconds, 0 = permanent
	expires     INTEGER                      -- start + duration, NULL = permanent
);
CREATE INDEX bans_expires ON bans(expires) WHERE expires IS NOT NULL;

CREATE TABLE blobs (
	hash      BLOB    PRIMARY KEY,
	mime      TEXT    NOT NULL,
	size      INTEGER NOT NULL,
	data      BLOB    NOT NULL,
	created   INTEGER NOT NULL,
	last_used INTEGER NOT NULL
);
CREATE INDEX blobs_last_used ON blobs(last_used);
