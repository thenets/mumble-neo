// The WebAssembly API of DeepFilterNet's libDF as mumble-neo uses it. It
// replaces libDF/src/wasm.rs (scripts/build-deepfilter-wasm.sh copies it in):
// upstream's has no destroy, allocates a new output array every frame and
// drops the local SNR, and its thresholds are not the tuned ones. This one
// denoises a frame in place and returns the local SNR.

use std::boxed::Box;

use ndarray::prelude::*;
use wasm_bindgen::prelude::*;

use crate::tract::*;

#[wasm_bindgen]
pub struct DFState(crate::tract::DfTract);

/// Load a DeepFilterNet model (the bytes of its onnx .tar.gz) for one channel.
/// `atten_lim` caps the noise attenuation, dB (100: no cap).
///
/// The local SNR gates are the deep-filter CLI's (-15/35/35 dB), not
/// RuntimeParams' defaults (-10/30/20): those skip the deep filtering stage
/// on every frame above 20 dB, and cost about a full PESQ point on speech.
#[wasm_bindgen]
pub fn df_create(model_bytes: &[u8], atten_lim: f32) -> Result<*mut DFState, JsError> {
    let r_params = RuntimeParams::default_with_ch(1)
        .with_atten_lim(atten_lim)
        .with_thresholds(-15., 35., 35.);
    let df_params = DfParams::from_bytes(model_bytes).map_err(|e| JsError::new(&e.to_string()))?;
    let m = DfTract::new(df_params, &r_params).map_err(|e| JsError::new(&e.to_string()))?;
    Ok(Box::into_raw(Box::new(DFState(m))))
}

/// Free a state made by df_create.
#[wasm_bindgen]
pub unsafe fn df_destroy(st: *mut DFState) {
    if !st.is_null() {
        drop(Box::from_raw(st));
    }
}

/// The frame (hop) size in samples: 480 at 48 kHz.
#[wasm_bindgen]
pub unsafe fn df_get_frame_length(st: *mut DFState) -> usize {
    st.as_ref().expect("Invalid pointer").0.hop_size
}

/// The algorithmic delay in samples: the STFT overlap plus the model's lookahead.
#[wasm_bindgen]
pub unsafe fn df_get_delay(st: *mut DFState) -> usize {
    let s = &st.as_ref().expect("Invalid pointer").0;
    s.fft_size - s.hop_size + s.lookahead * s.hop_size
}

#[wasm_bindgen]
pub unsafe fn df_set_atten_lim(st: *mut DFState, lim_db: f32) {
    st.as_mut().expect("Invalid pointer").0.set_atten_lim(lim_db)
}

/// A beta of 0 disables the post filter; useful values are up to 0.05.
#[wasm_bindgen]
pub unsafe fn df_set_post_filter_beta(st: *mut DFState, beta: f32) {
    st.as_mut().expect("Invalid pointer").0.set_pf_beta(beta)
}

/// Denoise one frame of df_get_frame_length() samples in place; returns the
/// frame's local SNR estimate, dB.
#[wasm_bindgen]
pub unsafe fn df_process_frame(st: *mut DFState, frame: &mut [f32]) -> f32 {
    let state = &mut st.as_mut().expect("Invalid pointer").0;
    let n = state.hop_size;
    let input = Array2::from_shape_vec((1, n), frame[..n].to_vec()).unwrap();
    let mut output = Array2::<f32>::zeros((1, n));
    let lsnr = state.process(input.view(), output.view_mut()).expect("Failed to process DF frame");
    frame[..n].copy_from_slice(output.as_slice().unwrap());
    lsnr
}
