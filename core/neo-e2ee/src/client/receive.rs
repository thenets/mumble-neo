use std::{
    collections::{BTreeMap, VecDeque},
    time::{Duration, Instant},
};
use zeroize::Zeroizing;

use crate::{
    CONTEXT_LISTEN, CONTEXT_LOOPBACK, CONTEXT_NORMAL, CONTEXT_SHOUT, CONTEXT_WHISPER, FrameHeader,
    KeyContext, POSITION_SIZE, Replay, STREAM_LOOPBACK, STREAM_NORMAL, STREAM_SHARE_AUDIO,
    TYPE_SHARE_AUDIO, TYPE_VOICE, body_key, frame_key, open_frame, unwrap, valid_stream,
};

use super::{Client, HOLD_FRAMES, KEYS_PER_STREAM, OpenStatus, Opened, Received, RequestMessage};

const FORGOTTEN_IDS: usize = 64;
const REQUEST_INTERVAL: Duration = Duration::from_secs(2);
const MAX_OPUS_BYTES: usize = 1275;

pub(super) struct RxKey {
    stream: u8,
    frame: Zeroizing<[u8; 32]>,
    replay: Replay,
    retired: Option<Instant>,
}

impl RxKey {
    pub(super) fn new(stream: u8, frame: Zeroizing<[u8; 32]>) -> Self {
        Self {
            stream,
            frame,
            replay: Replay::default(),
            retired: None,
        }
    }
}

struct Held {
    frame: Received,
    key_id: u32,
    at: Instant,
}

#[derive(Default)]
pub(super) struct RxSender {
    keys: BTreeMap<u32, RxKey>,
    max_by_stream: BTreeMap<u8, u32>,
    forgotten: VecDeque<u32>,
    held: VecDeque<Held>,
    unknown_since: Option<Instant>,
    last_request: Option<Instant>,
}

impl RxSender {
    fn forget(&mut self, key_id: u32) {
        self.keys.remove(&key_id);
        self.forgotten.push_back(key_id);
        if self.forgotten.len() > FORGOTTEN_IDS {
            self.forgotten.pop_front();
        }
    }

    fn install(&mut self, stream: u8, key_id: u32, frame: Zeroizing<[u8; 32]>, now: Instant) {
        self.max_by_stream.insert(stream, key_id);
        for key in self.keys.values_mut().filter(|key| key.stream == stream) {
            key.retired.get_or_insert(now);
        }
        self.keys.insert(key_id, RxKey::new(stream, frame));
        let count = self
            .keys
            .values()
            .filter(|key| key.stream == stream)
            .count();
        if count > KEYS_PER_STREAM {
            let oldest = self
                .keys
                .iter()
                .find_map(|(&id, key)| (key.stream == stream).then_some(id));
            if let Some(oldest) = oldest {
                self.forget(oldest);
            }
        }
    }
}

impl Client {
    pub(super) fn drop_rx(&mut self, sender: u32) {
        if let Some(rx) = self.rx.remove(&sender) {
            self.stats.held -= rx.held.len();
            self.stats.no_key += rx.held.len() as u64;
        }
    }

    pub(super) fn add_loopback_key(&mut self, key_id: u32, key: RxKey, now: Instant) {
        for key in self.loopback.values_mut() {
            key.retired.get_or_insert(now);
        }
        self.loopback.insert(key_id, key);
        if self.loopback.len() > KEYS_PER_STREAM {
            self.loopback.pop_first();
        }
    }

    pub(super) fn accept_key(
        &mut self,
        sender: u32,
        stream: u32,
        key_id: u32,
        wrapped: &[u8],
        now: Instant,
    ) -> Vec<Opened> {
        let Some((stream, frame)) = self.derive_received_key(sender, stream, key_id, wrapped)
        else {
            self.stats.keys_rejected += 1;
            return Vec::new();
        };
        let rx = self.rx.entry(sender).or_default();
        rx.install(stream, key_id, frame, now);
        self.stats.keys_received += 1;

        let mut waiting = Vec::new();
        let mut expired = 0;
        rx.held.retain(|held| {
            if held.key_id != key_id {
                return true;
            }
            if now.saturating_duration_since(held.at) < self.options.hold {
                waiting.push(held.frame.clone());
            } else {
                expired += 1;
            }
            false
        });
        self.stats.held -= waiting.len() + expired;
        self.stats.no_key += expired as u64;
        if rx.held.is_empty() {
            rx.unknown_since = None;
        }
        waiting
            .into_iter()
            .filter_map(|frame| {
                if let OpenStatus::Opened(opened) = self.open(frame, now) {
                    Some(opened)
                } else {
                    None
                }
            })
            .collect()
    }

    fn derive_received_key(
        &mut self,
        sender: u32,
        stream: u32,
        key_id: u32,
        wrapped: &[u8],
    ) -> Option<(u8, Zeroizing<[u8; 32]>)> {
        let recipient = self.session()?;
        if sender == recipient || key_id == 0 || !valid_stream(stream) {
            return None;
        }
        let stream = stream as u8;
        if self.rx.get(&sender).is_some_and(|rx| {
            rx.keys.contains_key(&key_id)
                || rx.forgotten.contains(&key_id)
                || rx
                    .max_by_stream
                    .get(&stream)
                    .is_some_and(|&max| key_id <= max)
        }) {
            return None;
        }
        let peer = self.peer(sender)?;
        let raw = unwrap(
            &peer.from,
            wrapped,
            KeyContext {
                sender,
                recipient,
                stream,
                key_id,
            },
        )
        .ok()?;
        Some((stream, frame_key(&raw, sender, stream, key_id)))
    }

    pub fn open(&mut self, frame: Received, now: Instant) -> OpenStatus {
        let Some(me) = self.session() else {
            return OpenStatus::Dropped;
        };
        let Ok((key_id, counter)) = body_key(&frame.body) else {
            self.stats.auth_failed += 1;
            return OpenStatus::Dropped;
        };
        if key_id == 0
            || frame.body.len() > crate::MIN_BODY + MAX_OPUS_BYTES
            || frame
                .pos
                .as_ref()
                .is_some_and(|pos| pos.len() != POSITION_SIZE)
        {
            self.stats.auth_failed += 1;
            return OpenStatus::Dropped;
        }

        let key = if frame.sender == me {
            if frame.frame_type != TYPE_VOICE || frame.context != CONTEXT_LOOPBACK {
                self.stats.wrong_context += 1;
                return OpenStatus::Dropped;
            }
            let Some(key) = self.loopback.get_mut(&key_id) else {
                self.stats.no_key += 1;
                return OpenStatus::Dropped;
            };
            key
        } else {
            if self
                .roster
                .users
                .get(&frame.sender)
                .is_none_or(|u| u.tainted)
            {
                self.stats.no_key += 1;
                return OpenStatus::Dropped;
            }
            let rx = self.rx.entry(frame.sender).or_default();
            if !rx.keys.contains_key(&key_id) {
                if rx.forgotten.contains(&key_id) {
                    self.stats.no_key += 1;
                    return OpenStatus::Dropped;
                }
                if self.peer(frame.sender).is_none() {
                    self.stats.no_key += 1;
                    return OpenStatus::Dropped;
                }
                self.hold(frame, key_id, now);
                return OpenStatus::Held;
            }
            rx.unknown_since = None;
            rx.keys.get_mut(&key_id).expect("known key")
        };

        if !fits(&frame, key.stream) {
            self.stats.wrong_context += 1;
            return OpenStatus::Dropped;
        }
        if key
            .retired
            .is_some_and(|retired| now.saturating_duration_since(retired) > self.options.retire)
        {
            self.stats.no_key += 1;
            return OpenStatus::Dropped;
        }
        if !key.replay.check(counter) {
            self.stats.replayed += 1;
            return OpenStatus::Dropped;
        }
        let Ok(plain) = open_frame(
            &key.frame,
            FrameHeader {
                frame_type: frame.frame_type,
                terminator: frame.terminator,
                sender: frame.sender,
                seq: frame.seq,
            },
            &frame.body,
            frame.pos.as_deref(),
        ) else {
            self.stats.auth_failed += 1;
            return OpenStatus::Dropped;
        };
        // A forged frame must never advance this window.
        key.replay.accept(counter);
        let valid = if frame.terminator {
            plain.opus.is_empty()
        } else {
            is_voice_packet(&plain.opus)
        };
        if !valid {
            self.stats.bad_packet += 1;
            return OpenStatus::Dropped;
        }
        self.stats.frames_opened += 1;
        OpenStatus::Opened(Opened {
            frame_type: frame.frame_type,
            context: frame.context,
            sender: frame.sender,
            seq: frame.seq,
            terminator: frame.terminator,
            stream: key.stream,
            opus: plain.opus,
            pos: plain.pos,
        })
    }

    fn hold(&mut self, frame: Received, key_id: u32, now: Instant) {
        let sender = frame.sender;
        let rx = self.rx.entry(sender).or_default();
        let unknown_since = *rx.unknown_since.get_or_insert(now);
        let request = now.saturating_duration_since(unknown_since) >= self.options.request_after
            && rx
                .last_request
                .is_none_or(|last| now.saturating_duration_since(last) >= REQUEST_INTERVAL);
        if request {
            rx.last_request = Some(now);
        }
        rx.held.push_back(Held {
            frame,
            key_id,
            at: now,
        });
        self.stats.held += 1;
        if rx.held.len() > HOLD_FRAMES {
            rx.held.pop_front();
            self.stats.held -= 1;
            self.stats.no_key += 1;
        }
        if request {
            self.stats.key_requests_sent += 1;
            self.enqueue(RequestMessage::KeyRequest { session: sender }, None, now);
        }
    }

    pub(super) fn expire_received(&mut self, now: Instant) {
        for rx in self.rx.values_mut() {
            let held = rx.held.len();
            rx.held
                .retain(|frame| now.saturating_duration_since(frame.at) < self.options.hold);
            let expired = held - rx.held.len();
            self.stats.held -= expired;
            self.stats.no_key += expired as u64;
            let stale: Vec<_> = rx
                .keys
                .iter()
                .filter_map(|(&id, key)| {
                    key.retired
                        .filter(|&time| now.saturating_duration_since(time) > self.options.retire)
                        .map(|_| id)
                })
                .collect();
            for id in stale {
                rx.forget(id);
            }
        }
        self.loopback.retain(|_, key| {
            key.retired
                .is_none_or(|time| now.saturating_duration_since(time) <= self.options.retire)
        });
    }
}

fn fits(frame: &Received, stream: u8) -> bool {
    if stream == STREAM_SHARE_AUDIO {
        return frame.frame_type == TYPE_SHARE_AUDIO;
    }
    if frame.frame_type != TYPE_VOICE {
        return false;
    }
    match stream {
        STREAM_NORMAL => matches!(frame.context, CONTEXT_NORMAL | CONTEXT_LISTEN),
        STREAM_LOOPBACK => frame.context == CONTEXT_LOOPBACK,
        _ => matches!(
            frame.context,
            CONTEXT_SHOUT | CONTEXT_WHISPER | CONTEXT_LISTEN
        ),
    }
}

fn is_voice_packet(packet: &[u8]) -> bool {
    // RFC 6716 table 2, in tenths of a millisecond.
    const FRAME_TENTHS: [u16; 32] = [
        100, 200, 400, 600, 100, 200, 400, 600, 100, 200, 400, 600, 100, 200, 100, 200, 25, 50,
        100, 200, 25, 50, 100, 200, 25, 50, 100, 200, 25, 50, 100, 200,
    ];
    let [toc, body @ ..] = packet else {
        return false;
    };
    let frames = match toc & 3 {
        0 => 1,
        1 if body.len() % 2 == 0 => 2,
        2 if !body.is_empty() => 2,
        3 if !body.is_empty() => u16::from(body[0] & 0x3f),
        _ => return false,
    };
    frames * FRAME_TENTHS[usize::from(toc >> 3)] == 200
}
