//! Screen sharing for core/neo-client (docs/protocol.md section 9): the sender
//! side (ScreenShareStart, video GOPs on 0x04 uni streams, share audio, stop,
//! restart after a reconnect) and the viewer side (ScreenShareWatch, 0x14
//! streams, share audio datagrams of type 2).
//!
//! The application encodes: it hands over VP9 frames and Opus packets and is
//! told when the server wants a keyframe. The core checks every GOP like the
//! server does (so the strike rule is never hit by accident), numbers the
//! GOPs, ends a layer's stream when it is told to, and starts the share again
//! by itself after a reconnect (a server restart), announcing it with
//! [`ScreenEvent::Started`] `restart: true`.
use std::{
    collections::{BTreeSet, HashMap},
    sync::{
        Arc, Mutex, Weak,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};

use neo_proto::neo::v1 as pb;
use neo_transport::{ReceiveStream, Session};
use tokio::{io::AsyncWriteExt, sync::mpsc, time::timeout};

use crate::{
    CameraFrame, Client, Live, Sink,
    camera::{vp9, wire},
};
use pb::{client_message::Msg as ClientMsg, server_message::Msg as ServerMsg};

const OK: i32 = 0;
const ERR_INVALID: i32 = -1;
const ERR_WAIT: i32 = -4;
const ERR_STATE: i32 = -6;
/// Most client layers of a share (simulcast).
const MAX_LAYERS: usize = 2;
/// Frames a layer's upload queue holds before it drops (a stalled link).
const QUEUE: usize = 64;

/// What happened to our share or to a watch; delivered with [`Sink::screen_event`].
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ScreenEvent {
    /// The server accepted the share. `restart`: it is the same share started
    /// again (a replace, or after a reconnect); the application must send a
    /// keyframe on every layer.
    Started { share_id: u32, restart: bool },
    /// The server refused a ScreenShareStart (`code` is a `pb::Code`).
    Refused { code: i32, message: String },
    /// The share is over without our asking: the server ended it, or the
    /// strike rule did (`invalid_gops`).
    Ended { invalid_gops: bool, message: String },
    /// The server wants a keyframe on `layer` soon.
    KeyframeRequested { share_id: u32, layer: u8 },
    /// The reply to a [`Client::screen_watch`].
    Watch {
        session: u32,
        watch: bool,
        code: i32,
        message: String,
    },
    /// The share audio switch the server holds changed (reply to
    /// [`Client::screen_set_audio`]).
    Audio { on: bool, code: i32 },
}

struct Gop {
    checker: vp9::Gop,
    tx: mpsc::Sender<Vec<u8>>,
    start_us: i64,
}

#[derive(Default)]
struct Layer {
    width: u32,
    height: u32,
    gop: Option<Gop>,
    count: u32,
}

#[derive(Default)]
struct Model {
    identity: usize,
    self_id: u32,
    config: pb::ScreenShareConfig,
    live: Weak<Live>,
    /// What the application asked for; kept across reconnects.
    start: Option<pb::ScreenShareStart>,
    /// Request number of the ScreenShareStart in flight.
    pending: Option<u32>,
    share_id: u32,
    started_once: bool,
    layers: Vec<Layer>,
    temporal: u32,
    /// Sharers whose 0x14 streams are accepted.
    watched: BTreeSet<u32>,
    watch_reqs: HashMap<u32, (u32, bool)>,
    audio_reqs: HashMap<u32, bool>,
    /// The layer each sender's last stream carried, to flag layer changes.
    last_layer: HashMap<u32, u8>,
}

#[derive(Default)]
pub(crate) struct Screen {
    enabled: AtomicBool,
    model: Mutex<Model>,
}

fn identity(live: &Live) -> usize {
    live as *const Live as usize
}

fn control(live: &Live, msg: ClientMsg) -> i64 {
    live.send(pb::ClientMessage {
        req: 0,
        msg: Some(msg),
    })
}

fn emit(sink: &Arc<dyn Sink>, event: ScreenEvent) {
    sink.screen_event(event);
}

impl Model {
    fn bind(&mut self, live: &Arc<Live>) -> bool {
        if self.identity != identity(live) || self.self_id == 0 {
            return false;
        }
        self.live = Arc::downgrade(live);
        true
    }

    fn drop_uploads(&mut self) {
        // Dropping a GOP's sender ends its stream with FIN once the queue is written.
        self.layers.clear();
        self.share_id = 0;
    }

    /// The session ended: forget everything tied to it, keep what to restart.
    fn clear_session(&mut self) {
        self.drop_uploads();
        self.self_id = 0;
        self.config = pb::ScreenShareConfig::default();
        self.live = Weak::new();
        self.pending = None;
        self.watched.clear();
        self.watch_reqs.clear();
        self.audio_reqs.clear();
        self.last_layer.clear();
    }

    fn off(&mut self) {
        self.drop_uploads();
        self.start = None;
        self.pending = None;
        self.started_once = false;
    }

    /// Sends the stored ScreenShareStart. Returns a status code.
    fn restart(&mut self, live: &Live) -> i32 {
        let Some(start) = self.start.clone() else {
            return ERR_STATE;
        };
        if !self.config.enabled {
            return ERR_STATE;
        }
        self.drop_uploads();
        let req = control(live, ClientMsg::ScreenShareStart(start));
        if req <= 0 {
            return req as i32;
        }
        self.pending = Some(req as u32);
        OK
    }

    fn layers_of(start: &pb::ScreenShareStart) -> Vec<Layer> {
        if start.layers.is_empty() {
            vec![Layer {
                width: start.coded_width,
                height: start.coded_height,
                ..Default::default()
            }]
        } else {
            start
                .layers
                .iter()
                .map(|l| Layer {
                    width: l.width,
                    height: l.height,
                    ..Default::default()
                })
                .collect()
        }
    }
}

impl Screen {
    pub(crate) fn set_enabled(&self, on: bool) {
        self.enabled.store(on, Ordering::Release);
    }

    pub(crate) fn enabled(&self) -> bool {
        self.enabled.load(Ordering::Acquire)
    }

    pub(crate) fn apply(&self, live: &Live, sink: &Arc<dyn Sink>, m: &pb::ServerMessage) {
        if !self.enabled() {
            return;
        }
        let mut model = self.model.lock().unwrap();
        if model.identity != identity(live) || matches!(m.msg, Some(ServerMsg::ServerHello(_))) {
            model.clear_session();
            model.identity = identity(live);
        }
        let mut events = Vec::new();
        if m.req != 0 && model.pending == Some(m.req) {
            model.pending = None;
            match &m.msg {
                Some(ServerMsg::ScreenShareStarted(started)) => {
                    let start = model.start.clone().unwrap_or_default();
                    model.layers = Model::layers_of(&start);
                    model.temporal = start.temporal_layers.max(1);
                    model.share_id = started.share_id;
                    events.push(ScreenEvent::Started {
                        share_id: started.share_id,
                        restart: model.started_once,
                    });
                    model.started_once = true;
                }
                Some(ServerMsg::Result(result)) => {
                    model.off();
                    events.push(ScreenEvent::Refused {
                        code: result.code,
                        message: result.message.clone(),
                    });
                }
                _ => {}
            }
        } else if let Some((session, watch)) =
            model.watch_reqs.remove(&m.req).filter(|_| m.req != 0)
        {
            if let Some(ServerMsg::Result(result)) = &m.msg {
                if result.code != pb::Code::Ok as i32 {
                    model.watched.remove(&session);
                }
                events.push(ScreenEvent::Watch {
                    session,
                    watch,
                    code: result.code,
                    message: result.message.clone(),
                });
            }
        } else if let Some(on) = model.audio_reqs.remove(&m.req).filter(|_| m.req != 0) {
            if let Some(ServerMsg::Result(result)) = &m.msg {
                events.push(ScreenEvent::Audio {
                    on,
                    code: result.code,
                });
            }
        } else {
            match &m.msg {
                Some(ServerMsg::ServerConfig(config)) => {
                    model.config = config.screen_share.unwrap_or_default();
                }
                Some(ServerMsg::ServerSync(sync)) => model.self_id = sync.session,
                Some(ServerMsg::UserState(user)) => {
                    let ended = user
                        .screen_share
                        .as_ref()
                        .is_some_and(|share| share.share_id == 0);
                    if user.session == model.self_id && model.share_id != 0 && ended {
                        model.off();
                        events.push(ScreenEvent::Ended {
                            invalid_gops: false,
                            message: "the server ended the screen share".into(),
                        });
                    } else if user.session != model.self_id && ended {
                        // The sharer's share ended: its subscription ended with it.
                        model.watched.remove(&user.session);
                    }
                }
                Some(ServerMsg::UserRemoved(user)) => {
                    model.watched.remove(&user.session);
                    model.last_layer.remove(&user.session);
                }
                Some(ServerMsg::KeyframeRequest(key)) if key.share_id == model.share_id => {
                    events.push(ScreenEvent::KeyframeRequested {
                        share_id: key.share_id,
                        layer: key.layer.min(255) as u8,
                    });
                }
                Some(ServerMsg::Result(result))
                    if m.req == 0
                        && model.share_id != 0
                        && result.code == pb::Code::InvalidArgument as i32 =>
                {
                    model.off();
                    events.push(ScreenEvent::Ended {
                        invalid_gops: true,
                        message: result.message.clone(),
                    });
                }
                _ => {}
            }
        }
        drop(model);
        for event in events {
            emit(sink, event);
        }
    }

    /// After a (re)connect: starts the remembered share again.
    pub(crate) fn attach(&self, live: &Arc<Live>, sink: &Arc<dyn Sink>) {
        if !self.enabled() {
            return;
        }
        let mut model = self.model.lock().unwrap();
        if !model.bind(live) || model.start.is_none() || model.pending.is_some() {
            return;
        }
        if model.restart(live) == ERR_STATE {
            model.off();
            drop(model);
            emit(
                sink,
                ScreenEvent::Refused {
                    code: pb::Code::Unimplemented as i32,
                    message: "the server has screen sharing off".into(),
                },
            );
        }
    }

    pub(crate) fn suspend(&self) {
        // `start` and `started_once` stay: the next connect starts the share again.
        self.model.lock().unwrap().clear_session();
    }

    pub(crate) fn shutdown(&self, sink: &Arc<dyn Sink>) {
        let mut model = self.model.lock().unwrap();
        let was_on = model.start.is_some();
        model.off();
        model.clear_session();
        drop(model);
        if was_on {
            emit(
                sink,
                ScreenEvent::Ended {
                    invalid_gops: false,
                    message: "disconnected".into(),
                },
            );
        }
    }

    pub(crate) async fn receive(&self, mut recv: ReceiveStream, sink: &Arc<dyn Sink>) {
        if !self.enabled() {
            recv.stop(wire::ENDED);
            return;
        }
        let Ok(Ok(header)) = timeout(Duration::from_secs(5), wire::header(&mut recv)).await else {
            recv.stop(wire::INVALID);
            return;
        };
        let (limit, reset) = {
            let mut model = self.model.lock().unwrap();
            if !model.watched.contains(&header.sender) {
                drop(model);
                recv.stop(wire::ENDED);
                return;
            }
            let previous = model.last_layer.insert(header.sender, header.layer);
            let limit = match model.config.max_frame_bytes {
                0 => 1 << 20,
                n => n.min(4 << 20),
            } as usize;
            (limit, previous.is_some_and(|layer| layer != header.layer))
        };
        let mut reset = reset;
        loop {
            match wire::frame(&mut recv, limit).await {
                Ok(Some(frame)) => {
                    sink.screen_frame(CameraFrame {
                        data: frame.data,
                        sender: header.sender,
                        share_id: header.share,
                        layer: header.layer,
                        keyframe: frame.key,
                        temporal: frame.temporal,
                        reset: std::mem::take(&mut reset),
                        width: 0,
                        height: 0,
                        timestamp_us: i64::from(frame.elapsed),
                        present_mono_ns: crate::mono_ns(),
                    });
                }
                Ok(None) => return,
                Err(_) => {
                    recv.stop(wire::INVALID);
                    return;
                }
            }
        }
    }
}

async fn upload(session: Session, header: [u8; 9], mut rx: mpsc::Receiver<Vec<u8>>) {
    const DEADLINE: Duration = Duration::from_secs(3);
    let Ok(Ok(mut stream)) = timeout(
        Duration::from_secs(2),
        session.open_uni(neo_wire::StreamKind::VideoUp as u8),
    )
    .await
    else {
        return;
    };
    if !matches!(
        timeout(DEADLINE, stream.write_all(&header)).await,
        Ok(Ok(()))
    ) {
        return;
    }
    loop {
        let data = tokio::select! {
            biased;
            _ = stream.stopped() => return,
            data = rx.recv() => data,
        };
        let Some(data) = data else {
            let _ = timeout(DEADLINE, stream.shutdown()).await;
            return;
        };
        let written = timeout(DEADLINE, async {
            stream.write_all(&data).await?;
            stream.flush().await
        })
        .await;
        if !matches!(written, Ok(Ok(()))) {
            stream.reset(0);
            return;
        }
    }
}

impl Client {
    /// Turns screen sharing on for the next connect: the core then announces
    /// `screen-share-v2` in Hello. Not while connected.
    pub fn screen_set_enabled(&self, on: bool) -> i32 {
        let state = self.inner.state.lock().unwrap();
        if state.running {
            return ERR_STATE;
        }
        self.inner.screen.set_enabled(on);
        OK
    }

    /// Starts (or replaces) our screen share. The reply arrives as
    /// [`ScreenEvent::Started`] or [`ScreenEvent::Refused`]. The share is
    /// remembered and started again after a reconnect.
    pub fn screen_start(&self, start: pb::ScreenShareStart) -> i32 {
        if start.layers.len() > MAX_LAYERS
            || start.coded_width == 0
            || start.coded_height == 0
            || (start.has_audio && start.audio_channels == 0)
            || start.audio_channels > 2
        {
            return ERR_INVALID;
        }
        let Some(live) = self.live() else {
            return ERR_STATE;
        };
        let mut m = self.inner.screen.model.lock().unwrap();
        if !self.inner.screen.enabled() || !m.bind(&live) || !m.config.enabled {
            return ERR_STATE;
        }
        m.start = Some(start);
        let rc = m.restart(&live);
        if rc != OK {
            m.off();
        }
        rc
    }

    /// Turns share audio on or off (ScreenShareUpdate); the share must have
    /// been started with `audio_channels > 0`.
    pub fn screen_set_audio(&self, on: bool) -> i32 {
        let Some(live) = self.live() else {
            return ERR_STATE;
        };
        let mut m = self.inner.screen.model.lock().unwrap();
        if !m.bind(&live) {
            return ERR_STATE;
        }
        let Some(start) = &mut m.start else {
            return ERR_STATE;
        };
        if on && start.audio_channels == 0 {
            return ERR_INVALID;
        }
        start.has_audio = on;
        if m.share_id == 0 {
            // Still starting (or between restarts): the next Start carries it.
            return OK;
        }
        let req = control(
            &live,
            ClientMsg::ScreenShareUpdate(pb::ScreenShareUpdate { has_audio: on }),
        );
        if req <= 0 {
            return req as i32;
        }
        m.audio_reqs.insert(req as u32, on);
        OK
    }

    /// Stops our share (no-op when none).
    pub fn screen_stop(&self) -> i32 {
        let mut m = self.inner.screen.model.lock().unwrap();
        if m.start.is_none() {
            return OK;
        }
        m.off();
        if let Some(live) = m.live.upgrade() {
            control(&live, ClientMsg::ScreenShareStop(pb::ScreenShareStop {}));
        }
        OK
    }

    /// Watches (or stops watching) a user's share. The reply arrives as
    /// [`ScreenEvent::Watch`]; frames arrive at [`Sink::screen_frame`] and
    /// share audio at [`Sink::share_audio`].
    pub fn screen_watch(&self, session: u32, watch: bool) -> i32 {
        let Some(live) = self.live() else {
            return ERR_STATE;
        };
        let mut m = self.inner.screen.model.lock().unwrap();
        if !self.inner.screen.enabled() || !m.bind(&live) || session == m.self_id {
            return ERR_STATE;
        }
        let req = control(
            &live,
            ClientMsg::ScreenShareWatch(pb::ScreenShareWatch { session, watch }),
        );
        if req <= 0 {
            return req as i32;
        }
        m.watch_reqs.insert(req as u32, (session, watch));
        if watch {
            m.watched.insert(session);
        } else {
            m.watched.remove(&session);
            m.last_layer.remove(&session);
        }
        OK
    }

    /// Hands over one encoded VP9 frame of `layer` (0 = the coded size).
    /// A keyframe starts a new GOP and a new stream; `timestamp_us` is the
    /// capture time (frames are stamped relative to their GOP's keyframe).
    /// `ERR_WAIT` (-4): not sent (no key yet, the link is backed up, or the
    /// share is not live): ask for a keyframe. `ERR_INVALID` (-1): the frame
    /// breaks the GOP rules (it was not sent; the GOP is over).
    pub fn screen_frame(
        &self,
        layer: u8,
        key: bool,
        temporal: u8,
        timestamp_us: i64,
        data: &[u8],
    ) -> i32 {
        let Some(live) = self.live() else {
            return ERR_STATE;
        };
        let mut m = self.inner.screen.model.lock().unwrap();
        if m.share_id == 0 || m.identity != identity(&live) {
            return ERR_WAIT;
        }
        let (share, temporal_layers) = (m.share_id, m.temporal);
        let Some(slot) = m.layers.get_mut(usize::from(layer)) else {
            return ERR_INVALID;
        };
        if data.is_empty() {
            return ERR_INVALID;
        }
        if key {
            slot.count = slot.count.wrapping_add(1);
            let mut checker = vp9::Gop::new(slot.width, slot.height, temporal_layers);
            if checker.check(data, true, temporal).is_err() {
                slot.gop = None;
                return ERR_INVALID;
            }
            let (tx, rx) = mpsc::channel(QUEUE);
            let header = wire::upload_header(share, layer, slot.count);
            crate::runtime().spawn(upload(live.session.clone(), header, rx));
            // The old GOP's stream ends with FIN when its sender drops.
            slot.gop = Some(Gop {
                checker,
                tx,
                start_us: timestamp_us,
            });
        } else {
            let Some(gop) = &mut slot.gop else {
                return ERR_WAIT;
            };
            if gop.checker.check(data, false, temporal).is_err() {
                slot.gop = None;
                return ERR_INVALID;
            }
        }
        let gop = slot.gop.as_ref().expect("a GOP is open");
        let elapsed = timestamp_us
            .saturating_sub(gop.start_us)
            .clamp(0, i64::from(u32::MAX)) as u32;
        if gop
            .tx
            .try_send(wire::encode(data, key, temporal, elapsed))
            .is_err()
        {
            slot.gop = None;
            return ERR_WAIT;
        }
        OK
    }

    /// Ends the layer's current GOP stream with FIN (a paused layer): its
    /// viewers are moved down at the next keyframe of another layer.
    pub fn screen_end_layer(&self, layer: u8) -> i32 {
        let mut m = self.inner.screen.model.lock().unwrap();
        match m.layers.get_mut(usize::from(layer)) {
            Some(slot) => {
                slot.gop = None;
                OK
            }
            None => ERR_INVALID,
        }
    }

    /// One 20 ms Opus packet of share audio (`seq` counts 10 ms units).
    pub fn screen_audio(&self, seq: u16, terminator: bool, opus: &[u8]) -> i32 {
        let Some(live) = self.live() else {
            return ERR_STATE;
        };
        {
            let m = self.inner.screen.model.lock().unwrap();
            if m.share_id == 0 || !m.start.as_ref().is_some_and(|s| s.has_audio) {
                return ERR_WAIT;
            }
        }
        live.send_share_audio(seq, terminator, opus)
    }

    /// The share id of our live share (0: none).
    pub fn screen_share_id(&self) -> u32 {
        self.inner.screen.model.lock().unwrap().share_id
    }
}
