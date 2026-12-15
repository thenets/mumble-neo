use neo_transport::{SendStream, Session, StreamError};
use std::{
    collections::VecDeque,
    future::pending,
    io,
    sync::{
        Arc,
        atomic::{AtomicU64, AtomicUsize, Ordering::Relaxed},
    },
    time::Duration,
};
use tokio::{
    io::AsyncWriteExt,
    sync::{Semaphore, mpsc, oneshot},
    time::timeout,
};

use super::{
    CameraLayerOrder, CameraOrder, ERR_INVALID, ERR_WAIT, OK, Traffic, abi, plan,
    rate::{Bucket, Rate, RateState},
    vp9, wire,
};

struct Upload {
    tx: Option<mpsc::Sender<Vec<u8>>>,
    queued: Arc<AtomicUsize>,
    status: Arc<AtomicU64>,
    reset: Option<oneshot::Sender<u32>>,
    noted: bool,
    start: i64,
    key_bytes: usize,
    checker: vp9::Gop,
}

const WRITING: u64 = 0;
const ENDED: u64 = 1;

impl Upload {
    fn new(
        session: Session,
        slots: &Arc<Semaphore>,
        header: [u8; 9],
        start: i64,
        checker: vp9::Gop,
    ) -> Option<Self> {
        let permit = slots.clone().try_acquire_owned().ok()?;
        let (tx, mut rx) = mpsc::channel::<Vec<u8>>(64);
        let queued = Arc::new(AtomicUsize::new(0));
        let status = Arc::new(AtomicU64::new(WRITING));
        let (bytes, result) = (queued.clone(), status.clone());
        let (reset, reset_rx) = oneshot::channel();
        crate::runtime().spawn(async move {
            let _permit = permit;
            let cancel = async {
                match reset_rx.await {
                    Ok(code) => code,
                    Err(_) => pending().await,
                }
            };
            tokio::pin!(cancel);
            let opened = tokio::select! {
                biased;
                _ = &mut cancel => return,
                opened = timeout(Duration::from_secs(2), session.open_uni(wire::UP)) => opened,
            };
            let status = match opened {
                Ok(Ok(mut stream)) => {
                    let outcome = tokio::select! {
                        biased;
                        code = &mut cancel => {
                            stream.reset(code);
                            Ok(())
                        }
                        outcome = write_gop(&mut stream, &header, &mut rx, &bytes) => outcome,
                    };
                    if outcome.is_err() {
                        stream.reset(0);
                    }
                    outcome.as_ref().err().map_or(ENDED, upload_status)
                }
                Ok(Err(neo_transport::Error::Io(error))) => upload_status(&error),
                _ => ENDED,
            };
            result.store(status, Relaxed);
        });
        Some(Self {
            tx: Some(tx),
            queued,
            status,
            reset: Some(reset),
            noted: false,
            start,
            key_bytes: 0,
            checker,
        })
    }

    fn buffered(&self) -> usize {
        self.queued.load(Relaxed)
    }
    fn healthy(&self) -> bool {
        self.status.load(Relaxed) == WRITING
    }

    fn take_bandwidth_reset(&mut self) -> bool {
        if self.noted || self.status.load(Relaxed) != ENDED + 1 + u64::from(wire::BANDWIDTH) {
            return false;
        }
        self.noted = true;
        true
    }

    fn write(&self, data: Vec<u8>) -> bool {
        let Some(tx) = &self.tx else { return false };
        if !self.healthy() {
            return false;
        }
        let len = data.len();
        self.queued.fetch_add(len, Relaxed);
        if tx.try_send(data).is_err() {
            self.queued.fetch_sub(len, Relaxed);
            return false;
        }
        true
    }

    fn finish(&mut self) {
        self.tx.take();
    }

    fn supersede(mut self) {
        if let Some(reset) = self.reset.take() {
            let _ = reset.send(wire::SUPERSEDED);
        }
    }
}

fn upload_status(error: &io::Error) -> u64 {
    match error
        .get_ref()
        .and_then(|error| error.downcast_ref::<StreamError>())
    {
        Some(StreamError::Stopped(code)) => ENDED + 1 + u64::from(*code),
        _ => ENDED,
    }
}

async fn write_gop(
    stream: &mut SendStream,
    header: &[u8],
    rx: &mut mpsc::Receiver<Vec<u8>>,
    queued: &AtomicUsize,
) -> io::Result<()> {
    const DEADLINE: Duration = Duration::from_secs(3);
    timeout(DEADLINE, stream.write_all(header)).await??;
    loop {
        let data = tokio::select! {
            biased;
            stopped = stream.stopped() => return stopped,
            data = rx.recv() => data,
        };
        let Some(data) = data else {
            return timeout(DEADLINE, stream.shutdown()).await?;
        };
        timeout(DEADLINE, async {
            stream.write_all(&data).await?;
            stream.flush().await
        })
        .await??;
        queued.fetch_sub(data.len(), Relaxed);
    }
}

struct Pending {
    token: u32,
    at: f64,
    timestamp: i64,
    cost: f64,
}

struct Layer {
    gop: Option<Upload>,
    previous: Option<Upload>,
    failed: Option<Upload>,
    seq: u32,
    pending: VecDeque<Pending>,
    need_key: bool,
    last_key: f64,
    avg_key: f64,
    avg_delta: f64,
    key_wait: Option<f64>,
    correction: f64,
    configured: u32,
    window: [usize; 4], // Bytes, encoded frames, offered frames, bucket skips.
    report: abi::CameraLayerSendStats,
    traffic: Traffic,
    superseded: u32,
}

impl Default for Layer {
    fn default() -> Self {
        Self {
            gop: None,
            previous: None,
            failed: None,
            seq: 0,
            pending: VecDeque::new(),
            need_key: true,
            last_key: f64::NEG_INFINITY,
            avg_key: 0.0,
            avg_delta: 0.0,
            key_wait: None,
            correction: 1.0,
            configured: 0,
            window: [0; 4],
            report: abi::CameraLayerSendStats::default(),
            traffic: Traffic::default(),
            superseded: 0,
        }
    }
}

impl Layer {
    fn skip_for_bucket(&mut self) {
        self.window[3] += 1;
        self.report.bucket_skips = self.report.bucket_skips.saturating_add(1);
        self.report.dropped = self.report.dropped.saturating_add(1);
    }

    fn supersede_previous(&mut self) {
        if let Some(previous) = self.previous.take()
            && previous.healthy()
            && previous.buffered() > 0
        {
            previous.supersede();
            self.superseded = self.superseded.saturating_add(1);
        }
    }

    fn rotate_gop(&mut self, supersede_above: usize) {
        self.supersede_previous();
        if let Some(mut gop) = self.gop.take() {
            if !gop.healthy() {
                gop.finish();
                self.failed = Some(gop);
            } else if gop.buffered() > supersede_above {
                gop.supersede();
                self.superseded = self.superseded.saturating_add(1);
            } else {
                gop.finish();
                self.previous = Some(gop);
            }
        }
    }

    fn finish_current(&mut self) {
        if let Some(mut gop) = self.gop.take() {
            gop.finish();
            if !gop.healthy() {
                self.failed = Some(gop);
            }
        }
    }

    fn recover(&mut self, retry_immediately: bool) {
        self.finish_current();
        self.need_key = true;
        if retry_immediately {
            self.last_key = f64::NEG_INFINITY;
        }
    }

    fn budget(target: u32, fps: u32) -> usize {
        (96 << 10)
            .max((f64::from(target) * 0.4 / 8.0).round() as usize)
            .max((f64::from(target) * 2.5 / f64::from(fps) / 8.0).round() as usize)
            .min(4 << 20)
    }
}

pub(super) struct SenderSetup {
    pub config: super::pb::CameraConfig,
    pub session: Session,
    pub slots: Arc<Semaphore>,
    pub token: u32,
    pub generation: u32,
}

pub(super) struct Sender {
    pub share: u32,
    pub rate: Rate,
    pub generation: u32,
    pub token: u32,
    temporal: u8,
    layers: Vec<Layer>,
    limit: usize,
    bucket: Option<Bucket>,
    session: Session,
    slots: Arc<Semaphore>,
    declared_fps: u32,
    fps: u32,
    fps_changed: Option<f64>,
    due: f64,
    timestamp: i64,
    sampled: f64,
    window_at: f64,
    budget_drops: bool,
    fill: f64,
    pub link: (f64, f64),
    captures: Traffic,
}

impl Sender {
    pub fn new(share: u32, temporal: u8, rate: Rate, setup: SenderSetup, now: f64) -> Self {
        let SenderSetup {
            config,
            session,
            slots,
            token,
            generation,
        } = setup;
        let limit = plan::frame_limit(config.max_frame_bytes);
        let layers = rate
            .step()
            .layers
            .iter()
            .map(|_| Layer::default())
            .collect();
        let declared_fps = rate.step().fps;
        let mut sender = Self {
            share,
            rate,
            generation,
            token,
            temporal,
            layers,
            limit,
            bucket: (config.max_bitrate > 0).then(|| Bucket::new(config.max_bitrate, limit, now)),
            session,
            slots,
            declared_fps,
            fps: 0,
            fps_changed: None,
            due: f64::NEG_INFINITY,
            timestamp: -1,
            sampled: now,
            window_at: now,
            budget_drops: false,
            fill: 0.0,
            link: (0.0, 0.0),
            captures: Traffic::default(),
        };
        sender.configure();
        sender
    }

    pub fn stats(&mut self, now: f64) -> abi::CameraSendStats {
        self.note_bandwidth_resets();
        let plan = self.rate.step();
        let layers: Vec<_> = self
            .layers
            .iter_mut()
            .zip(&plan.layers)
            .enumerate()
            .map(|(i, (layer, plan))| {
                let mut report = layer.report;
                report.width = plan.width;
                report.height = plan.height;
                (report.fps, report.bitrate) = layer.traffic.rates(now);
                report.target_bitrate = self.rate.state.target[i];
                report.configured_bitrate = layer.configured;
                report.paused = i == 0 && self.rate.state.paused;
                report
            })
            .collect();
        abi::CameraSendStats {
            share_id: self.share,
            step: self.rate.state.index as u32,
            steps: self.rate.ladder.len() as u32,
            fps: self.captures.rates(now).0,
            target_fps: self.fps,
            bitrate: layers
                .iter()
                .fold(0u32, |total, layer| total.saturating_add(layer.bitrate)),
            superseded: self
                .layers
                .iter()
                .fold(0u32, |total, layer| total.saturating_add(layer.superseded)),
            temporal_layers: u32::from(self.temporal),
            layers,
        }
    }

    pub fn request_key(&mut self, layer: u32) {
        if let Some(layer) = self.layers.get_mut(layer as usize) {
            layer.need_key = true;
        }
    }

    fn configure(&mut self) {
        let fps = self.rate.step().fps;
        let mut changed = self.fps != fps;
        self.fps = fps;
        for (layer, target) in self.layers.iter_mut().zip(self.rate.state.target) {
            let bitrate = ((f64::from(target) * layer.correction).round() as u32).max(50_000);
            changed |= layer.configured != bitrate;
            layer.configured = bitrate;
        }
        if changed {
            self.generation = self.generation.wrapping_add(1).max(1);
        }
    }

    fn note_bandwidth_resets(&mut self) {
        let mut cuts = 0;
        for layer in &mut self.layers {
            let failed = layer
                .gop
                .as_mut()
                .filter(|gop| !gop.healthy())
                .or(layer.failed.as_mut());
            if failed.is_some_and(Upload::take_bandwidth_reset) {
                layer.report.bandwidth_resets = layer.report.bandwidth_resets.saturating_add(1);
                cuts += 1;
            }
        }
        if cuts > 0 {
            for _ in 0..cuts {
                self.rate.cut();
                for layer in &mut self.layers {
                    layer.correction = (layer.correction * 0.8).max(0.3);
                }
            }
            self.configure();
        }
    }

    fn tick(&mut self, now: f64) -> Option<RateState> {
        if now - self.sampled < 1000.0 {
            return None;
        }
        self.sampled = now;
        let was_paused = self.rate.state.paused;
        if now - self.window_at >= 2000.0 {
            let span = now - self.window_at;
            self.window_at = now;
            for (i, layer) in self.layers.iter_mut().enumerate() {
                let [bytes, encoded, offered, skips] = std::mem::take(&mut layer.window);
                if offered < 10 || (i == 0 && was_paused) {
                    continue;
                }
                if i == 0 && skips > 0 && encoded * 3 < offered {
                    self.rate.pause(now);
                }
                if encoded < 5 {
                    continue;
                }
                let actual =
                    bytes as f64 * 8000.0 / span * (offered as f64 / encoded as f64).max(1.0);
                let target = f64::from(self.rate.state.target[i]);
                layer.correction = if actual > target * 1.05 {
                    (layer.correction * (target / actual).sqrt()).max(0.3)
                } else {
                    (layer.correction * 1.05).min(1.0)
                };
            }
        }
        let bytes: usize = self
            .layers
            .iter()
            .flat_map(|l| [&l.gop, &l.previous])
            .filter_map(Option::as_ref)
            .filter(|g| g.healthy())
            .map(Upload::buffered)
            .sum();
        let [top, small] = self.rate.state.target;
        let active = if self.rate.state.paused {
            small
        } else {
            top + small
        };
        let fill = bytes as f64 * 8.0 / f64::from(active.max(1));
        let (rtt, loss) = std::mem::take(&mut self.link);
        let drops = std::mem::take(&mut self.budget_drops);
        let growth = fill - std::mem::replace(&mut self.fill, fill);
        if self.rate.sample(now, drops, fill, growth, rtt, loss) {
            return Some(self.rate.state);
        }
        match (was_paused, self.rate.state.paused) {
            (false, true) => {
                self.layers[0].finish_current();
                self.layers[0].supersede_previous();
            }
            (true, false) => self.layers[0].recover(true),
            _ => {}
        }
        self.configure();
        if self.fps == self.declared_fps {
            self.fps_changed = None;
        } else if now - *self.fps_changed.get_or_insert(now) >= 5000.0 {
            return Some(self.rate.state);
        }
        None
    }

    pub fn frame(&mut self, now: f64, capture: i64) -> (CameraOrder, i64, Option<RateState>) {
        self.note_bandwidth_resets();
        if let Some(rate) = self.tick(now) {
            return (CameraOrder::default(), 0, Some(rate));
        }
        let mut order = CameraOrder {
            share_id: self.share,
            config_gen: self.generation,
            fps: self.fps as u16,
            temporal_layers: self.temporal,
            encode: 0,
            layers: self
                .rate
                .step()
                .layers
                .iter()
                .zip(&self.layers)
                .enumerate()
                .map(|(i, (plan, layer))| CameraLayerOrder {
                    width: plan.width as u16,
                    height: plan.height as u16,
                    bitrate: layer.configured,
                    encode: false,
                    keyframe: false,
                    paused: i == 0 && self.rate.state.paused,
                })
                .collect(),
        };
        let interval = 1000.0 / f64::from(self.fps);
        if now < self.due - interval * 0.15 {
            return (order, 0, None);
        }
        for layer in &mut self.layers {
            layer.pending.retain(|p| now - p.at <= 1000.0);
        }
        let level = self.bucket.as_mut().map_or(f64::INFINITY, |b| b.level(now));
        let mut available = level
            - self
                .layers
                .iter()
                .flat_map(|l| &l.pending)
                .map(|p| p.cost)
                .sum::<f64>();
        let mut reserve = 0.0;
        let token = self.token.wrapping_add(1).max(1);
        let timestamp = self.timestamp.saturating_add(1).max(if capture > 0 {
            capture
        } else {
            (now * 1000.0).round() as i64
        });
        let simulcast = self.layers.len() > 1;
        for (i, layer) in self.layers.iter_mut().enumerate().rev() {
            if order.layers[i].paused {
                continue;
            }
            layer.window[2] += 1;
            let target = self.rate.state.target[i];
            let delta = if layer.avg_delta > 0.0 {
                layer.avg_delta
            } else {
                f64::from(target) * layer.correction / f64::from(self.fps) / 8.0 + 10.0
            };
            let estimated_key = if layer.avg_key > 0.0 {
                layer.avg_key
            } else {
                (delta * 6.0).max(f64::from(target) * layer.correction / 32.0)
            };
            let avail = available - reserve;
            reserve += delta * (f64::from(self.fps) / 4.0).max(1.0);
            if layer.pending.len() > 1 {
                layer.report.queue_drops = layer.report.queue_drops.saturating_add(1);
                layer.report.dropped = layer.report.dropped.saturating_add(1);
                continue;
            }
            let healthy = layer.gop.as_ref().is_some_and(Upload::healthy);
            if !healthy {
                layer.need_key = true;
            }
            let since_key = now - layer.last_key;
            let mut key = (layer.need_key || since_key >= if i == 0 { 4000.0 } else { 2000.0 })
                && since_key >= 1000.0;
            let mut bank = 0.0;
            if key && estimated_key > avail {
                key = false;
                let waited = now - *layer.key_wait.get_or_insert(now);
                if let Some(bucket) = &self.bucket {
                    let fits = layer.need_key
                        && (i == 0 || !simulcast)
                        && estimated_key + (level - avail) + delta <= bucket.capacity;
                    if fits && waited < 1500.0 {
                        bank = estimated_key * waited / 1500.0;
                    } else if (fits || waited >= 2000.0)
                        && delta > avail - estimated_key
                        && level < bucket.capacity - delta
                    {
                        layer.skip_for_bucket();
                        continue;
                    }
                }
                if !healthy {
                    layer.skip_for_bucket();
                    continue;
                }
            }
            if !key {
                let Some(gop) = layer.gop.as_ref().filter(|_| healthy) else {
                    layer.report.dropped = layer.report.dropped.saturating_add(1);
                    continue;
                };
                if gop.buffered() >= Layer::budget(target, self.fps) + gop.key_bytes {
                    self.budget_drops = true;
                    layer.report.dropped = layer.report.dropped.saturating_add(1);
                    continue;
                }
                if delta > avail - bank {
                    layer.skip_for_bucket();
                    continue;
                }
            }
            let cost = if key { estimated_key } else { delta };
            if key {
                layer.key_wait = None;
                layer.last_key = now;
                layer.need_key = false;
            }
            layer.pending.push_back(Pending {
                token,
                at: now,
                timestamp,
                cost,
            });
            available -= cost;
            order.layers[i].encode = true;
            order.layers[i].keyframe = key;
            order.encode += 1;
        }
        if order.encode == 0 {
            return (order, 0, None);
        }
        self.captures.record(now, 0);
        self.token = token;
        self.timestamp = timestamp;
        self.due = if self.due.is_finite() {
            (self.due + interval).max(now + interval / 2.0)
        } else {
            now + interval
        };
        (order, i64::from(token), None)
    }

    pub fn submit(
        &mut self,
        now: f64,
        token: u32,
        index: u8,
        flags: u8,
        temporal: u8,
        data: &[u8],
    ) -> i32 {
        self.note_bandwidth_resets();
        let i = usize::from(index);
        let Some(layer) = self.layers.get_mut(i) else {
            return ERR_WAIT;
        };
        let Some(pos) = layer
            .pending
            .iter()
            .position(|p| p.token == token && now - p.at <= 1000.0)
        else {
            return ERR_WAIT;
        };
        let timestamp = layer.pending[pos].timestamp;
        let elapsed = (now - layer.pending[pos].at).max(0.0) as f32;
        let previous = layer.report.encode_ms;
        layer.report.encode_ms = if previous == 0.0 {
            elapsed
        } else {
            previous * 0.9 + elapsed * 0.1
        };
        layer.pending.drain(..=pos);
        if flags & 4 != 0 {
            layer.report.dropped = layer.report.dropped.saturating_add(1);
            layer.recover(true);
            return OK;
        }
        if flags & 2 != 0 {
            return OK;
        }
        let key = flags & 1 != 0;
        let temporal = if key { 0 } else { temporal };
        if data.len() > self.limit {
            layer.report.dropped = layer.report.dropped.saturating_add(1);
            layer.recover(true);
            return ERR_WAIT;
        }
        if data.is_empty() || temporal >= self.temporal {
            layer.report.invalid = layer.report.invalid.saturating_add(1);
            layer.report.dropped = layer.report.dropped.saturating_add(1);
            layer.recover(true);
            return ERR_INVALID;
        }
        if i == 0 && self.rate.state.paused {
            return ERR_WAIT;
        }
        let plan = &self.rate.step().layers[i];
        // Validate a keyframe before rotating the upload stream.
        let mut new_gop =
            key.then(|| vp9::Gop::new(plan.width, plan.height, u32::from(self.temporal)));
        let checker = new_gop
            .as_mut()
            .or_else(|| layer.gop.as_mut().map(|gop| &mut gop.checker));
        if checker.is_some_and(|checker| checker.check(data, key, temporal).is_err()) {
            layer.report.invalid = layer.report.invalid.saturating_add(1);
            layer.report.dropped = layer.report.dropped.saturating_add(1);
            layer.recover(key);
            return ERR_INVALID;
        }
        let cost = data.len() + 10;
        let (avg, weight) = if key {
            (&mut layer.avg_key, 0.5)
        } else {
            (&mut layer.avg_delta, 0.1)
        };
        *avg = if *avg == 0.0 {
            cost as f64
        } else {
            *avg * (1.0 - weight) + cost as f64 * weight
        };
        if let Some(checker) = new_gop {
            layer.need_key = false;
            let budget = Layer::budget(self.rate.state.target[i], self.fps);
            layer.rotate_gop(budget / 4);
            layer.seq = layer.seq.wrapping_add(1);
            let header = wire::upload_header(self.share, index, layer.seq);
            layer.gop = Upload::new(
                self.session.clone(),
                &self.slots,
                header,
                timestamp,
                checker,
            );
            if layer.gop.is_some() {
                layer.report.gops = layer.report.gops.saturating_add(1);
            }
        }
        let Some(gop) = layer.gop.as_mut() else {
            layer.report.dropped = layer.report.dropped.saturating_add(1);
            layer.need_key = true;
            return ERR_WAIT;
        };
        let elapsed = timestamp
            .saturating_sub(gop.start)
            .clamp(0, i64::from(u32::MAX)) as u32;
        let bytes = wire::encode(data, key, temporal, elapsed);
        if key {
            gop.key_bytes = bytes.len();
        }
        let bytes_sent = bytes.len();
        if !gop.write(bytes) {
            if gop.healthy() {
                layer.report.queue_drops = layer.report.queue_drops.saturating_add(1);
                self.budget_drops = true;
            }
            layer.report.dropped = layer.report.dropped.saturating_add(1);
            layer.recover(false);
            self.note_bandwidth_resets();
            return ERR_WAIT;
        }
        if elapsed > 0xf0000000 {
            layer.need_key = true;
        }
        if let Some(bucket) = &mut self.bucket {
            bucket.take(cost, now);
        }
        layer.window[0] += cost;
        layer.window[1] += 1;
        layer.traffic.record(now, bytes_sent);
        layer.report.frames_encoded = layer.report.frames_encoded.saturating_add(1);
        if key {
            layer.report.keyframes = layer.report.keyframes.saturating_add(1);
        }
        OK
    }
}
