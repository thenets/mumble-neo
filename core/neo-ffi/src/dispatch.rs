use std::collections::VecDeque;
use std::sync::atomic::{AtomicI32, Ordering};
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::thread::{self, JoinHandle};
use std::time::{SystemTime, UNIX_EPOCH};

use neo_client::{CameraFrame, Sink, VoiceFrame};
use neo_proto::libneo::v1::{EventKind, Log, LogLevel, Stats};
use prost::Message;

use crate::abi::{self, Callbacks, CameraCallbacks};

const EVENT_QUEUE_SIZE: usize = 4096;

struct Event {
    kind: i32,
    payload: Vec<u8>,
}

#[derive(Default)]
struct State {
    queue: VecDeque<Event>,
    closed: bool,
    dropped: u64,
    active: usize,
}

pub(crate) struct Bridge {
    callbacks: Callbacks,
    camera: Mutex<Option<CameraCallbacks>>,
    state: Mutex<State>,
    readable: Condvar,
    writable: Condvar,
    quiescent: Condvar,
    log_level: AtomicI32,
}

impl Bridge {
    pub(crate) fn new(callbacks: Callbacks, log_level: i32) -> Self {
        Self {
            callbacks,
            camera: Mutex::new(None),
            state: Mutex::new(State::default()),
            readable: Condvar::new(),
            writable: Condvar::new(),
            quiescent: Condvar::new(),
            log_level: AtomicI32::new(log_level),
        }
    }

    pub(crate) fn spawn(self: &Arc<Self>) -> std::io::Result<JoinHandle<()>> {
        let bridge = self.clone();
        thread::Builder::new()
            .name("libneo-events".to_owned())
            .spawn(move || bridge.dispatch())
    }

    pub(crate) fn is_closed(&self) -> bool {
        self.lock().closed
    }

    pub(crate) fn stop(&self) {
        let mut state = self.lock();
        state.closed = true;
        state.queue.clear();
        self.readable.notify_all();
        self.writable.notify_all();
    }

    pub(crate) fn wait_for_callbacks(&self) {
        let mut state = self.lock();
        while state.active > 0 {
            state = self
                .quiescent
                .wait(state)
                .unwrap_or_else(|e| e.into_inner());
        }
    }

    pub(crate) fn set_log_level(&self, level: LogLevel) {
        self.log_level.store(level as i32, Ordering::Relaxed);
    }

    pub(crate) fn camera_callbacks(&self) -> MutexGuard<'_, Option<CameraCallbacks>> {
        self.camera.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub(crate) fn log(&self, level: LogLevel, message: String) -> bool {
        self.enqueue(EventKind::Log as i32, log_payload(level, message), true)
    }

    pub(crate) fn enqueue(&self, kind: i32, payload: Vec<u8>, droppable: bool) -> bool {
        let mut state = self.lock();
        while !state.closed && state.queue.len() == EVENT_QUEUE_SIZE {
            if droppable {
                state.dropped = state.dropped.saturating_add(1);
                return false;
            }
            state = self.writable.wait(state).unwrap_or_else(|e| e.into_inner());
        }
        if state.closed {
            return false;
        }
        state.queue.push_back(Event { kind, payload });
        self.readable.notify_one();
        true
    }

    fn lock(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn lease(&self) -> Option<CallbackLease<'_>> {
        let mut state = self.lock();
        if state.closed {
            return None;
        }
        state.active += 1;
        Some(CallbackLease(self))
    }

    fn take(&self) -> Option<Event> {
        let mut state = self.lock();
        while !state.closed && state.queue.is_empty() {
            state = self.readable.wait(state).unwrap_or_else(|e| e.into_inner());
        }
        let event = state.queue.pop_front();
        self.writable.notify_one();
        event
    }

    fn dispatch(&self) {
        let mut warned = 0;
        while let Some(mut event) = self.take() {
            if event.kind == EventKind::Stats as i32 {
                let dropped = self.lock().dropped;
                if dropped != 0
                    && let Ok(mut stats) = Stats::decode(event.payload.as_slice())
                {
                    stats.events_dropped = stats.events_dropped.saturating_add(dropped);
                    event.payload = stats.encode_to_vec();
                }
            }
            self.deliver(event.kind, &event.payload);
            let drained = {
                let state = self.lock();
                (state.queue.is_empty() && state.dropped != warned).then_some(state.dropped)
            };
            if let Some(dropped) = drained {
                warned = dropped;
                self.deliver(
                    EventKind::Log as i32,
                    &log_payload(
                        LogLevel::Warn,
                        format!("event queue was full: {dropped} event(s) dropped so far"),
                    ),
                );
            }
        }
    }

    fn deliver(&self, kind: i32, payload: &[u8]) {
        if let Some(callback) = self.callbacks.on_event
            && let Some(_lease) = self.lease()
        {
            // The buffer and callback context stay live until the callback returns.
            unsafe {
                callback(
                    self.callbacks.ctx,
                    kind,
                    abi::callback_bytes(payload),
                    payload.len(),
                );
            }
        }
    }
}

impl Sink for Bridge {
    fn event(&self, kind: i32, payload: Vec<u8>, droppable: bool) {
        if kind == EventKind::Log as i32
            && let Ok(log) = Log::decode(payload.as_slice())
            && log.level < self.log_level.load(Ordering::Relaxed)
        {
            return;
        }
        self.enqueue(kind, payload, droppable);
    }

    fn voice(&self, frame: VoiceFrame) {
        if let Some(callback) = self.callbacks.on_voice
            && let Some(_lease) = self.lease()
        {
            let c = abi::VoiceFrame {
                sender: frame.sender,
                context: frame.context,
                flags: frame.flags,
                via_stream: u8::from(frame.via_stream),
                seq: frame.seq,
                pos: frame.pos.as_ref().map_or(std::ptr::null(), |p| p.as_ptr()),
                opus: abi::callback_bytes(&frame.opus),
                opus_len: frame.opus.len(),
                recv_mono_ns: frame.recv_mono_ns,
            };
            // frame owns the buffers referenced by the C struct for this call.
            unsafe { callback(self.callbacks.ctx, &c) };
        }
    }

    fn sign(&self, msg: &[u8]) -> Result<[u8; 64], ()> {
        let callback = self.callbacks.sign.ok_or(())?;
        let _lease = self.lease().ok_or(())?;
        let mut signature = [0; 64];
        // The callback receives a writable signature buffer of exactly 64 bytes.
        let result = unsafe {
            callback(
                self.callbacks.ctx,
                abi::callback_bytes(msg),
                msg.len(),
                signature.as_mut_ptr(),
            )
        };
        if result == 0 { Ok(signature) } else { Err(()) }
    }

    fn camera(&self, frame: CameraFrame) {
        let callbacks = *self.camera_callbacks();
        if let Some(callbacks) = callbacks
            && let Some(callback) = callbacks.on_camera_frame
            && let Some(_lease) = self.lease()
        {
            let c = abi::VideoFrame {
                sender: frame.sender,
                share_id: frame.share_id,
                layer: frame.layer,
                keyframe: u8::from(frame.keyframe),
                temporal: frame.temporal,
                reset: u8::from(frame.reset),
                width: frame.width,
                height: frame.height,
                timestamp_us: frame.timestamp_us,
                present_mono_ns: frame.present_mono_ns,
                data: abi::callback_bytes(&frame.data),
                len: frame.data.len(),
            };
            unsafe { callback(callbacks.ctx, &c) };
        }
    }
}

struct CallbackLease<'a>(&'a Bridge);

impl Drop for CallbackLease<'_> {
    fn drop(&mut self) {
        let mut state = self.0.lock();
        state.active -= 1;
        if state.active == 0 {
            self.0.quiescent.notify_all();
        }
    }
}

fn log_payload(level: LogLevel, message: String) -> Vec<u8> {
    Log {
        level: level as i32,
        subsystem: "abi".to_owned(),
        message,
        time_unix_us: SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |duration| duration.as_micros() as i64),
    }
    .encode_to_vec()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::ffi::c_void;
    use std::sync::mpsc;
    use std::time::Duration;

    fn no_callbacks() -> Callbacks {
        Callbacks {
            ctx: std::ptr::null_mut(),
            on_event: None,
            on_voice: None,
            sign: None,
        }
    }

    #[test]
    fn closing_discards_queued_events_and_releases_waiting_producers() {
        let bridge = Arc::new(Bridge::new(no_callbacks(), LogLevel::Info as i32));
        for _ in 0..EVENT_QUEUE_SIZE {
            assert!(bridge.enqueue(EventKind::Status as i32, Vec::new(), false));
        }
        assert!(!bridge.enqueue(EventKind::Stats as i32, Vec::new(), true));
        let (result_tx, result_rx) = mpsc::channel();
        let producer = {
            let bridge = bridge.clone();
            thread::spawn(move || {
                let queued = bridge.enqueue(EventKind::ServerMessage as i32, vec![1], false);
                result_tx.send(queued).unwrap();
            })
        };
        assert!(result_rx.recv_timeout(Duration::from_millis(25)).is_err());
        bridge.stop();
        assert!(!result_rx.recv_timeout(Duration::from_secs(1)).unwrap());
        producer.join().unwrap();
        assert!(bridge.take().is_none());
        assert!(bridge.lease().is_none());
    }

    #[test]
    fn dispatcher_reports_drops_after_the_queue_drains() {
        type RecordedEvent = (i32, Vec<u8>);
        unsafe extern "C" fn record(ctx: *mut c_void, kind: i32, pb: *const u8, len: usize) {
            // Test owns the sender through dispatcher.join() and copies the borrowed payload.
            let tx = unsafe { &*ctx.cast::<mpsc::Sender<RecordedEvent>>() };
            let payload = if len == 0 {
                Vec::new()
            } else {
                unsafe { std::slice::from_raw_parts(pb, len) }.to_vec()
            };
            let _ = tx.send((kind, payload));
        }

        let (tx, rx) = mpsc::channel::<RecordedEvent>();
        let mut tx = Box::new(tx);
        let mut callbacks = no_callbacks();
        callbacks.on_event = Some(record);
        callbacks.ctx = (&mut *tx as *mut mpsc::Sender<RecordedEvent>).cast();
        let bridge = Arc::new(Bridge::new(callbacks, LogLevel::Error as i32));
        assert!(bridge.enqueue(EventKind::Stats as i32, Vec::new(), true));
        for _ in 1..EVENT_QUEUE_SIZE {
            assert!(bridge.enqueue(EventKind::ServerMessage as i32, vec![1], false));
        }
        assert!(!bridge.enqueue(EventKind::Stats as i32, Vec::new(), true));
        let worker = bridge.spawn().unwrap();
        let (kind, payload) = rx.recv_timeout(Duration::from_secs(1)).unwrap();
        assert_eq!(kind, EventKind::Stats as i32);
        assert_eq!(Stats::decode(payload.as_slice()).unwrap().events_dropped, 1);
        for _ in 1..EVENT_QUEUE_SIZE {
            let (kind, payload) = rx.recv_timeout(Duration::from_secs(1)).unwrap();
            assert_eq!(kind, EventKind::ServerMessage as i32);
            assert_eq!(payload, [1]);
        }
        let (kind, payload) = rx.recv_timeout(Duration::from_secs(1)).unwrap();
        assert_eq!(kind, EventKind::Log as i32);
        let log = Log::decode(payload.as_slice()).unwrap();
        assert_eq!(log.level, LogLevel::Warn as i32);
        assert_eq!(
            log.message,
            "event queue was full: 1 event(s) dropped so far"
        );
        bridge.stop();
        worker.join().unwrap();
    }
}
