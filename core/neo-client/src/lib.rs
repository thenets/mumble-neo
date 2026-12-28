//! Native session lifecycle. The application supplies signing and event delivery.
mod blob;
mod camera;
mod failure;
mod screen;
mod session;
mod voice;
pub use camera::{CameraFrame, CameraLayerOrder, CameraOrder};
use neo_proto::{libneo::v1 as abi, neo::v1 as pb};
use neo_transport as net;
use p256::pkcs8::DecodePublicKey;
use prost::Message;
pub use screen::ScreenEvent;
use session::Live;
use std::{
    future::Future,
    pin::Pin,
    sync::{
        Arc, Mutex, OnceLock,
        atomic::{AtomicU32, Ordering},
    },
    thread,
    time::Instant,
};
use tokio::sync::{mpsc, oneshot};

pub struct VoiceFrame {
    pub sender: u32,
    pub context: u8,
    pub seq: u16,
    pub flags: u8,
    pub via_stream: bool,
    pub pos: Option<[f32; 3]>,
    pub opus: Vec<u8>,
    pub recv_mono_ns: u64,
}
pub trait Sink: Send + Sync + 'static {
    fn event(&self, kind: i32, payload: Vec<u8>, droppable: bool);
    fn voice(&self, frame: VoiceFrame);
    fn camera(&self, frame: CameraFrame);
    /// One frame of a watched screen share (`Client::screen_watch`).
    fn screen_frame(&self, _frame: CameraFrame) {}
    /// One decrypted share audio packet of a watched share (`opus`, `seq` in
    /// 10 ms units, `sender` the sharer).
    fn share_audio(&self, _frame: VoiceFrame) {}
    /// What happened to our screen share or to a watch.
    fn screen_event(&self, _event: ScreenEvent) {}
    #[allow(clippy::result_unit_err)]
    fn sign(&self, msg: &[u8]) -> Result<[u8; 64], ()>;
}

/// A platform with restricted sockets can inject discovery and a negotiated
/// relay. The core still authenticates the server session and encrypts audio.
pub type DialFuture = Pin<Box<dyn Future<Output = Result<net::Dialed, net::Error>> + Send>>;
pub type Connector = Arc<dyn Fn(String, net::DialOptions) -> DialFuture + Send + Sync>;

fn runtime() -> &'static tokio::runtime::Runtime {
    static RUNTIME: OnceLock<tokio::runtime::Runtime> = OnceLock::new();
    RUNTIME.get_or_init(|| {
        tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .enable_all()
            .build()
            .expect("libneo runtime")
    })
}

pub fn mono_ns() -> u64 {
    #[cfg(unix)]
    {
        #[cfg(target_vendor = "apple")]
        let clock = libc::CLOCK_UPTIME_RAW;
        #[cfg(not(target_vendor = "apple"))]
        let clock = libc::CLOCK_MONOTONIC;
        let mut now = libc::timespec {
            tv_sec: 0,
            tv_nsec: 0,
        };
        // SAFETY: now is writable for one timespec.
        if unsafe { libc::clock_gettime(clock, &mut now) } == 0 {
            return now.tv_sec as u64 * 1_000_000_000 + now.tv_nsec as u64;
        }
    }
    #[cfg(windows)]
    {
        #[link(name = "kernel32")]
        unsafe extern "system" {
            fn QueryPerformanceCounter(value: *mut i64) -> i32;
            fn QueryPerformanceFrequency(value: *mut i64) -> i32;
        }
        let (mut ticks, mut hz) = (0, 0);
        // SAFETY: each output pointer references a live i64.
        if unsafe {
            QueryPerformanceFrequency(&mut hz) != 0 && QueryPerformanceCounter(&mut ticks) != 0
        } && hz > 0
        {
            return ((ticks as u128 * 1_000_000_000) / hz as u128) as u64;
        }
    }
    static START: OnceLock<Instant> = OnceLock::new();
    START.get_or_init(Instant::now).elapsed().as_nanos() as u64
}

struct Runner {
    cancel: oneshot::Sender<()>,
    thread: thread::JoinHandle<()>,
}
#[derive(Default)]
struct State {
    running: bool,
    live: Option<Arc<Live>>,
    retry: Option<mpsc::Sender<()>>,
}
struct Inner {
    config: abi::ClientConfig,
    sink: Arc<dyn Sink>,
    connector: Connector,
    state: Mutex<State>,
    req: Arc<AtomicU32>,
    blobs: blob::Blobs,
    camera: camera::Camera,
    screen: screen::Screen,
}
pub struct Client {
    inner: Arc<Inner>,
    runner: Mutex<Option<Runner>>,
    closed: std::sync::atomic::AtomicBool,
}
impl Client {
    pub fn new(config: &[u8], sink: Arc<dyn Sink>) -> Result<Self, i32> {
        Self::with_connector(
            config,
            sink,
            Arc::new(|address, options| {
                Box::pin(async move {
                    #[cfg(feature = "native")]
                    {
                        net::dial(&address, &options).await
                    }
                    #[cfg(not(feature = "native"))]
                    {
                        let _ = (address, options);
                        Err(net::Error::InvalidAddress(
                            "host connector required on this platform".into(),
                        ))
                    }
                })
            }),
        )
    }
    pub fn with_connector(
        config: &[u8],
        sink: Arc<dyn Sink>,
        connector: Connector,
    ) -> Result<Self, i32> {
        let config = abi::ClientConfig::decode(config).map_err(|_| -1)?;
        Ok(Self {
            inner: Arc::new(Inner {
                config,
                sink,
                connector,
                state: Mutex::default(),
                req: Arc::default(),
                blobs: Default::default(),
                camera: Default::default(),
                screen: Default::default(),
            }),
            runner: Mutex::default(),
            closed: false.into(),
        })
    }
    pub fn is_running(&self) -> bool {
        self.inner.state.lock().unwrap().running
    }
    pub fn connect(&self, options: &[u8]) -> i32 {
        let Ok(opts) = abi::ConnectOptions::decode(options) else {
            return -1;
        };
        if opts.address.is_empty()
            || opts.pinned_cert_sha256.iter().any(|p| p.len() != 32)
            || p256::PublicKey::from_public_key_der(&self.inner.config.identity_spki).is_err()
        {
            return -1;
        }
        let mut runner = self.runner.lock().unwrap_or_else(|e| e.into_inner());
        if self.closed.load(Ordering::Acquire) {
            return -8;
        }
        self.stop(&mut runner);
        let (cancel, stop) = oneshot::channel();
        let inner = self.inner.clone();
        inner.state.lock().unwrap().running = true;
        let worker = thread::Builder::new()
            .name("neo-session".into())
            .spawn(move || {
                runtime().block_on(async {
                    tokio::select! {
                        biased;
                        _ = stop => inner.detach(false),
                        _ = inner.run(opts) => {}
                    }
                    let mut state = inner.state.lock().unwrap();
                    state.running = false;
                    state.retry = None;
                });
            });
        match worker {
            Ok(thread) => {
                *runner = Some(Runner { cancel, thread });
                0
            }
            Err(_) => {
                self.inner.state.lock().unwrap().running = false;
                -7
            }
        }
    }
    fn stop(&self, runner: &mut Option<Runner>) -> bool {
        let Some(r) = runner.take() else { return false };
        let _ = r.cancel.send(());
        let _ = r.thread.join();
        true
    }
    pub fn close(&self) {
        self.closed.store(true, Ordering::Release);
        self.stop(&mut self.runner.lock().unwrap_or_else(|e| e.into_inner()));
    }
    pub fn disconnect(&self) -> i32 {
        let mut runner = self.runner.lock().unwrap_or_else(|e| e.into_inner());
        if self.stop(&mut runner) {
            self.inner.status(&abi::Status::default());
        }
        0
    }
    pub fn retry_now(&self) -> i32 {
        let state = self.inner.state.lock().unwrap();
        if let Some(tx) = &state.retry {
            let _ = tx.try_send(());
            0
        } else {
            -6
        }
    }
    fn live(&self) -> Option<Arc<Live>> {
        self.inner.state.lock().unwrap().live.clone()
    }
    pub fn send(&self, message: &[u8]) -> i64 {
        use pb::client_message::Msg::*;
        let Ok(msg) = pb::ClientMessage::decode(message) else {
            return -1;
        };
        if matches!(
            msg.msg,
            None | Some(
                Hello(_) | Authenticate(_) | CameraStart(_) | CameraStop(_) | CameraWatch(_)
            )
        ) || (self.inner.screen.enabled()
            && matches!(
                msg.msg,
                Some(
                    ScreenShareStart(_)
                        | ScreenShareUpdate(_)
                        | ScreenShareStop(_)
                        | ScreenShareWatch(_)
                )
            ))
            || msg.encoded_len() > net::MAX_MESSAGE_SIZE
        {
            return -1;
        }
        self.live().map_or(-6, |s| s.send(msg))
    }
    pub fn send_voice(
        &self,
        target: u8,
        seq: u16,
        flags: u8,
        pos: Option<[f32; 3]>,
        opus: &[u8],
    ) -> i32 {
        if target > 31 || flags & !3 != 0 || (flags & 2 != 0) != pos.is_some() {
            return -1;
        }
        self.live()
            .map_or(-5, |s| s.send_voice(target, seq, flags, pos, opus))
    }
    pub fn blob_get(&self, hash: &[u8]) -> i64 {
        let _guard = runtime().enter();
        self.inner.blobs.get(
            self.live().map(|l| l.session.clone()),
            self.inner.sink.clone(),
            hash,
        )
    }
    pub fn blob_put(&self, put: &[u8], bytes: &[u8]) -> i64 {
        let _guard = runtime().enter();
        self.inner.blobs.put(
            self.live().map(|l| l.session.clone()),
            self.inner.sink.clone(),
            put,
            bytes,
        )
    }
    pub fn blob_cancel(&self, id: u64) -> i32 {
        self.inner.blobs.cancel(id)
    }
}
impl Drop for Client {
    fn drop(&mut self) {
        self.close()
    }
}
