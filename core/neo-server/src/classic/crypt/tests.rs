//! Go: cryptstate_test.go, one to one: upstream
//! src/tests/TestCrypt/TestCrypt.cpp (testvectors, authcrypt,
//! xexstarAttack, ivrecovery, reverserecovery, tamper), the OCB2-AES128
//! vectors of draft-krovetz-ocb-00, and Go's own regressions. The fuzz
//! target runs over its seeds and a deterministic spread of inputs.
//!
//! Ported from Mumble's src/tests/TestCrypt/TestCrypt.cpp
//! (<https://github.com/mumble-voip/mumble>): Copyright The Mumble
//! Developers. Used under the BSD 3-Clause licence.

use super::*;

fn hex(s: &str) -> Vec<u8> {
    let s: String = s.chars().filter(|c| !c.is_whitespace()).collect();
    (0..s.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&s[i..i + 2], 16).unwrap())
        .collect()
}

fn block(b: &[u8]) -> Block {
    b.try_into().unwrap()
}

const KEY0TO15: [u8; 16] = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15];
const NONCE_FF: [u8; 16] = [
    0xff, 0xee, 0xdd, 0xcc, 0xbb, 0xaa, 0x99, 0x88, 0x77, 0x66, 0x55, 0x44, 0x33, 0x22, 0x11, 0x00,
];

fn new_state(key: &[u8], eiv: &[u8], div: &[u8]) -> CryptState {
    let mut c = CryptState::default();
    c.set_key(key, eiv, div).unwrap();
    c
}

fn cipher(c: &CryptState) -> &Aes128 {
    c.cipher.as_ref().unwrap()
}

fn enc(c: &mut CryptState, plain: &[u8]) -> Vec<u8> {
    let mut v = Vec::new();
    c.encrypt(&mut v, plain);
    v
}

fn dec(c: &mut CryptState, pkt: &[u8]) -> Result<Vec<u8>, CryptError> {
    let mut v = Vec::new();
    c.decrypt(&mut v, pkt).map(|()| v)
}

/// draft-krovetz-ocb-00 OCB2-AES-128 vectors (no header); the 0-byte and
/// 40-byte ones are upstream's testvectors().
#[test]
fn ocb_vectors() {
    let vectors = [
        ("", "", "BF3108130773AD5EC70EC69E7875A7B0"),
        (
            "0001020304050607",
            "C636B3A868F429BB",
            "A45F5FDEA5C088D1D7C8BE37CABC8C5C",
        ),
        (
            "000102030405060708090A0B0C0D0E0F",
            "52E48F5D19FE2D9869F0C4A4B3D2BE57",
            "F7EE49AE7AA5B5E6645DB6B3966136F9",
        ),
        (
            "000102030405060708090A0B0C0D0E0F1011121314151617",
            "F75D6BC8B4DC8D66B836A2B08B32A636CC579E145D323BEB",
            "A1A50F822819D6E0A216784AC24AC84C",
        ),
        (
            "000102030405060708090A0B0C0D0E0F101112131415161718191A1B1C1D1E1F",
            "F75D6BC8B4DC8D66B836A2B08B32A636CEC3C555037571709DA25E1BB0421A27",
            "09CA6C73F0B5C6C5FD587122D75F2AA3",
        ),
        (
            "000102030405060708090A0B0C0D0E0F101112131415161718191A1B1C1D1E1F2021222324252627",
            "F75D6BC8B4DC8D66B836A2B08B32A6369F1CD3C5228D79FD6C267F5F6AA7B231C7DFB9D59951AE9C",
            "9DB0CDF880F73E3E10D4EB3217766688",
        ),
    ];
    let c = new_state(&KEY0TO15, &KEY0TO15, &KEY0TO15);
    for (p, ct, t) in vectors {
        let (plain, want, want_tag) = (hex(p), hex(ct), hex(t));
        let mut got = vec![0; plain.len()];
        let mut tag = [0u8; 16];
        assert!(
            ocb_encrypt(cipher(&c), &mut got, &plain, &KEY0TO15, &mut tag, true),
            "{} bytes: encrypt reported failure",
            plain.len()
        );
        assert_eq!(
            (&got, &tag[..]),
            (&want, &want_tag[..]),
            "{} bytes",
            plain.len()
        );
        let mut d = vec![0; want.len()];
        let mut dtag = [0u8; 16];
        assert!(ocb_decrypt(cipher(&c), &mut d, &want, &KEY0TO15, &mut dtag));
        assert_eq!((dtag, d), (tag, plain));
    }
}

#[test]
fn times2_times3() {
    let input = block(&hex("80ffffffffffffffffffffffffffff fe"));
    let mut b = input;
    times2(&mut b);
    assert_eq!(b.to_vec(), hex("01ffffffffffffffffffffffffffff7b"));
    let mut b = input;
    times3(&mut b);
    assert_eq!(b.to_vec(), hex("81000000000000000000000000000085"));
}

/// Upstream authcrypt(): every length 0-127 round trips.
#[test]
fn auth_crypt() {
    for n in 0..128usize {
        let c = new_state(&KEY0TO15, &NONCE_FF, &NONCE_FF);
        let src: Vec<u8> = (0..n).map(|i| (i + 1) as u8).collect();
        let mut e = vec![0; n];
        let mut d = vec![0; n];
        let (mut etag, mut dtag) = ([0u8; 16], [0u8; 16]);
        assert!(
            ocb_encrypt(cipher(&c), &mut e, &src, &NONCE_FF, &mut etag, true),
            "len {n}"
        );
        assert!(
            ocb_decrypt(cipher(&c), &mut d, &e, &NONCE_FF, &mut dtag),
            "len {n}"
        );
        assert!(etag == dtag && src == d, "len {n}: round trip mismatch");
    }
}

/// Upstream xexstarAttack(): the forgery of
/// https://eprint.iacr.org/2019/311 section 4.1 is detected on both sides,
/// and the encrypter's fix changes byte 0 instead of failing.
#[test]
fn xex_star_attack() {
    let c = new_state(&KEY0TO15, &NONCE_FF, &NONCE_FF);
    let mut src = vec![0u8; 2 * BLOCK_SIZE];
    src[BLOCK_SIZE - 1] = (BLOCK_SIZE * 8) as u8; // first block: len(second block)
    src[BLOCK_SIZE..].fill(42);
    let mut e = vec![0u8; 2 * BLOCK_SIZE];
    let mut d = vec![0u8; 2 * BLOCK_SIZE];
    let (mut etag, mut dtag) = ([0u8; 16], [0u8; 16]);

    let failed_encrypt = !ocb_encrypt(cipher(&c), &mut e, &src, &NONCE_FF, &mut etag, false);

    // The attack.
    e[BLOCK_SIZE - 1] ^= (BLOCK_SIZE * 8) as u8;
    for i in 0..BLOCK_SIZE {
        etag[i] = src[BLOCK_SIZE + i] ^ e[BLOCK_SIZE + i];
    }
    let failed_decrypt = !ocb_decrypt(
        cipher(&c),
        &mut d[..BLOCK_SIZE],
        &e[..BLOCK_SIZE],
        &NONCE_FF,
        &mut dtag,
    );
    assert_eq!(etag, dtag, "attack not reproduced");
    assert!(failed_encrypt && failed_decrypt, "attack not detected");

    assert!(
        ocb_encrypt(cipher(&c), &mut e, &src, &NONCE_FF, &mut etag, true),
        "encrypt with the fix"
    );
    assert!(
        ocb_decrypt(cipher(&c), &mut d, &e, &NONCE_FF, &mut dtag),
        "decrypt of fixed packet"
    );
    assert_eq!(etag, dtag, "tags differ after the fix");
    assert_eq!((src[0], d[0]), (0, 1));
}

/// An encrypter and a matching decrypter, the encrypter's IV forced to
/// 0x55..., as upstream's ivrecovery and reverserecovery.
fn pair() -> (CryptState, CryptState) {
    let mut e = CryptState::generate().unwrap();
    e.set_encrypt_iv(&[0x55; BLOCK_SIZE]).unwrap();
    let d = new_state(&e.key(), &e.decrypt_iv(), &e.encrypt_iv());
    (e, d)
}

const SECRET: &[u8] = b"abcdefghi\x00";

/// Upstream ivrecovery().
#[test]
fn iv_recovery() {
    let (mut e, mut d) = pair();
    let mut crypted = enc(&mut e, SECRET);
    assert_eq!(dec(&mut d, &crypted).unwrap(), SECRET);
    assert!(dec(&mut d, &crypted).is_err(), "accepted the same IV twice");

    // Recover from lost packets.
    for _ in 0..16 {
        crypted = enc(&mut e, SECRET);
    }
    dec(&mut d, &crypted).expect("after 15 lost");

    // Wraparound.
    for i in 0..128 {
        d.lost = 0;
        for _ in 0..15 {
            crypted = enc(&mut e, SECRET);
        }
        dec(&mut d, &crypted).unwrap_or_else(|err| panic!("round {i}: {err}"));
        assert_eq!(d.lost, 14, "round {i}");
    }
    assert_eq!(
        e.encrypt_iv(),
        d.decrypt_iv(),
        "IVs out of step after wraparound"
    );

    // Wrap too far.
    for _ in 0..257 {
        crypted = enc(&mut e, SECRET);
    }
    assert!(
        dec(&mut d, &crypted).is_err(),
        "accepted a packet 257 ahead"
    );

    // Resync.
    d.set_decrypt_iv(&e.encrypt_iv()).unwrap();
    crypted = enc(&mut e, SECRET);
    dec(&mut d, &crypted).expect("after resync");
}

/// Upstream reverserecovery(): out-of-order packets up to 30 back are
/// accepted, not beyond, and never twice.
#[test]
fn reverse_recovery() {
    let (mut e, mut d) = pair();
    let mut crypted: Vec<Vec<u8>> = (0..128).map(|_| enc(&mut e, SECRET)).collect();
    let mut i = 0;
    while i < 30 {
        dec(&mut d, &crypted[127 - i]).unwrap_or_else(|err| panic!("packet {i} back: {err}"));
        i += 1;
    }
    while i < 128 {
        assert!(
            dec(&mut d, &crypted[127 - i]).is_err(),
            "accepted packet {i} back"
        );
        i += 1;
    }
    for i in 0..30 {
        assert!(
            dec(&mut d, &crypted[127 - i]).is_err(),
            "replay of packet {i} back accepted"
        );
    }

    // Extensive replay test.
    crypted = (0..512).map(|_| enc(&mut e, SECRET)).collect();
    for (i, p) in crypted.iter().enumerate() {
        dec(&mut d, p).unwrap_or_else(|err| panic!("packet {i}: {err}"));
    }
    for (i, p) in crypted.iter().enumerate() {
        assert!(dec(&mut d, p).is_err(), "replay of packet {i} accepted");
    }
}

/// Upstream tamper(): every single-bit flip of the packet's first
/// len(plain) bytes is rejected, and the original still decrypts.
#[test]
fn tamper() {
    let mut c = new_state(&KEY0TO15, &NONCE_FF, &NONCE_FF);
    let msg = b"It was a funky funky town!\x00";
    let mut p = enc(&mut c, msg);
    for i in 0..msg.len() * 8 {
        p[i / 8] ^= 1 << (i % 8);
        assert!(dec(&mut c, &p).is_err(), "bit {i} flipped: accepted");
        p[i / 8] ^= 1 << (i % 8);
    }
    assert_eq!(dec(&mut c, &p).unwrap(), msg);
}

/// Pins the 4-byte header against the OCB primitive.
#[test]
fn packet_layout() {
    let mut c = new_state(&KEY0TO15, &NONCE_FF, &NONCE_FF);
    let plain = b"hello";
    let mut pkt = b"prefix".to_vec();
    c.encrypt(&mut pkt, plain);
    assert!(pkt.starts_with(b"prefix"), "encrypt did not append");
    let pkt = &pkt[6..];
    assert_eq!(pkt.len(), plain.len() + OVERHEAD);
    // The first packet uses the incremented IV (0xff + 1 carries into byte 1).
    let mut iv = NONCE_FF;
    iv[0] = 0x00;
    iv[1] = 0xef;
    assert_eq!(c.encrypt_iv(), iv);
    assert_eq!(pkt[0], iv[0]);
    let mut want = vec![0; plain.len()];
    let mut tag = [0u8; 16];
    ocb_encrypt(cipher(&c), &mut want, plain, &iv, &mut tag, true);
    assert_eq!(&pkt[1..4], &tag[..3]);
    assert_eq!(&pkt[4..], &want[..]);
}

/// The encrypt IV is a little-endian counter over all 16 bytes.
#[test]
fn iv_carry() {
    let mut iv = [0u8; 16];
    iv[..3].fill(0xff);
    let mut e = new_state(&KEY0TO15, &iv, &iv);
    let mut d = new_state(&KEY0TO15, &iv, &iv);
    let p = enc(&mut e, SECRET);
    let mut want = [0u8; 16];
    want[3] = 1;
    assert_eq!(e.encrypt_iv(), want, "IV after carry");
    dec(&mut d, &p).unwrap();
    assert_eq!(
        d.decrypt_iv(),
        e.encrypt_iv(),
        "decrypt IV did not follow the carry"
    );
}

/// Late and lost accounting, including a late packet from before a
/// wraparound of the low byte.
#[test]
fn stats() {
    let (mut e, mut d) = pair();
    let pkts: Vec<Vec<u8>> = (0..6).map(|_| enc(&mut e, SECRET)).collect();
    // Deliver 0, 1, 4 (2 and 3 lost), then 3 late, then 5.
    for i in [0, 1, 4] {
        dec(&mut d, &pkts[i]).unwrap();
    }
    assert_eq!((d.good, d.lost, d.late), (3, 2, 0));
    dec(&mut d, &pkts[3]).unwrap();
    assert_eq!((d.good, d.lost, d.late), (4, 1, 1));
    // Upstream quirk: a lost count of exactly 1 does not go down to 0.
    dec(&mut d, &pkts[2]).unwrap();
    assert_eq!((d.lost, d.late), (1, 2));
    dec(&mut d, &pkts[5]).unwrap();
    assert!(d.last_good.is_some(), "last_good not set");

    // Late across the wrap: put the decrypter just past a 0xff->0x00 step.
    let (mut e, mut d) = pair(); // enc IV 0x55.., so the low byte wraps after 170 packets
    let mut last = Vec::new();
    let mut before_wrap = None;
    for _ in 0..172 {
        let p = enc(&mut e, SECRET);
        if p[0] == 0xff {
            before_wrap = Some(p); // held back
            continue;
        }
        dec(&mut d, &p).unwrap_or_else(|err| panic!("ivbyte {:#x}: {err}", p[0]));
        last = p;
        if last[0] == 0x01 {
            break;
        }
    }
    let before_wrap = before_wrap.expect("setup: nothing before the wrap");
    assert_eq!(last[0], 0x01, "setup");
    dec(&mut d, &before_wrap).expect("late packet from before the wrap");
    assert_eq!(dec(&mut d, &before_wrap), Err(CryptError::Replay));
}

#[test]
fn errors() {
    let mut c = CryptState::default();
    assert_eq!(dec(&mut c, &[0; 10]), Err(CryptError::NoKey));
    assert_eq!(
        c.set_key(&[0; 15], &[0; 16], &[0; 16]),
        Err(CryptError::BadLength)
    );
    let mut c2 = new_state(&KEY0TO15, &NONCE_FF, &NONCE_FF);
    assert_eq!(dec(&mut c2, &[1, 2, 3]), Err(CryptError::Short));
    let mut p = enc(&mut c2, SECRET);
    *p.last_mut().unwrap() ^= 1;
    let mut out = b"x".to_vec();
    assert_eq!(c2.decrypt(&mut out, &p), Err(CryptError::Auth));
    assert_eq!(out, b"x");
    // A failed packet leaves the IV alone: the next good one still decrypts.
    let p = enc(&mut c2, SECRET);
    dec(&mut c2, &p).unwrap();
}

/// Go: FuzzRoundTrip's property (whatever the plaintext and starting IV, a
/// fresh pair round trips it, and a mangled packet never panics) over its
/// seeds and a deterministic spread of lengths, contents and IVs.
#[test]
fn round_trip_any_input() {
    let mut cases: Vec<(Vec<u8>, u8, Vec<u8>)> = vec![
        (Vec::new(), 0, vec![0]),
        (vec![0; 32], 0xff, vec![1, 2, 3]),
        (b"It was a funky funky town!".to_vec(), 7, vec![0; 40]),
    ];
    let mut x = 0x0123_4567_89AB_CDEFu64;
    let mut rnd = move || {
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        x
    };
    for len in 0..80usize {
        for kind in 0..3 {
            let plain: Vec<u8> = (0..len)
                .map(|_| match kind {
                    0 => 0,
                    1 => rnd() as u8,
                    _ => (rnd() % 3 == 0) as u8,
                })
                .collect();
            let junk: Vec<u8> = (0..rnd() % 40).map(|_| rnd() as u8).collect();
            cases.push((plain, rnd() as u8, junk));
        }
    }
    for (plain, iv_low, junk) in cases {
        let mut iv = [0x33u8; BLOCK_SIZE];
        iv[0] = iv_low;
        let mut e = new_state(&KEY0TO15, &iv, &NONCE_FF);
        let mut d = new_state(&KEY0TO15, &NONCE_FF, &iv);
        let p = enc(&mut e, &plain);
        let got = dec(&mut d, &p).expect("decrypt");
        // The XEX* fix flips byte 0 of a second-to-last block that is zero
        // in its first 15 bytes.
        let mut want = plain.clone();
        let n = plain.len();
        if n > BLOCK_SIZE {
            let k = (n - 1) / BLOCK_SIZE * BLOCK_SIZE - BLOCK_SIZE; // second-to-last block
            if all_zero(&plain[k..k + BLOCK_SIZE - 1]) {
                want[k] ^= 1;
            }
        }
        assert_eq!(got, want, "round trip of {} bytes", n);
        let _ = dec(&mut d, &junk);
        let _ = dec(&mut d, &p);
    }
}

/// Regression: a decrypt IV whose byte 1 is zero (1 session in 256, since
/// generate draws IVs at random) must not make fresh packets look like
/// replays. The history starts zeroed, so "never seen" used to read as
/// "seen with byte 1 = 0": in-order packets were safe (no history check
/// there, as upstream), but any gap while byte 1 was still 0 made the next
/// packet a "replay", and every one after it too until byte 0 wrapped: up
/// to 255 packets, five seconds of voice, dropped after a single lost
/// packet.
#[test]
fn second_iv_byte_zero() {
    let key = [7u8; KEY_SIZE];
    let iv = hex("1000 0102 0304 0506 0708 090a 0b0c 0d0e");
    let other = [0u8; BLOCK_SIZE];

    // In order.
    let (mut e, mut d) = (new_state(&key, &iv, &other), new_state(&key, &other, &iv));
    for i in 0..600 {
        let p = enc(&mut e, &[i as u8, 1, 2, 3]);
        dec(&mut d, &p).unwrap_or_else(|err| panic!("in order, packet {i}: {err}"));
    }

    // After a lost packet.
    let (mut e, mut d) = (new_state(&key, &iv, &other), new_state(&key, &other, &iv));
    for i in 0..600 {
        let p = enc(&mut e, &[i as u8, 1, 2, 3]);
        if i == 5 || i == 300 {
            continue; // lost on the way
        }
        dec(&mut d, &p).unwrap_or_else(|err| panic!("after a loss, packet {i}: {err}"));
    }
    assert_eq!(d.lost, 2);

    // A real replay is still refused.
    let (mut e, mut d) = (new_state(&key, &iv, &other), new_state(&key, &other, &iv));
    let pkts: Vec<Vec<u8>> = (0..10).map(|i| enc(&mut e, &[i as u8])).collect();
    for (i, p) in pkts.iter().enumerate() {
        if i == 4 {
            continue; // arrives late, below
        }
        dec(&mut d, p).unwrap_or_else(|err| panic!("packet {i}: {err}"));
    }
    dec(&mut d, &pkts[4]).expect("late packet");
    assert_eq!(
        dec(&mut d, &pkts[4]),
        Err(CryptError::Replay),
        "replayed late packet"
    );
    assert_eq!(
        dec(&mut d, &pkts[7]),
        Err(CryptError::Replay),
        "replayed packet"
    );
}
