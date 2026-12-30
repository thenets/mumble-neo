use crate::{Sink, VoiceFrame, mono_ns, net, pb, session::Live};
use neo_e2ee as crypto;
use neo_wire as wire;
use std::{
    sync::{Arc, atomic::Ordering},
    time::{Duration, Instant},
};
use tokio::{sync::mpsc, time::timeout};

impl Live {
    fn flush_keys(&self, client: &mut crypto::Client) {
        for msg in client.drain_messages() {
            let req = msg.req;
            if !self.internal(msg) {
                client.request_unsent(req, Instant::now());
            }
        }
    }
    pub fn tick_crypto(&self) {
        if let Some(client) = self.crypto.lock().unwrap().as_mut() {
            client.tick(Instant::now());
            self.flush_keys(client);
        }
    }
    pub fn apply_crypto(&self, sink: &Arc<dyn Sink>, msg: &pb::ServerMessage) {
        let opened = {
            let mut state = self.crypto.lock().unwrap();
            let Some(client) = state.as_mut() else { return };
            let opened = client.apply_message(msg, Instant::now());
            self.flush_keys(client);
            opened
        };
        for frame in opened {
            deliver(sink, frame, false, mono_ns())
        }
    }
    pub fn send_voice(
        &self,
        target: u8,
        seq: u16,
        flags: u8,
        pos: Option<[f32; 3]>,
        opus: &[u8],
    ) -> i32 {
        let dropped = || {
            self.stats.lock().unwrap().voice_dropped_send += 1;
            -4
        };
        if self.targets.load(Ordering::Acquire) & (1 << target) == 0 {
            return dropped();
        }
        let terminator = flags & 1 != 0;
        let mut crypto = self.crypto.lock().unwrap();
        let sealed;
        let (body, position) = if let Some(client) = crypto.as_mut() {
            let result = client.seal(
                target,
                crypto::Outgoing {
                    frame_type: 0,
                    seq,
                    terminator,
                    opus,
                    pos,
                },
                Instant::now(),
            );
            self.flush_keys(client);
            sealed = match result {
                Ok(value) => value,
                Err(crypto::Error::Wait) => return dropped(),
                Err(crypto::Error::NotSynced) => return -5,
                Err(_) => return -1,
            };
            (sealed.body.as_slice(), sealed.pos)
        } else {
            (opus, None)
        };
        let frame = wire::encode_client_voice(&wire::ClientVoice {
            target,
            seq,
            terminator,
            position,
            body,
        });
        if frame.len() > wire::MAX_VOICE_BODY {
            return -1;
        }
        if self.voice.try_send(frame).is_err() {
            return dropped();
        }
        self.stats.lock().unwrap().voice_sent += 1;
        0
    }
    /// Seals one 20 ms Opus packet as share audio (type 2, stream 32) and
    /// queues it like voice: a datagram, or the 0x03 fallback stream when it
    /// does not fit. It needs end-to-end encryption: the server refuses a
    /// body that is not an encrypted frame.
    pub fn send_share_audio(&self, seq: u16, terminator: bool, opus: &[u8]) -> i32 {
        let dropped = || {
            self.stats.lock().unwrap().voice_dropped_send += 1;
            -4
        };
        let mut crypto = self.crypto.lock().unwrap();
        let Some(client) = crypto.as_mut() else {
            return -5;
        };
        let result = client.seal(
            crypto::STREAM_SHARE_AUDIO,
            crypto::Outgoing {
                frame_type: crypto::TYPE_SHARE_AUDIO,
                seq,
                terminator,
                opus,
                pos: None,
            },
            Instant::now(),
        );
        self.flush_keys(client);
        let sealed = match result {
            Ok(value) => value,
            Err(crypto::Error::Wait) => return dropped(),
            Err(crypto::Error::NotSynced) => return -5,
            Err(_) => return -1,
        };
        drop(crypto);
        let frame = wire::encode_client_share_audio(terminator, seq, &sealed.body);
        if frame.len() > wire::MAX_VOICE_BODY {
            return -1;
        }
        if self.voice.try_send(frame).is_err() {
            return dropped();
        }
        self.stats.lock().unwrap().voice_sent += 1;
        0
    }
    pub async fn write_voice(&self, mut rx: mpsc::Receiver<Vec<u8>>) {
        let mut stream = None;
        while let Some(bytes) = rx.recv().await {
            let len = bytes.len();
            let bytes: bytes::Bytes = bytes.into();
            if len <= self.limit.load(Ordering::Relaxed) as usize {
                match self.session.send_datagram(bytes.clone()) {
                    Ok(()) => {
                        self.stats.lock().unwrap().bytes_sent += len as u64;
                        continue;
                    }
                    Err(net::Error::DatagramTooLarge { .. }) => {}
                    Err(_) => continue,
                }
            }
            let write = async {
                if stream.is_none() {
                    stream = Some(
                        self.session
                            .open_uni(wire::StreamKind::VoiceUp as u8)
                            .await?,
                    )
                }
                net::write_message(stream.as_mut().unwrap(), &bytes).await
            };
            if matches!(timeout(Duration::from_secs(2), write).await, Ok(Ok(()))) {
                let mut stats = self.stats.lock().unwrap();
                stats.bytes_sent += len as u64;
                stats.voice_via_stream += 1;
            } else {
                stream = None
            }
        }
    }
    pub fn receive_voice(&self, sink: &Arc<dyn Sink>, bytes: &[u8], via_stream: bool) {
        let now = mono_ns();
        let mut stats = self.stats.lock().unwrap();
        stats.bytes_received += bytes.len() as u64;
        if let Ok(sent) = wire::parse_ping(bytes) {
            if let Some(rtt) = (now / 1000).checked_sub(sent).filter(|r| *r < 600_000_000) {
                let sample = (rtt / 1000) as u32;
                if stats.rtt_ms == 0 {
                    stats.rtt_ms = sample;
                    stats.rtt_var_ms = sample / 2
                } else {
                    stats.rtt_var_ms = (3 * stats.rtt_var_ms + stats.rtt_ms.abs_diff(sample)) / 4;
                    stats.rtt_ms = (7 * stats.rtt_ms + sample) / 8
                }
            }
            return;
        }
        let frame_type = wire::datagram_type(bytes).unwrap_or(wire::TYPE_VOICE);
        let Ok(frame) = (if frame_type == wire::TYPE_SHARE_AUDIO {
            wire::parse_server_share_audio(bytes)
        } else {
            wire::parse_server_voice(bytes)
        }) else {
            return;
        };
        stats.voice_received += 1;
        if via_stream {
            stats.voice_via_stream += 1
        } else {
            self.datagrams.fetch_add(1, Ordering::Relaxed);
        }
        drop(stats);
        let opened = {
            let mut state = self.crypto.lock().unwrap();
            if let Some(client) = state.as_mut() {
                let result = client.open(
                    crypto::Received {
                        frame_type,
                        context: frame.context,
                        sender: frame.sender,
                        seq: frame.seq,
                        terminator: frame.terminator,
                        body: frame.body.to_vec(),
                        pos: frame.position.map(|p| p.to_vec()),
                    },
                    Instant::now(),
                );
                self.flush_keys(client);
                match result {
                    crypto::OpenStatus::Opened(opened) => opened,
                    crypto::OpenStatus::Held => return,
                    crypto::OpenStatus::Dropped => {
                        self.stats.lock().unwrap().voice_undecryptable += 1;
                        return;
                    }
                }
            } else {
                crypto::Opened {
                    frame_type,
                    context: frame.context,
                    sender: frame.sender,
                    seq: frame.seq,
                    terminator: frame.terminator,
                    stream: 0,
                    opus: frame.body.to_vec(),
                    pos: None,
                }
            }
        };
        deliver(sink, opened, via_stream, now);
    }
}

fn deliver(sink: &Arc<dyn Sink>, frame: crypto::Opened, via_stream: bool, recv_mono_ns: u64) {
    let share = frame.frame_type == wire::TYPE_SHARE_AUDIO;
    if frame.frame_type != wire::TYPE_VOICE && !share {
        return;
    }
    let frame = VoiceFrame {
        sender: frame.sender,
        context: frame.context,
        seq: frame.seq,
        flags: u8::from(frame.terminator) | (u8::from(frame.pos.is_some()) << 1),
        pos: frame.pos,
        opus: frame.opus,
        via_stream,
        recv_mono_ns,
    };
    if share {
        sink.share_audio(frame)
    } else {
        sink.voice(frame)
    }
}
