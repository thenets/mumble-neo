//! Voice across the gateway (Go: `bridge/voice.go`).
//!
//! Classic → neo: a voice packet arrives on UDP (decrypted with the
//! connection's OCB2 key) or in a UDPTunnel frame, in the client's packet
//! format. Its Opus goes through an [`crate::opusnorm::Normaliser`], which
//! turns any packet size the client uses into the 20 ms packets neo
//! receivers take (passing 20 ms packets through untouched); each 20 ms
//! packet is sealed by the e2ee client on the stream of the packet's target
//! (0, a voice target 1-30, or 31 for loopback) and sent as a neo voice
//! datagram, numbered in 10 ms units (+2 per frame, docs/protocol.md
//! section 5). The end of a talk spurt (the terminator flag, or silence for
//! [`SPURT_TIMEOUT`]) flushes the normaliser and sends neo's terminator
//! twice, 20 ms apart.
//!
//! Neo → classic: a voice datagram (or a frame on the voice fallback
//! stream) is opened by the e2ee client, and its Opus goes to the classic
//! client unchanged (Mumble plays 20 ms packets), with the context mapped
//! to Mumble's and a frame number kept increasing per sender, over UDP when
//! the client's UDP works or through the tunnel otherwise.

use std::sync::Arc;
use std::sync::atomic::Ordering;
use std::time::{Duration, Instant};

use neo_e2ee::{OpenStatus, Opened, Outgoing, Received};
use tokio::io::{AsyncRead, AsyncReadExt, BufReader};

use super::conn::{Conn, RxSender};
use super::translate::context_to_mumble;
use super::wire::{self, Audio, Direction, Payload, TARGET_LOOPBACK};
use crate::opusnorm::Normaliser;

/// Ends a classic talk spurt whose terminator was lost.
pub const SPURT_TIMEOUT: Duration = Duration::from_millis(300);

/// The Opus sent in Mumble's terminator packet: a 20 ms mono frame of zero
/// length, which a decoder conceals (a fade to silence). Neo's terminator
/// carries no audio, but Mumble's protobuf format needs some.
const TERMINATOR_OPUS: [u8; 1] = [0xf8];

/// The classic user's outgoing speech, owned by the voice task.
#[derive(Default)]
struct Talker {
    norm: Option<Normaliser>,
    bitrate: i64,
    talking: bool,
    target: u8,
    seq: u16,
}

impl Conn {
    /// Hands a classic voice packet to the voice task; under overload it
    /// is dropped, as a network would.
    pub(crate) fn queue_voice(&self, a: Audio) {
        let _ = self.voice_tx.try_send(a);
    }

    /// Handles a UDPTunnel payload: voice, in the clear. Pings through the
    /// tunnel are not answered (murmur does not either).
    pub(crate) fn tunnel_packet(&self, raw: &[u8]) {
        let format = *self.format.lock().unwrap();
        if let Ok(p) = wire::decode_packet(raw, format, Direction::ToServer)
            && let Payload::Audio(a) = p.payload
        {
            self.queue_voice(a);
        }
    }

    /// Normalises and sends the classic user's speech, one packet at a time
    /// in arrival order (a Normaliser is single-threaded).
    pub(crate) async fn voice_loop(self: Arc<Self>) {
        let Some(mut rx) = self.voice_rx.lock().unwrap().take() else {
            return;
        };
        let mut t = Talker::default();
        loop {
            let idle = async {
                if t.talking {
                    tokio::time::sleep(SPURT_TIMEOUT).await
                } else {
                    std::future::pending().await
                }
            };
            tokio::select! {
                () = self.wait_closed() => return,
                a = rx.recv() => match a {
                    Some(a) => self.talk(&mut t, a).await,
                    None => return,
                },
                () = idle => {
                    if t.talking {
                        self.end_spurt(&mut t).await;
                    }
                }
            }
        }
    }

    async fn talk(self: &Arc<Self>, t: &mut Talker, a: Audio) {
        if a.target_or_context > TARGET_LOOPBACK {
            return;
        }
        let target = a.target_or_context as u8;
        if t.talking && target != t.target {
            self.end_spurt(t).await;
        }
        if a.opus.is_empty() {
            // A legacy terminator without audio.
            if a.terminator && t.talking {
                self.end_spurt(t).await;
            }
            return;
        }
        if !t.talking {
            // A new spurt: re-encode (if this client's packets need it) at
            // the bitrate it sends, within what the router lets through.
            let bps = self.bitrate_of(&a.opus);
            if t.norm.is_none() || bps > t.bitrate * 5 / 4 || bps < t.bitrate * 4 / 5 {
                t.norm = None;
                match Normaliser::new(bps.clamp(0, i64::from(i32::MAX)) as i32) {
                    Ok(n) => {
                        t.norm = Some(n);
                        t.bitrate = bps;
                    }
                    Err(e) => {
                        (self.log)(&format!(
                            "{}classic voice: no Opus normaliser component=mumble-classic remote={} err={:?}",
                            crate::slog::WARN,
                            self.remote,
                            e.0
                        ));
                        return;
                    }
                }
            }
            t.talking = true;
        }
        t.target = target;
        let mut frames = Vec::new();
        if let Some(n) = t.norm.as_mut() {
            // A malformed packet is dropped; a libopus failure resets the
            // stream.
            let _ = n.push(&a.opus, a.frame_number, &mut frames);
        }
        for f in frames {
            self.send_neo(t.target, t.seq, &f, false, a.positions).await;
            t.seq = t.seq.wrapping_add(2);
        }
        if a.terminator {
            self.end_spurt(t).await;
        }
    }

    /// Estimates a classic packet's bitrate (Mumble encodes at a constant
    /// bitrate), capped at what fits the server's bandwidth limit.
    fn bitrate_of(&self, pkt: &[u8]) -> i64 {
        let cap = self.reenc_bps.load(Ordering::SeqCst);
        match crate::opus::duration(pkt) {
            Ok(d) if !d.is_zero() => {
                let bps = ((pkt.len() * 8) as f64 / d.as_secs_f64()) as i64;
                bps.max(8000).min(cap)
            }
            _ => cap,
        }
    }

    /// Flushes the normaliser and sends neo's terminator, twice (the second
    /// copy 20 ms later, against loss), with the next sequence number.
    async fn end_spurt(self: &Arc<Self>, t: &mut Talker) {
        let mut frames = Vec::new();
        if let Some(n) = t.norm.as_mut() {
            n.end(&mut frames);
        }
        for f in frames {
            self.send_neo(t.target, t.seq, &f, false, None).await;
            t.seq = t.seq.wrapping_add(2);
        }
        let (target, seq) = (t.target, t.seq);
        self.send_neo(target, seq, &[], true, None).await;
        let c = self.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(20)).await;
            if !c.is_closed() {
                c.send_neo(target, seq, &[], true, None).await;
            }
        });
        t.seq = t.seq.wrapping_add(2);
        t.talking = false;
    }

    /// Seals one frame and sends it as a neo voice datagram. A frame the
    /// e2ee client may not seal yet (just after someone left) is dropped,
    /// as an encoder's frame would be.
    async fn send_neo(
        &self,
        target: u8,
        seq: u16,
        opus: &[u8],
        terminator: bool,
        pos: Option<[f32; 3]>,
    ) {
        let Some(n) = self.neo.get() else { return };
        let sealed = n.e2.lock().unwrap().seal(
            target,
            Outgoing {
                frame_type: neo_wire::TYPE_VOICE,
                seq,
                terminator,
                opus,
                pos,
            },
            Instant::now(),
        );
        self.pump().await;
        let Ok(sl) = sealed else { return };
        let b = neo_wire::encode_client_voice(&neo_wire::ClientVoice {
            target,
            seq,
            terminator,
            position: sl.pos,
            body: &sl.body,
        });
        let _ = n.pipe.send_datagram(b);
    }

    // ─── neo → classic ──────────────────────────────────────────────────

    pub(crate) async fn datagram_loop(self: Arc<Self>) {
        let n = self.neo.get().expect("joined");
        loop {
            let got = tokio::select! {
                d = n.pipe.receive_datagram() => d,
                () = self.wait_closed() => return,
            };
            let Ok(b) = got else { return };
            self.neo_voice(&b).await;
        }
    }

    /// Serves the server's voice fallback streams (frames too large for a
    /// datagram).
    pub(crate) async fn uni_loop(self: Arc<Self>) {
        let n = self.neo.get().expect("joined");
        loop {
            let got = tokio::select! {
                s = n.pipe.accept_uni() => s,
                () = self.wait_closed() => return,
            };
            let Some(s) = got else { return };
            let c = self.clone();
            tokio::spawn(async move {
                let mut r = BufReader::new(s);
                loop {
                    let body = tokio::select! {
                        b = read_voice_body(&mut r) => b,
                        () = c.wait_closed() => return,
                    };
                    let Ok(body) = body else { return };
                    c.neo_voice(&body).await;
                }
            });
        }
    }

    /// Opens one server-to-client voice datagram.
    pub(crate) async fn neo_voice(&self, b: &[u8]) {
        // Pings are not sent; screen share audio is not bridged.
        if neo_wire::datagram_type(b) != Ok(neo_wire::TYPE_VOICE) {
            return;
        }
        let Ok(v) = neo_wire::parse_server_voice(b) else {
            return;
        };
        let Some(n) = self.neo.get() else { return };
        let r = Received {
            frame_type: neo_wire::TYPE_VOICE,
            context: v.context,
            sender: v.sender,
            seq: v.seq,
            terminator: v.terminator,
            body: v.body.to_vec(),
            pos: v.position.map(|p| p.to_vec()),
        };
        let st = n.e2.lock().unwrap().open(r, Instant::now());
        self.pump().await;
        if let OpenStatus::Opened(o) = st {
            self.deliver(o).await;
        }
    }

    /// Sends one opened neo frame to the classic client.
    pub(crate) async fn deliver(&self, o: Opened) {
        if o.frame_type != neo_wire::TYPE_VOICE {
            return;
        }
        let frame = {
            let mut rx = self.rx.lock().unwrap();
            let s = rx.entry(o.sender).or_insert_with(RxSender::default);
            if o.terminator && s.ended_at(o.seq) {
                return; // the terminator's second copy
            }
            let f = s.advance(o.seq);
            s.set_ended(o.terminator);
            f
        };
        let a = Audio {
            target_or_context: context_to_mumble(o.context),
            sender: o.sender,
            frame_number: frame,
            opus: if o.opus.is_empty() {
                TERMINATOR_OPUS.to_vec()
            } else {
                o.opus
            },
            terminator: o.terminator,
            positions: o.pos,
            volume_adjustment: 0.0,
        };
        let format = *self.format.lock().unwrap();
        let mut pkt = Vec::new();
        if wire::append_audio(&mut pkt, format, Direction::ToClient, &a).is_err() {
            return;
        }
        self.send_voice(&pkt).await;
    }

    /// Sends a voice packet over UDP when the client's UDP works, else
    /// through the TCP tunnel.
    pub(crate) async fn send_voice(&self, pkt: &[u8]) {
        let (addr, tunnel) = {
            let s = self.udp_state.lock().unwrap();
            (s.addr, s.tunnel)
        };
        if let (Some(addr), false, Some(u)) = (addr, tunnel, &self.udp) {
            let mut out = Vec::with_capacity(pkt.len() + super::crypt::OVERHEAD);
            if let Some(cs) = self.crypt.lock().unwrap().state.as_mut() {
                cs.encrypt(&mut out, pkt);
            }
            u.send(&out, addr);
            return;
        }
        self.send_tunnel(pkt).await;
    }
}

impl RxSender {
    fn ended_at(&self, seq: u16) -> bool {
        self.ended_flag() && self.last() == seq
    }
}

/// Reads one length-delimited voice body off a fallback stream.
async fn read_voice_body<R: AsyncRead + Unpin>(r: &mut R) -> Result<Vec<u8>, ()> {
    let mut len: u64 = 0;
    for i in 0..10 {
        let b = r.read_u8().await.map_err(|_| ())?;
        len |= u64::from(b & 0x7f) << (7 * i);
        if b & 0x80 == 0 {
            if len == 0 || len > neo_wire::MAX_VOICE_BODY as u64 {
                return Err(());
            }
            let mut body = vec![0u8; len as usize];
            r.read_exact(&mut body).await.map_err(|_| ())?;
            return Ok(body);
        }
    }
    Err(())
}
