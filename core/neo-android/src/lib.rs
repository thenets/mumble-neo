//! JNI bindings for the same libneo used by the other native clients.
#![cfg(target_os = "android")]
#![deny(unsafe_op_in_unsafe_fn)]

use jni::objects::{GlobalRef, JByteArray, JLongArray, JObject, JString, JValue};
use jni::sys::{jint, jlong};
use jni::{JNIEnv, JavaVM};
use neo::{CameraCallbacks, CameraOrder, VideoFrame, VoiceFrame};
use std::collections::HashMap;
use std::ffi::{CStr, c_void};
use std::sync::{Arc, Mutex, OnceLock};

const EINVAL: jint = -1;
const EPANIC: jint = -7;

struct JavaCallbacks {
    vm: JavaVM,
    receiver: GlobalRef,
}

fn callbacks() -> &'static Mutex<HashMap<jlong, Arc<JavaCallbacks>>> {
    static CALLBACKS: OnceLock<Mutex<HashMap<jlong, Arc<JavaCallbacks>>>> = OnceLock::new();
    CALLBACKS.get_or_init(Mutex::default)
}

impl JavaCallbacks {
    fn with_env<T>(
        &self,
        call: impl FnOnce(&mut JNIEnv<'_>, &JObject<'_>) -> jni::errors::Result<T>,
    ) -> Option<T> {
        let mut env = self.vm.attach_current_thread().ok()?;
        let result = env.with_local_frame(16, |env| call(env, self.receiver.as_obj()));
        // Exceptions must never escape into a libneo callback thread.
        if matches!(env.exception_check(), Ok(true)) {
            let _ = env.exception_clear();
            return None;
        }
        result.ok()
    }
}

// The C ABI guarantees ctx and all payload pointers remain valid until this
// invocation returns, and a null payload is allowed when the length is zero.
unsafe fn bytes<'a>(data: *const u8, len: usize) -> &'a [u8] {
    if len == 0 {
        &[]
    } else {
        unsafe { std::slice::from_raw_parts(data, len) }
    }
}

unsafe extern "C" fn event(ctx: *mut c_void, kind: jint, pb: *const u8, len: usize) {
    let callback = unsafe { &*ctx.cast::<JavaCallbacks>() };
    let payload = unsafe { bytes(pb, len) };
    callback.with_env(|env, receiver| {
        let data = env.byte_array_from_slice(payload)?;
        env.call_method(
            receiver,
            "event",
            "(I[B)V",
            &[JValue::Int(kind), JValue::Object(&data)],
        )?;
        Ok(())
    });
}

unsafe extern "C" fn voice(ctx: *mut c_void, frame: *const VoiceFrame) {
    let callback = unsafe { &*ctx.cast::<JavaCallbacks>() };
    let frame = unsafe { &*frame };
    let payload = unsafe { bytes(frame.opus, frame.opus_len) };
    callback.with_env(|env, receiver| {
        let data = env.byte_array_from_slice(payload)?;
        env.call_method(
            receiver,
            "voice",
            "(IIII[B)V",
            &[
                JValue::Int(frame.sender as jint),
                JValue::Int(frame.seq.into()),
                JValue::Int(frame.flags.into()),
                JValue::Int(frame.context.into()),
                JValue::Object(&data),
            ],
        )?;
        Ok(())
    });
}

unsafe extern "C" fn camera(ctx: *mut c_void, frame: *const VideoFrame) {
    let callback = unsafe { &*ctx.cast::<JavaCallbacks>() };
    let frame = unsafe { &*frame };
    let payload = unsafe { bytes(frame.data, frame.len) };
    callback.with_env(|env, receiver| {
        let data = env.byte_array_from_slice(payload)?;
        env.call_method(
            receiver,
            "camera",
            "(IIIZIZIIJJ[B)V",
            &[
                JValue::Int(frame.sender as jint),
                JValue::Int(frame.share_id as jint),
                JValue::Int(frame.layer.into()),
                JValue::Bool(frame.keyframe),
                JValue::Int(frame.temporal.into()),
                JValue::Bool(frame.reset),
                JValue::Int(frame.width.into()),
                JValue::Int(frame.height.into()),
                JValue::Long(frame.timestamp_us),
                JValue::Long(frame.present_mono_ns as jlong),
                JValue::Object(&data),
            ],
        )?;
        Ok(())
    });
}

unsafe extern "C" fn sign(ctx: *mut c_void, msg: *const u8, len: usize, sig: *mut u8) -> jint {
    let callback = unsafe { &*ctx.cast::<JavaCallbacks>() };
    let message = unsafe { bytes(msg, len) };
    let signature = callback.with_env(|env, receiver| {
        let data = env.byte_array_from_slice(message)?;
        let result = env
            .call_method(receiver, "sign", "([B)[B", &[JValue::Object(&data)])?
            .l()?;
        env.convert_byte_array(JByteArray::from(result))
    });
    if let Some(signature) = signature.filter(|signature| signature.len() == 64) {
        unsafe { std::ptr::copy_nonoverlapping(signature.as_ptr(), sig, 64) };
        0
    } else {
        EINVAL
    }
}

// The Kotlin object keeps these names and signatures stable under R8.
macro_rules! jni {
    ($name:ident($env:ident $(, $arg:ident: $ty:ty)*) -> $ret:ty $body:block) => {
        #[allow(non_snake_case, unused_variables)]
        #[unsafe(export_name = concat!("Java_org_thenets_mumbleneo_nativeclient_NativeJni_", stringify!($name)))]
        extern "system" fn $name<'local>(
            $env: JNIEnv<'local>, _: JObject<'local>, $($arg: $ty),*
        ) -> $ret $body
    };
}

jni!(open(env, context: JObject<'local>, cfg: JByteArray<'local>, receiver: JObject<'local>) -> jlong {
    let mut env = env;
    let init = |env: &mut JNIEnv<'local>| -> jni::errors::Result<_> {
        rustls_platform_verifier::android::init_with_env(env, context)?;
        Ok((
            env.convert_byte_array(cfg)?,
            Arc::new(JavaCallbacks {
                vm: env.get_java_vm()?,
                receiver: env.new_global_ref(receiver)?,
            }),
        ))
    };
    let Ok((config, callback)) = init(&mut env) else {
        if matches!(env.exception_check(), Ok(false)) {
            let _ = env.throw_new("java/lang/IllegalStateException", "Could not initialize Android native TLS");
        }
        return jlong::from(EPANIC);
    };

    let ctx = Arc::as_ptr(&callback).cast_mut().cast();
    let client_callbacks = neo::Callbacks {
        ctx,
        on_event: Some(event),
        on_voice: Some(voice),
        sign: Some(sign),
    };
    let handle = unsafe { neo::neo_client_new(config.as_ptr(), config.len(), &client_callbacks) };
    if handle > 0 {
        let camera_callbacks = CameraCallbacks {
            size: std::mem::size_of::<CameraCallbacks>(),
            ctx,
            on_camera_frame: Some(camera),
        };
        let status = unsafe { neo::neo_camera_set_callbacks(handle, &camera_callbacks) };
        if status != 0 {
            neo::neo_client_free(handle);
            return jlong::from(status);
        }
        callbacks().lock().unwrap_or_else(|error| error.into_inner()).insert(handle, callback);
    }
    handle
});

jni!(free(env, handle: jlong) -> jint {
    // Keep this JNI global reference alive even while libneo joins workers.
    let Some(callback) = callbacks().lock().unwrap_or_else(|error| error.into_inner()).remove(&handle) else {
        return -2;
    };
    let result = neo::neo_client_free(handle);
    drop(callback);
    result
});

jni!(version(env) -> JString<'local> {
    let value = unsafe { CStr::from_ptr(neo::neo_version()) };
    env.new_string(value.to_string_lossy()).unwrap_or_default()
});

macro_rules! protobuf_call {
    ($name:ident, $function:ident, $ret:ty) => {
        jni!($name(env, handle: jlong, message: JByteArray<'local>) -> $ret {
            let Ok(message) = env.convert_byte_array(message) else {
                return EINVAL.into();
            };
            unsafe { neo::$function(handle, message.as_ptr(), message.len()) }
        });
    };
}

protobuf_call!(connect, neo_connect, jint);
protobuf_call!(send, neo_send, jlong);
protobuf_call!(cameraStart, neo_camera_start, jint);
protobuf_call!(cameraReplace, neo_camera_replace, jint);
protobuf_call!(cameraWatch, neo_camera_watch, jint);

jni!(disconnect(env, handle: jlong) -> jint { neo::neo_disconnect(handle) });
jni!(retryNow(env, handle: jlong) -> jint { neo::neo_retry_now(handle) });
jni!(blobCancel(env, handle: jlong, transfer: jlong) -> jint { neo::neo_blob_cancel(handle, transfer) });
jni!(cameraStop(env, handle: jlong) -> jint { neo::neo_camera_stop(handle) });
jni!(cameraSetQuality(env, handle: jlong, quality: jint) -> jint {
    neo::neo_camera_set_quality(handle, quality)
});
jni!(cameraDecoderReset(env, handle: jlong, session: jint) -> jint {
    neo::neo_camera_decoder_reset(handle, session as u32)
});

jni!(sendVoice(env, handle: jlong, target: jint, seq: jint, flags: jint, opus: JByteArray<'local>) -> jint {
    if !(0..=31).contains(&target) || !(0..=0xffff).contains(&seq) || !(0..=1).contains(&flags) {
        return EINVAL;
    }
    let Ok(opus) = env.convert_byte_array(opus) else {
        return EINVAL;
    };
    unsafe { neo::neo_send_voice(handle, target as u8, seq as u16, flags as u8, std::ptr::null(), opus.as_ptr(), opus.len()) }
});

jni!(blobGet(env, handle: jlong, hash: JByteArray<'local>) -> jlong {
    let Ok(hash) = env.convert_byte_array(hash) else {
        return EINVAL.into();
    };
    if hash.len() != 32 {
        return EINVAL.into();
    }
    unsafe { neo::neo_blob_get(handle, hash.as_ptr()) }
});

jni!(blobPut(env, handle: jlong, options: JByteArray<'local>, data: JByteArray<'local>) -> jlong {
    let (Ok(options), Ok(data)) = (env.convert_byte_array(options), env.convert_byte_array(data)) else {
        return EINVAL.into();
    };
    unsafe { neo::neo_blob_put(handle, options.as_ptr(), options.len(), data.as_ptr(), data.len()) }
});

jni!(cameraFrame(env, handle: jlong, capture_ns: jlong) -> JLongArray<'local> {
    let mut order = CameraOrder::default();
    let token = unsafe { neo::neo_camera_frame(handle, capture_ns as u64, &mut order) };
    if token < 0 {
        return JLongArray::default();
    }
    let mut values = [
        token, order.share_id.into(), order.config_gen.into(), order.fps.into(),
        order.temporal_layers.into(), 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
    ];
    for (layer, value) in order.layers.iter().zip(values[5..].chunks_exact_mut(6)) {
        value.copy_from_slice(&[
            layer.width.into(), layer.height.into(), layer.bitrate.into(),
            layer.encode.into(), layer.keyframe.into(), layer.paused.into(),
        ]);
    }
    let values = &values[..5 + 6 * usize::from(order.n_layers)];
    let Ok(array) = env.new_long_array(values.len() as jint) else {
        return JLongArray::default();
    };
    if env.set_long_array_region(&array, 0, values).is_err() {
        return JLongArray::default();
    }
    array
});

jni!(cameraSubmit(env, handle: jlong, token: jlong, layer: jint, flags: jint, temporal: jint, data: JByteArray<'local>) -> jint {
    let Ok(token) = u32::try_from(token) else {
        return EINVAL;
    };
    if !(0..2).contains(&layer) || !(0..=7).contains(&flags) || !(0..=2).contains(&temporal) {
        return EINVAL;
    }
    let Ok(data) = env.convert_byte_array(data) else {
        return EINVAL;
    };
    unsafe { neo::neo_camera_submit(handle, token, layer as u8, flags as u8, temporal as u8, data.as_ptr(), data.len()) }
});
