use std::ffi::c_void;

#[repr(C)]
pub struct VoiceFrame {
    pub sender: u32,
    pub context: u8,
    pub flags: u8,
    pub via_stream: u8,
    pub seq: u16,
    pub pos: *const f32,
    pub opus: *const u8,
    pub opus_len: usize,
    pub recv_mono_ns: u64,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct Callbacks {
    pub ctx: *mut c_void,
    pub on_event: Option<unsafe extern "C" fn(*mut c_void, i32, *const u8, usize)>,
    pub on_voice: Option<unsafe extern "C" fn(*mut c_void, *const VoiceFrame)>,
    pub sign: Option<unsafe extern "C" fn(*mut c_void, *const u8, usize, *mut u8) -> i32>,
}

#[repr(C)]
pub struct VideoFrame {
    pub sender: u32,
    pub share_id: u32,
    pub layer: u8,
    pub keyframe: u8,
    pub temporal: u8,
    pub reset: u8,
    pub width: u16,
    pub height: u16,
    pub timestamp_us: i64,
    pub present_mono_ns: u64,
    pub data: *const u8,
    pub len: usize,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct CameraCallbacks {
    pub size: usize,
    pub ctx: *mut c_void,
    pub on_camera_frame: Option<unsafe extern "C" fn(*mut c_void, *const VideoFrame)>,
}

// The host owns these opaque contexts through neo_client_free and permits
// calls on worker threads. Rust accesses them only via the host's callbacks.
unsafe impl Send for Callbacks {}
unsafe impl Sync for Callbacks {}
unsafe impl Send for CameraCallbacks {}
unsafe impl Sync for CameraCallbacks {}

#[repr(C)]
#[derive(Clone, Copy, Default)]
pub struct CameraLayerOrder {
    pub width: u16,
    pub height: u16,
    pub bitrate: u32,
    pub encode: u8,
    pub keyframe: u8,
    pub paused: u8,
}

#[repr(C)]
#[derive(Default)]
pub struct CameraOrder {
    pub token: u32,
    pub share_id: u32,
    pub config_gen: u32,
    pub fps: u16,
    pub temporal_layers: u8,
    pub n_layers: u8,
    pub encode: u8,
    pub layers: [CameraLayerOrder; 2],
}

pub(crate) fn callback_bytes(bytes: &[u8]) -> *const u8 {
    if bytes.is_empty() {
        std::ptr::null()
    } else {
        bytes.as_ptr()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::mem::{offset_of, size_of};

    // Match the C layout assertions in server/cmd/libneo/testdata/abi_check.c.
    #[test]
    #[cfg(target_pointer_width = "64")]
    fn pointer_struct_layouts() {
        assert_eq!(size_of::<VoiceFrame>(), 48);
        assert_eq!(offset_of!(VoiceFrame, seq), 8);
        assert_eq!(offset_of!(VoiceFrame, pos), 16);
        assert_eq!(offset_of!(VoiceFrame, recv_mono_ns), 40);
        assert_eq!(size_of::<Callbacks>(), 32);
        assert_eq!(size_of::<VideoFrame>(), 48);
        assert_eq!(offset_of!(VideoFrame, width), 12);
        assert_eq!(offset_of!(VideoFrame, timestamp_us), 16);
        assert_eq!(offset_of!(VideoFrame, present_mono_ns), 24);
        assert_eq!(offset_of!(VideoFrame, data), 32);
        assert_eq!(offset_of!(VideoFrame, len), 40);
        assert_eq!(size_of::<CameraCallbacks>(), 24);
        assert_eq!(offset_of!(CameraCallbacks, on_camera_frame), 16);
    }

    #[test]
    fn camera_order_layouts() {
        assert_eq!(size_of::<CameraLayerOrder>(), 12);
        assert_eq!(offset_of!(CameraLayerOrder, encode), 8);
        assert_eq!(size_of::<CameraOrder>(), 44);
        assert_eq!(offset_of!(CameraOrder, fps), 12);
        assert_eq!(offset_of!(CameraOrder, encode), 16);
        assert_eq!(offset_of!(CameraOrder, layers), 20);
    }
}
