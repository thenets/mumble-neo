//! Private, feature-gated host transport. See watch_host.h for the C contract.
use std::{
    ffi::{CStr, CString, c_char, c_void},
    ptr,
    sync::atomic::{AtomicBool, AtomicU64},
};

use async_trait::async_trait;
use bytes::Bytes;
use neo_client::Connector;
use neo_transport::{
    self as net, DialMode, DialOptions, Dialed, Error, MAX_RELAY_MESSAGE_SIZE, RelaySocket, Session,
};
use tokio::{sync::oneshot, time::timeout};

use super::{Arc, Callbacks, Handle, INVALID, Mutex, OnceLock, Ordering, new_client};

const MAX_INFO_SIZE: usize = 1 << 20;
const PIN_SIZE: usize = 32;

#[repr(i32)]
#[derive(Clone, Copy)]
enum Operation {
    Discover = 1,
    Open = 2,
    Send = 3,
    Receive = 4,
}

#[repr(C)]
pub struct WatchRequest {
    kind: Operation,
    id: u64,
    socket: u64,
    info_url: *const c_char,
    relay_url: *const c_char,
    pins: *const u8,
    pin_count: usize,
    data: *const u8,
    data_len: usize,
}

#[repr(C)]
pub struct WatchResult {
    status: i32,
    data: *const u8,
    data_len: usize,
    message: *const c_char,
    sha256: *const u8,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct WatchHostCallbacks {
    context: *mut c_void,
    start: Option<unsafe extern "C" fn(*mut c_void, *const WatchRequest)>,
    cancel: Option<unsafe extern "C" fn(*mut c_void, u64)>,
    close: Option<unsafe extern "C" fn(*mut c_void, u64)>,
    release: Option<unsafe extern "C" fn(*mut c_void)>,
}

struct Host(WatchHostCallbacks);

// The host contract requires concurrent-safe callbacks and transfers a context
// reference to us. Arc keeps it alive through every callback.
unsafe impl Send for Host {}
unsafe impl Sync for Host {}

impl Drop for Host {
    fn drop(&mut self) {
        unsafe { (self.0.release.unwrap())(self.0.context) }
    }
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn neo_watch_client_new(
    config: *const u8,
    config_len: usize,
    callbacks: *const Callbacks,
    host: *const WatchHostCallbacks,
) -> Handle {
    let Some(host) = (unsafe { host.as_ref() }).copied() else {
        return INVALID.into();
    };
    if host.start.is_none()
        || host.cancel.is_none()
        || host.close.is_none()
        || host.release.is_none()
    {
        return INVALID.into();
    }
    let host = Arc::new(Host(host));
    unsafe {
        new_client(config, config_len, callbacks, move |bytes, bridge| {
            let connector: Connector =
                Arc::new(move |address, options| Box::pin(dial(host.clone(), address, options)));
            neo_client::Client::with_connector(bytes, bridge, connector)
        })
    }
}

type Response = Result<Bytes, Error>;
type Pending = (Operation, oneshot::Sender<Response>);
type Requests = Mutex<std::collections::HashMap<u64, Pending>>;

fn requests() -> &'static Requests {
    static REQUESTS: OnceLock<Requests> = OnceLock::new();
    REQUESTS.get_or_init(Requests::default)
}

fn next_id() -> u64 {
    static NEXT: AtomicU64 = AtomicU64::new(1);
    NEXT.fetch_add(1, Ordering::Relaxed)
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn neo_watch_complete(id: u64, result: *const WatchResult) {
    let pending = requests().lock().unwrap().remove(&id);
    if let Some((operation, sender)) = pending {
        let response = match unsafe { result.as_ref() } {
            Some(result) => unsafe { result.copy_response(operation) },
            None => Err(Error::Connection("missing watch transport response".into())),
        };
        let _ = sender.send(response);
    }
}

impl WatchResult {
    unsafe fn copy_response(&self, operation: Operation) -> Response {
        if self.status == 0 {
            return match operation {
                Operation::Discover => unsafe { self.copy_data(MAX_INFO_SIZE) }.ok_or_else(|| {
                    Error::InvalidInfo("invalid or oversized watch info body".into())
                }),
                Operation::Receive => unsafe { self.copy_data(MAX_RELAY_MESSAGE_SIZE) }
                    .ok_or_else(|| Error::Protocol("invalid or oversized relay message".into())),
                Operation::Open | Operation::Send => Ok(Bytes::new()),
            };
        }
        let message = if self.message.is_null() {
            "watch transport failed".into()
        } else {
            unsafe { CStr::from_ptr(self.message) }
                .to_string_lossy()
                .into_owned()
        };
        Err(match self.status {
            -2 => Error::Protocol(message),
            -3 => Error::InvalidInfo(message),
            -4 | -5 if !self.sha256.is_null() => {
                let sha256 = unsafe { self.sha256.cast::<[u8; PIN_SIZE]>().read() };
                Error::UntrustedCertificate {
                    der: unsafe { self.copy_data(MAX_INFO_SIZE) }.unwrap_or_default(),
                    sha256,
                    reason: message,
                    pin_mismatch: self.status == -5,
                }
            }
            100..=599 => Error::HttpStatus(self.status as u16),
            _ => Error::Connection(message),
        })
    }

    unsafe fn copy_data(&self, limit: usize) -> Option<Bytes> {
        match self.data_len {
            0 => Some(Bytes::new()),
            len if len <= limit && !self.data.is_null() => Some(Bytes::copy_from_slice(unsafe {
                std::slice::from_raw_parts(self.data, len)
            })),
            _ => None,
        }
    }
}

struct Request<'a> {
    host: &'a Host,
    id: u64,
}

impl<'a> Request<'a> {
    fn start(host: &'a Host, request: &WatchRequest) -> (Self, oneshot::Receiver<Response>) {
        let (sender, receiver) = oneshot::channel();
        requests()
            .lock()
            .unwrap()
            .insert(request.id, (request.kind, sender));
        let pending = Self {
            host,
            id: request.id,
        };
        unsafe { (host.0.start.unwrap())(host.0.context, request) };
        (pending, receiver)
    }
}

impl Drop for Request<'_> {
    fn drop(&mut self) {
        let pending = requests().lock().unwrap().remove(&self.id);
        if pending.is_some() {
            unsafe { (self.host.0.cancel.unwrap())(self.host.0.context, self.id) }
        }
    }
}

impl WatchRequest {
    fn new(kind: Operation, id: u64, socket: u64) -> Self {
        Self {
            kind,
            id,
            socket,
            info_url: ptr::null(),
            relay_url: ptr::null(),
            pins: ptr::null(),
            pin_count: 0,
            data: ptr::null(),
            data_len: 0,
        }
    }

    fn start<'a>(&self, host: &'a Host) -> impl Future<Output = Response> + Send + 'a + use<'a> {
        let (pending, receiver) = Request::start(host, self);
        async move {
            let result = receiver.await;
            drop(pending);
            result.unwrap_or_else(|_| {
                Err(Error::Connection("watch transport request dropped".into()))
            })
        }
    }
}

async fn dial(host: Arc<Host>, address: String, options: DialOptions) -> Result<Dialed, Error> {
    if options.mode == DialMode::WebTransport {
        return Err(Error::InvalidAddress(
            "WebTransport is unavailable on watchOS".into(),
        ));
    }

    let info_url = net::info_url(&address)?;
    let info_c = CString::new(info_url.as_str()).unwrap();
    let pins = &options.pinned_cert_sha256;
    let discovery = WatchRequest {
        info_url: info_c.as_ptr(),
        pins: pins.as_ptr().cast(),
        pin_count: pins.len(),
        ..WatchRequest::new(Operation::Discover, next_id(), 0)
    }
    .start(&host);
    let body = timeout(options.timeout, discovery)
        .await
        .map_err(|_| Error::Timeout)??;
    let info = net::parse_server_info(&body, &info_url)?;
    let relay = info.relay_url.as_ref().ok_or(Error::NoRelay)?;
    let relay_c = CString::new(relay.as_str()).unwrap();
    let same_authority = info_url.host() == relay.host()
        && info_url.port_or_known_default() == relay.port_or_known_default();
    let relay_pins = if same_authority { pins.as_slice() } else { &[] };
    let socket = Socket {
        host: host.clone(),
        id: next_id(),
        closed: AtomicBool::new(false),
    };
    let opening = WatchRequest {
        info_url: info_c.as_ptr(),
        relay_url: relay_c.as_ptr(),
        pins: relay_pins.as_ptr().cast(),
        pin_count: relay_pins.len(),
        ..WatchRequest::new(Operation::Open, socket.id, socket.id)
    }
    .start(&host);
    let result = timeout(options.timeout, opening)
        .await
        .map_err(|_| Error::Timeout)?;
    // The client stores accepted pins for the info authority. A relay on a
    // different authority has no pin-acceptance flow.
    if let Err(error @ Error::UntrustedCertificate { .. }) = &result
        && !same_authority
    {
        return Err(Error::Connection(format!(
            "{}: {error}",
            net::authority(relay)
        )));
    }
    result?;
    Ok(Dialed {
        session: Session::over_relay(net::authority(relay), socket),
        info,
        fallback_reason: Some(
            match options.mode {
                DialMode::Relay => "The relay was forced (ConnectOptions.transport).",
                _ => "The watch host supports the WebSocket relay.",
            }
            .into(),
        ),
    })
}

struct Socket {
    host: Arc<Host>,
    id: u64,
    closed: AtomicBool,
}

impl Socket {
    fn close_host(&self) {
        if !self.closed.swap(true, Ordering::Relaxed) {
            unsafe { (self.host.0.close.unwrap())(self.host.0.context, self.id) }
        }
    }
}

impl Drop for Socket {
    fn drop(&mut self) {
        self.close_host();
    }
}

#[async_trait]
impl RelaySocket for Socket {
    async fn send(&self, data: Bytes) -> Result<(), Error> {
        if data.len() > MAX_RELAY_MESSAGE_SIZE {
            return Err(Error::Protocol("oversized relay message".into()));
        }
        let sending = WatchRequest {
            data: data.as_ptr(),
            data_len: data.len(),
            ..WatchRequest::new(Operation::Send, next_id(), self.id)
        }
        .start(&self.host);
        sending.await.map(drop)
    }

    async fn receive(&self) -> Response {
        let receiving = WatchRequest::new(Operation::Receive, next_id(), self.id).start(&self.host);
        receiving.await
    }

    async fn close(&self) {
        self.close_host();
    }
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use tokio::sync::mpsc::{UnboundedReceiver, UnboundedSender, unbounded_channel};

    use super::*;

    #[derive(Debug)]
    enum Event {
        Discover {
            id: u64,
            url: String,
            pins: Vec<[u8; PIN_SIZE]>,
        },
        Open {
            id: u64,
            url: String,
            pins: Vec<[u8; PIN_SIZE]>,
        },
        Send(u64, Vec<u8>),
        Receive {
            id: u64,
            socket: u64,
        },
        Cancel(u64),
        Close(u64),
        Release,
        Status(i32, u32),
    }

    struct FakeHost(UnboundedSender<Event>, neo_e2ee::IdentityKey);

    impl FakeHost {
        fn setup() -> (WatchHostCallbacks, UnboundedReceiver<Event>) {
            let (sender, receiver) = unbounded_channel();
            let identity = neo_e2ee::IdentityKey::generate().unwrap();
            let context = Box::into_raw(Box::new(Self(sender, identity))).cast();
            (
                WatchHostCallbacks {
                    context,
                    start: Some(Self::start),
                    cancel: Some(Self::cancel),
                    close: Some(Self::close),
                    release: Some(Self::release),
                },
                receiver,
            )
        }

        unsafe extern "C" fn start(context: *mut c_void, request: *const WatchRequest) {
            let host = unsafe { &*context.cast::<Self>() };
            let request = unsafe { &*request };
            let url = |ptr| {
                unsafe { CStr::from_ptr(ptr) }
                    .to_string_lossy()
                    .into_owned()
            };
            let pins = || unsafe {
                std::slice::from_raw_parts(request.pins.cast(), request.pin_count).to_vec()
            };
            let event = match request.kind {
                Operation::Discover => Event::Discover {
                    id: request.id,
                    url: url(request.info_url),
                    pins: pins(),
                },
                Operation::Open => Event::Open {
                    id: request.id,
                    url: url(request.relay_url),
                    pins: pins(),
                },
                Operation::Send => {
                    let data =
                        unsafe { std::slice::from_raw_parts(request.data, request.data_len) };
                    complete(request.id, 0, &[]);
                    Event::Send(request.socket, data.to_vec())
                }
                Operation::Receive => Event::Receive {
                    id: request.id,
                    socket: request.socket,
                },
            };
            let _ = host.0.send(event);
        }

        unsafe extern "C" fn on_event(
            context: *mut c_void,
            kind: i32,
            data: *const u8,
            len: usize,
        ) {
            use prost::Message;
            if kind == crate::EventKind::Status as i32 {
                let host = unsafe { &*context.cast::<Self>() };
                let bytes = if len == 0 {
                    &[]
                } else {
                    unsafe { std::slice::from_raw_parts(data, len) }
                };
                if let Ok(status) = crate::Status::decode(bytes) {
                    let _ = host.0.send(Event::Status(status.phase, status.session));
                }
            }
        }

        unsafe extern "C" fn sign(
            context: *mut c_void,
            message: *const u8,
            len: usize,
            signature: *mut u8,
        ) -> i32 {
            let host = unsafe { &*context.cast::<Self>() };
            let message = unsafe { std::slice::from_raw_parts(message, len) };
            let Ok(raw) = host.1.sign(message) else {
                return -1;
            };
            unsafe { signature.copy_from_nonoverlapping(raw.as_ptr(), raw.len()) };
            0
        }

        unsafe extern "C" fn cancel(context: *mut c_void, id: u64) {
            let _ = unsafe { &*context.cast::<Self>() }
                .0
                .send(Event::Cancel(id));
        }

        unsafe extern "C" fn close(context: *mut c_void, id: u64) {
            let _ = unsafe { &*context.cast::<Self>() }.0.send(Event::Close(id));
        }

        unsafe extern "C" fn release(context: *mut c_void) {
            let host = unsafe { Box::from_raw(context.cast::<Self>()) };
            let _ = host.0.send(Event::Release);
        }
    }

    async fn event(events: &mut UnboundedReceiver<Event>) -> Event {
        timeout(Duration::from_secs(2), events.recv())
            .await
            .unwrap()
            .unwrap()
    }

    fn complete(id: u64, status: i32, bytes: &[u8]) {
        unsafe {
            neo_watch_complete(
                id,
                &WatchResult {
                    status,
                    data: bytes.as_ptr(),
                    data_len: bytes.len(),
                    message: c"test response".as_ptr(),
                    sha256: [42u8; PIN_SIZE].as_ptr(),
                },
            )
        };
    }

    fn info(id: u64, relay: &str) {
        let body = format!(
            r#"{{"name":"Watch test","version":"1","protocol":1,
                 "webtransport":{{"url":"https://info.test/neo"}},
                 "relay":{{"url":"{relay}"}}}}"#
        );
        complete(id, 0, body.as_bytes());
    }

    fn dial_test(
        host: Arc<Host>,
        mode: DialMode,
    ) -> tokio::task::JoinHandle<Result<Dialed, Error>> {
        tokio::spawn(dial(
            host,
            "info.test:8443".into(),
            DialOptions {
                mode,
                pinned_cert_sha256: vec![[1; PIN_SIZE], [2; PIN_SIZE]],
                timeout: Duration::from_secs(3),
                ..DialOptions::default()
            },
        ))
    }

    #[tokio::test]
    async fn advertised_relay_exchanges_binary_frames_and_rediscovers() {
        let (callbacks, mut events) = FakeHost::setup();
        let host = Arc::new(Host(callbacks));
        for (advertised, authority, path, pin_count) in [
            (
                "/custom?token=abc",
                "info.test:8443",
                "/custom?token=abc",
                2,
            ),
            (
                "https://relay.test:9443/second",
                "relay.test:9443",
                "/second",
                0,
            ),
        ] {
            let dialing = dial_test(host.clone(), DialMode::Auto);
            let Event::Discover { id, url, pins } = event(&mut events).await else {
                panic!("expected discovery");
            };
            assert_eq!(url, "https://info.test:8443/api/v1/info");
            assert_eq!(pins, [[1; PIN_SIZE], [2; PIN_SIZE]]);
            info(id, advertised);
            let Event::Open {
                id: socket,
                url,
                pins,
            } = event(&mut events).await
            else {
                panic!("expected relay open");
            };
            assert_eq!(url, format!("wss://{authority}{path}"));
            assert_eq!(pins.len(), pin_count);
            complete(socket, 0, &[]);
            let dialed = dialing.await.unwrap().unwrap();
            assert_eq!(dialed.session.authority(), authority);
            assert_eq!(dialed.info.name, "Watch test");

            let Event::Receive {
                id,
                socket: reading,
            } = event(&mut events).await
            else {
                panic!("expected relay receive");
            };
            assert_eq!(reading, socket);
            dialed
                .session
                .send_datagram(Bytes::from_static(b"out"))
                .unwrap();
            let Event::Send(writing, frame) = event(&mut events).await else {
                panic!("expected concurrent send");
            };
            assert_eq!(writing, socket);
            assert_eq!(frame, b"\0out");
            complete(id, 0, b"\0in");
            assert_eq!(
                dialed.session.receive_datagram().await.unwrap().as_ref(),
                b"in"
            );

            let Event::Receive { id, .. } = event(&mut events).await else {
                panic!("expected another relay receive");
            };
            complete(id, 0, b"\x06\xcc\x01replaced");
            assert!(matches!(
                dialed.session.closed().await,
                Error::Closed { code: 204, reason } if reason == "replaced"
            ));
            assert!(matches!(event(&mut events).await, Event::Close(id) if id == socket));
        }
        drop(host);
        assert!(matches!(event(&mut events).await, Event::Release));
    }

    #[tokio::test]
    async fn cancelling_discovery_or_open_ignores_late_completion() {
        let (callbacks, mut events) = FakeHost::setup();
        let host = Arc::new(Host(callbacks));
        let discovery = dial_test(host.clone(), DialMode::Relay);
        let Event::Discover { id, .. } = event(&mut events).await else {
            panic!("expected discovery");
        };
        discovery.abort();
        assert!(discovery.await.unwrap_err().is_cancelled());
        assert!(matches!(event(&mut events).await, Event::Cancel(cancelled) if cancelled == id));
        info(id, "/late");

        let opening = dial_test(host.clone(), DialMode::Relay);
        let Event::Discover { id, .. } = event(&mut events).await else {
            panic!("expected discovery");
        };
        info(id, "/relay");
        let Event::Open { id, .. } = event(&mut events).await else {
            panic!("expected relay open");
        };
        opening.abort();
        assert!(opening.await.unwrap_err().is_cancelled());
        assert!(matches!(event(&mut events).await, Event::Cancel(cancelled) if cancelled == id));
        assert!(matches!(event(&mut events).await, Event::Close(closed) if closed == id));
        complete(id, 0, &[]);

        drop(host);
        assert!(matches!(event(&mut events).await, Event::Release));
    }

    #[tokio::test]
    async fn surfaces_host_errors_and_rejects_unavailable_transports() {
        let (callbacks, mut events) = FakeHost::setup();
        let host = Arc::new(Host(callbacks));

        assert!(matches!(
            dial_test(host.clone(), DialMode::WebTransport)
                .await
                .unwrap(),
            Err(Error::InvalidAddress(_))
        ));
        for status in [-5, 403] {
            let dialing = dial_test(host.clone(), DialMode::Relay);
            let Event::Discover { id, .. } = event(&mut events).await else {
                panic!("expected discovery");
            };
            complete(id, status, b"leaf DER");
            match dialing.await.unwrap().unwrap_err() {
                Error::UntrustedCertificate {
                    der,
                    sha256,
                    pin_mismatch,
                    ..
                } if status == -5 => {
                    assert_eq!(der.as_ref(), b"leaf DER");
                    assert_eq!(sha256, [42; PIN_SIZE]);
                    assert!(pin_mismatch);
                }
                Error::HttpStatus(403) if status == 403 => {}
                error => panic!("unexpected error: {error}"),
            }
        }

        let dialing = dial_test(host, DialMode::Auto);
        let Event::Discover { id, .. } = event(&mut events).await else {
            panic!("expected discovery");
        };
        info(id, "ws://insecure.test");
        assert!(matches!(dialing.await.unwrap(), Err(Error::NoRelay)));
    }

    #[tokio::test]
    async fn client_reconnects_via_fresh_discovery_and_free_cancels_it() {
        use neo_proto::{
            libneo::v1::{ClientConfig, ConnectOptions, Phase},
            neo::v1::{ServerConfig, ServerHello, ServerMessage, ServerSync, server_message::Msg},
        };
        use prost::Message;

        let (host, mut events) = FakeHost::setup();
        let identity_spki = unsafe { &*host.context.cast::<FakeHost>() }.1.public_spki();
        let config = ClientConfig {
            identity_spki,
            ..Default::default()
        }
        .encode_to_vec();
        let callbacks = Callbacks {
            ctx: host.context,
            on_event: Some(FakeHost::on_event),
            on_voice: None,
            sign: Some(FakeHost::sign),
        };
        let handle =
            unsafe { neo_watch_client_new(config.as_ptr(), config.len(), &callbacks, &host) };
        assert!(handle > 0);
        let options = ConnectOptions {
            address: "info.test:8443".into(),
            auto_reconnect: true,
            ..Default::default()
        }
        .encode_to_vec();
        assert_eq!(
            unsafe { crate::neo_connect(handle, options.as_ptr(), options.len()) },
            0
        );

        async fn discover(events: &mut UnboundedReceiver<Event>) -> u64 {
            loop {
                if let Event::Discover { id, .. } = event(events).await {
                    return id;
                }
            }
        }

        let first_discovery = discover(&mut events).await;
        info(first_discovery, "/relay");
        let socket = loop {
            if let Event::Open { id, .. } = event(&mut events).await {
                break id;
            }
        };
        complete(socket, 0, &[]);
        let mut read = None;
        let mut stream_open = false;
        while !stream_open || read.is_none() {
            match event(&mut events).await {
                Event::Send(id, frame) if frame == [1, 0, 0] => {
                    assert_eq!(id, socket);
                    stream_open = true;
                }
                Event::Receive { id, .. } => read = Some(id),
                _ => {}
            }
        }
        let mut frame = vec![2, 0]; // Relay DATA on the client's control stream.
        for message in [
            Msg::ServerHello(ServerHello {
                proto_major: 2,
                challenge: vec![1; 32],
                server_id: vec![2; 16],
                ..Default::default()
            }),
            Msg::ServerConfig(ServerConfig::default()),
            Msg::ServerSync(ServerSync {
                session: 7,
                ..Default::default()
            }),
        ] {
            ServerMessage {
                msg: Some(message),
                ..Default::default()
            }
            .encode_length_delimited(&mut frame)
            .unwrap();
        }
        complete(read.unwrap(), 0, &frame);

        let mut read = None;
        let mut connected = false;
        while !connected || read.is_none() {
            match event(&mut events).await {
                Event::Status(phase, session) if phase == Phase::Connected as i32 => {
                    assert_eq!(session, 7);
                    connected = true;
                }
                Event::Status(phase, _) if phase == Phase::Failed as i32 => {
                    panic!("client closed before completing the fake handshake");
                }
                Event::Receive { id, .. } => read = Some(id),
                _ => {}
            }
        }
        complete(read.unwrap(), 0, b"\x06\x00"); // Retryable relay CLOSE.

        let second_discovery = discover(&mut events).await;
        assert_ne!(first_discovery, second_discovery);
        assert_eq!(crate::neo_client_free(handle), 0);
        loop {
            match event(&mut events).await {
                Event::Cancel(id) => {
                    assert_eq!(id, second_discovery);
                    break;
                }
                Event::Release => panic!("host released before cancelling discovery"),
                _ => {}
            }
        }
        complete(second_discovery, 0, b"ignored");
        while !matches!(event(&mut events).await, Event::Release) {}
    }

    #[test]
    fn constructor_releases_its_host_on_failure_and_free() {
        let (host, mut events) = FakeHost::setup();
        let handle = unsafe { neo_watch_client_new(ptr::null(), 0, ptr::null(), &host) };
        assert_eq!(handle, i64::from(INVALID));
        assert!(matches!(events.try_recv(), Ok(Event::Release)));

        let (host, mut events) = FakeHost::setup();
        let callbacks = Callbacks {
            ctx: ptr::null_mut(),
            on_event: None,
            on_voice: None,
            sign: None,
        };
        let handle = unsafe { neo_watch_client_new(ptr::null(), 0, &callbacks, &host) };
        assert!(handle > 0);
        assert!(events.try_recv().is_err());
        assert_eq!(crate::neo_client_free(handle), 0);
        assert!(matches!(events.try_recv(), Ok(Event::Release)));
    }
}
