// libneo_apm: a small C ABI over webrtc-audio-processing-1 (the WebRTC audio
// processing module PipeWire's echo-cancel uses), for the Linux client's
// PulseAudio backend (linux/src/Neo.Platform.Linux/Audio/WebRtcApm.cs).
//
// One instance processes mono float32 audio in [-1, 1] at one rate (8, 16,
// 32 or 48 kHz), in blocks of exactly 10 ms (rate / 100 frames):
//   - neo_apm_process_reverse: the far end, i.e. what we play (the mix);
//   - neo_apm_process_capture: the near end, i.e. the microphone, processed
//     in place: echo cancellation (AEC3), noise suppression, gain control.
// The two may run on different threads (the module locks internally); the
// Linux backend calls both from its one PulseAudio mainloop thread.
//
// Build: linux/native/build.sh (pkg-config webrtc-audio-processing-1).

#include <cstring>
#include <new>

#include <modules/audio_processing/include/audio_processing.h>

#define NEO_APM_ABI 1

extern "C" {

struct neo_apm {
    rtc::scoped_refptr<webrtc::AudioProcessing> apm;
    webrtc::StreamConfig config;
    int frames;
    float reverse_out[480];
};

#define NEO_EXPORT __attribute__((visibility("default")))

// The ABI version: the C# binding refuses a library with another one.
NEO_EXPORT int neo_apm_abi(void) { return NEO_APM_ABI; }

// rate: 8000, 16000, 32000 or 48000. aec, ns, agc: 0 or 1.
// Returns NULL when the rate is not one of those or the module fails.
NEO_EXPORT neo_apm *neo_apm_create(int rate, int aec, int ns, int agc) {
    if (rate != 8000 && rate != 16000 && rate != 32000 && rate != 48000) return nullptr;
    auto *h = new (std::nothrow) neo_apm();
    if (!h) return nullptr;
    h->apm = rtc::scoped_refptr<webrtc::AudioProcessing>(webrtc::AudioProcessingBuilder().Create());
    if (!h->apm) {
        delete h;
        return nullptr;
    }
    webrtc::AudioProcessing::Config c;
    c.pipeline.maximum_internal_processing_rate = 48000;
    c.high_pass_filter.enabled = true;
    c.echo_canceller.enabled = aec != 0;
    c.echo_canceller.mobile_mode = false;
    c.noise_suppression.enabled = ns != 0;
    c.noise_suppression.level = webrtc::AudioProcessing::Config::NoiseSuppression::kHigh;
    c.gain_controller1.enabled = agc != 0;
    c.gain_controller1.mode = webrtc::AudioProcessing::Config::GainController1::kAdaptiveDigital;
    h->apm->ApplyConfig(c);
    h->apm->Initialize();
    h->config = webrtc::StreamConfig(rate, 1);
    h->frames = rate / 100;
    return h;
}

NEO_EXPORT void neo_apm_destroy(neo_apm *h) { delete h; }

// The frames per call (rate / 100).
NEO_EXPORT int neo_apm_frames(neo_apm *h) { return h ? h->frames : 0; }

// One 10 ms block of the far end (frames == neo_apm_frames). 0 on success,
// else the module's error code (negative), or -1000 for a wrong block size.
NEO_EXPORT int neo_apm_process_reverse(neo_apm *h, const float *samples, int frames) {
    if (!h || !samples || frames != h->frames) return -1000;
    const float *src[1] = {samples};
    float *dst[1] = {h->reverse_out};
    return h->apm->ProcessReverseStream(src, h->config, h->config, dst);
}

// One 10 ms block of the near end, processed in place. delay_ms: the time
// from a far-end sample being handed to process_reverse to its echo reaching
// process_capture, as best known (AEC3 estimates the delay itself; this is a
// hint). Returns as process_reverse.
NEO_EXPORT int neo_apm_process_capture(neo_apm *h, float *samples, int frames, int delay_ms) {
    if (!h || !samples || frames != h->frames) return -1000;
    if (delay_ms < 0) delay_ms = 0;
    if (delay_ms > 500) delay_ms = 500;
    h->apm->set_stream_delay_ms(delay_ms);
    const float *src[1] = {samples};
    float *dst[1] = {samples};
    return h->apm->ProcessStream(src, h->config, h->config, dst);
}

// The echo canceller's statistics. Returns a bit mask of what is filled in:
// 1 erl (echo return loss, dB), 2 erle (echo return loss enhancement, dB),
// 4 delay_ms (the delay AEC3 estimated).
NEO_EXPORT int neo_apm_stats(neo_apm *h, double *erl, double *erle, int *delay_ms) {
    if (!h) return 0;
    webrtc::AudioProcessingStats s = h->apm->GetStatistics(true);
    int mask = 0;
    if (s.echo_return_loss && erl) {
        *erl = *s.echo_return_loss;
        mask |= 1;
    }
    if (s.echo_return_loss_enhancement && erle) {
        *erle = *s.echo_return_loss_enhancement;
        mask |= 2;
    }
    if (s.delay_ms && delay_ms) {
        *delay_ms = *s.delay_ms;
        mask |= 4;
    }
    return mask;
}

}  // extern "C"
