use std::{
    collections::BTreeSet,
    time::{Duration, Instant},
};

use zeroize::Zeroizing;

use crate::{
    Error, FrameHeader, KeyContext, STREAM_LOOPBACK, STREAM_SHARE_AUDIO, Sealed, TYPE_SHARE_AUDIO,
    TYPE_VOICE, frame_key, random_bytes, random_sender_key, seal_frame, wrap,
};

use super::{
    Client, MAX_ENTRIES, Outgoing, Pending, RequestMessage, SenderKeyEntry, receive::RxKey,
};

const ANSWERS_PER_SECOND: usize = 10;

#[derive(Default)]
pub(super) struct Stream {
    pub current: Option<u32>,
    next: Option<u32>,
    last_key: Option<Instant>,
}

pub(super) struct TxKey {
    stream: u8,
    raw: Zeroizing<[u8; 32]>,
    frame: Zeroizing<[u8; 32]>,
    pub recipients: BTreeSet<u32>,
    counter: u64,
    acked: bool,
    outstanding: usize,
    refused: bool,
    retry_at: Option<Instant>,
}

impl Client {
    pub fn seal(
        &mut self,
        stream: u8,
        outgoing: Outgoing<'_>,
        now: Instant,
    ) -> Result<Sealed, Error> {
        let sender = self.session().ok_or(Error::NotSynced)?;
        if stream > STREAM_SHARE_AUDIO
            || (stream == STREAM_SHARE_AUDIO && outgoing.frame_type != TYPE_SHARE_AUDIO)
            || (stream != STREAM_SHARE_AUDIO && outgoing.frame_type != TYPE_VOICE)
        {
            return Err(Error::Stream);
        }

        let key_id = self.key_for(stream, now)?;
        let key = self
            .tx
            .get_mut(&key_id)
            .expect("stream references its live key");
        let Ok(counter) = u32::try_from(key.counter) else {
            self.retire_key(key_id);
            return Err(Error::CounterSpent);
        };
        // A failed seal still spends the nonce.
        key.counter += 1;
        let frame = seal_frame(
            &key.frame,
            FrameHeader {
                frame_type: outgoing.frame_type,
                terminator: outgoing.terminator,
                sender,
                seq: outgoing.seq,
            },
            key_id,
            counter,
            outgoing.opus,
            outgoing.pos,
        )?;
        self.stats.frames_sealed += 1;
        Ok(frame)
    }

    fn key_for(&mut self, stream: u8, now: Instant) -> Result<u32, Error> {
        self.retire_excluded_keys(stream);
        let audience = self.eligible(stream).clone();
        let state = self.streams.entry(stream).or_default();
        if let Some(next) = state.next.filter(|id| self.tx[id].acked) {
            let previous = state.current.replace(next);
            state.next = None;
            if let Some(previous) = previous {
                self.retire_key(previous);
            }
        }
        let state = &self.streams[&stream];
        let matches = [state.current, state.next]
            .into_iter()
            .flatten()
            .any(|id| self.tx[&id].recipients == audience);
        let may_rekey = state
            .last_key
            .is_none_or(|last| now.saturating_duration_since(last) >= self.options.min_rekey);
        if !matches && may_rekey {
            self.make_key(stream, audience, now)?;
        }
        let state = self.streams.get_mut(&stream).expect("stream exists");
        if state.current.is_none() {
            state.current = state.next.take();
        }
        state.current.ok_or(Error::Wait)
    }

    pub(super) fn retire_excluded_keys(&mut self, stream: u8) {
        let Some(state) = self.streams.get(&stream) else {
            return;
        };
        let slots = [state.current, state.next];
        if slots == [None, None] {
            return;
        }
        self.eligible(stream);
        for id in slots.into_iter().flatten() {
            if !self.tx[&id].recipients.is_subset(&self.audiences[&stream]) {
                self.retire_key(id);
            }
        }
    }

    fn retire_key(&mut self, id: u32) {
        let Some(key) = self.tx.remove(&id) else {
            return;
        };
        let stream = self.streams.get_mut(&key.stream).expect("stream exists");
        for slot in [&mut stream.current, &mut stream.next] {
            if *slot == Some(id) {
                *slot = None;
            }
        }
        let pending = &mut self.pending;
        self.outbox.retain(|request| {
            if matches!(request.message, RequestMessage::SenderKeys { key_id, .. } if key_id == id)
            {
                pending.remove(&request.id);
                return false;
            }
            true
        });
    }

    fn make_key(
        &mut self,
        stream: u8,
        recipients: BTreeSet<u32>,
        now: Instant,
    ) -> Result<(), Error> {
        let sender = self.session().ok_or(Error::NotSynced)?;
        let key_id = self.next_key_id.ok_or(Error::KeyIdSpent)?;
        let raw = random_sender_key()?;
        let frame = frame_key(&raw, sender, stream, key_id);
        let mut key = TxKey {
            stream,
            raw,
            frame,
            acked: recipients.is_empty(),
            recipients,
            counter: 0,
            outstanding: 0,
            refused: false,
            retry_at: None,
        };
        let entries = self.wrap_entries(key_id, &key)?;
        key.outstanding = self.distribute(key_id, stream, &entries, now);
        if stream == STREAM_LOOPBACK {
            self.add_loopback_key(key_id, RxKey::new(stream, key.frame.clone()), now);
        }
        self.tx.insert(key_id, key);
        self.next_key_id = key_id.checked_add(1);
        let state = self.streams.get_mut(&stream).expect("stream exists");
        state.last_key = Some(now);
        if let Some(previous) = state.next.replace(key_id) {
            self.retire_key(previous);
        }
        self.stats.rekeys += 1;
        Ok(())
    }

    fn wrap_entries(&self, key_id: u32, key: &TxKey) -> Result<Vec<SenderKeyEntry>, Error> {
        key.recipients
            .iter()
            .map(|&session| self.wrap_entry(key_id, key, session))
            .collect()
    }

    fn wrap_entry(&self, key_id: u32, key: &TxKey, session: u32) -> Result<SenderKeyEntry, Error> {
        let sender = self.session().ok_or(Error::NotSynced)?;
        let peer = self
            .peers
            .get(&session)
            .and_then(Option::as_ref)
            .ok_or(Error::Wait)?;
        let nonce = random_bytes()?;
        let wrapped = wrap(
            &peer.to,
            &nonce,
            &key.raw,
            KeyContext {
                sender,
                recipient: session,
                stream: key.stream,
                key_id,
            },
        )?;
        Ok(SenderKeyEntry { session, wrapped })
    }

    fn distribute(
        &mut self,
        key_id: u32,
        stream: u8,
        entries: &[SenderKeyEntry],
        now: Instant,
    ) -> usize {
        let mut sent = 0;
        for chunk in entries.chunks(MAX_ENTRIES) {
            self.enqueue(
                RequestMessage::SenderKeys {
                    stream,
                    key_id,
                    entries: chunk.to_vec(),
                },
                Some(Pending::Distribution {
                    key_id,
                    entries: chunk.len(),
                }),
                now,
            );
            sent += 1;
        }
        sent
    }

    pub(super) fn finish_chunk(&mut self, key_id: u32, entries: usize, ok: bool, now: Instant) {
        if ok {
            self.stats.keys_sent += entries as u64;
        } else {
            self.stats.keys_refused += 1;
        }
        let Some(key) = self.tx.get_mut(&key_id) else {
            return;
        };
        key.outstanding = key.outstanding.saturating_sub(1);
        key.refused |= !ok;
        if key.outstanding == 0 {
            key.acked = !key.refused;
            key.retry_at = key.refused.then(|| now + self.options.retry);
        }
    }

    pub(super) fn retry_distributions(&mut self, now: Instant) {
        let retry: Vec<_> = self
            .tx
            .iter()
            .filter_map(|(&id, key)| {
                key.retry_at
                    .filter(|&due| due <= now)
                    .map(|_| (id, key.stream))
            })
            .collect();
        for (id, stream) in retry {
            self.retire_excluded_keys(stream);
            let Some(key) = self.tx.get(&id) else {
                continue;
            };
            match self.wrap_entries(id, key) {
                Ok(entries) => {
                    let outstanding = self.distribute(id, stream, &entries, now);
                    let key = self.tx.get_mut(&id).expect("key exists");
                    key.retry_at = None;
                    key.outstanding = outstanding;
                    key.refused = false;
                    key.acked = outstanding == 0;
                }
                Err(_) => {
                    self.tx.get_mut(&id).expect("key exists").retry_at =
                        Some(now + self.options.retry);
                }
            }
        }
    }

    pub(super) fn answer_request(&mut self, requester: u32, now: Instant) {
        if !self.roster.users.contains_key(&requester)
            || self
                .answered
                .get(&requester)
                .is_some_and(|&last| now.saturating_duration_since(last) < Duration::from_secs(1))
        {
            return;
        }
        self.answer_times
            .retain(|&time| now.saturating_duration_since(time) < Duration::from_secs(1));
        if self.answer_times.len() >= ANSWERS_PER_SECOND || self.peer(requester).is_none() {
            return;
        }
        self.answer_times.push_back(now);
        self.answered.insert(requester, now);

        let streams: Vec<_> = self.streams.keys().copied().collect();
        for stream in streams {
            if !self.eligible(stream).contains(&requester) {
                continue;
            }
            let state = &self.streams[&stream];
            for id in [state.current, state.next].into_iter().flatten() {
                let key = &self.tx[&id];
                if !key.recipients.contains(&requester) {
                    continue;
                }
                if let Ok(entry) = self.wrap_entry(id, key, requester) {
                    self.enqueue(
                        RequestMessage::SenderKeys {
                            stream,
                            key_id: id,
                            entries: vec![entry],
                        },
                        Some(Pending::Answer),
                        now,
                    );
                }
            }
        }
        self.stats.key_requests_answered += 1;
    }
}
