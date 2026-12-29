//! The gateway's neo handshake (Go: `bridge/neo.go`): Hello, ServerHello,
//! a signed Authenticate with the e2ee announcement, and the join snapshot
//! up to ServerSync, spoken over the control stream of a [`super::pipe`]
//! like any client's.

use neo_e2ee::IdentityKey;
use neo_proto::neo::v1 as npb;
use npb::{client_message, server_message};
use prost::Message as _;
use tokio::io::{AsyncRead, AsyncWrite, AsyncWriteExt};

use crate::session::{FrameError, read_frame};

/// What the neo handshake needs from the classic side (Go: `neoOptions`).
pub struct NeoOptions<'a> {
    pub key: &'a IdentityKey,
    /// Must equal the pipe's authority: it is signed in the transcript.
    pub authority: &'a str,
    pub name: &'a str,
    pub password: &'a str,
    pub tokens: Vec<String>,
    pub client_name: &'a str,
    pub client_version: &'a str,
    pub os: &'a str,
}

/// How a handshake failed.
#[derive(Debug)]
pub enum DialError {
    /// The server refused the join (Go: `RejectError`).
    Reject(npb::Reject),
    /// Anything else: the stream, an unexpected message, the keys.
    Other(String),
}

impl std::fmt::Display for DialError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            DialError::Reject(r) => write!(
                f,
                "bridge: rejected: {} {}",
                npb::RejectReason::try_from(r.reason)
                    .map(|x| x.as_str_name())
                    .unwrap_or("REJECT_REASON_UNSPECIFIED"),
                r.message
            ),
            DialError::Other(e) => f.write_str(e),
        }
    }
}

fn frame_err(e: FrameError) -> DialError {
    DialError::Other(match e {
        FrameError::Eof => "neo: control stream ended".into(),
        FrameError::Truncated => "neo: truncated frame".into(),
        FrameError::TooLarge => "neo: frame too large".into(),
        FrameError::Decode(e) => format!("neo: decode: {e}"),
        FrameError::Io(e) => format!("neo: {e}"),
    })
}

/// Writes one client message as a length-delimited frame.
pub async fn write_client<W: AsyncWrite + Unpin>(
    w: &mut W,
    m: &npb::ClientMessage,
) -> std::io::Result<()> {
    w.write_all(&m.encode_length_delimited_to_vec()).await?;
    w.flush().await
}

async fn read_handshake<R: AsyncRead + Unpin>(r: &mut R) -> Result<npb::ServerMessage, DialError> {
    let sm: npb::ServerMessage = read_frame(r).await.map_err(frame_err)?;
    if let Some(server_message::Msg::Reject(rj)) = sm.msg {
        return Err(DialError::Reject(rj));
    }
    Ok(sm)
}

/// The handshake, up to ServerSync: the ServerHello, the e2ee client's
/// announcement (made by `announce` once the server id is known), and every
/// message of the snapshot, ServerSync last.
pub async fn dial_neo<W, R, A>(
    w: &mut W,
    r: &mut R,
    o: NeoOptions<'_>,
    announce: A,
) -> Result<(npb::ServerHello, Vec<npb::ServerMessage>), DialError>
where
    W: AsyncWrite + Unpin,
    R: AsyncRead + Unpin,
    A: FnOnce(&[u8; 16]) -> Result<npb::E2eeKey, String>,
{
    let hello = npb::ClientMessage {
        req: 0,
        msg: Some(client_message::Msg::Hello(npb::Hello {
            proto_major: 2,
            proto_minor: 0,
            client_name: o.client_name.to_string(),
            client_version: o.client_version.to_string(),
            os: o.os.to_string(),
            max_datagram_size: neo_wire::MAX_VOICE_DATAGRAM as u32,
            capabilities: vec!["e2ee-audio-v1".into()],
        })),
    };
    write_client(w, &hello)
        .await
        .map_err(|e| DialError::Other(e.to_string()))?;
    let sm = read_handshake(r).await?;
    let Some(server_message::Msg::ServerHello(sh)) = sm.msg else {
        return Err(DialError::Other(format!(
            "bridge: expected ServerHello, got {:?}",
            sm.msg
        )));
    };
    let server_id: [u8; 16] = sh
        .server_id
        .as_slice()
        .try_into()
        .map_err(|_| DialError::Other("bridge: server id is not 16 bytes".into()))?;
    let transcript = neo_e2ee::auth_transcript(o.authority, &sh.challenge, &sh.server_id);
    let sig = o
        .key
        .sign(&transcript)
        .map_err(|e| DialError::Other(format!("sign: {e:?}")))?;
    let ek = announce(&server_id).map_err(DialError::Other)?;
    let auth = npb::ClientMessage {
        req: 0,
        msg: Some(client_message::Msg::Authenticate(npb::Authenticate {
            key_type: npb::KeyType::EcdsaP256Sha256 as i32,
            public_key_spki: o.key.public_spki(),
            signature: sig.to_vec(),
            username: o.name.to_string(),
            server_password: o.password.to_string(),
            tokens: o.tokens,
            e2ee_key: Some(ek),
            ..Default::default()
        })),
    };
    write_client(w, &auth)
        .await
        .map_err(|e| DialError::Other(e.to_string()))?;
    let mut sync = Vec::new();
    loop {
        let sm = read_handshake(r).await?;
        let done = matches!(sm.msg, Some(server_message::Msg::ServerSync(_)));
        sync.push(sm);
        if done {
            return Ok((sh, sync));
        }
    }
}
