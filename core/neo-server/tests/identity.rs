//! The identity checks the handshake makes (`neo_e2ee::verify_signature`,
//! `verify_agreement_key`, `auth_transcript`, `fingerprint`,
//! `normalize_authority`, as `session.rs` calls them) against the Go
//! reference's own vectors and refusals (`server/internal/identity`:
//! `TestTranscriptBytes`, `TestFingerprint`, `TestWebCryptoVectors`,
//! `TestSignP1363Shape`, `TestVerifyRejects`, `TestParsePublicKeyRejects`,
//! `TestNormalizeAuthority`). No server runs here.

use neo_e2ee::{Error, IdentityKey};

/// The P-256 group order n, big endian.
const N: [u8; 32] = [
    0xff, 0xff, 0xff, 0xff, 0x00, 0x00, 0x00, 0x00, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff,
    0xbc, 0xe6, 0xfa, 0xad, 0xa7, 0x17, 0x9e, 0x84, 0xf3, 0xb9, 0xca, 0xc2, 0xfc, 0x63, 0x25, 0x51,
];

/// The DER of an uncompressed P-256 SubjectPublicKeyInfo up to the point.
const SPKI_PREFIX: [u8; 26] = [
    0x30, 0x59, 0x30, 0x13, 0x06, 0x07, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01, 0x06, 0x08, 0x2a,
    0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07, 0x03, 0x42, 0x00,
];

fn unhex(s: &str) -> Vec<u8> {
    (0..s.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&s[i..i + 2], 16).unwrap())
        .collect()
}

fn hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}

/// a + b or a - b over 32-byte big-endian numbers; None on a carry or
/// borrow out of 256 bits.
fn add(a: &[u8], b: &[u8]) -> Option<Vec<u8>> {
    let mut out = vec![0u8; 32];
    let mut carry = 0u16;
    for i in (0..32).rev() {
        let v = u16::from(a[i]) + u16::from(b[i]) + carry;
        out[i] = v as u8;
        carry = v >> 8;
    }
    (carry == 0).then_some(out)
}

fn sub(a: &[u8], b: &[u8]) -> Vec<u8> {
    let mut out = vec![0u8; 32];
    let mut borrow = 0i16;
    for i in (0..32).rev() {
        let mut v = i16::from(a[i]) - i16::from(b[i]) - borrow;
        borrow = 0;
        if v < 0 {
            v += 256;
            borrow = 1;
        }
        out[i] = v as u8;
    }
    assert_eq!(borrow, 0);
    out
}

/// r || s as an ASN.1 SEQUENCE of two INTEGERs (what `toDER` makes).
fn to_der(sig: &[u8]) -> Vec<u8> {
    let int = |x: &[u8]| {
        let mut v: Vec<u8> = x.iter().copied().skip_while(|b| *b == 0).collect();
        if v.first().is_none_or(|b| b & 0x80 != 0) {
            v.insert(0, 0);
        }
        let mut out = vec![0x02, v.len() as u8];
        out.extend(v);
        out
    };
    let body = [int(&sig[..32]), int(&sig[32..])].concat();
    let mut out = vec![0x30, body.len() as u8];
    out.extend(body);
    out
}

fn concat(a: &[u8], b: &[u8]) -> Vec<u8> {
    [a, b].concat()
}

#[test]
fn the_transcript_and_the_fingerprint_are_gos() {
    let ch = [0xaa; 32];
    let id = [0xbb; 16];
    let want = [b"mumble-neo/1 auth\x00\x03h:1".as_slice(), &ch, &id].concat();
    assert_eq!(neo_e2ee::auth_transcript("h:1", &ch, &id), want);
    assert_eq!(
        neo_e2ee::fingerprint(&[]),
        "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
    );
}

#[test]
fn webcrypto_signatures_verify_and_any_change_is_refused() {
    let path = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../server/internal/identity/testdata/webcrypto_vectors.json"
    );
    let raw = std::fs::read_to_string(path).unwrap();
    let doc: serde_json::Value = serde_json::from_str(&raw).unwrap();
    let vectors = doc["vectors"].as_array().unwrap();
    assert!(!vectors.is_empty());
    let mut high_s = 0;
    for (i, v) in vectors.iter().enumerate() {
        let s = |k: &str| v[k].as_str().unwrap().to_string();
        let (spki, sig) = (unhex(&s("spki")), unhex(&s("signature")));
        let (challenge, server_id) = (unhex(&s("challenge")), unhex(&s("server_id")));
        let tr = neo_e2ee::auth_transcript(&s("authority"), &challenge, &server_id);
        assert_eq!(hex(&tr), s("transcript"), "vector {i}");
        assert_eq!(neo_e2ee::fingerprint(&spki), s("fingerprint"), "vector {i}");
        assert_eq!(sig.len(), 64, "vector {i}");
        assert_eq!(
            neo_e2ee::verify_signature(&spki, &tr, &sig),
            Ok(()),
            "vector {i}"
        );
        if sig[32..] > sub(&N, &sig[32..])[..] {
            high_s += 1;
        }
        let mut bad = tr.clone();
        *bad.last_mut().unwrap() ^= 1;
        assert_eq!(
            neo_e2ee::verify_signature(&spki, &bad, &sig),
            Err(Error::BadSignature),
            "vector {i}: tampered transcript"
        );
        assert_eq!(
            neo_e2ee::verify_signature(&spki, &tr, &to_der(&sig)),
            Err(Error::BadSignature),
            "vector {i}: DER"
        );
        let other = neo_e2ee::auth_transcript(&(s("authority") + "x"), &challenge, &server_id);
        assert!(neo_e2ee::verify_signature(&spki, &other, &sig).is_err());
    }
    // WebCrypto does not normalise s: Go's ecdsa.Verify takes a high s, and
    // so must the port, or such a browser could not join.
    assert!(high_s > 0, "the vectors should include a high-s signature");
}

#[test]
fn signatures_are_p1363_and_both_s_forms_verify() {
    let key = IdentityKey::generate().unwrap();
    let spki = key.public_spki();
    assert_eq!(spki.len(), 91);
    for i in 0..300u16 {
        let tr = i.to_be_bytes();
        let sig = key.sign(&tr).unwrap();
        assert_eq!(
            neo_e2ee::verify_signature(&spki, &tr, &sig),
            Ok(()),
            "sig {i}"
        );
        // (r, n - s) is the same signature with the other s (Go accepts both).
        let flipped = concat(&sig[..32], &sub(&N, &sig[32..]));
        assert_eq!(
            neo_e2ee::verify_signature(&spki, &tr, &flipped),
            Ok(()),
            "sig {i} with n - s"
        );
    }
}

#[test]
fn malformed_signatures_are_refused_like_gos() {
    let key = IdentityKey::generate().unwrap();
    let spki = key.public_spki();
    let tr = b"transcript";
    let sig = key.sign(tr).unwrap().to_vec();
    let (r, s) = (&sig[..32], &sig[32..]);
    let zero = [0u8; 32];
    let mut cases: Vec<(&str, Vec<u8>)> = vec![
        ("empty", vec![]),
        ("short", sig[..63].to_vec()),
        ("long", concat(&sig, &[0])),
        ("der", to_der(&sig)),
        ("zero r", concat(&zero, s)),
        ("zero s", concat(r, &zero)),
        ("r = n", concat(&N, s)),
        ("s = n", concat(r, &N)),
        ("swapped", concat(s, r)),
    ];
    if let Some(s2) = add(s, &N) {
        cases.push(("s + n wrap", concat(r, &s2)));
    }
    if let Some(r2) = add(r, &N) {
        cases.push(("r + n wrap", concat(&r2, s)));
    }
    for (name, bad) in &cases {
        assert_eq!(
            neo_e2ee::verify_signature(&spki, tr, bad),
            Err(Error::BadSignature),
            "{name}"
        );
    }
    let other = IdentityKey::generate().unwrap();
    assert_eq!(
        neo_e2ee::verify_signature(&spki, tr, &other.sign(tr).unwrap()),
        Err(Error::BadSignature),
        "another key's signature"
    );
}

#[test]
fn malformed_identity_keys_are_refused_like_gos() {
    let key = IdentityKey::generate().unwrap();
    let good = key.public_spki();
    assert_eq!(good[..26], SPKI_PREFIX);
    // A P-384 SubjectPublicKeyInfo (id-ecPublicKey, secp384r1, the point).
    let p384_point = rcgen::KeyPair::generate_for(&rcgen::PKCS_ECDSA_P384_SHA384)
        .unwrap()
        .public_key_raw()
        .to_vec();
    assert_eq!(p384_point.len(), 97);
    let p384 = [
        &[
            0x30, 0x76, 0x30, 0x10, 0x06, 0x07, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01, 0x06,
            0x05, 0x2b, 0x81, 0x04, 0x00, 0x22, 0x03, 0x62, 0x00,
        ][..],
        &p384_point,
    ]
    .concat();
    let mut off_curve = good.clone();
    *off_curve.last_mut().unwrap() ^= 1;
    let mut zero_point = good.clone();
    for b in &mut zero_point[27..] {
        *b = 0;
    }
    // The compressed point (0x02 / 0x03 and x) in an otherwise valid SPKI.
    let x = &good[27..59];
    let y_odd = good[90] & 1;
    let mut compressed = vec![
        0x30, 0x39, 0x30, 0x13, 0x06, 0x07, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01, 0x06, 0x08,
        0x2a, 0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07, 0x03, 0x22, 0x00,
    ];
    compressed.push(0x02 | y_odd);
    compressed.extend_from_slice(x);
    let cases: Vec<(&str, Vec<u8>)> = vec![
        ("empty", vec![]),
        ("garbage", b"not a key".to_vec()),
        ("p384", p384),
        ("off curve", off_curve),
        ("zero point", zero_point),
        ("compressed", compressed),
        ("trailing", concat(&good, &[0])),
        ("truncated", good[..good.len() - 1].to_vec()),
        ("raw point", good[26..].to_vec()),
        ("wrong prefix", concat(&[0x05], &good[27..])),
    ];
    let tr = b"x";
    let sig = key.sign(tr).unwrap();
    let dh = neo_e2ee::AgreementKey::generate().unwrap().public_bytes();
    let server_id = [7u8; 16];
    // The honest agreement key verifies, so a refusal below is the key's.
    let dh_sig = key
        .sign(&neo_e2ee::key_transcript(&server_id, &good, &dh))
        .unwrap();
    assert_eq!(
        neo_e2ee::verify_agreement_key(&good, &server_id, &dh, &dh_sig),
        Ok(())
    );
    for (name, spki) in &cases {
        assert_eq!(
            neo_e2ee::verify_signature(spki, tr, &[0; 64]),
            Err(Error::BadIdentityKey),
            "{name}"
        );
        assert_eq!(
            neo_e2ee::verify_signature(spki, tr, &sig),
            Err(Error::BadIdentityKey),
            "{name} with a real signature"
        );
        // The agreement key's signature is checked against the same key.
        assert_eq!(
            neo_e2ee::verify_agreement_key(spki, &server_id, &dh, &dh_sig),
            Err(Error::BadIdentityKey),
            "{name}: agreement key"
        );
    }
}

#[test]
fn the_authority_is_normalised_like_gos() {
    for (input, want) in [
        ("Example.ORG", "example.org:443"),
        ("example.org:443", "example.org:443"),
        ("example.org:08443", "example.org:8443"),
        ("192.168.1.10:8443", "192.168.1.10:8443"),
        ("192.168.1.10", "192.168.1.10:443"),
        ("[::1]:8443", "[::1]:8443"),
        ("[::1]", "[::1]:443"),
        ("[FE80::1]", "[fe80::1]:443"),
        ("localhost:", "localhost:443"),
        ("MiXeD.example:65535", "mixed.example:65535"),
        ("host:notaport", "host:notaport"),
        ("xn--bcher-kva.ch:443", "xn--bcher-kva.ch:443"),
    ] {
        let got = neo_e2ee::normalize_authority(input);
        assert_eq!(got, want, "{input}");
        assert_eq!(neo_e2ee::normalize_authority(&got), want, "{input} twice");
    }
}
