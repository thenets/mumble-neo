use aes_gcm::{
    AesGcm,
    aead::{Aead, KeyInit, Payload, consts::U12},
};
use hkdf::Hkdf;
use p256::{
    PublicKey, SecretKey,
    ecdh::diffie_hellman,
    ecdsa::{
        Signature, SigningKey, VerifyingKey,
        signature::{Signer, Verifier},
    },
    elliptic_curve::sec1::ToEncodedPoint,
    pkcs8::DecodePublicKey,
};
use rand_core::{OsRng, RngCore};
use sha2::{Digest, Sha256};
use zeroize::Zeroizing;

use crate::Error;

type Aes256Gcm = AesGcm<aes::Aes256, U12>;

const KEY_TRANSCRIPT_PREFIX: &[u8] = b"mumble-neo/1 e2ee-key\0";
const WRAP_INFO_PREFIX: &[u8] = b"mumble-neo/1 e2ee wrap\0";
const FRAME_INFO_PREFIX: &[u8] = b"mumble-neo/1 e2ee frame\0";
const SENDER_KEY_AAD_PREFIX: &[u8] = b"mumble-neo/1 e2ee sender-key\0";
const AUTH_TRANSCRIPT_PREFIX: &[u8] = b"mumble-neo/1 auth\0";
const P256_SPKI_PREFIX: [u8; 26] = [
    0x30, 0x59, 0x30, 0x13, 0x06, 0x07, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01, 0x06, 0x08, 0x2a,
    0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07, 0x03, 0x42, 0x00,
];

pub const DH_PUBLIC_SIZE: usize = 65;
pub const NONCE_SIZE: usize = 12;
pub const SENDER_KEY_SIZE: usize = 32;
pub const TAG_SIZE: usize = 16;
pub const WRAPPED_SIZE: usize = NONCE_SIZE + SENDER_KEY_SIZE + TAG_SIZE;
pub const BODY_HEADER_SIZE: usize = 8;
pub const MIN_BODY: usize = BODY_HEADER_SIZE + TAG_SIZE;
pub const POSITION_SIZE: usize = 12 + TAG_SIZE;
pub const REPLAY_WINDOW: u32 = 256;

pub const STREAM_NORMAL: u8 = 0;
pub const STREAM_LOOPBACK: u8 = 31;
pub const STREAM_SHARE_AUDIO: u8 = 32;
pub const TYPE_VOICE: u8 = 0;
pub const TYPE_SHARE_AUDIO: u8 = 2;
pub const CONTEXT_NORMAL: u8 = 0;
pub const CONTEXT_SHOUT: u8 = 1;
pub const CONTEXT_WHISPER: u8 = 2;
pub const CONTEXT_LISTEN: u8 = 3;
pub const CONTEXT_LOOPBACK: u8 = 31;

pub fn valid_stream(stream: u32) -> bool {
    stream <= 30 || stream == u32::from(STREAM_SHARE_AUDIO)
}

fn fill_random(bytes: &mut [u8]) -> Result<(), Error> {
    OsRng.try_fill_bytes(bytes).map_err(|_| Error::Randomness)
}

pub(crate) fn random_bytes<const N: usize>() -> Result<[u8; N], Error> {
    let mut bytes = [0; N];
    fill_random(&mut bytes)?;
    Ok(bytes)
}

pub(crate) fn random_sender_key() -> Result<Zeroizing<[u8; SENDER_KEY_SIZE]>, Error> {
    let mut key = Zeroizing::new([0; SENDER_KEY_SIZE]);
    fill_random(key.as_mut())?;
    Ok(key)
}

fn random_secret() -> Result<SecretKey, Error> {
    loop {
        let candidate = random_sender_key()?;
        if let Ok(key) = SecretKey::from_slice(candidate.as_ref()) {
            return Ok(key);
        }
    }
}

/// ECDSA P-256 identity key. A caller may use an external signer instead.
pub struct IdentityKey(SigningKey);

impl IdentityKey {
    pub fn generate() -> Result<Self, Error> {
        Ok(Self(random_secret()?.into()))
    }

    pub fn from_bytes(bytes: &[u8]) -> Result<Self, Error> {
        if bytes.len() != 32 {
            return Err(Error::BadIdentityKey);
        }
        SigningKey::from_slice(bytes)
            .map(Self)
            .map_err(|_| Error::BadIdentityKey)
    }

    pub fn public_spki(&self) -> Vec<u8> {
        [
            P256_SPKI_PREFIX.as_slice(),
            self.0.verifying_key().to_encoded_point(false).as_bytes(),
        ]
        .concat()
    }

    /// Return IEEE P1363 r||s for ECDSA P-256 with SHA-256.
    pub fn sign(&self, transcript: &[u8]) -> Result<[u8; 64], Error> {
        let signature: Signature = self
            .0
            .try_sign(transcript)
            .map_err(|_| Error::SigningFailed)?;
        Ok(signature.to_bytes().into())
    }
}

/// Per-connection ECDH P-256 agreement key.
pub struct AgreementKey(SecretKey);

impl AgreementKey {
    pub fn generate() -> Result<Self, Error> {
        random_secret().map(Self)
    }

    pub fn from_bytes(bytes: &[u8]) -> Result<Self, Error> {
        if bytes.len() != 32 {
            return Err(Error::BadAgreementKey);
        }
        SecretKey::from_slice(bytes)
            .map(Self)
            .map_err(|_| Error::BadAgreementKey)
    }

    pub fn public_bytes(&self) -> [u8; DH_PUBLIC_SIZE] {
        let encoded = self.0.public_key().to_encoded_point(false);
        let mut bytes = [0; DH_PUBLIC_SIZE];
        bytes.copy_from_slice(encoded.as_bytes());
        bytes
    }
}

pub fn fingerprint(identity_spki: &[u8]) -> String {
    use std::fmt::Write as _;

    let mut hex = String::with_capacity(64);
    for byte in Sha256::digest(identity_spki) {
        // Writing into a String is infallible.
        let _ = write!(hex, "{byte:02x}");
    }
    hex
}

/// Normalizes a host or host:port into the signed CONNECT authority.
pub fn normalize_authority(authority: &str) -> String {
    let (host, port) = match authority.rsplit_once(':') {
        Some((host, port)) if host.starts_with('[') && host.ends_with(']') => {
            (&host[1..host.len() - 1], port)
        }
        Some((host, port)) if !host.contains([':', '[', ']']) && !port.contains(['[', ']']) => {
            (host, port)
        }
        _ => (
            authority
                .strip_prefix('[')
                .and_then(|host| host.strip_suffix(']'))
                .unwrap_or(authority),
            "443",
        ),
    };
    let port = if port.is_empty() { "443" } else { port };
    let numeric = port.parse::<u16>().ok().map(|port| port.to_string());
    let port = numeric.as_deref().unwrap_or(port);
    let host = host.to_lowercase();
    if host.contains(':') {
        format!("[{host}]:{port}")
    } else {
        format!("{host}:{port}")
    }
}

/// Builds the handshake transcript for an already-normalized authority.
pub fn auth_transcript(authority: &str, challenge: &[u8], server_id: &[u8]) -> Vec<u8> {
    let mut transcript = Vec::with_capacity(
        AUTH_TRANSCRIPT_PREFIX.len() + 10 + authority.len() + challenge.len() + server_id.len(),
    );
    transcript.extend_from_slice(AUTH_TRANSCRIPT_PREFIX);
    let mut len = authority.len();
    while len >= 128 {
        transcript.push(len as u8 | 0x80);
        len >>= 7;
    }
    transcript.push(len as u8);
    transcript.extend_from_slice(authority.as_bytes());
    transcript.extend_from_slice(challenge);
    transcript.extend_from_slice(server_id);
    transcript
}

pub fn key_transcript(server_id: &[u8], identity_spki: &[u8], dh_public: &[u8]) -> Vec<u8> {
    let hash = Sha256::digest(identity_spki);
    [KEY_TRANSCRIPT_PREFIX, server_id, hash.as_ref(), dh_public].concat()
}

pub fn verify_signature(
    identity_spki: &[u8],
    transcript: &[u8],
    signature: &[u8],
) -> Result<(), Error> {
    if identity_spki.len() != 91 || !identity_spki.starts_with(&P256_SPKI_PREFIX) {
        return Err(Error::BadIdentityKey);
    }
    let public =
        PublicKey::from_public_key_der(identity_spki).map_err(|_| Error::BadIdentityKey)?;
    let signature = Signature::from_slice(signature).map_err(|_| Error::BadSignature)?;
    VerifyingKey::from(public)
        .verify(transcript, &signature)
        .map_err(|_| Error::BadSignature)
}

pub fn parse_dh_public(bytes: &[u8]) -> Result<PublicKey, Error> {
    if bytes.len() != DH_PUBLIC_SIZE || bytes[0] != 0x04 {
        return Err(Error::BadAgreementKey);
    }
    PublicKey::from_sec1_bytes(bytes).map_err(|_| Error::BadAgreementKey)
}

pub fn verify_agreement_key(
    identity_spki: &[u8],
    server_id: &[u8],
    dh_public: &[u8],
    signature: &[u8],
) -> Result<(), Error> {
    parse_dh_public(dh_public)?;
    verify_signature(
        identity_spki,
        &key_transcript(server_id, identity_spki, dh_public),
        signature,
    )
}

pub fn wrap_key(
    mine: &AgreementKey,
    peer: &PublicKey,
    sender_public: &[u8],
    recipient_public: &[u8],
) -> Zeroizing<[u8; 32]> {
    let secret = diffie_hellman(mine.0.to_nonzero_scalar(), peer.as_affine());
    derive(
        secret.raw_secret_bytes(),
        &[WRAP_INFO_PREFIX, sender_public, recipient_public],
    )
}

fn derive(input: &[u8], info: &[&[u8]]) -> Zeroizing<[u8; 32]> {
    let mut key = Zeroizing::new([0; 32]);
    Hkdf::<Sha256>::new(None, input)
        .expand_multi_info(info, key.as_mut())
        .expect("32-byte HKDF-SHA256 output fits the RFC 5869 limit");
    key
}

pub fn sender_key_aad(sender: u32, recipient: u32, stream: u8, key_id: u32) -> Vec<u8> {
    [
        SENDER_KEY_AAD_PREFIX,
        &sender.to_be_bytes(),
        &recipient.to_be_bytes(),
        &[stream],
        &key_id.to_be_bytes(),
    ]
    .concat()
}

#[derive(Clone, Copy)]
pub struct KeyContext {
    pub sender: u32,
    pub recipient: u32,
    pub stream: u8,
    pub key_id: u32,
}

impl KeyContext {
    fn aad(&self) -> Vec<u8> {
        sender_key_aad(self.sender, self.recipient, self.stream, self.key_id)
    }
}

pub fn wrap(
    wrap_key: &[u8; 32],
    nonce: &[u8; NONCE_SIZE],
    sender_key: &[u8; SENDER_KEY_SIZE],
    context: KeyContext,
) -> Result<[u8; WRAPPED_SIZE], Error> {
    let cipher = Aes256Gcm::new(wrap_key.into());
    let ciphertext = encrypt(&cipher, nonce, sender_key, &context.aad())?;
    let mut wrapped = [0; WRAPPED_SIZE];
    wrapped[..NONCE_SIZE].copy_from_slice(nonce);
    wrapped[NONCE_SIZE..].copy_from_slice(&ciphertext);
    Ok(wrapped)
}

pub fn unwrap(
    wrap_key: &[u8; 32],
    wrapped: &[u8],
    context: KeyContext,
) -> Result<Zeroizing<[u8; SENDER_KEY_SIZE]>, Error> {
    let wrapped: &[u8; WRAPPED_SIZE] = wrapped.try_into().map_err(|_| Error::BadWrapped)?;
    let (nonce, body) = wrapped.split_at(NONCE_SIZE);
    let cipher = Aes256Gcm::new(wrap_key.into());
    let raw = Zeroizing::new(decrypt(&cipher, nonce, body, &context.aad())?);
    let mut sender_key = Zeroizing::new([0; SENDER_KEY_SIZE]);
    sender_key.copy_from_slice(&raw);
    Ok(sender_key)
}

pub fn frame_key(
    sender_key: &[u8; SENDER_KEY_SIZE],
    sender: u32,
    stream: u8,
    key_id: u32,
) -> Zeroizing<[u8; 32]> {
    derive(
        sender_key,
        &[
            FRAME_INFO_PREFIX,
            &sender.to_be_bytes(),
            &[stream],
            &key_id.to_be_bytes(),
        ],
    )
}

pub fn frame_nonce(domain: u8, key_id: u32, counter: u32) -> [u8; NONCE_SIZE] {
    let mut nonce = [0; NONCE_SIZE];
    nonce[0] = domain;
    nonce[4..8].copy_from_slice(&key_id.to_be_bytes());
    nonce[8..].copy_from_slice(&counter.to_be_bytes());
    nonce
}

#[derive(Clone, Copy)]
pub struct FrameHeader {
    pub frame_type: u8,
    pub terminator: bool,
    pub sender: u32,
    pub seq: u16,
}

pub fn frame_aad(header: FrameHeader, key_id: u32, counter: u32) -> [u8; 15] {
    let mut aad = [0; 15];
    aad[0] = header.frame_type << 4 | u8::from(header.terminator);
    aad[1..5].copy_from_slice(&header.sender.to_be_bytes());
    aad[5..7].copy_from_slice(&header.seq.to_be_bytes());
    aad[7..11].copy_from_slice(&key_id.to_be_bytes());
    aad[11..].copy_from_slice(&counter.to_be_bytes());
    aad
}

#[derive(Clone, Debug, PartialEq)]
pub struct Sealed {
    pub body: Vec<u8>,
    pub pos: Option<[u8; POSITION_SIZE]>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Plaintext {
    pub opus: Vec<u8>,
    pub pos: Option<[f32; 3]>,
}

pub fn seal_frame(
    key: &[u8; 32],
    header: FrameHeader,
    key_id: u32,
    counter: u32,
    opus: &[u8],
    position: Option<[f32; 3]>,
) -> Result<Sealed, Error> {
    let cipher = Aes256Gcm::new(key.into());
    let aad = frame_aad(header, key_id, counter);
    let ciphertext = encrypt(&cipher, &frame_nonce(0, key_id, counter), opus, &aad)?;
    let mut body = Vec::with_capacity(BODY_HEADER_SIZE + ciphertext.len());
    body.extend_from_slice(&key_id.to_be_bytes());
    body.extend_from_slice(&counter.to_be_bytes());
    body.extend_from_slice(&ciphertext);
    let pos = position
        .map(|position| {
            let mut plaintext = [0; 12];
            for (slot, value) in plaintext.as_chunks_mut::<4>().0.iter_mut().zip(position) {
                *slot = value.to_le_bytes();
            }
            let ciphertext = encrypt(&cipher, &frame_nonce(1, key_id, counter), &plaintext, &aad)?;
            ciphertext.try_into().map_err(|_| Error::Authentication)
        })
        .transpose()?;
    Ok(Sealed { body, pos })
}

pub fn body_key(body: &[u8]) -> Result<(u32, u32), Error> {
    let [a, b, c, d, e, f, g, h, ..] = body else {
        return Err(Error::ShortBody);
    };
    if body.len() < MIN_BODY {
        return Err(Error::ShortBody);
    }
    Ok((
        u32::from_be_bytes([*a, *b, *c, *d]),
        u32::from_be_bytes([*e, *f, *g, *h]),
    ))
}

pub fn open_frame(
    key: &[u8; 32],
    header: FrameHeader,
    body: &[u8],
    position: Option<&[u8]>,
) -> Result<Plaintext, Error> {
    let (key_id, counter) = body_key(body)?;
    let cipher = Aes256Gcm::new(key.into());
    let aad = frame_aad(header, key_id, counter);
    let opus = decrypt(
        &cipher,
        &frame_nonce(0, key_id, counter),
        &body[BODY_HEADER_SIZE..],
        &aad,
    )?;
    let pos = position
        .map(|position| {
            if position.len() != POSITION_SIZE {
                return Err(Error::Authentication);
            }
            let plaintext = decrypt(&cipher, &frame_nonce(1, key_id, counter), position, &aad)?;
            let mut values = [0.0; 3];
            for (value, bytes) in values.iter_mut().zip(plaintext.as_chunks::<4>().0) {
                *value = f32::from_le_bytes(*bytes);
            }
            Ok(values)
        })
        .transpose()?;
    Ok(Plaintext { opus, pos })
}

fn encrypt(
    cipher: &Aes256Gcm,
    nonce: &[u8],
    plaintext: &[u8],
    aad: &[u8],
) -> Result<Vec<u8>, Error> {
    cipher
        .encrypt(
            nonce.into(),
            Payload {
                msg: plaintext,
                aad,
            },
        )
        .map_err(|_| Error::Authentication)
}

fn decrypt(
    cipher: &Aes256Gcm,
    nonce: &[u8],
    ciphertext: &[u8],
    aad: &[u8],
) -> Result<Vec<u8>, Error> {
    cipher
        .decrypt(
            nonce.into(),
            Payload {
                msg: ciphertext,
                aad,
            },
        )
        .map_err(|_| Error::Authentication)
}

#[derive(Default)]
pub struct Replay {
    max: Option<u32>,
    bits: [u64; 4],
}

impl Replay {
    pub fn check(&self, counter: u32) -> bool {
        let Some(distance) = self.max.and_then(|max| max.checked_sub(counter)) else {
            return true;
        };
        distance < REPLAY_WINDOW && self.bits[distance as usize / 64] & (1 << (distance % 64)) == 0
    }

    /// Records a counter after its frame has authenticated.
    pub fn accept(&mut self, counter: u32) {
        let Some(max) = self.max else {
            self.max = Some(counter);
            self.bits[0] = 1;
            return;
        };
        if let Some(distance) = max.checked_sub(counter) {
            if distance < REPLAY_WINDOW {
                self.bits[distance as usize / 64] |= 1 << (distance % 64);
            }
            return;
        }
        self.max = Some(counter);
        let shift = counter - max;
        let mut shifted = [0; 4];
        if shift < REPLAY_WINDOW {
            let words = shift as usize / 64;
            let bits = shift % 64;
            for (source, dest) in shifted.iter_mut().skip(words).enumerate() {
                *dest = self.bits[source] << bits;
                if source > 0 && bits > 0 {
                    *dest |= self.bits[source - 1] >> (64 - bits);
                }
            }
        }
        shifted[0] |= 1;
        self.bits = shifted;
    }
}
