ALTER TABLE blobs ADD COLUMN pending_until INTEGER NOT NULL DEFAULT 0;
CREATE INDEX blobs_pending ON blobs(pending_until) WHERE pending_until > 0;
