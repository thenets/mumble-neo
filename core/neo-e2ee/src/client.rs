use std::{
    collections::{BTreeMap, BTreeSet, VecDeque},
    sync::{
        Arc,
        atomic::{AtomicU32, Ordering},
    },
    time::{Duration, Instant},
};

use zeroize::Zeroizing;

use crate::{
    AgreementKey, ChannelState, Error, IdentityKey, Target, UserState, fingerprint, key_transcript,
    parse_dh_public, roster::Roster, verify_agreement_key, wrap_key,
};

mod proto;
mod receive;
mod send;
#[cfg(test)]
mod tests;

pub const MAX_ENTRIES: usize = 1024;
pub const KEYS_PER_STREAM: usize = 4;
pub const HOLD_FRAMES: usize = 64;

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Announcement {
    pub dh_public: Vec<u8>,
    pub signature: Vec<u8>,
    pub identity_spki: Vec<u8>,
}

#[derive(Clone, Copy, Debug)]
pub struct Outgoing<'a> {
    pub frame_type: u8,
    pub seq: u16,
    pub terminator: bool,
    pub opus: &'a [u8],
    pub pos: Option<[f32; 3]>,
}

#[derive(Clone, Debug)]
pub struct Received {
    pub frame_type: u8,
    pub context: u8,
    pub sender: u32,
    pub seq: u16,
    pub terminator: bool,
    pub body: Vec<u8>,
    pub pos: Option<Vec<u8>>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Opened {
    pub frame_type: u8,
    pub context: u8,
    pub sender: u32,
    pub seq: u16,
    pub terminator: bool,
    pub stream: u8,
    pub opus: Vec<u8>,
    pub pos: Option<[f32; 3]>,
}

#[derive(Clone, Debug, PartialEq)]
pub enum OpenStatus {
    Opened(Opened),
    Held,
    Dropped,
}

#[derive(Clone, Debug)]
pub struct SenderKeyEntry {
    pub session: u32,
    pub wrapped: [u8; crate::WRAPPED_SIZE],
}

#[derive(Clone, Debug)]
pub struct Request {
    pub id: u32,
    pub message: RequestMessage,
}

#[derive(Clone, Debug)]
pub enum RequestMessage {
    SenderKeys {
        stream: u8,
        key_id: u32,
        entries: Vec<SenderKeyEntry>,
    },
    KeyRequest {
        session: u32,
    },
    VoiceTarget {
        id: u8,
        targets: Vec<Target>,
    },
}

#[derive(Clone, Debug)]
pub enum ServerEvent {
    Sync {
        session: u32,
    },
    User(UserState),
    UserRemoved {
        session: u32,
    },
    Channel(ChannelState),
    ChannelRemoved {
        channel_id: u32,
    },
    SenderKey {
        sender: u32,
        stream: u32,
        key_id: u32,
        wrapped: Vec<u8>,
    },
    KeyRequest {
        session: u32,
    },
    Result {
        request_id: u32,
        ok: bool,
    },
}

#[derive(Clone, Debug)]
pub struct Options {
    pub min_rekey: Duration,
    pub hold: Duration,
    pub retire: Duration,
    pub request_after: Duration,
    pub retry: Duration,
    pub request_timeout: Duration,
    /// Shared last-issued request ID, initially zero. Every writer uses
    /// wrapping increment and skips the reserved ID zero.
    pub request_ids: Option<Arc<AtomicU32>>,
}

impl Default for Options {
    fn default() -> Self {
        Self {
            min_rekey: Duration::from_millis(100),
            hold: Duration::from_secs(2),
            retire: Duration::from_secs(2),
            request_after: Duration::from_millis(500),
            retry: Duration::from_secs(1),
            request_timeout: Duration::from_secs(10),
            request_ids: None,
        }
    }
}

#[derive(Clone, Debug, Default)]
pub struct Stats {
    pub peers_verified: u64,
    pub peers_failed: u64,
    pub rekeys: u64,
    pub keys_sent: u64,
    pub keys_refused: u64,
    pub keys_received: u64,
    pub keys_rejected: u64,
    pub key_requests_sent: u64,
    pub key_requests_answered: u64,
    pub frames_sealed: u64,
    pub frames_opened: u64,
    pub auth_failed: u64,
    pub replayed: u64,
    pub wrong_context: u64,
    pub bad_packet: u64,
    pub no_key: u64,
    pub held: usize,
    pub streams: BTreeMap<u8, StreamStats>,
}

#[derive(Clone, Copy, Debug)]
pub struct StreamStats {
    pub key_id: u32,
    pub audience: usize,
}

struct Connection {
    dh: AgreementKey,
    public: [u8; crate::DH_PUBLIC_SIZE],
    server_id: [u8; 16],
    session: Option<u32>,
}

struct Peer {
    to: Zeroizing<[u8; 32]>,
    from: Zeroizing<[u8; 32]>,
}

#[derive(Default)]
struct VoiceTarget {
    accepted: Vec<Target>,
    sent: Vec<(u32, Vec<Target>)>,
}

#[derive(Clone, Copy)]
enum Pending {
    Distribution { key_id: u32, entries: usize },
    Answer,
    Target { target_id: u8 },
}

/// One connection's encryption state. A mutable borrow serializes roster,
/// control and audio updates, including counter allocation and retirement.
pub struct Client {
    options: Options,
    connection: Option<Connection>,
    roster: Roster,
    peers: BTreeMap<u32, Option<Peer>>,
    targets: BTreeMap<u8, VoiceTarget>,
    audiences: BTreeMap<u8, BTreeSet<u32>>,
    streams: BTreeMap<u8, send::Stream>,
    tx: BTreeMap<u32, send::TxKey>,
    next_key_id: Option<u32>,
    rx: BTreeMap<u32, receive::RxSender>,
    loopback: BTreeMap<u32, receive::RxKey>,
    answered: BTreeMap<u32, Instant>,
    answer_times: VecDeque<Instant>,
    request_sequence: u32,
    pending: BTreeMap<u32, (Instant, Pending)>,
    outbox: Vec<Request>,
    stats: Stats,
}

impl Default for Client {
    fn default() -> Self {
        Self::new(Options::default())
    }
}

impl Client {
    pub fn new(options: Options) -> Self {
        Self {
            options,
            connection: None,
            roster: Roster::default(),
            peers: BTreeMap::new(),
            targets: BTreeMap::new(),
            audiences: BTreeMap::new(),
            streams: BTreeMap::new(),
            tx: BTreeMap::new(),
            next_key_id: Some(1),
            rx: BTreeMap::new(),
            loopback: BTreeMap::new(),
            answered: BTreeMap::new(),
            answer_times: VecDeque::new(),
            request_sequence: 0,
            pending: BTreeMap::new(),
            outbox: Vec::new(),
            stats: Stats::default(),
        }
    }

    pub fn announce(
        &mut self,
        identity: &IdentityKey,
        server_id: &[u8; 16],
    ) -> Result<Announcement, Error> {
        self.announce_signed(&identity.public_spki(), server_id, |bytes| {
            identity.sign(bytes).map(|signature| signature.to_vec())
        })
    }

    /// Creates a fresh connection agreement key with an externally held
    /// identity. The signer returns a 64-byte P1363 signature.
    pub fn announce_signed(
        &mut self,
        identity_spki: &[u8],
        server_id: &[u8; 16],
        sign: impl FnOnce(&[u8]) -> Result<Vec<u8>, Error>,
    ) -> Result<Announcement, Error> {
        self.announce_with_key(AgreementKey::generate()?, identity_spki, server_id, sign)
    }

    fn announce_with_key(
        &mut self,
        dh: AgreementKey,
        identity_spki: &[u8],
        server_id: &[u8; 16],
        sign: impl FnOnce(&[u8]) -> Result<Vec<u8>, Error>,
    ) -> Result<Announcement, Error> {
        let public = dh.public_bytes();
        let signature = sign(&key_transcript(server_id, identity_spki, &public))?;
        verify_agreement_key(identity_spki, server_id, &public, &signature)?;
        self.reset();
        self.connection = Some(Connection {
            dh,
            public,
            server_id: *server_id,
            session: None,
        });
        Ok(Announcement {
            dh_public: public.to_vec(),
            signature,
            identity_spki: identity_spki.to_vec(),
        })
    }

    /// Drops keys and state for the previous connection.
    pub fn reset(&mut self) {
        let mut stats = std::mem::take(&mut self.stats);
        stats.no_key += stats.held as u64;
        stats.held = 0;
        let sequence = self.request_sequence;
        *self = Self::new(self.options.clone());
        self.stats = stats;
        self.request_sequence = sequence;
    }

    pub fn session(&self) -> Option<u32> {
        self.connection.as_ref()?.session
    }

    pub fn apply(&mut self, event: ServerEvent, now: Instant) -> Vec<Opened> {
        if self.connection.is_none() {
            return Vec::new();
        }
        match event {
            ServerEvent::Sync { session } => {
                let connection = self.connection.as_mut().expect("connection exists");
                // A connection remains pinned to its original session.
                if connection.session.is_none() {
                    connection.session = Some(session);
                    self.roster.self_id = session;
                    self.targets.clear();
                    self.roster_changed();
                }
            }
            ServerEvent::User(state) => {
                let session = state.session;
                if !self.roster.user(state) {
                    self.peers.remove(&session);
                    self.drop_rx(session);
                }
                self.roster_changed();
            }
            ServerEvent::UserRemoved { session } => {
                if self.session() == Some(session) {
                    self.reset();
                    return Vec::new();
                }
                self.roster.users.remove(&session);
                self.peers.remove(&session);
                self.answered.remove(&session);
                self.drop_rx(session);
                self.roster_changed();
            }
            ServerEvent::Channel(state) => {
                self.roster.channel(state);
                self.roster_changed();
            }
            ServerEvent::ChannelRemoved { channel_id } => {
                self.roster.remove_channel(channel_id);
                self.roster_changed();
            }
            ServerEvent::SenderKey {
                sender,
                stream,
                key_id,
                wrapped,
            } if self.session().is_some() => {
                return self.accept_key(sender, stream, key_id, &wrapped, now);
            }
            ServerEvent::KeyRequest { session } if self.session().is_some() => {
                self.answer_request(session, now);
            }
            ServerEvent::Result { request_id, ok } => self.result(request_id, ok, now),
            _ => {}
        }
        Vec::new()
    }

    pub fn drain_requests(&mut self) -> Vec<Request> {
        std::mem::take(&mut self.outbox)
    }

    /// Settles a control request the transport could not enqueue. Sender key
    /// chunks count as refused and can be retried under the normal timers.
    pub fn request_unsent(&mut self, request_id: u32, now: Instant) {
        self.result(request_id, false, now);
    }

    pub fn stats(&self) -> Stats {
        let mut stats = self.stats.clone();
        stats.streams = self
            .streams
            .iter()
            .filter_map(|(&stream, state)| {
                let key = self.tx.get(&state.current?)?;
                Some((
                    stream,
                    StreamStats {
                        key_id: state.current?,
                        audience: key.recipients.len(),
                    },
                ))
            })
            .collect();
        stats
    }

    /// Bridge sessions in this stream's roster audience, for encryption notices.
    pub fn bridged_audience(&self, stream: u8) -> Vec<u32> {
        if self.session().is_none() {
            return Vec::new();
        }
        self.roster
            .audience(stream, self.target_definition(stream))
            .into_iter()
            .filter(|session| self.roster.users[session].bridged)
            .collect()
    }

    pub fn tick(&mut self, now: Instant) {
        if self.connection.is_none() {
            return;
        }
        let expired: Vec<_> = self
            .pending
            .iter()
            .filter_map(|(&id, &(sent, pending))| {
                (now.saturating_duration_since(sent) >= self.options.request_timeout)
                    .then_some((id, pending))
            })
            .collect();
        for (id, pending) in expired {
            self.pending.remove(&id);
            if let Pending::Distribution { key_id, entries } = pending {
                self.finish_chunk(key_id, entries, false, now);
            }
        }
        self.retry_distributions(now);
        self.expire_received(now);
    }

    /// Advances the local audience immediately and queues the server request.
    pub fn set_voice_target(
        &mut self,
        id: u8,
        targets: Vec<Target>,
        now: Instant,
    ) -> Result<u32, Error> {
        let request = self.reserve_request_id();
        self.track_voice_target(id, targets.clone(), request, now)?;
        self.outbox.push(Request {
            id: request,
            message: RequestMessage::VoiceTarget { id, targets },
        });
        Ok(request)
    }

    fn track_voice_target(
        &mut self,
        id: u8,
        targets: Vec<Target>,
        request: u32,
        now: Instant,
    ) -> Result<(), Error> {
        if self.connection.is_none() {
            return Err(Error::NotSynced);
        }
        if !(1..=30).contains(&id) {
            return Err(Error::Stream);
        }
        if request == 0 || self.pending.contains_key(&request) {
            return Err(Error::RequestId);
        }
        self.pending
            .insert(request, (now, Pending::Target { target_id: id }));
        self.targets
            .entry(id)
            .or_default()
            .sent
            .push((request, targets));
        self.target_changed(id);
        Ok(())
    }

    pub fn reserve_request_id(&mut self) -> u32 {
        loop {
            let id = if let Some(sequence) = &self.options.request_ids {
                sequence.fetch_add(1, Ordering::Relaxed).wrapping_add(1)
            } else {
                self.request_sequence = self.request_sequence.wrapping_add(1);
                self.request_sequence
            };
            if id != 0 && !self.pending.contains_key(&id) {
                return id;
            }
        }
    }

    fn enqueue(&mut self, message: RequestMessage, pending: Option<Pending>, now: Instant) -> u32 {
        let id = self.reserve_request_id();
        if let Some(pending) = pending {
            self.pending.insert(id, (now, pending));
        }
        self.outbox.push(Request { id, message });
        id
    }

    fn result(&mut self, request_id: u32, ok: bool, now: Instant) {
        let Some((_, pending)) = self.pending.remove(&request_id) else {
            return;
        };
        match pending {
            Pending::Distribution { key_id, entries } => {
                self.finish_chunk(key_id, entries, ok, now)
            }
            Pending::Answer if ok => self.stats.keys_sent += 1,
            Pending::Answer => {}
            Pending::Target { target_id } => {
                let Some(target) = self.targets.get_mut(&target_id) else {
                    return;
                };
                if let Some(index) = target
                    .sent
                    .iter()
                    .position(|(request, _)| *request == request_id)
                {
                    let (_, definition) = target.sent.remove(index);
                    if ok {
                        target.accepted = definition;
                        target.sent.drain(..index);
                    }
                    self.target_changed(target_id);
                }
            }
        }
    }

    fn roster_changed(&mut self) {
        self.audiences.clear();
        if self.session().is_some() {
            self.eligible(crate::STREAM_NORMAL);
            let streams: Vec<_> = self.streams.keys().copied().collect();
            for stream in streams {
                self.retire_excluded_keys(stream);
            }
        }
    }

    fn target_changed(&mut self, stream: u8) {
        self.audiences.remove(&stream);
        self.retire_excluded_keys(stream);
    }

    fn peer(&mut self, session: u32) -> Option<&Peer> {
        let user = self.roster.users.get(&session)?;
        if user.tainted || user.announcement.is_none() {
            return None;
        }
        if !self.peers.contains_key(&session) {
            let peer = self.verify_peer(session);
            if peer.is_some() {
                self.stats.peers_verified += 1;
            } else {
                self.stats.peers_failed += 1;
            }
            self.peers.insert(session, peer);
        }
        self.peers.get(&session)?.as_ref()
    }

    fn verify_peer(&self, session: u32) -> Option<Peer> {
        let connection = self.connection.as_ref()?;
        let user = self.roster.users.get(&session)?;
        let announcement = user.announcement.as_ref()?;
        if announcement.dh_public == connection.public
            || self.roster.users.iter().any(|(&other, user)| {
                other != session
                    && user
                        .announcement
                        .as_ref()
                        .is_some_and(|key| key.dh_public == announcement.dh_public)
            })
            || user.fingerprint != fingerprint(&announcement.identity_spki)
        {
            return None;
        }
        verify_agreement_key(
            &announcement.identity_spki,
            &connection.server_id,
            &announcement.dh_public,
            &announcement.signature,
        )
        .ok()?;
        let peer = parse_dh_public(&announcement.dh_public).ok()?;
        Some(Peer {
            to: wrap_key(
                &connection.dh,
                &peer,
                &connection.public,
                &announcement.dh_public,
            ),
            from: wrap_key(
                &connection.dh,
                &peer,
                &announcement.dh_public,
                &connection.public,
            ),
        })
    }

    fn eligible(&mut self, stream: u8) -> &BTreeSet<u32> {
        if !self.audiences.contains_key(&stream) {
            let eligible = self
                .roster
                .audience(stream, self.target_definition(stream))
                .into_iter()
                .filter(|&session| self.peer(session).is_some())
                .collect();
            self.audiences.insert(stream, eligible);
        }
        &self.audiences[&stream]
    }

    fn target_definition(&self, stream: u8) -> &[Target] {
        self.targets.get(&stream).map_or(&[], |target| {
            target.sent.last().map_or(&target.accepted, |(_, def)| def)
        })
    }
}
