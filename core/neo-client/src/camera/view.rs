use std::{
    collections::{BTreeMap, HashMap, VecDeque},
    sync::{Arc, Mutex},
};

use tokio::sync::{Notify, oneshot};

use super::{CameraFrame, Sink, Traffic, abi, emit, now_ms, pb, plan, vp9, wire};

#[derive(Default)]
struct Playout {
    latency: Option<f64>,
    floor: f64,
    recent: VecDeque<(f64, f64)>,
}

impl Playout {
    fn presentation(&mut self, timestamp: i64, now: f64, fps: u32) -> u64 {
        if fps < 15 {
            return 0;
        }
        let media = timestamp as f64 / 1000.0;
        let delay = now - media;
        self.recent.push_back((now, delay));
        while self.recent.front().is_some_and(|(at, _)| now - at > 2000.0) {
            self.recent.pop_front();
        }
        let (low, high) = self.recent.iter().fold(
            (f64::INFINITY, f64::NEG_INFINITY),
            |(low, high), &(_, delay)| (low.min(delay), high.max(delay)),
        );
        self.floor = low;
        let interval = 1000.0 / f64::from(fps);
        let min = low + interval.min(100.0);
        let max = low + 100.0;
        let mut latency = self.latency.unwrap_or(delay + interval);
        if delay + 10.0 > latency {
            latency = (delay + 10.0).min(max);
        } else {
            let target = (high + 10.0).clamp(min, max);
            latency += (target - latency).clamp(-0.25, 0.25);
        }
        latency = latency.min(max);
        self.latency = Some(latency);
        ((media + latency) * 1_000_000.0) as u64
    }
}

enum Delivery {
    Frame(CameraFrame),
    Event(abi::camera_event::Event),
}

struct State {
    pub info: pb::CameraInfo,
    pub unsupported: String,
    generation: u64,
    max_gop: Option<u32>,
    active: Option<u32>,
    streams: BTreeMap<u32, oneshot::Sender<u32>>,
    last_ts: i64,
    playout: Playout,
    delivered: bool,
    deliveries: VecDeque<Delivery>,
    bytes: usize,
    closed: bool,
    report: abi::CameraViewStats,
    traffic: Traffic,
}

pub(super) struct Viewer {
    session: u32,
    state: Mutex<State>,
    ready: Notify,
}

pub(super) struct Gop {
    share: u32,
    generation: u64,
    index: u8,
    gop: u32,
    width: u32,
    height: u32,
    base: i64,
    checker: vp9::Gop,
    last_elapsed: u32,
}

fn unsupported(info: &pb::CameraInfo, config: &pb::CameraConfig) -> String {
    fn bad(value: u32, max: u32) -> bool {
        !(16..=8192).contains(&value) || !value.is_multiple_of(2) || (max > 0 && value > max)
    }
    let bad_size =
        |w: u32, h: u32| bad(w.max(h), config.max_width) || bad(w.min(h), config.max_height);
    if !vp9::codec_allowed(&info.codec) {
        return format!("codec {} is not allowed", info.codec);
    }
    if bad_size(info.width, info.height) {
        return "size outside the server's limits".into();
    }
    if info
        .layers
        .first()
        .is_some_and(|l| (l.width, l.height) != (info.width, info.height))
    {
        return "layer 0 is not the declared size".into();
    }
    if info.layers.iter().any(|l| bad_size(l.width, l.height)) {
        return "a layer size is outside the server's limits".into();
    }
    String::new()
}

impl State {
    fn event(&mut self, session: u32, ended: bool) {
        self.deliveries
            .push_back(Delivery::Event(abi::camera_event::Event::Viewer(
                abi::CameraViewerEvent {
                    session,
                    share_id: self.info.share_id,
                    width: self.info.width,
                    height: self.info.height,
                    fps: self.info.framerate,
                    ended,
                    unsupported: if ended {
                        String::new()
                    } else {
                        self.unsupported.clone()
                    },
                },
            )));
    }

    fn clear_frames(&mut self) {
        let dropped = self
            .deliveries
            .iter()
            .filter(|d| matches!(d, Delivery::Frame(frame) if !frame.reset))
            .count();
        self.report.dropped = self.report.dropped.saturating_add(dropped as u32);
        self.deliveries.retain(|d| matches!(d, Delivery::Event(_)));
        self.bytes = 0;
    }

    fn reset(&mut self, session: u32, force: bool) {
        if self.delivered || force {
            self.clear_frames();
            self.deliveries.push_back(Delivery::Frame(CameraFrame {
                sender: session,
                share_id: self.info.share_id,
                reset: true,
                ..Default::default()
            }));
            self.report.resets = self.report.resets.saturating_add(1);
            self.delivered = false;
        }
    }

    fn cancel(&mut self, gop: u32, code: u32) {
        if let Some(stream) = self.streams.remove(&gop) {
            let _ = stream.send(code);
        }
    }

    fn cancel_all(&mut self) {
        for (_, stream) in std::mem::take(&mut self.streams) {
            let _ = stream.send(wire::ENDED);
        }
    }

    fn cancel_active(&mut self, code: u32) {
        if let Some(gop) = self.active.take() {
            self.cancel(gop, code);
        }
    }
}

impl Viewer {
    pub fn new(
        session: u32,
        info: pb::CameraInfo,
        config: &pb::CameraConfig,
        sink: Arc<dyn Sink>,
    ) -> Arc<Self> {
        let unsupported = unsupported(&info, config);
        let report = abi::CameraViewStats {
            session,
            share_id: info.share_id,
            layer: -1,
            ..Default::default()
        };
        let mut state = State {
            info,
            unsupported,
            generation: 0,
            max_gop: None,
            active: None,
            streams: BTreeMap::new(),
            last_ts: -1,
            playout: Playout::default(),
            delivered: false,
            deliveries: VecDeque::new(),
            bytes: 0,
            closed: false,
            report,
            traffic: Traffic::default(),
        };
        state.event(session, false);
        let viewer = Arc::new(Self {
            session,
            state: Mutex::new(state),
            ready: Notify::new(),
        });
        crate::runtime().spawn(viewer.clone().deliver(sink));
        viewer
    }

    async fn deliver(self: Arc<Self>, sink: Arc<dyn Sink>) {
        loop {
            let awake = self.ready.notified();
            let delivery = {
                let mut s = self.state.lock().unwrap();
                let delivery = s.deliveries.pop_front();
                if let Some(Delivery::Frame(frame)) = &delivery {
                    s.bytes -= frame.data.len();
                }
                if delivery.is_none() && s.closed {
                    return;
                }
                delivery
            };
            if let Some(delivery) = delivery {
                let sink = sink.clone();
                let _ = tokio::task::spawn_blocking(move || match delivery {
                    Delivery::Frame(frame) => sink.camera(frame),
                    Delivery::Event(event) => emit(&sink, event),
                })
                .await;
            } else {
                awake.await;
            }
        }
    }

    pub fn stats(&self, now: f64) -> abi::CameraViewStats {
        let mut s = self.state.lock().unwrap();
        let mut report = s.report;
        (report.fps, report.bitrate) = s.traffic.rates(now);
        report.playout_delay_ms = s
            .playout
            .latency
            .map_or(0.0, |latency| (latency - s.playout.floor).max(0.0) as f32);
        report
    }

    pub fn update(&self, info: pb::CameraInfo, config: &pb::CameraConfig) {
        let mut s = self.state.lock().unwrap();
        if s.info == info {
            return;
        }
        let new_share = s.info.share_id != info.share_id;
        let changed = new_share
            || s.info.codec != info.codec
            || s.info.layers != info.layers
            || s.info.width != info.width
            || s.info.height != info.height
            || s.info.temporal_layers.max(1) != info.temporal_layers.max(1);
        if new_share || info.framerate < 15 {
            s.playout = Playout::default();
        }
        s.unsupported = unsupported(&info, config);
        s.report.share_id = info.share_id;
        s.info = info;
        if changed {
            s.report.layer = -1;
            s.report.width = 0;
            s.report.height = 0;
            s.cancel_all();
            s.generation = s.generation.wrapping_add(1);
            s.active = None;
            s.max_gop = None;
            s.reset(self.session, false);
        }
        s.event(self.session, false);
        self.ready.notify_one();
    }

    pub fn close(&self) {
        let mut s = self.state.lock().unwrap();
        if s.closed {
            return;
        }
        s.closed = true;
        s.cancel_all();
        s.clear_frames();
        s.event(self.session, true);
        self.ready.notify_one();
    }

    pub fn accept(&self, h: &wire::Header) -> Result<(Gop, oneshot::Receiver<u32>), u32> {
        let mut s = self.state.lock().unwrap();
        if s.closed || !s.unsupported.is_empty() || h.share != s.info.share_id {
            return Err(wire::ENDED);
        }
        let (width, height, temporal) = if s.info.layers.is_empty() && h.layer == 0 {
            (
                s.info.width,
                s.info.height,
                s.info.temporal_layers.clamp(1, 3),
            )
        } else {
            let Some(layer) = s.info.layers.get(usize::from(h.layer)) else {
                s.report.rejected = s.report.rejected.saturating_add(1);
                return Err(wire::INVALID);
            };
            (
                layer.width,
                layer.height,
                if layer.transcoded {
                    1
                } else {
                    s.info.temporal_layers.clamp(1, 3)
                },
            )
        };
        if s.max_gop.is_some_and(|seq| h.gop <= seq) {
            return Err(wire::SUPERSEDED);
        }
        s.max_gop = Some(h.gop);
        let now = now_ms();
        let base = if s.info.framerate >= 15 && s.last_ts > 0 && s.playout.latency.is_some() {
            let interval = 1_000_000.0 / f64::from(s.info.framerate);
            let slots = ((((now - s.playout.floor) * 1000.0 - s.last_ts as f64) / interval)
                .round())
            .max(1.0);
            (s.last_ts as f64 + slots * interval).round() as i64
        } else {
            s.last_ts
                .saturating_add(1)
                .max((now * 1000.0).round() as i64)
        };
        // Keep the decoder's current GOP and the latest candidate.
        for (gop, stream) in std::mem::take(&mut s.streams) {
            if Some(gop) == s.active {
                s.streams.insert(gop, stream);
            } else {
                let _ = stream.send(wire::SUPERSEDED);
            }
        }
        let (cancel, cancelled) = oneshot::channel();
        s.streams.insert(h.gop, cancel);
        Ok((
            Gop {
                share: h.share,
                generation: s.generation,
                index: h.layer,
                gop: h.gop,
                width,
                height,
                base,
                checker: vp9::Gop::new(width, height, temporal),
                last_elapsed: 0,
            },
            cancelled,
        ))
    }

    pub fn frame(&self, g: &mut Gop, frame: wire::Frame) -> bool {
        let correct = frame.elapsed >= g.last_elapsed
            && g.checker
                .check(&frame.data, frame.key, frame.temporal)
                .is_ok();
        let mut s = self.state.lock().unwrap();
        if s.closed || s.generation != g.generation || !s.streams.contains_key(&g.gop) {
            return false;
        }
        if !correct {
            s.report.rejected = s.report.rejected.saturating_add(1);
            s.report.dropped = s.report.dropped.saturating_add(1);
            self.end_gop(&mut s, g.gop, false);
            return false;
        }
        if frame.key {
            if let Some(old) = s.active.replace(g.gop) {
                s.cancel(old, wire::SUPERSEDED);
            }
            g.base = g.base.max(s.last_ts.saturating_add(1));
        } else if s.active != Some(g.gop) {
            s.cancel(g.gop, wire::SUPERSEDED);
            return false;
        }
        g.last_elapsed = frame.elapsed;
        if s.deliveries.len() >= 64 || s.bytes + frame.data.len() > 4 << 20 {
            s.report.queue_drops = s.report.queue_drops.saturating_add(1);
            s.report.dropped = s.report.dropped.saturating_add(1);
            s.cancel_active(wire::CONGESTION);
            s.reset(self.session, true);
            self.ready.notify_one();
            return false;
        }
        let timestamp_us = g.base.saturating_add(i64::from(frame.elapsed));
        s.last_ts = timestamp_us;
        let fps = s.info.framerate;
        let now = now_ms();
        if fps >= 15
            && s.playout
                .latency
                .is_some_and(|latency| now > timestamp_us as f64 / 1000.0 + latency)
        {
            s.report.late = s.report.late.saturating_add(1);
        }
        let present_mono_ns = s.playout.presentation(timestamp_us, now, fps);
        if frame.key {
            s.report.keyframes = s.report.keyframes.saturating_add(1);
            if s.report.layer >= 0 && s.report.layer != i32::from(g.index) {
                s.report.layer_switches = s.report.layer_switches.saturating_add(1);
            }
        }
        s.report.layer = i32::from(g.index);
        s.report.width = g.width;
        s.report.height = g.height;
        s.report.frames = s.report.frames.saturating_add(1);
        s.traffic.record(now, frame.data.len());
        s.bytes += frame.data.len();
        s.deliveries.push_back(Delivery::Frame(CameraFrame {
            sender: self.session,
            share_id: g.share,
            layer: g.index,
            reset: false,
            keyframe: frame.key,
            temporal: frame.temporal,
            width: g.width as u16,
            height: g.height as u16,
            timestamp_us,
            present_mono_ns,
            data: frame.data,
        }));
        s.delivered = true;
        self.ready.notify_one();
        true
    }

    pub fn end(&self, g: &Gop, clean: bool) {
        let mut s = self.state.lock().unwrap();
        if s.generation != g.generation || !s.streams.contains_key(&g.gop) {
            return;
        }
        self.end_gop(&mut s, g.gop, clean);
    }

    fn end_gop(&self, s: &mut State, gop: u32, clean: bool) {
        if clean {
            s.streams.remove(&gop);
            return;
        }
        s.cancel(gop, wire::INVALID);
        if s.active == Some(gop) {
            s.active = None;
            s.reset(self.session, false);
            self.ready.notify_one();
        }
    }

    pub fn reset(&self) {
        let mut s = self.state.lock().unwrap();
        s.report.dropped = s.report.dropped.saturating_add(1);
        s.cancel_active(wire::CONGESTION);
        s.reset(self.session, false);
        self.ready.notify_one();
    }
}

#[derive(Default)]
struct User {
    channel: u32,
    camera: Option<pb::CameraInfo>,
}

#[derive(Default)]
pub(super) struct Watch {
    pub self_id: u32,
    pub wants: Vec<abi::CameraWant>,
    pub viewers: HashMap<u32, Arc<Viewer>>,
    users: HashMap<u32, User>,
    applied: BTreeMap<u32, pb::CameraViewCap>,
    refused: HashMap<u32, u32>,
    pub inflight: Option<(u32, Vec<pb::CameraSubscription>)>,
    pub next_at: Option<tokio::time::Instant>,
    pub timer: bool,
}

impl Watch {
    fn camera(&self, session: u32) -> Option<&pb::CameraInfo> {
        if self.self_id == 0 || self.self_id == session {
            return None;
        }
        let user = self.users.get(&session)?;
        let self_channel = self.users.get(&self.self_id).map_or(0, |u| u.channel);
        (user.channel == self_channel)
            .then_some(user.camera.as_ref())
            .flatten()
    }

    pub fn update(&mut self, us: &pb::UserState, config: &pb::CameraConfig) {
        let user = self.users.entry(us.session).or_default();
        let moved = us.channel_id.is_some_and(|channel| channel != user.channel);
        if let Some(channel) = us.channel_id {
            user.channel = channel;
        }
        if let Some(camera) = &us.camera {
            user.camera = (camera.share_id != 0).then(|| camera.clone());
        }
        if moved && us.session == self.self_id {
            self.applied.clear();
            self.refused.clear();
            self.inflight = None;
            self.close_viewers();
        }
        self.refresh(config);
    }

    pub fn remove(&mut self, session: u32, config: &pb::CameraConfig) {
        self.users.remove(&session);
        self.refresh(config);
    }

    pub fn refresh(&mut self, config: &pb::CameraConfig) {
        for id in self.viewers.keys().copied().collect::<Vec<_>>() {
            let retained = self.applied.contains_key(&id)
                || self.wants.iter().any(|want| want.session == id)
                || self.inflight.as_ref().is_some_and(|(_, batch)| {
                    batch.iter().any(|sub| sub.session == id && sub.watch)
                });
            if let Some(info) = self.camera(id).filter(|_| retained) {
                self.viewers[&id].update(info.clone(), config);
            } else {
                self.close_viewer(id);
            }
        }
        for id in self.applied.keys().copied().collect::<Vec<_>>() {
            if self.camera(id).is_none() {
                self.applied.remove(&id);
            }
        }
        for (&id, &share) in &self.refused.clone() {
            if self.camera(id).is_none_or(|info| info.share_id != share)
                || !self.wants.iter().any(|want| want.session == id)
            {
                self.refused.remove(&id);
            }
        }
    }

    pub fn batch(&self) -> Vec<pb::CameraSubscription> {
        let mut targets = Vec::<(u32, pb::CameraViewCap)>::new();
        for want in &self.wants {
            let id = want.session;
            if self.refused.contains_key(&id) {
                continue;
            }
            let Some(info) = self.camera(id) else {
                continue;
            };
            let cap = plan::view_cap(want, info);
            if let Some(entry) = targets.iter_mut().find(|entry| entry.0 == id) {
                entry.1 = cap;
            } else {
                targets.push((id, cap));
            }
        }
        let unsubscribe = self
            .applied
            .keys()
            .filter(|id| !targets.iter().any(|t| t.0 == **id))
            .map(|&session| pb::CameraSubscription {
                session,
                watch: false,
                cap: None,
            })
            .collect::<Vec<_>>();
        unsubscribe
            .into_iter()
            .chain(
                targets
                    .into_iter()
                    .filter(|(id, cap)| self.applied.get(id) != Some(cap))
                    .map(|(session, cap)| pb::CameraSubscription {
                        session,
                        watch: true,
                        cap: Some(cap),
                    }),
            )
            .take(64)
            .collect()
    }

    pub fn prepare(
        &mut self,
        batch: &[pb::CameraSubscription],
        config: &pb::CameraConfig,
        sink: &Arc<dyn Sink>,
    ) {
        for sub in batch {
            let id = sub.session;
            if sub.watch {
                if !self.viewers.contains_key(&id)
                    && let Some(info) = self.camera(id).cloned()
                {
                    self.viewers
                        .insert(id, Viewer::new(id, info, config, sink.clone()));
                }
            } else {
                self.close_viewer(id);
            }
        }
    }

    pub fn result(
        &mut self,
        batch: Vec<pb::CameraSubscription>,
        result: &pb::Result,
    ) -> Option<abi::camera_event::Event> {
        if result.code == pb::Code::Ok as i32 {
            for sub in batch {
                if sub.watch && self.camera(sub.session).is_some() {
                    self.applied
                        .insert(sub.session, sub.cap.unwrap_or_default());
                } else {
                    self.applied.remove(&sub.session);
                }
            }
        } else if matches!(
            pb::Code::try_from(result.code),
            Ok(pb::Code::InvalidArgument | pb::Code::NotFound)
        ) && batch
            .iter()
            .any(|sub| sub.watch && sub.session == result.session)
        {
            let who = result.session;
            if let Some(info) = self.camera(who) {
                self.refused.insert(who, info.share_id);
            }
            self.applied.remove(&who);
            self.close_viewer(who);
            return Some(abi::camera_event::Event::WatchRefused(
                abi::CameraWatchRefused {
                    session: who,
                    code: result.code,
                    message: result.message.clone(),
                },
            ));
        } else {
            self.next_at = Some(tokio::time::Instant::now() + std::time::Duration::from_secs(1));
        }
        None
    }

    fn close_viewer(&mut self, id: u32) {
        if let Some(viewer) = self.viewers.remove(&id) {
            viewer.close();
        }
    }

    pub fn close_viewers(&mut self) {
        for (_, viewer) in self.viewers.drain() {
            viewer.close();
        }
    }
}
