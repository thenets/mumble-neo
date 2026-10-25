-- 0002: neo identity keys the bridge holds for classic Mumble clients, by
-- certificate hash (lowercase hex SHA-1 of the DER, Mumble's own "hash").
-- key is a PKCS#8 DER P-256 private key.

CREATE TABLE classic_identities (
	cert_hash TEXT PRIMARY KEY,
	key       BLOB NOT NULL
) WITHOUT ROWID;
