use std::{
    collections::{HashSet, VecDeque},
    sync::{
        Arc, Mutex, Weak,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};

use neo_proto::{libneo::v1 as abi, neo::v1 as pb};
use neo_transport::ReceiveStream;
use prost::Message;
use tokio::{
    sync::Semaphore,
    time::{Instant, sleep_until, timeout},
};

use crate::{Client, Live, Sink};
use abi::camera_event::Event;
use pb::{client_message::Msg as ClientMsg, server_message::Msg as ServerMsg};

mod plan;
mod rate;
mod send;
mod view;
pub(crate) mod vp9;
pub(crate) mod wire;

const OK: i32 = 0;
const ERR_INVALID: i32 = -1;
const ERR_WAIT: i32 = -4;
const ERR_STATE: i32 = -6;

#[derive(Debug, Default)]
pub struct CameraFrame {
    pub data: Vec<u8>,
    pub sender: u32,
    pub share_id: u32,
    pub layer: u8,
    pub keyframe: bool,
    pub temporal: u8,
    pub reset: bool,
    pub width: u16,
    pub height: u16,
    pub timestamp_us: i64,
    pub present_mono_ns: u64,
}

#[derive(Debug, Default, PartialEq, Eq)]
pub struct CameraOrder {
    pub share_id: u32,
    pub config_gen: u32,
    pub fps: u16,
    pub temporal_layers: u8,
    pub encode: u8,
    pub layers: Vec<CameraLayerOrder>,
}

#[derive(Debug, Default, PartialEq, Eq)]
pub struct CameraLayerOrder {
    pub width: u16,
    pub height: u16,
    pub bitrate: u32,
    pub encode: bool,
    pub keyframe: bool,
    pub paused: bool,
}

#[derive(Default)]
pub(crate) struct Camera {
    enabled: AtomicBool,
    model: Arc<Mutex<Model>>,
}

struct PendingStart {
    req: u32,
    rate: rate::Rate,
}

#[derive(Default)]
struct Model {
    identity: usize,
    config: pb::CameraConfig,
    watch: view::Watch,
    live: Weak<Live>,
    own: HashSet<u32>,
    options: Option<abi::CameraStartOptions>,
    pending: Option<PendingStart>,
    resume_rate: Option<rate::RateState>,
    sender: Option<send::Sender>,
    started: bool,
    frame_base: u32,
    config_base: u32,
    uploads: Option<Arc<Semaphore>>,
    pong_counts: Option<(u32, u32)>,
}

#[derive(Default)]
struct Traffic(VecDeque<(f64, usize)>);

impl Traffic {
    fn record(&mut self, now: f64, bytes: usize) {
        self.expire(now);
        self.0.push_back((now, bytes));
    }

    fn rates(&mut self, now: f64) -> (f32, u32) {
        self.expire(now);
        let bytes = self.0.iter().map(|&(_, len)| len as u64).sum::<u64>();
        (
            self.0.len() as f32,
            bytes.saturating_mul(8).min(u64::from(u32::MAX)) as u32,
        )
    }

    fn expire(&mut self, now: f64) {
        while self.0.front().is_some_and(|&(at, _)| now - at >= 1000.0) {
            self.0.pop_front();
        }
    }
}

fn now_ms() -> f64 {
    crate::mono_ns() as f64 / 1_000_000.0
}

fn emit(sink: &Arc<dyn Sink>, event: Event) {
    sink.event(
        abi::EventKind::Camera as i32,
        abi::CameraEvent { event: Some(event) }.encode_to_vec(),
        false,
    );
}

fn stopped(reason: abi::CameraStopReason, code: pb::Code, message: &str) -> Event {
    Event::Stopped(abi::CameraStoppedEvent {
        reason: reason as i32,
        code: code as i32,
        message: message.into(),
    })
}

fn start_options(data: &[u8]) -> Option<abi::CameraStartOptions> {
    let options = abi::CameraStartOptions::decode(data).ok()?;
    ((1..=16384).contains(&options.capture_width)
        && (1..=16384).contains(&options.capture_height)
        && (0..=4).contains(&options.quality)
        && options.temporal_layers <= 3
        && (options.codec_level == 0 || (10..=99).contains(&options.codec_level)))
    .then_some(options)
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

impl Model {
    fn bind(&mut self, live: &Arc<Live>) -> bool {
        if self.identity != identity(live) || self.watch.self_id == 0 {
            return false;
        }
        self.live = Arc::downgrade(live);
        true
    }

    fn drop_sender(&mut self) {
        if let Some(sender) = self.sender.take() {
            self.frame_base = sender.token;
            self.config_base = sender.generation;
        }
    }

    fn off(&mut self) {
        self.drop_sender();
        self.options = None;
        self.pending = None;
        self.resume_rate = None;
        self.started = false;
    }

    fn suspend(&mut self) {
        if let Some(rate) = self
            .sender
            .as_ref()
            .map(|sender| sender.rate.state)
            .or_else(|| self.pending.as_ref().map(|pending| pending.rate.state))
        {
            self.resume_rate = Some(rate);
        }
        self.drop_sender();
        self.pending = None;
        self.started = false;
        self.clear_session();
    }

    fn clear_session(&mut self) {
        self.watch.close_viewers();
        self.watch = view::Watch::default();
        self.identity = 0;
        self.config = pb::CameraConfig::default();
        self.live = Weak::new();
        self.own.clear();
        self.uploads = None;
        self.pong_counts = None;
    }

    fn restart(&mut self, live: &Live, previous: Option<rate::RateState>) -> i32 {
        let Some(options) = &self.options else {
            return ERR_STATE;
        };
        if !self.config.enabled {
            return ERR_STATE;
        }
        let levels = plan::ladder(options, &self.config);
        let index = previous.map_or(0, |r| r.index.min(levels.len() - 1));
        let rate = rate::Rate::new(levels, index, previous);
        let step = rate.step();
        let codec_level = plan::default_limit(options.codec_level, 10);
        let msg = pb::CameraStart {
            codec: format!("vp09.00.{codec_level}.08"),
            coded_width: step.width,
            coded_height: step.height,
            framerate: step.fps,
            layers: step.layers.clone(),
            temporal_layers: options.temporal_layers.max(1),
        };
        self.drop_sender();
        let req = control(live, ClientMsg::CameraStart(msg));
        if req <= 0 {
            return req as i32;
        }
        let req = req as u32;
        self.own.insert(req);
        self.resume_rate = None;
        self.pending = Some(PendingStart { req, rate });
        OK
    }

    fn send_stop(&mut self, live: &Live) {
        let req = control(live, ClientMsg::CameraStop(pb::CameraStop {}));
        if req > 0 {
            self.own.insert(req as u32);
        }
    }

    fn start_reply(&mut self, live: &Live, m: &pb::ServerMessage, pending: PendingStart) -> Event {
        if let Some(ServerMsg::CameraStarted(msg)) = &m.msg {
            let temporal = self
                .options
                .as_ref()
                .map_or(1, |o| o.temporal_layers.max(1));
            let step = pending.rate.step();
            let ev = Event::Started(abi::CameraStartedEvent {
                share_id: msg.share_id,
                step: pending.rate.state.index as u32,
                width: step.width,
                height: step.height,
                fps: step.fps,
                layers: step.layers.clone(),
                temporal_layers: temporal,
                restart: self.started,
            });
            let permits = self
                .uploads
                .get_or_insert_with(|| Arc::new(Semaphore::new(8)))
                .clone();
            self.sender = Some(send::Sender::new(
                msg.share_id,
                temporal as u8,
                pending.rate,
                send::SenderSetup {
                    config: self.config,
                    session: live.session.clone(),
                    slots: permits,
                    token: self.frame_base,
                    generation: self.config_base,
                },
                now_ms(),
            ));
            self.started = true;
            ev
        } else {
            if self.started {
                self.send_stop(live);
            }
            self.off();
            let (code, message) = match &m.msg {
                Some(ServerMsg::Result(result)) => (result.code, result.message.clone()),
                _ => (pb::Code::Ok as i32, String::new()),
            };
            Event::Stopped(abi::CameraStoppedEvent {
                reason: abi::CameraStopReason::Refused as i32,
                code,
                message,
            })
        }
    }

    fn pong(&mut self, pong: &pb::Pong) {
        let previous = self.pong_counts.replace((pong.dgram_recv, pong.dgram_lost));
        if let Some(sender) = &mut self.sender {
            let loss = previous.map_or(0.0, |(recv, lost)| {
                let recv = f64::from(pong.dgram_recv.saturating_sub(recv));
                let lost = f64::from(pong.dgram_lost.saturating_sub(lost));
                if recv + lost > 0.0 {
                    lost / (recv + lost)
                } else {
                    0.0
                }
            });
            sender.link = (f64::from(pong.quic_rtt_us) / 1000.0, loss);
        }
    }
}

impl Camera {
    pub(crate) fn enabled(&self) -> bool {
        self.enabled.load(Ordering::Acquire)
    }

    pub(crate) fn add_stats(&self, live: &Live, stats: &mut abi::Stats) {
        if !self.enabled() {
            return;
        }
        let mut model = self.model.lock().unwrap();
        if model.identity != identity(live) {
            return;
        }
        let now = now_ms();
        stats.camera_send = model.sender.as_mut().map(|sender| sender.stats(now));
        stats.camera_view = model
            .watch
            .viewers
            .values()
            .map(|viewer| viewer.stats(now))
            .collect();
        stats
            .camera_view
            .sort_unstable_by_key(|viewer| viewer.session);
    }

    pub(crate) fn apply(&self, live: &Live, sink: &Arc<dyn Sink>, m: &pb::ServerMessage) -> bool {
        if !self.enabled() {
            return false;
        }
        let mut model = self.model.lock().unwrap();
        if model.identity != identity(live) || matches!(m.msg, Some(ServerMsg::ServerHello(_))) {
            model.suspend();
            model.identity = identity(live);
        }
        let mut event = None;
        let suppress = model.own.remove(&m.req);
        if suppress {
            if model
                .pending
                .as_ref()
                .is_some_and(|pending| pending.req == m.req)
            {
                let pending = model.pending.take().unwrap();
                event = Some(model.start_reply(live, m, pending));
            } else if model
                .watch
                .inflight
                .as_ref()
                .is_some_and(|(req, _)| *req == m.req)
            {
                let (_, batch) = model.watch.inflight.take().unwrap();
                if let Some(ServerMsg::Result(result)) = &m.msg {
                    event = model.watch.result(batch, result);
                    let config = model.config;
                    model.watch.refresh(&config);
                }
            }
        } else {
            match &m.msg {
                Some(ServerMsg::ServerConfig(config)) => {
                    model.config = config.camera.unwrap_or_default();
                }
                Some(ServerMsg::ServerSync(sync)) => {
                    model.watch.self_id = sync.session;
                    let config = model.config;
                    model.watch.refresh(&config);
                }
                Some(ServerMsg::UserState(user)) => {
                    if user.session == model.watch.self_id
                        && model.sender.is_some()
                        && user.camera.as_ref().is_some_and(|cam| cam.share_id == 0)
                    {
                        model.off();
                        event = Some(stopped(
                            abi::CameraStopReason::ServerEnded,
                            pb::Code::Ok,
                            "the server ended the camera",
                        ));
                    }
                    let config = model.config;
                    model.watch.update(user, &config);
                }
                Some(ServerMsg::UserRemoved(user)) => {
                    let config = model.config;
                    model.watch.remove(user.session, &config);
                }
                Some(ServerMsg::KeyframeRequest(key)) => {
                    if let Some(sender) = &mut model.sender
                        && sender.share == key.share_id
                    {
                        sender.request_key(key.layer);
                        return true;
                    }
                }
                Some(ServerMsg::Result(result))
                    if m.req == 0
                        && model.sender.is_some()
                        && result.code == pb::Code::InvalidArgument as i32 =>
                {
                    model.off();
                    event = Some(stopped(
                        abi::CameraStopReason::InvalidGops,
                        pb::Code::InvalidArgument,
                        &result.message,
                    ));
                }
                Some(ServerMsg::Pong(pong)) => model.pong(pong),
                _ => {}
            }
        }
        drop(model);
        if let Some(event) = event {
            emit(sink, event);
        }
        pump(&self.model, sink);
        suppress
    }

    pub(crate) fn attach(&self, live: &Arc<Live>, sink: &Arc<dyn Sink>) {
        if !self.enabled() {
            return;
        }
        let mut model = self.model.lock().unwrap();
        if !model.bind(live)
            || model.options.is_none()
            || model.pending.is_some()
            || model.sender.is_some()
        {
            return;
        }
        let previous = model.resume_rate;
        if model.restart(live, previous) == ERR_STATE {
            model.off();
            drop(model);
            emit(
                sink,
                stopped(
                    abi::CameraStopReason::Refused,
                    pb::Code::Unimplemented,
                    "the server has cameras off",
                ),
            );
        }
    }

    pub(crate) fn suspend(&self, _sink: &Arc<dyn Sink>) {
        self.model.lock().unwrap().suspend();
    }

    pub(crate) fn shutdown(&self, sink: &Arc<dyn Sink>) {
        let mut model = self.model.lock().unwrap();
        let was_on = model.options.is_some();
        model.off();
        model.clear_session();
        drop(model);
        if was_on {
            emit(
                sink,
                stopped(abi::CameraStopReason::Disconnected, pb::Code::Ok, ""),
            );
        }
    }

    pub(crate) async fn receive(&self, kind: u8, mut recv: ReceiveStream, _sink: &Arc<dyn Sink>) {
        if kind != wire::DOWN {
            return;
        }
        if !self.enabled() {
            recv.stop(wire::ENDED);
            return;
        }
        let Ok(Ok(header)) = timeout(Duration::from_secs(5), wire::header(&mut recv)).await else {
            recv.stop(wire::INVALID);
            return;
        };
        let (viewer, limit) = {
            let model = self.model.lock().unwrap();
            (
                model.watch.viewers.get(&header.sender).cloned(),
                plan::frame_limit(model.config.max_frame_bytes),
            )
        };
        let Some(viewer) = viewer else {
            recv.stop(wire::ENDED);
            return;
        };
        let (mut gop, mut cancelled) = match viewer.accept(&header) {
            Ok(accepted) => accepted,
            Err(code) => {
                recv.stop(code);
                return;
            }
        };
        let stop = loop {
            let result = tokio::select! {
                biased;
                code = &mut cancelled => break code.ok(),
                result = wire::frame(&mut recv, limit) => result,
            };
            match result {
                Ok(Some(frame)) => {
                    if !viewer.frame(&mut gop, frame) {
                        break cancelled.await.ok();
                    }
                }
                result => {
                    viewer.end(&gop, result.is_ok());
                    break cancelled.await.ok();
                }
            }
        };
        if let Some(code) = stop {
            recv.stop(code);
        }
    }
}

// Control replies and roster updates also drive the pump. A single timer
// handles the spacing between requests and transient failures without traffic.
fn pump(shared: &Arc<Mutex<Model>>, sink: &Arc<dyn Sink>) {
    let mut m = shared.lock().unwrap();
    let Some(live) = m.live.upgrade() else { return };
    if m.watch.inflight.is_some() || !m.config.enabled {
        return;
    }
    let batch = m.watch.batch();
    if batch.is_empty() {
        return;
    }
    if let Some(at) = m.watch.next_at
        && at > Instant::now()
    {
        if !m.watch.timer {
            m.watch.timer = true;
            let shared = Arc::downgrade(shared);
            let sink = sink.clone();
            let live = Arc::downgrade(&live);
            crate::runtime().spawn(async move {
                sleep_until(at).await;
                let (Some(shared), Some(live)) = (shared.upgrade(), live.upgrade()) else {
                    return;
                };
                {
                    let mut m = shared.lock().unwrap();
                    if m.identity != identity(&live) {
                        return;
                    }
                    m.watch.timer = false;
                }
                pump(&shared, &sink);
            });
        }
        return;
    }
    let config = m.config;
    m.watch.prepare(&batch, &config, sink);
    let req = control(
        &live,
        ClientMsg::CameraWatch(pb::CameraWatch {
            subscriptions: batch.clone(),
        }),
    );
    if req > 0 {
        m.own.insert(req as u32);
        m.watch.inflight = Some((req as u32, batch));
        m.watch.next_at = Some(Instant::now() + Duration::from_millis(250));
    } else {
        m.watch.next_at = Some(Instant::now() + Duration::from_secs(1));
        drop(m);
        pump(shared, sink);
    }
}

impl Client {
    pub fn camera_set_enabled(&self, registered: bool) -> i32 {
        // Connect changes running under this same lock before starting the worker.
        let state = self.inner.state.lock().unwrap();
        if state.running {
            return ERR_STATE;
        }
        self.inner
            .camera
            .enabled
            .store(registered && self.inner.config.camera, Ordering::Release);
        OK
    }

    pub fn camera_start(&self, options: &[u8]) -> i32 {
        self.camera_start_with(options, false)
    }

    pub fn camera_replace(&self, options: &[u8]) -> i32 {
        self.camera_start_with(options, true)
    }

    fn camera_start_with(&self, data: &[u8], replacing: bool) -> i32 {
        let Some(options) = start_options(data) else {
            return ERR_INVALID;
        };
        let Some(live) = self.live() else {
            return ERR_STATE;
        };
        let mut m = self.inner.camera.model.lock().unwrap();
        if !m.bind(&live) || !m.config.enabled || (replacing && m.options.is_none()) {
            return ERR_STATE;
        }
        m.options = Some(options);
        let rc = m.restart(&live, None);
        if rc != OK {
            m.off();
        }
        rc
    }

    pub fn camera_set_quality(&self, quality: i32) -> i32 {
        if !(0..=4).contains(&quality) {
            return ERR_INVALID;
        }
        let Some(live) = self.live() else {
            return ERR_STATE;
        };
        let mut m = self.inner.camera.model.lock().unwrap();
        if !m.bind(&live) {
            return ERR_STATE;
        }
        let Some(options) = &mut m.options else {
            return ERR_STATE;
        };
        options.quality = quality;
        let rc = m.restart(&live, None);
        if rc != OK {
            m.off();
        }
        rc
    }

    pub fn camera_stop(&self) -> i32 {
        let mut m = self.inner.camera.model.lock().unwrap();
        if m.options.is_none() {
            return OK;
        }
        m.off();
        if let Some(live) = m.live.upgrade() {
            m.send_stop(&live);
        }
        drop(m);
        let sink = self.inner.sink.clone();
        crate::runtime().spawn_blocking(move || {
            emit(
                &sink,
                stopped(abi::CameraStopReason::Local, pb::Code::Ok, ""),
            )
        });
        OK
    }

    pub fn camera_frame(&self, capture_mono_ns: u64) -> (CameraOrder, i64) {
        let mut m = self.inner.camera.model.lock().unwrap();
        if m.options.is_none() {
            return (CameraOrder::default(), i64::from(ERR_STATE));
        }
        let Some(sender) = &mut m.sender else {
            return (CameraOrder::default(), 0);
        };
        let (order, token, rescale) = sender.frame(now_ms(), (capture_mono_ns / 1000) as i64);
        if let Some(rate) = rescale
            && m.live
                .upgrade()
                .is_none_or(|live| m.restart(&live, Some(rate)) != OK)
        {
            m.off();
            drop(m);
            let sink = self.inner.sink.clone();
            crate::runtime().spawn_blocking(move || {
                emit(
                    &sink,
                    stopped(
                        abi::CameraStopReason::Disconnected,
                        pb::Code::Ok,
                        "could not start the camera again",
                    ),
                )
            });
        }
        (order, token)
    }

    pub fn camera_submit(
        &self,
        token: u32,
        layer: u8,
        flags: u8,
        temporal: u8,
        data: &[u8],
    ) -> i32 {
        if flags & !7 != 0 {
            return ERR_INVALID;
        }
        let mut m = self.inner.camera.model.lock().unwrap();
        if m.options.is_none() {
            return ERR_STATE;
        }
        let Some(sender) = &mut m.sender else {
            return ERR_WAIT;
        };
        sender.submit(now_ms(), token, layer, flags, temporal, data)
    }

    pub fn camera_watch(&self, data: &[u8]) -> i32 {
        let Ok(mut set) = abi::CameraWatchSet::decode(data) else {
            return ERR_INVALID;
        };
        if set
            .wants
            .iter()
            .any(|w| w.session == 0 || !(0..=4).contains(&w.quality))
        {
            return ERR_INVALID;
        }
        set.wants.truncate(25);
        let Some(live) = self.live() else {
            return ERR_STATE;
        };
        let shared = &self.inner.camera.model;
        let mut m = shared.lock().unwrap();
        if !m.bind(&live) {
            return ERR_STATE;
        }
        m.watch.wants = set.wants;
        let config = m.config;
        m.watch.refresh(&config);
        drop(m);
        pump(shared, &self.inner.sink);
        OK
    }

    pub fn camera_decoder_reset(&self, session: u32) -> i32 {
        let Some(live) = self.live() else {
            return ERR_STATE;
        };
        let mut m = self.inner.camera.model.lock().unwrap();
        if !m.bind(&live) {
            return ERR_STATE;
        }
        let Some(viewer) = m.watch.viewers.get(&session) else {
            return ERR_INVALID;
        };
        viewer.reset();
        OK
    }
}

#[cfg(test)]
mod tests;
