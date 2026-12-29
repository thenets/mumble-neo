//! Mumble's UDP encryption, OCB2-AES128 (Go: `cryptstate`), ported from
//! upstream src/crypto/CryptStateOCB2.cpp (master) so that it interoperates
//! byte for byte with Mumble clients and murmur:
//!
//! - packet = `[ivbyte][tag 3 bytes][ciphertext]`, 4 bytes of overhead,
//!   where ivbyte is the low byte of the 128-bit IV (a little-endian
//!   counter) and the tag is the first three bytes of the OCB2 tag;
//! - the receiver rebuilds the full IV from ivbyte, accepting packets up to
//!   29 behind (late) and any distance ahead (lost), refusing replays with
//!   a 256-entry history, and counting good, late and lost packets;
//! - the counter-measure Mumble added in 1.3.1/1.4 against the 2019 OCB2
//!   attack (<https://eprint.iacr.org/2019/311>, section 9): the encrypter
//!   flips one bit of a plaintext whose second-to-last block is all zero
//!   but for its last byte, and the decrypter refuses a last block equal to
//!   delta in all but its last byte.
//!
//! OCB2 is a weak mode; Mumble keeps it with these mitigations, and so must
//! anything that wants to talk to Mumble.
//!
//! # Who holds which IV
//!
//! One key, two IVs. Each side encrypts with its encrypt IV and decrypts
//! with its decrypt IV, and each side's encrypt IV is the other's decrypt
//! IV. In CryptSetup (upstream Server::msgAuthenticate and
//! MainWindow::msgCryptSetup) the server sends:
//!
//! ```text
//! key          = the key
//! server_nonce = the server's encrypt IV (= the client's decrypt IV)
//! client_nonce = the server's decrypt IV (= the client's encrypt IV)
//! ```
//!
//! so a server calls [`CryptState::generate`] and sends
//! [`CryptState::key`], [`CryptState::encrypt_iv`] as server_nonce and
//! [`CryptState::decrypt_iv`] as client_nonce, and a client calls
//! `set_key(key, client_nonce, server_nonce)`.
//!
//! Resync, when decryption keeps failing (the IVs drifted apart):
//!
//! - client asks: it sends an empty CryptSetup; the server answers with
//!   server_nonce = its encrypt IV; the client calls
//!   [`CryptState::set_decrypt_iv`] with it (and counts `resync`).
//! - server asks: it sends an empty CryptSetup; the client answers with
//!   client_nonce = its encrypt IV; the server calls `set_decrypt_iv` with
//!   it (and counts `resync`).
//!
//! Both sides only ask after 5 s without a good packet, at most every 5 s.
//!
//! A `CryptState` is `&mut` for both directions; a gateway that encrypts
//! and decrypts from different tasks locks around it.
//!
//! Ported from Mumble's src/crypto/CryptStateOCB2.cpp
//! (<https://github.com/mumble-voip/mumble>): Copyright The Mumble
//! Developers. Used under the BSD 3-Clause licence, whose text is in
//! proto/mumble/LICENSE.

use std::fmt;
use std::time::Instant;

use aes::Aes128;
use aes::cipher::{BlockDecrypt, BlockEncrypt, KeyInit};
use subtle::ConstantTimeEq;

/// The AES-128 key length.
pub const KEY_SIZE: usize = 16;
/// The AES block and IV length.
pub const BLOCK_SIZE: usize = 16;
/// How much longer a packet is than its plaintext.
pub const OVERHEAD: usize = 4;

type Block = [u8; BLOCK_SIZE];

/// Why a packet was not decrypted, or a key not set. Every decrypt error
/// means "drop the packet".
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CryptError {
    /// A packet shorter than [`OVERHEAD`].
    Short,
    /// A packet whose IV was already used, or too far behind.
    Replay,
    /// A packet that fails authentication.
    Auth,
    /// Decrypt before a key is set.
    NoKey,
    /// A key or IV of the wrong length.
    BadLength,
    /// The system's random source failed.
    Random,
}

impl fmt::Display for CryptError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            CryptError::Short => "cryptstate: packet too short",
            CryptError::Replay => "cryptstate: replayed or too late",
            CryptError::Auth => "cryptstate: authentication failed",
            CryptError::NoKey => "cryptstate: no key",
            CryptError::BadLength => "cryptstate: key and IVs must be 16 bytes",
            CryptError::Random => "cryptstate: no system randomness",
        })
    }
}

impl std::error::Error for CryptError {}

/// One side's OCB2-AES128 state for a connection: the key, both IVs, the
/// replay history and the packet statistics.
#[derive(Clone)]
pub struct CryptState {
    key: [u8; KEY_SIZE],
    encrypt_iv: Block,
    decrypt_iv: Block,
    // decrypt_history[b] is byte 1 of the last accepted IV whose byte 0 is
    // b, valid only where decrypt_seen[b] is set. Upstream keeps the history
    // alone, zeroed, so "never seen" reads as "seen with byte 1 = 0": with a
    // decrypt IV whose byte 1 is 0 (1 in 256), the first packet after a gap
    // looked like a replay, and so did every later one until byte 0 wrapped.
    decrypt_history: [u8; 256],
    decrypt_seen: [bool; 256],
    cipher: Option<Aes128>,

    /// Packets decrypted.
    pub good: u32,
    /// Packets that arrived after a later one.
    pub late: u32,
    /// The gaps in the IV sequence (minus late arrivals that filled them).
    pub lost: u32,
    /// Maintained by the caller: increment it when a CryptSetup resets the
    /// decrypt IV. These are the numbers Mumble's Ping and UserStats report.
    pub resync: u32,
    /// When the last packet was decrypted (`None` before any).
    pub last_good: Option<Instant>,
}

impl Default for CryptState {
    /// A state without a key ([`CryptState::valid`] is false).
    fn default() -> CryptState {
        CryptState {
            key: [0; KEY_SIZE],
            encrypt_iv: [0; BLOCK_SIZE],
            decrypt_iv: [0; BLOCK_SIZE],
            decrypt_history: [0; 256],
            decrypt_seen: [false; 256],
            cipher: None,
            good: 0,
            late: 0,
            lost: 0,
            resync: 0,
            last_good: None,
        }
    }
}

impl fmt::Debug for CryptState {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        // Never the key.
        f.debug_struct("CryptState")
            .field("valid", &self.valid())
            .field("good", &self.good)
            .field("late", &self.late)
            .field("lost", &self.lost)
            .field("resync", &self.resync)
            .finish_non_exhaustive()
    }
}

impl CryptState {
    /// A state with a random key and random IVs (upstream genKey), as a
    /// server creates for each connection (Go: `New`).
    pub fn generate() -> Result<CryptState, CryptError> {
        let mut b = [0u8; 3 * BLOCK_SIZE];
        getrandom::fill(&mut b).map_err(|_| CryptError::Random)?;
        let mut c = CryptState::default();
        c.set_key(&b[..16], &b[16..32], &b[32..])?;
        Ok(c)
    }

    /// Sets the key and both IVs, as a client does from CryptSetup (see the
    /// module doc for which nonce is which). The replay history and the
    /// statistics are kept, as upstream.
    pub fn set_key(
        &mut self,
        key: &[u8],
        encrypt_iv: &[u8],
        decrypt_iv: &[u8],
    ) -> Result<(), CryptError> {
        if key.len() != KEY_SIZE || encrypt_iv.len() != BLOCK_SIZE || decrypt_iv.len() != BLOCK_SIZE
        {
            return Err(CryptError::BadLength);
        }
        self.key.copy_from_slice(key);
        self.cipher = Some(Aes128::new(&self.key.into()));
        self.encrypt_iv.copy_from_slice(encrypt_iv);
        self.decrypt_iv.copy_from_slice(decrypt_iv);
        Ok(())
    }

    /// Whether a key is set.
    pub fn valid(&self) -> bool {
        self.cipher.is_some()
    }

    /// The key.
    pub fn key(&self) -> [u8; KEY_SIZE] {
        self.key
    }

    /// The current encrypt IV.
    pub fn encrypt_iv(&self) -> [u8; BLOCK_SIZE] {
        self.encrypt_iv
    }

    /// The current decrypt IV.
    pub fn decrypt_iv(&self) -> [u8; BLOCK_SIZE] {
        self.decrypt_iv
    }

    /// Replaces the encrypt IV.
    pub fn set_encrypt_iv(&mut self, iv: &[u8]) -> Result<(), CryptError> {
        self.encrypt_iv = iv.try_into().map_err(|_| CryptError::BadLength)?;
        Ok(())
    }

    /// Replaces the decrypt IV: the resync step, with the nonce the other
    /// side sent in CryptSetup. It does not count `resync`.
    pub fn set_decrypt_iv(&mut self, iv: &[u8]) -> Result<(), CryptError> {
        self.decrypt_iv = iv.try_into().map_err(|_| CryptError::BadLength)?;
        Ok(())
    }

    /// Advances the encrypt IV and appends the packet for `plain`
    /// (`plain.len() + OVERHEAD` bytes) to `dst`.
    ///
    /// # Panics
    ///
    /// Without a key (a programming error).
    pub fn encrypt(&mut self, dst: &mut Vec<u8>, plain: &[u8]) {
        let cipher = self.cipher.as_ref().expect("cryptstate: no key");
        for b in self.encrypt_iv.iter_mut() {
            *b = b.wrapping_add(1);
            if *b != 0 {
                break;
            }
        }
        let start = dst.len();
        dst.resize(start + OVERHEAD + plain.len(), 0);
        let out = &mut dst[start..];
        let mut tag = [0u8; BLOCK_SIZE];
        ocb_encrypt(
            cipher,
            &mut out[OVERHEAD..],
            plain,
            &self.encrypt_iv,
            &mut tag,
            true,
        );
        out[0] = self.encrypt_iv[0];
        out[1..4].copy_from_slice(&tag[..3]);
    }

    /// Authenticates and decrypts `packet`, appending the plaintext to
    /// `dst`, and updates the decrypt IV, the replay history and the
    /// statistics. On error `dst` and the state are unchanged: a rejected
    /// packet leaves no trace.
    pub fn decrypt(&mut self, dst: &mut Vec<u8>, packet: &[u8]) -> Result<(), CryptError> {
        let Some(cipher) = self.cipher.as_ref() else {
            return Err(CryptError::NoKey);
        };
        if packet.len() < OVERHEAD {
            return Err(CryptError::Short);
        }
        let save_iv = self.decrypt_iv;
        let ivbyte = packet[0];
        let mut restore = false;
        let (mut lost, mut late) = (0i64, 0i64);

        let div = &mut self.decrypt_iv;
        if div[0].wrapping_add(1) == ivbyte {
            // In order, as expected.
            if ivbyte > div[0] {
                div[0] = ivbyte;
            } else if ivbyte < div[0] {
                div[0] = ivbyte;
                carry_up(div);
            } else {
                return Err(CryptError::Replay);
            }
        } else {
            // Out of order, or a repeat.
            let mut diff = i32::from(ivbyte) - i32::from(div[0]);
            if diff > 128 {
                diff -= 256;
            } else if diff < -128 {
                diff += 256;
            }
            if ivbyte < div[0] && diff > -30 && diff < 0 {
                // Late packet, no wraparound.
                (late, lost) = (1, -1);
                div[0] = ivbyte;
                restore = true;
            } else if ivbyte > div[0] && diff > -30 && diff < 0 {
                // Late packet from before a wraparound: last was 0x02, here
                // comes 0xff.
                (late, lost) = (1, -1);
                div[0] = ivbyte;
                for b in div[1..].iter_mut() {
                    *b = b.wrapping_sub(1);
                    if *b != 0xff {
                        break;
                    }
                }
                restore = true;
            } else if ivbyte > div[0] && diff > 0 {
                // Lost a few packets, otherwise fine.
                lost = i64::from(ivbyte) - i64::from(div[0]) - 1;
                div[0] = ivbyte;
            } else if ivbyte < div[0] && diff > 0 {
                // Lost a few packets and wrapped around.
                lost = 256 - i64::from(div[0]) + i64::from(ivbyte) - 1;
                div[0] = ivbyte;
                carry_up(div);
            } else {
                return Err(CryptError::Replay);
            }
            let i = usize::from(div[0]);
            if self.decrypt_seen[i] && self.decrypt_history[i] == div[1] {
                self.decrypt_iv = save_iv;
                return Err(CryptError::Replay);
            }
        }

        let iv = self.decrypt_iv;
        let start = dst.len();
        dst.resize(start + packet.len() - OVERHEAD, 0);
        let mut tag = [0u8; BLOCK_SIZE];
        let ok = ocb_decrypt(
            cipher,
            &mut dst[start..],
            &packet[OVERHEAD..],
            &iv,
            &mut tag,
        );
        if !ok || !bool::from(tag[..3].ct_eq(&packet[1..4])) {
            self.decrypt_iv = save_iv;
            dst[start..].fill(0);
            dst.truncate(start);
            return Err(CryptError::Auth);
        }
        self.decrypt_history[usize::from(iv[0])] = iv[1];
        self.decrypt_seen[usize::from(iv[0])] = true;
        if restore {
            self.decrypt_iv = save_iv;
        }

        self.good = self.good.wrapping_add(1);
        // Upstream adds late and lost to unsigned counters, refusing to go
        // below zero; note it keeps a count of exactly 1 when subtracting 1.
        self.late = add_clamped(self.late, late);
        self.lost = add_clamped(self.lost, lost);
        self.last_good = Some(Instant::now());
        Ok(())
    }
}

/// Carries an increment of byte 0 into bytes 1.. of a little-endian IV.
fn carry_up(iv: &mut Block) {
    for b in iv[1..].iter_mut() {
        *b = b.wrapping_add(1);
        if *b != 0 {
            break;
        }
    }
}

fn add_clamped(n: u32, d: i64) -> u32 {
    if d > 0 {
        return n.wrapping_add(d as u32);
    }
    if i64::from(n) > -d {
        return n - (-d) as u32;
    }
    n
}

// OCB2 (Rogaway, draft-krovetz-ocb-00) without associated data, over
// AES-128, as upstream CryptStateOCB2::ocb_encrypt / ocb_decrypt. Blocks
// are 128-bit big-endian numbers for the doubling in GF(2^128).

fn aes_encrypt(c: &Aes128, b: &mut Block) {
    let mut blk = (*b).into();
    c.encrypt_block(&mut blk);
    *b = blk.into();
}

fn aes_decrypt(c: &Aes128, b: &mut Block) {
    let mut blk = (*b).into();
    c.decrypt_block(&mut blk);
    *b = blk.into();
}

fn xor_into(dst: &mut [u8], a: &[u8], b: &[u8]) {
    for ((d, x), y) in dst.iter_mut().zip(a).zip(b) {
        *d = x ^ y;
    }
}

fn xor_assign(dst: &mut [u8], a: &[u8]) {
    for (d, x) in dst.iter_mut().zip(a) {
        *d ^= x;
    }
}

/// Doubles `b` in GF(2^128) (upstream S2).
pub(crate) fn times2(b: &mut Block) {
    let carry = b[0] >> 7;
    for i in 0..BLOCK_SIZE - 1 {
        b[i] = b[i] << 1 | b[i + 1] >> 7;
    }
    b[BLOCK_SIZE - 1] = (b[BLOCK_SIZE - 1] << 1) ^ (carry * 0x87);
}

/// Sets `b` to 3·b (upstream S3).
pub(crate) fn times3(b: &mut Block) {
    let mut d = *b;
    times2(&mut d);
    xor_assign(b, &d);
}

/// The block holding the bit length of the final block.
fn length_block(n: usize) -> Block {
    let mut t = [0u8; BLOCK_SIZE];
    t[8..].copy_from_slice(&(n as u64 * 8).to_be_bytes());
    t
}

fn all_zero(b: &[u8]) -> bool {
    b.iter().fold(0, |acc, x| acc | x) == 0
}

/// Writes the encryption of `plain` to `dst` (same length) and the full tag
/// to `tag`. With `fix_xex_star` (always, but in tests) a plaintext whose
/// second-to-last block is zero in its first 15 bytes gets the low bit of
/// its first byte flipped before encryption, so the receiver sees byte 0 =
/// 1; without it such a plaintext makes this return false (upstream's test
/// hook for the decrypter's check).
pub(crate) fn ocb_encrypt(
    c: &Aes128,
    mut dst: &mut [u8],
    mut plain: &[u8],
    nonce: &Block,
    tag: &mut Block,
    fix_xex_star: bool,
) -> bool {
    let mut delta = *nonce;
    let mut checksum = [0u8; BLOCK_SIZE];
    let mut tmp = [0u8; BLOCK_SIZE];
    let mut ok = true;
    aes_encrypt(c, &mut delta);

    while plain.len() > BLOCK_SIZE {
        // Counter-cryptanalysis of https://eprint.iacr.org/2019/311 section
        // 9: an attack needs the second-to-last block (the last one this
        // loop handles) all zero except its last byte.
        let mut flip = false;
        if plain.len() - BLOCK_SIZE <= BLOCK_SIZE && all_zero(&plain[..BLOCK_SIZE - 1]) {
            if fix_xex_star {
                flip = true;
            } else {
                ok = false;
            }
        }
        times2(&mut delta);
        xor_into(&mut tmp, &delta, &plain[..BLOCK_SIZE]);
        if flip {
            tmp[0] ^= 1;
        }
        aes_encrypt(c, &mut tmp);
        xor_into(&mut dst[..BLOCK_SIZE], &delta, &tmp);
        xor_assign(&mut checksum, &plain[..BLOCK_SIZE]);
        if flip {
            checksum[0] ^= 1;
        }
        plain = &plain[BLOCK_SIZE..];
        dst = &mut dst[BLOCK_SIZE..];
    }

    let n = plain.len();
    times2(&mut delta);
    tmp = length_block(n);
    xor_assign(&mut tmp, &delta);
    let mut pad = tmp;
    aes_encrypt(c, &mut pad);
    tmp[..n].copy_from_slice(plain);
    tmp[n..].copy_from_slice(&pad[n..]);
    xor_assign(&mut checksum, &tmp);
    xor_assign(&mut tmp, &pad);
    dst[..n].copy_from_slice(&tmp[..n]);

    times3(&mut delta);
    xor_into(tag, &delta, &checksum);
    aes_encrypt(c, tag);
    ok
}

/// Writes the decryption of `enc` to `dst` (same length) and the full
/// expected tag to `tag`; the caller compares it with the packet's. It
/// returns false when the final block has the shape of the XEX* attack
/// (equal to delta in its first 15 bytes).
pub(crate) fn ocb_decrypt(
    c: &Aes128,
    mut dst: &mut [u8],
    mut enc: &[u8],
    nonce: &Block,
    tag: &mut Block,
) -> bool {
    let mut delta = *nonce;
    let mut checksum = [0u8; BLOCK_SIZE];
    let mut tmp = [0u8; BLOCK_SIZE];
    let mut ok = true;
    aes_encrypt(c, &mut delta);

    while enc.len() > BLOCK_SIZE {
        times2(&mut delta);
        xor_into(&mut tmp, &delta, &enc[..BLOCK_SIZE]);
        aes_decrypt(c, &mut tmp);
        xor_into(&mut dst[..BLOCK_SIZE], &delta, &tmp);
        xor_assign(&mut checksum, &dst[..BLOCK_SIZE]);
        enc = &enc[BLOCK_SIZE..];
        dst = &mut dst[BLOCK_SIZE..];
    }

    let n = enc.len();
    times2(&mut delta);
    let mut pad = length_block(n);
    xor_assign(&mut pad, &delta);
    aes_encrypt(c, &mut pad);
    tmp = [0u8; BLOCK_SIZE];
    tmp[..n].copy_from_slice(enc);
    xor_assign(&mut tmp, &pad);
    xor_assign(&mut checksum, &tmp);
    dst[..n].copy_from_slice(&tmp[..n]);

    // Counter-cryptanalysis (2019/311 section 9): in an attack the decrypted
    // last block equals delta ^ len(128). Smaller lengths are feasible too,
    // so check the padded block, all of it but the last byte (which the
    // length alone changes).
    if bool::from(tmp[..BLOCK_SIZE - 1].ct_eq(&delta[..BLOCK_SIZE - 1])) {
        ok = false;
    }

    times3(&mut delta);
    xor_into(tag, &delta, &checksum);
    aes_encrypt(c, tag);
    ok
}

#[cfg(test)]
mod tests;
