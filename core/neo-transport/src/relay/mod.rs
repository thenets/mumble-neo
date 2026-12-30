use std::{
    collections::{BTreeMap, VecDeque},
    io,
    ops::Bound::{Excluded, Unbounded},
    sync::{Arc, Mutex},
    task::Waker,
    time::Duration,
};

use async_trait::async_trait;
use bytes::{Bytes, BytesMut};
use tokio::{sync::Notify, time::Instant};

use crate::{Backend, Error, ReceiveStream, SendStream};

mod frame;
mod stream;

use frame::{Frame, MAX_CREDIT, truncate_reason};
use stream::{Reader, Writer};

pub const MAX_RELAY_MESSAGE_SIZE: usize = 70_000;
const MAX_DATAGRAM_SIZE: usize = 1200;
const DATAGRAM_QUEUE: usize = 128;
const DATAGRAM_MAX_AGE: Duration = Duration::from_millis(200);
const MAX_CONTROL_QUEUE: usize = 65_536;
const MAX_STREAMS_PER_KIND: usize = 100;
const STREAM_WINDOW: u64 = 256 << 10;
const SESSION_WINDOW: u64 = 4 << 20;
const SEND_BUFFER: usize = 256 << 10;
const CHUNK: usize = 16 << 10;
const PING_INTERVAL: Duration = Duration::from_secs(10);
const IDLE_TIMEOUT: Duration = Duration::from_secs(30);
const WRITE_TIMEOUT: Duration = Duration::from_secs(15);
const CLOSE_TIMEOUT: Duration = Duration::from_secs(1);

/// How often the relay pings a quiet peer, how long it waits for any frame
/// before it ends the session with a timeout (docs/protocol.md section 10:
/// 10 s and 30 s), and how long one message write may take before a peer
/// that does not read is dropped (15 s, Go's `DefaultWriteTimeout`). Only
/// tests shorten them.
#[derive(Clone, Copy, Debug)]
pub struct RelayTiming {
    pub ping_interval: Duration,
    pub idle_timeout: Duration,
    pub write_timeout: Duration,
}

impl Default for RelayTiming {
    fn default() -> Self {
        Self {
            ping_interval: PING_INTERVAL,
            idle_timeout: IDLE_TIMEOUT,
            write_timeout: WRITE_TIMEOUT,
        }
    }
}

/// An upgraded neo.v1 WebSocket. Reads and writes must run concurrently.
#[async_trait]
pub trait RelaySocket: Send + Sync + 'static {
    async fn send(&self, message: Bytes) -> Result<(), Error>;
    async fn receive(&self) -> Result<Bytes, Error>;
    async fn close(&self);
}

pub(super) struct Relay(Arc<Shared>);

struct Shared {
    state: Mutex<State>,
    writer: Notify,
    incoming: Notify,
    incoming_bidi: Notify,
    datagrams: Notify,
    closed: Notify,
}

struct State {
    /// The server end of the relay: it numbers its streams 1, 3, ... and
    /// accepts the client's bidirectional and unidirectional streams (the
    /// client end opens even ids, and accepts only the server's uni ones).
    server: bool,
    streams: BTreeMap<u64, Stream>,
    incoming: VecDeque<u64>,
    incoming_bidi: VecDeque<u64>,
    rtt: Duration,
    ping_sent: Option<(u64, Instant)>,
    controls: VecDeque<Frame>,
    outgoing_datagrams: VecDeque<(Instant, Bytes)>,
    incoming_datagrams: VecDeque<Bytes>,
    next_local: u64,
    next_peer: u64,
    last_written: Option<u64>,
    pong: Option<u64>,
    sent: u64,
    send_max: u64,
    received: u64,
    receive_max: u64,
    consumed: u64,
    ended: Option<Failure>,
    close_frame: Option<Frame>,
}

struct Stream {
    read: Option<ReadState>,
    write: Option<WriteState>,
}

#[derive(Default)]
struct ReadState {
    buffer: BytesMut,
    received: u64,
    consumed: u64,
    limit: u64,
    fin: bool,
    dropped: bool,
    reset: Option<u32>,
    waker: Option<Waker>,
}

#[derive(Default)]
struct WriteState {
    buffer: BytesMut,
    sent: u64,
    limit: u64,
    in_flight: bool,
    finish: bool,
    finished: bool,
    dropped: bool,
    detached: bool,
    reset: Option<u32>,
    waker: Option<Waker>,
}

#[derive(Debug, Clone, thiserror::Error)]
pub(super) enum Failure {
    #[error("relay session closed ({code}): {reason}")]
    Close { code: u32, reason: String },
    #[error("relay connection lost: {0}")]
    Lost(String),
    #[error("relay idle timeout")]
    Timeout,
    #[error("relay protocol error: {0}")]
    Protocol(String),
}

impl Failure {
    fn io(self) -> io::Error {
        io::Error::new(io::ErrorKind::ConnectionAborted, self)
    }
}

impl From<Failure> for Error {
    fn from(failure: Failure) -> Self {
        match failure {
            Failure::Close { code, reason } => Self::Closed { code, reason },
            Failure::Lost(reason) => Self::Connection(reason),
            Failure::Timeout => Self::Timeout,
            Failure::Protocol(reason) => Self::Protocol(reason),
        }
    }
}

impl Relay {
    pub(super) fn new(socket: impl RelaySocket) -> Self {
        Self::with_role(socket, false, RelayTiming::default())
    }

    pub(super) fn new_server(socket: impl RelaySocket, timing: RelayTiming) -> Self {
        Self::with_role(socket, true, timing)
    }

    fn with_role(socket: impl RelaySocket, server: bool, timing: RelayTiming) -> Self {
        let shared = Arc::new(Shared {
            state: Mutex::new(State {
                server,
                streams: BTreeMap::new(),
                incoming: VecDeque::new(),
                incoming_bidi: VecDeque::new(),
                rtt: Duration::ZERO,
                ping_sent: None,
                controls: VecDeque::new(),
                outgoing_datagrams: VecDeque::new(),
                incoming_datagrams: VecDeque::new(),
                next_local: u64::from(server),
                next_peer: u64::from(!server),
                last_written: None,
                pong: None,
                sent: 0,
                send_max: SESSION_WINDOW,
                received: 0,
                receive_max: SESSION_WINDOW,
                consumed: 0,
                ended: None,
                close_frame: None,
            }),
            writer: Notify::new(),
            incoming: Notify::new(),
            incoming_bidi: Notify::new(),
            datagrams: Notify::new(),
            closed: Notify::new(),
        });
        let socket = Arc::new(socket);
        tokio::spawn(read_loop(shared.clone(), socket.clone(), timing));
        tokio::spawn(write_loop(shared.clone(), socket, timing.write_timeout));
        Self(shared)
    }

    fn open(&self, uni: bool) -> Result<u64, Error> {
        let mut state = self.0.state.lock().unwrap();
        state.check_open()?;
        let id = state.next_local;
        if id > MAX_CREDIT {
            return Err(Error::Protocol("relay stream IDs exhausted".into()));
        }
        if state
            .streams
            .iter()
            .filter(|(id, stream)| {
                *id % 2 == state.local_parity()
                    && stream.write.is_some()
                    && stream.read.is_none() == uni
            })
            .count()
            >= MAX_STREAMS_PER_KIND
        {
            return Err(Error::Connection("relay stream limit reached".into()));
        }
        state.queue_control(Frame::Open { id, uni })?;
        state.next_local += 2;
        state.streams.insert(id, Stream::new(!uni, true));
        self.0.writer.notify_one();
        Ok(id)
    }
}

impl Relay {
    /// The next client-opened bidirectional stream (server end only).
    pub(super) async fn accept_bi(&self) -> Result<(SendStream, ReceiveStream), Error> {
        loop {
            let notified = self.0.incoming_bidi.notified();
            {
                let mut state = self.0.state.lock().unwrap();
                state.check_open()?;
                if let Some(id) = state.incoming_bidi.pop_front() {
                    return Ok((
                        Box::new(Writer::new(self.0.clone(), id)),
                        Box::new(Reader::new(self.0.clone(), id)),
                    ));
                }
            }
            notified.await;
        }
    }

    /// The smoothed PING to PONG time; zero before the first PONG.
    pub(super) fn rtt(&self) -> Duration {
        self.0.state.lock().unwrap().rtt
    }
}

impl Drop for Relay {
    fn drop(&mut self) {
        self.close(0, "");
    }
}

#[async_trait]
impl Backend for Relay {
    async fn open_bi(&self) -> Result<(SendStream, ReceiveStream), Error> {
        let id = self.open(false)?;
        Ok((
            Box::new(Writer::new(self.0.clone(), id)),
            Box::new(Reader::new(self.0.clone(), id)),
        ))
    }

    async fn open_uni(&self) -> Result<SendStream, Error> {
        let id = self.open(true)?;
        Ok(Box::new(Writer::new(self.0.clone(), id)))
    }

    async fn accept_uni(&self) -> Result<ReceiveStream, Error> {
        loop {
            let notified = self.0.incoming.notified();
            {
                let mut state = self.0.state.lock().unwrap();
                state.check_open()?;
                if let Some(id) = state.incoming.pop_front() {
                    return Ok(Box::new(Reader::new(self.0.clone(), id)));
                }
            }
            notified.await;
        }
    }

    fn send_datagram(&self, payload: Bytes) -> Result<(), Error> {
        if payload.len() > MAX_DATAGRAM_SIZE {
            return Err(Error::DatagramTooLarge {
                size: payload.len(),
                maximum: MAX_DATAGRAM_SIZE,
            });
        }
        let mut state = self.0.state.lock().unwrap();
        state.check_open()?;
        push_datagram(&mut state.outgoing_datagrams, (Instant::now(), payload));
        self.0.writer.notify_one();
        Ok(())
    }

    async fn receive_datagram(&self) -> Result<Bytes, Error> {
        loop {
            let notified = self.0.datagrams.notified();
            {
                let mut state = self.0.state.lock().unwrap();
                state.check_open()?;
                if let Some(payload) = state.incoming_datagrams.pop_front() {
                    return Ok(payload);
                }
            }
            notified.await;
        }
    }

    async fn closed(&self) -> Error {
        self.0.wait_closed().await.into()
    }

    fn close(&self, code: u32, reason: &str) {
        let reason = truncate_reason(reason).to_owned();
        self.0.end(
            Failure::Close {
                code,
                reason: reason.clone(),
            },
            Some(Frame::Close { code, reason }),
        );
    }
}

impl Shared {
    fn end(&self, failure: Failure, close_frame: Option<Frame>) {
        let mut state = self.state.lock().unwrap();
        if state.ended.is_some() {
            return;
        }
        state.ended = Some(failure);
        state.close_frame = close_frame;
        state.outgoing_datagrams.clear();
        for stream in state.streams.values_mut() {
            if let Some(read) = &mut stream.read {
                wake(&mut read.waker);
            }
            if let Some(write) = &mut stream.write {
                wake(&mut write.waker);
            }
        }
        self.closed.notify_waiters();
        self.writer.notify_one();
        self.incoming.notify_waiters();
        self.incoming_bidi.notify_waiters();
        self.datagrams.notify_waiters();
    }

    async fn wait_closed(&self) -> Failure {
        loop {
            let notified = self.closed.notified();
            if let Some(failure) = self.state.lock().unwrap().ended.clone() {
                return failure;
            }
            notified.await;
        }
    }

    fn protocol_error(&self, reason: String) {
        let diagnostic = format!("relay: {reason}");
        self.end(
            Failure::Protocol(reason),
            Some(Frame::Close {
                code: 1,
                reason: diagnostic,
            }),
        );
    }
}

impl Stream {
    fn new(read: bool, write: bool) -> Self {
        Self {
            read: read.then(|| ReadState {
                limit: STREAM_WINDOW,
                ..ReadState::default()
            }),
            write: write.then(|| WriteState {
                limit: STREAM_WINDOW,
                ..WriteState::default()
            }),
        }
    }

    fn is_done(&self) -> bool {
        self.read.as_ref().is_none_or(|read| read.dropped)
            && self.write.as_ref().is_none_or(|write| {
                write.finished || write.dropped || (write.detached && write.reset.is_some())
            })
    }
}

fn push_datagram<T>(queue: &mut VecDeque<T>, item: T) {
    if queue.len() == DATAGRAM_QUEUE {
        queue.pop_front();
    }
    queue.push_back(item);
}

fn wake(waker: &mut Option<Waker>) {
    if let Some(waker) = waker.take() {
        waker.wake();
    }
}

pub(super) fn remember_waker(slot: &mut Option<Waker>, waker: &Waker) {
    if slot
        .as_ref()
        .is_none_or(|existing| !existing.will_wake(waker))
    {
        *slot = Some(waker.clone());
    }
}

impl State {
    /// The parity of the ids this end opens: even for the client, odd for the
    /// server.
    fn local_parity(&self) -> u64 {
        u64::from(self.server)
    }

    fn check_open(&self) -> Result<(), Error> {
        match self.ended.clone() {
            Some(failure) => Err(failure.into()),
            None => Ok(()),
        }
    }

    fn queue_control(&mut self, frame: Frame) -> Result<(), Error> {
        if self.controls.len() >= MAX_CONTROL_QUEUE {
            return Err(Error::Protocol(
                "too many queued relay control frames".into(),
            ));
        }
        self.controls.push_back(frame);
        Ok(())
    }

    fn reap(&mut self, id: u64) {
        if self.streams.get(&id).is_some_and(Stream::is_done) {
            self.streams.remove(&id);
        }
    }

    fn apply(&mut self, frame: Frame) -> Result<(), Error> {
        match frame {
            Frame::Datagram(payload) => {
                if payload.len() <= MAX_DATAGRAM_SIZE {
                    push_datagram(&mut self.incoming_datagrams, payload);
                }
            }
            Frame::Ping(token) => self.pong = Some(token),
            Frame::Pong(token) => {
                if let Some((sent, at)) = self.ping_sent
                    && sent == token
                {
                    self.ping_sent = None;
                    let sample = at.elapsed();
                    // Smoothed like QUIC's: 7/8 old, 1/8 new.
                    self.rtt = if self.rtt.is_zero() {
                        sample
                    } else {
                        (self.rtt * 7 + sample) / 8
                    };
                }
            }
            Frame::Open { id, uni } => {
                // Each side numbers its streams consecutively, so an id other
                // than the next one is reused, skipped or of the wrong parity.
                if id != self.next_peer {
                    return Err(Error::Protocol(format!(
                        "OPEN {id}: expected stream id {}",
                        self.next_peer
                    )));
                }
                if !self.server && !uni {
                    return Err(Error::Protocol(
                        "server opened a bidirectional stream".into(),
                    ));
                }
                // At most 100 live peer-opened streams of each type.
                let peer_parity = 1 - self.local_parity();
                if self
                    .streams
                    .iter()
                    .filter(|(id, stream)| *id % 2 == peer_parity && stream.write.is_none() == uni)
                    .count()
                    >= MAX_STREAMS_PER_KIND
                {
                    return Err(Error::Protocol("too many open streams".into()));
                }
                self.next_peer += 2;
                self.streams.insert(id, Stream::new(true, !uni));
                if uni {
                    self.incoming.push_back(id);
                } else {
                    self.incoming_bidi.push_back(id);
                }
            }
            Frame::SessionWindow(increment) => increase_credit(&mut self.send_max, increment)?,
            Frame::Data { id, payload } => {
                self.received += payload.len() as u64;
                if self.received > self.receive_max {
                    return Err(Error::Protocol("DATA exceeded session credit".into()));
                }
                if let Some(stream) = self.lookup(id)? {
                    let read = stream.read.as_mut().ok_or_else(invalid_direction)?;
                    if read.fin {
                        return Err(Error::Protocol("DATA after FIN".into()));
                    }
                    read.received += payload.len() as u64;
                    if read.received > read.limit {
                        return Err(Error::Protocol("DATA exceeded stream credit".into()));
                    }
                    if !read.dropped && read.reset.is_none() {
                        read.buffer.extend_from_slice(&payload);
                        wake(&mut read.waker);
                        return Ok(());
                    }
                }
                self.consumed += payload.len() as u64;
            }
            Frame::Fin(id) => {
                if let Some(stream) = self.lookup(id)? {
                    let read = stream.read.as_mut().ok_or_else(invalid_direction)?;
                    if read.fin {
                        return Err(Error::Protocol("duplicate FIN".into()));
                    }
                    read.fin = true;
                    wake(&mut read.waker);
                }
            }
            Frame::Reset { id, code } => {
                if let Some(stream) = self.lookup(id)? {
                    let read = stream.read.as_mut().ok_or_else(invalid_direction)?;
                    if !read.dropped && read.reset.is_none() {
                        let discarded = read.buffer.len() as u64;
                        read.buffer = BytesMut::new();
                        read.reset = Some(code);
                        wake(&mut read.waker);
                        self.consumed += discarded;
                    }
                }
            }
            Frame::Stop { id, code } => {
                if let Some(stream) = self.lookup(id)? {
                    let write = stream.write.as_mut().ok_or_else(invalid_direction)?;
                    if !write.finished && !write.dropped && write.reset.is_none() {
                        write.reset = Some(code);
                        write.buffer = BytesMut::new();
                        wake(&mut write.waker);
                        self.queue_control(Frame::Reset { id, code })?;
                        self.reap(id);
                    }
                }
            }
            Frame::Window { id, increment } => {
                if let Some(stream) = self.lookup(id)? {
                    let write = stream.write.as_mut().ok_or_else(invalid_direction)?;
                    increase_credit(&mut write.limit, increment)?;
                }
            }
            Frame::Close { code, reason } => return Err(Error::Closed { code, reason }),
        }
        Ok(())
    }

    fn lookup(&mut self, id: u64) -> Result<Option<&mut Stream>, Error> {
        let next = if id % 2 == self.local_parity() {
            self.next_local
        } else {
            self.next_peer
        };
        if id >= next {
            return Err(Error::Protocol(
                "relay frame refers to an unopened stream".into(),
            ));
        }
        Ok(self.streams.get_mut(&id))
    }

    fn next_frame(&mut self) -> Option<Frame> {
        if let Some(frame) = self.controls.pop_front() {
            return Some(frame);
        }
        if let Some(token) = self.pong.take() {
            return Some(Frame::Pong(token));
        }
        let increment = self.consumed + SESSION_WINDOW - self.receive_max;
        if increment >= SESSION_WINDOW / 2 {
            self.receive_max += increment;
            return Some(Frame::SessionWindow(increment));
        }
        for (&id, stream) in &mut self.streams {
            if let Some(read) = &mut stream.read
                && !read.fin
                && !read.dropped
                && read.reset.is_none()
            {
                let increment = read.consumed + STREAM_WINDOW - read.limit;
                if increment >= STREAM_WINDOW / 2 {
                    read.limit += increment;
                    return Some(Frame::Window { id, increment });
                }
            }
        }
        while let Some((queued, payload)) = self.outgoing_datagrams.pop_front() {
            if queued.elapsed() <= DATAGRAM_MAX_AGE {
                return Some(Frame::Datagram(payload));
            }
        }
        let session_credit = self.send_max - self.sent;
        let available = |stream: &Stream| {
            stream.write.as_ref().is_some_and(|write| {
                !write.finished
                    && !write.dropped
                    && write.reset.is_none()
                    && if write.buffer.is_empty() {
                        write.finish
                    } else {
                        write.sent < write.limit && session_credit > 0
                    }
            })
        };
        let id = if let Some(last) = self.last_written {
            self.streams
                .range((Excluded(last), Unbounded))
                .chain(self.streams.range(..=last))
                .find(|(_, stream)| available(stream))
        } else {
            self.streams.iter().find(|(_, stream)| available(stream))
        }
        .map(|(&id, _)| id)?;
        self.last_written = Some(id);
        let write = self.streams.get_mut(&id)?.write.as_mut()?;
        write.in_flight = true;
        if write.buffer.is_empty() {
            return Some(Frame::Fin(id));
        }
        let size = (write.buffer.len().min(CHUNK) as u64)
            .min(write.limit - write.sent)
            .min(session_credit) as usize;
        let payload = write.buffer.split_to(size).freeze();
        write.sent += size as u64;
        self.sent += size as u64;
        Some(Frame::Data { id, payload })
    }

    fn sent_frame(&mut self, id: u64, fin: bool) {
        if let Some(write) = self
            .streams
            .get_mut(&id)
            .and_then(|stream| stream.write.as_mut())
        {
            write.in_flight = false;
            write.finished = fin && write.reset.is_none();
            wake(&mut write.waker);
            self.reap(id);
        }
    }
}

fn invalid_direction() -> Error {
    Error::Protocol("relay frame is invalid for the stream direction".into())
}

fn increase_credit(credit: &mut u64, increment: u64) -> Result<(), Error> {
    if *credit + increment > MAX_CREDIT {
        return Err(Error::Protocol(
            "relay WINDOW exceeded maximum credit".into(),
        ));
    }
    *credit += increment;
    Ok(())
}

async fn read_loop(shared: Arc<Shared>, socket: Arc<impl RelaySocket>, timing: RelayTiming) {
    let mut last_received = Instant::now();
    let mut tick =
        tokio::time::interval_at(last_received + timing.ping_interval, timing.ping_interval);
    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    let mut ping = 0u64;

    loop {
        let message = socket.receive();
        tokio::pin!(message);
        let frame = loop {
            tokio::select! {
                biased;
                _ = shared.wait_closed() => return,
                _ = tokio::time::sleep_until(last_received + timing.idle_timeout) => {
                    shared.end(Failure::Timeout, None);
                    return;
                }
                _ = tick.tick() => {
                    ping = ping.wrapping_add(1);
                    let queued = {
                        let mut state = shared.state.lock().unwrap();
                        state.controls.retain(|frame| !matches!(frame, Frame::Ping(_)));
                        state.ping_sent = Some((ping, Instant::now()));
                        state.queue_control(Frame::Ping(ping))
                    };
                    if let Err(error) = queued {
                        shared.protocol_error(error.to_string());
                        return;
                    }
                    shared.writer.notify_one();
                }
                result = &mut message => break match result {
                    Ok(message) => Frame::decode(message).map_err(str::to_owned),
                    Err(Error::Protocol(reason)) => Err(reason),
                    Err(error) => {
                        shared.end(Failure::Lost(error.to_string()), None);
                        return;
                    }
                }
            }
        };
        last_received = Instant::now();
        let (notify_incoming, notify_datagram) = match &frame {
            Ok(Frame::Open { .. }) => (true, false),
            Ok(Frame::Datagram(_)) => (false, true),
            _ => (false, false),
        };
        let result = frame.map_err(Error::Protocol).and_then(|frame| {
            let mut state = shared.state.lock().unwrap();
            state.check_open()?;
            state.apply(frame)
        });
        match result {
            Ok(()) => {
                if notify_incoming {
                    // A waiter re-checks its queue, so a wake that finds
                    // nothing is harmless.
                    shared.incoming.notify_one();
                    shared.incoming_bidi.notify_one();
                }
                if notify_datagram {
                    shared.datagrams.notify_one();
                }
                shared.writer.notify_one();
            }
            Err(Error::Closed { code, reason }) => {
                shared.end(Failure::Close { code, reason }, None);
                return;
            }
            Err(error) => {
                shared.protocol_error(error.to_string());
                return;
            }
        }
    }
}

async fn write_loop(shared: Arc<Shared>, socket: Arc<impl RelaySocket>, write_timeout: Duration) {
    let mut close_deadline = None;
    loop {
        let notified = shared.writer.notified();
        let (frame, ended) = {
            let mut state = shared.state.lock().unwrap();
            let ended = state.ended.is_some();
            let frame = if !ended {
                state.next_frame()
            } else if state.close_frame.is_some() {
                let deadline =
                    *close_deadline.get_or_insert_with(|| Instant::now() + CLOSE_TIMEOUT);
                if Instant::now() < deadline {
                    state.next_frame().or_else(|| state.close_frame.take())
                } else {
                    state.close_frame.take()
                }
            } else {
                None
            };
            (frame, ended)
        };
        let Some(frame) = frame else {
            if ended {
                break;
            }
            notified.await;
            continue;
        };
        let written = match &frame {
            Frame::Data { id, .. } => Some((*id, false)),
            Frame::Fin(id) => Some((*id, true)),
            _ => None,
        };
        let ending = matches!(frame, Frame::Close { .. });
        let timeout = if ended { CLOSE_TIMEOUT } else { write_timeout };
        match tokio::time::timeout(timeout, socket.send(frame.encode())).await {
            Ok(Ok(())) => {}
            Ok(Err(error)) => {
                shared.end(Failure::Lost(error.to_string()), None);
                break;
            }
            Err(_) => {
                shared.end(Failure::Lost("relay write timeout".into()), None);
                break;
            }
        }
        if let Some((id, fin)) = written {
            shared.state.lock().unwrap().sent_frame(id, fin);
        }
        if ending {
            break;
        }
    }
    let _ = tokio::time::timeout(CLOSE_TIMEOUT, socket.close()).await;
}

#[cfg(test)]
mod tests;
