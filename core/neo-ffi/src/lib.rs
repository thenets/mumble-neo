//! C ABI for the Mumble Neo client. See server/cmd/libneo/libneo.h for the
//! host's pointer, callback, and lifetime requirements.
#![deny(unsafe_op_in_unsafe_fn)]

mod abi;
mod dispatch;
#[cfg(not(feature = "native"))]
mod watch_host;

pub use abi::{Callbacks, CameraCallbacks, CameraLayerOrder, CameraOrder, VideoFrame, VoiceFrame};

use std::backtrace::Backtrace;
use std::collections::HashMap;
use std::ffi::{CStr, CString, c_char};
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::{Arc, Mutex, OnceLock, RwLock};
use std::thread::JoinHandle;

use neo_client::Client;
use neo_proto::libneo::v1::{ClientConfig, EventKind, LogLevel, Status};
use prost::Message;

use dispatch::Bridge;

pub type Handle = i64;
const OK: i32 = 0;
const INVALID: i32 = -1;
const BAD_HANDLE: i32 = -2;
const PANIC: i32 = -7;
const CLOSED: i32 = -8;
const MAX_BUFFER: usize = 1 << 30;

struct Entry {
    client: Client,
    bridge: Arc<Bridge>,
    operations: RwLock<()>,
    // Serialize camera registration and connection changes without holding
    // callback storage while Client joins a previous session.
    session_controls: Mutex<()>,
    dispatcher: Mutex<Option<JoinHandle<()>>>,
}

type Clients = Mutex<HashMap<Handle, Arc<Entry>>>;
static CLIENTS: OnceLock<Clients> = OnceLock::new();
static NEXT_HANDLE: AtomicI64 = AtomicI64::new(1);

fn clients() -> &'static Clients {
    CLIENTS.get_or_init(Clients::default)
}

fn guard<R: From<i32>>(bridge: Option<&Bridge>, name: &str, f: impl FnOnce() -> R) -> R {
    match catch_unwind(AssertUnwindSafe(f)) {
        Ok(result) => result,
        Err(payload) => {
            if let Some(bridge) = bridge {
                let message = payload
                    .downcast_ref::<String>()
                    .map(String::as_str)
                    .or_else(|| payload.downcast_ref::<&str>().copied())
                    .unwrap_or("unknown panic");
                bridge.log(
                    LogLevel::Error,
                    format!("{name}: {message}\n{}", Backtrace::force_capture()),
                );
            }
            PANIC.into()
        }
    }
}

fn call<R: From<i32>>(handle: Handle, name: &str, f: impl FnOnce(&Entry) -> R) -> R {
    let entry = clients()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(&handle)
        .cloned();
    let Some(entry) = entry else {
        return BAD_HANDLE.into();
    };
    let _operation = entry.operations.read().unwrap_or_else(|e| e.into_inner());
    if entry.bridge.is_closed() {
        return CLOSED.into();
    }
    guard(Some(&entry.bridge), name, || f(&entry))
}

// The C caller owns readable memory for the length it passes. Copy that memory
// before returning, including on calls that pass the resulting bytes to Client.
unsafe fn copy_buffer(ptr: *const u8, len: usize) -> Result<Vec<u8>, i32> {
    if len == 0 {
        return Ok(Vec::new());
    }
    if ptr.is_null() || len > MAX_BUFFER {
        return Err(INVALID);
    }
    Ok(unsafe { std::slice::from_raw_parts(ptr, len) }.to_vec())
}

#[unsafe(no_mangle)]
pub extern "C" fn neo_version() -> *const c_char {
    static VERSION: OnceLock<CString> = OnceLock::new();
    VERSION
        .get_or_init(|| {
            CString::new(format!(
                "libneo {} (protocol 2, Rust {}/{})",
                env!("CARGO_PKG_VERSION"),
                std::env::consts::OS,
                std::env::consts::ARCH
            ))
            .expect("version metadata has no NUL")
        })
        .as_ptr()
}

/// # Safety
/// The configuration buffer and callback struct must be valid for this call.
/// Callback contexts must remain valid until the client is freed.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn neo_client_new(
    cfg_pb: *const u8,
    cfg_len: usize,
    cb: *const Callbacks,
) -> Handle {
    unsafe {
        new_client(cfg_pb, cfg_len, cb, |bytes, bridge| {
            Client::new(bytes, bridge)
        })
    }
}

unsafe fn new_client(
    cfg_pb: *const u8,
    cfg_len: usize,
    cb: *const Callbacks,
    create: impl FnOnce(&[u8], Arc<Bridge>) -> Result<Client, i32>,
) -> Handle {
    guard(None, "new_client", move || {
        if cb.is_null() {
            return INVALID.into();
        }
        let Ok(bytes) = (unsafe { copy_buffer(cfg_pb, cfg_len) }) else {
            return INVALID.into();
        };
        let Ok(cfg) = ClientConfig::decode(bytes.as_slice()) else {
            return INVALID.into();
        };
        // The watch nightly renamed this method before the new name reached stable.
        #[cfg_attr(target_os = "watchos", allow(deprecated))]
        let Ok(handle) =
            NEXT_HANDLE.fetch_update(Ordering::Relaxed, Ordering::Relaxed, |n| n.checked_add(1))
        else {
            return PANIC.into();
        };
        let log_level = if cfg.log_level == 0 {
            LogLevel::Info as i32
        } else {
            cfg.log_level
        };
        let bridge = Arc::new(Bridge::new(unsafe { cb.read() }, log_level));
        bridge.enqueue(
            EventKind::Status as i32,
            Status::default().encode_to_vec(),
            false,
        );
        let client = match create(&bytes, bridge.clone()) {
            Ok(client) => client,
            Err(error) => return error.into(),
        };
        let dispatcher = match bridge.spawn() {
            Ok(dispatcher) => dispatcher,
            Err(_) => {
                bridge.stop();
                client.close();
                return PANIC.into();
            }
        };
        let entry = Arc::new(Entry {
            client,
            bridge,
            operations: RwLock::new(()),
            session_controls: Mutex::new(()),
            dispatcher: Mutex::new(Some(dispatcher)),
        });
        clients()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(handle, entry);
        handle
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn neo_client_free(h: Handle) -> i32 {
    let Some(entry) = clients()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .remove(&h)
    else {
        return BAD_HANDLE;
    };
    // Reject new callbacks and release blocked producers before joining workers.
    entry.bridge.stop();
    let _exclusive = entry.operations.write().unwrap_or_else(|e| e.into_inner());
    let result = guard(Some(&entry.bridge), "neo_client_free", || {
        entry.client.close();
        OK
    });
    entry.bridge.wait_for_callbacks();
    let dispatcher = entry
        .dispatcher
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .take();
    if dispatcher.is_some_and(|worker| worker.join().is_err()) {
        return PANIC;
    }
    result
}

/// # Safety
/// `opts_pb` must refer to `opts_len` readable bytes when nonempty.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn neo_connect(h: Handle, opts_pb: *const u8, opts_len: usize) -> i32 {
    call(h, "neo_connect", |entry| {
        let opts = match unsafe { copy_buffer(opts_pb, opts_len) } {
            Ok(opts) => opts,
            Err(error) => return error,
        };
        let _control = entry
            .session_controls
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        entry.client.connect(&opts)
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn neo_disconnect(h: Handle) -> i32 {
    call(h, "neo_disconnect", |entry| {
        let _control = entry
            .session_controls
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        entry.client.disconnect()
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn neo_retry_now(h: Handle) -> i32 {
    call(h, "neo_retry_now", |entry| entry.client.retry_now())
}

/// # Safety
/// `client_msg_pb` must refer to `len` readable bytes when nonempty.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn neo_send(h: Handle, client_msg_pb: *const u8, len: usize) -> i64 {
    call(h, "neo_send", |entry| {
        match unsafe { copy_buffer(client_msg_pb, len) } {
            Ok(msg) => entry.client.send(&msg),
            Err(error) => error.into(),
        }
    })
}

/// # Safety
/// `opus` must refer to `opus_len` readable bytes when nonempty. A nonnull
/// `pos` must refer to three readable floats.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn neo_send_voice(
    h: Handle,
    target: u8,
    seq: u16,
    flags: u8,
    pos: *const f32,
    opus: *const u8,
    opus_len: usize,
) -> i32 {
    call(h, "neo_send_voice", |entry| {
        let opus = match unsafe { copy_buffer(opus, opus_len) } {
            Ok(opus) => opus,
            Err(error) => return error,
        };
        let pos = (!pos.is_null()).then(|| unsafe { pos.cast::<[f32; 3]>().read() });
        entry.client.send_voice(target, seq, flags, pos, &opus)
    })
}

/// # Safety
/// A nonnull `hash` must refer to 32 readable bytes.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn neo_blob_get(h: Handle, hash: *const u8) -> i64 {
    call(h, "neo_blob_get", |entry| {
        match unsafe { copy_buffer(hash, 32) } {
            Ok(hash) => entry.client.blob_get(&hash),
            Err(error) => error.into(),
        }
    })
}

/// # Safety
/// Both buffers must be readable for their respective lengths when nonempty.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn neo_blob_put(
    h: Handle,
    put_pb: *const u8,
    put_len: usize,
    bytes: *const u8,
    bytes_len: usize,
) -> i64 {
    call(h, "neo_blob_put", |entry| {
        let (Ok(put), Ok(data)) = (unsafe { copy_buffer(put_pb, put_len) }, unsafe {
            copy_buffer(bytes, bytes_len)
        }) else {
            return INVALID.into();
        };
        entry.client.blob_put(&put, &data)
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn neo_blob_cancel(h: Handle, transfer_id: i64) -> i32 {
    call(h, "neo_blob_cancel", |entry| {
        if transfer_id <= 0 {
            return INVALID;
        }
        entry.client.blob_cancel(transfer_id as u64)
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn neo_set_log_level(h: Handle, level: i32) -> i32 {
    call(h, "neo_set_log_level", |entry| {
        let Ok(level) = LogLevel::try_from(level) else {
            return INVALID;
        };
        if level == LogLevel::Unspecified {
            return INVALID;
        }
        entry.bridge.set_log_level(level);
        OK
    })
}

/// # Safety
/// A nonnull `text` must be a readable NUL-terminated UTF-8 string.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn neo_debug_echo(h: Handle, text: *const c_char) -> i32 {
    call(h, "neo_debug_echo", |entry| {
        if text.is_null() {
            return INVALID;
        }
        let Ok(text) = unsafe { CStr::from_ptr(text) }.to_str() else {
            return CLOSED;
        };
        if entry.bridge.log(LogLevel::Info, format!("echo: {text}")) {
            OK
        } else {
            CLOSED
        }
    })
}

/// # Safety
/// A nonnull `cb` must be readable for at least its size field and, when
/// large enough, the complete callback struct. Its context must live through free.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn neo_camera_set_callbacks(h: Handle, cb: *const CameraCallbacks) -> i32 {
    call(h, "neo_camera_set_callbacks", |entry| {
        let callbacks = if cb.is_null() {
            None
        } else {
            if unsafe { std::ptr::addr_of!((*cb).size).read() }
                < std::mem::size_of::<CameraCallbacks>()
            {
                return INVALID;
            }
            Some(unsafe { cb.read() })
        };
        let _control = entry
            .session_controls
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let result = entry.client.camera_set_enabled(callbacks.is_some());
        if result == OK {
            *entry.bridge.camera_callbacks() = callbacks;
        }
        result
    })
}

/// # Safety
/// `opts_pb` must refer to `opts_len` readable bytes when nonempty.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn neo_camera_start(h: Handle, opts_pb: *const u8, opts_len: usize) -> i32 {
    call(h, "neo_camera_start", |entry| {
        match unsafe { copy_buffer(opts_pb, opts_len) } {
            Ok(opts) => entry.client.camera_start(&opts),
            Err(error) => error,
        }
    })
}

/// # Safety
/// `opts_pb` must refer to `opts_len` readable bytes when nonempty.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn neo_camera_replace(h: Handle, opts_pb: *const u8, opts_len: usize) -> i32 {
    call(h, "neo_camera_replace", |entry| {
        match unsafe { copy_buffer(opts_pb, opts_len) } {
            Ok(opts) => entry.client.camera_replace(&opts),
            Err(error) => error,
        }
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn neo_camera_set_quality(h: Handle, quality: i32) -> i32 {
    call(h, "neo_camera_set_quality", |entry| {
        entry.client.camera_set_quality(quality)
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn neo_camera_stop(h: Handle) -> i32 {
    call(h, "neo_camera_stop", |entry| entry.client.camera_stop())
}

/// # Safety
/// A nonnull `out` must be writable as a complete camera order struct.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn neo_camera_frame(
    h: Handle,
    capture_mono_ns: u64,
    out: *mut CameraOrder,
) -> i64 {
    call(h, "neo_camera_frame", |entry| {
        if out.is_null() {
            return INVALID.into();
        }
        let (order, token) = entry.client.camera_frame(capture_mono_ns);
        let mut result = CameraOrder::default();
        if token >= 0 {
            result.token = token as u32;
            result.share_id = order.share_id;
            result.config_gen = order.config_gen;
            result.fps = order.fps;
            result.temporal_layers = order.temporal_layers;
            result.encode = order.encode;
            result.n_layers = order.layers.len().min(result.layers.len()) as u8;
            for (dst, src) in result.layers.iter_mut().zip(order.layers) {
                *dst = CameraLayerOrder {
                    width: src.width,
                    height: src.height,
                    bitrate: src.bitrate,
                    encode: u8::from(src.encode),
                    keyframe: u8::from(src.keyframe),
                    paused: u8::from(src.paused),
                };
            }
        }
        unsafe { out.write(result) };
        token
    })
}

/// # Safety
/// `data` must refer to `len` readable bytes when nonempty.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn neo_camera_submit(
    h: Handle,
    token: u32,
    layer: u8,
    flags: u8,
    temporal: u8,
    data: *const u8,
    len: usize,
) -> i32 {
    call(h, "neo_camera_submit", |entry| {
        match unsafe { copy_buffer(data, len) } {
            Ok(frame) => entry
                .client
                .camera_submit(token, layer, flags, temporal, &frame),
            Err(error) => error,
        }
    })
}

/// # Safety
/// `set_pb` must refer to `set_len` readable bytes when nonempty.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn neo_camera_watch(h: Handle, set_pb: *const u8, set_len: usize) -> i32 {
    call(h, "neo_camera_watch", |entry| {
        match unsafe { copy_buffer(set_pb, set_len) } {
            Ok(opts) => entry.client.camera_watch(&opts),
            Err(error) => error,
        }
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn neo_camera_decoder_reset(h: Handle, session: u32) -> i32 {
    call(h, "neo_camera_decoder_reset", |entry| {
        entry.client.camera_decoder_reset(session)
    })
}
