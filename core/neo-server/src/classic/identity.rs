//! The neo identity key of a classic Mumble user (Go: `conn.identity`). A
//! classic client proves itself with a TLS client certificate; the gateway
//! keeps one ECDSA P-256 key per certificate hash in the store and signs the
//! neo handshake with it, so the user is the same neo user every time. A
//! guest without a certificate gets a fresh key per connection.
//!
//! The store keeps the key as Go writes it: PKCS#8 DER
//! (`x509.MarshalPKCS8PrivateKey`), so a data directory moves between the
//! Go and Rust servers with its classic users intact.

use neo_e2ee::IdentityKey;
use sha1::{Digest, Sha1};

/// The PKCS#8 header of a P-256 key, up to the octet string holding the
/// SEC1 `ECPrivateKey` (Go's encoding: the curve is named in the PKCS#8
/// algorithm, not repeated inside).
const PKCS8_PREFIX: [u8; 29] = [
    0x30, 0x81, 0x87, // SEQUENCE, 135 bytes
    0x02, 0x01, 0x00, // version 0
    0x30, 0x13, // AlgorithmIdentifier
    0x06, 0x07, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01, // id-ecPublicKey
    0x06, 0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07, // prime256v1
    0x04, 0x6d, // OCTET STRING, 109 bytes
];

/// A fresh identity key and its 32-byte private scalar.
pub fn generate() -> Result<(IdentityKey, [u8; 32]), String> {
    loop {
        let mut d = [0u8; 32];
        getrandom::fill(&mut d).map_err(|e| format!("identity: {e}"))?;
        // A scalar of zero or not below the group order is refused; draw
        // again (the odds are about 2^-32).
        if let Ok(k) = IdentityKey::from_bytes(&d) {
            return Ok((k, d));
        }
    }
}

/// The PKCS#8 DER of a key, byte for byte what Go's
/// `x509.MarshalPKCS8PrivateKey` writes for it.
pub fn marshal_pkcs8(key: &IdentityKey, d: &[u8; 32]) -> Vec<u8> {
    let spki = key.public_spki();
    let point = &spki[spki.len() - 65..];
    let mut out = Vec::with_capacity(138);
    out.extend_from_slice(&PKCS8_PREFIX);
    // ECPrivateKey: SEQUENCE { version 1, privateKey, [1] publicKey }.
    out.extend_from_slice(&[0x30, 0x6b, 0x02, 0x01, 0x01, 0x04, 0x20]);
    out.extend_from_slice(d);
    out.extend_from_slice(&[0xa1, 0x44, 0x03, 0x42, 0x00]);
    out.extend_from_slice(point);
    out
}

/// One DER element at `b`: its tag, its content and the bytes after it.
fn der(b: &[u8]) -> Option<(u8, &[u8], &[u8])> {
    let tag = *b.first()?;
    let first = *b.get(1)?;
    let (len, hdr) = if first < 0x80 {
        (usize::from(first), 2)
    } else {
        let n = usize::from(first & 0x7f);
        if n == 0 || n > 3 {
            return None;
        }
        let mut len = 0usize;
        for i in 0..n {
            len = len << 8 | usize::from(*b.get(2 + i)?);
        }
        (len, 2 + n)
    };
    let content = b.get(hdr..hdr.checked_add(len)?)?;
    Some((tag, content, &b[hdr + len..]))
}

/// Reads the key out of a PKCS#8 DER P-256 private key (Go:
/// `x509.ParsePKCS8PrivateKey`, for the one key type the store holds).
pub fn parse_pkcs8(b: &[u8]) -> Result<IdentityKey, String> {
    let bad = || "classic identity: stored key is not a PKCS#8 P-256 key".to_string();
    let (tag, outer, _) = der(b).ok_or_else(bad)?;
    if tag != 0x30 {
        return Err(bad());
    }
    let (tag, version, rest) = der(outer).ok_or_else(bad)?;
    if tag != 0x02 || version != [0] {
        return Err(bad());
    }
    let (tag, alg, rest) = der(rest).ok_or_else(bad)?;
    if tag != 0x30 || alg != &PKCS8_PREFIX[8..27] {
        return Err("classic identity: stored key is not ECDSA P-256".into());
    }
    let (tag, inner, _) = der(rest).ok_or_else(bad)?;
    if tag != 0x04 {
        return Err(bad());
    }
    let (tag, ec, _) = der(inner).ok_or_else(bad)?;
    if tag != 0x30 {
        return Err(bad());
    }
    let (tag, version, rest) = der(ec).ok_or_else(bad)?;
    if tag != 0x02 || version != [1] {
        return Err(bad());
    }
    let (tag, scalar, _) = der(rest).ok_or_else(bad)?;
    if tag != 0x04 || scalar.is_empty() || scalar.len() > 32 {
        return Err(bad());
    }
    let mut d = [0u8; 32];
    d[32 - scalar.len()..].copy_from_slice(scalar);
    IdentityKey::from_bytes(&d).map_err(|e| format!("classic identity: {e:?}"))
}

/// The identity of a client certificate: the hex SHA-1 of its DER, as
/// murmur's certificate hash.
pub fn cert_hash(der: &[u8]) -> String {
    let sum = Sha1::digest(der);
    let mut s = String::with_capacity(40);
    for b in sum {
        s.push_str(&format!("{b:02x}"));
    }
    s
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pkcs8_round_trips_in_gos_layout() {
        let (k, d) = generate().unwrap();
        let der = marshal_pkcs8(&k, &d);
        assert_eq!(der.len(), 138);
        let back = parse_pkcs8(&der).unwrap();
        assert_eq!(back.public_spki(), k.public_spki());
        assert!(parse_pkcs8(&der[..100]).is_err());
        assert!(parse_pkcs8(b"").is_err());
    }

    /// A key Go's `x509.MarshalPKCS8PrivateKey` wrote (scalar 1: the public
    /// key is the curve's generator).
    #[test]
    fn parses_a_go_key() {
        let mut d = [0u8; 32];
        d[31] = 1;
        let k = IdentityKey::from_bytes(&d).unwrap();
        let der = marshal_pkcs8(&k, &d);
        let g = "046b17d1f2e12c4247f8bce6e563a440f277037d812deb33a0f4a13945d898c2964fe342e2fe1a7f9b8ee7eb4a7c0f9e162bce33576b315ececbb6406837bf51f5";
        let point: Vec<u8> = (0..g.len())
            .step_by(2)
            .map(|i| u8::from_str_radix(&g[i..i + 2], 16).unwrap())
            .collect();
        assert_eq!(&der[der.len() - 65..], point.as_slice());
        assert_eq!(parse_pkcs8(&der).unwrap().public_spki(), k.public_spki());
    }

    #[test]
    fn cert_hash_is_hex_sha1() {
        assert_eq!(
            cert_hash(b"abc"),
            "a9993e364706816aba3e25717850c26c9cd0d89d"
        );
    }
}
