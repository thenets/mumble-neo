#!/usr/bin/env bash
# Run one speaker-output scenario inside the mn-speaker image.
#
# The shell owns three things a Node test cannot: a PulseAudio server with a null
# sink, a recorder attached to that sink's monitor, and an X display for a headed
# Chromium. So this script starts audio, hands control to Node for the browser
# work, then stops the recorder and hands the WAV back to Node for analysis.
#
#   speaker-container.sh <out-dir> <node-script> <args...>
#
# The image has no hardware and no desktop session, so everything here is a null
# device: a silent source stands in for a microphone and a null sink stands in for
# a speaker, with the sink's monitor standing in for a microphone in front of the
# user. That is exactly the loop a real user closes, and it is why the tones that
# arrive can be measured rather than asserted.
set -uo pipefail

out="$1"
shift
script="$1"
shift

# A writable home wherever the container happens to be running as, because Chromium
# keeps its profile there and the host's uid is not the image's.
export HOME=/tmp/mn-home
mkdir -p "$HOME"
export XDG_RUNTIME_DIR=/tmp/mn-runtime
export PULSE_SERVER="unix:$XDG_RUNTIME_DIR/pulse/native"
mkdir -p "$XDG_RUNTIME_DIR"
chmod 700 "$XDG_RUNTIME_DIR"

# PulseAudio's system mode (running as root) refuses to start, so the image's
# unprivileged user is used. Everything below is per-run state in /tmp.
pulseaudio -D --exit-idle-time=-1 --disallow-exit \
	--log-target=file:/tmp/pulse.log --log-level=notice

for _ in $(seq 1 50); do
	pactl info >/dev/null 2>&1 && break
	sleep 0.2
done
pactl info >/dev/null 2>&1 || { echo "pulseaudio did not start"; cat /tmp/pulse.log; exit 1; }

# The speaker: a null sink, so Chromium has a real output device with a real
# mixer in front of it, and every sink input it opens is captured by the monitor.
#
# The microphone: a null source. Chromium is then able to open a genuine capture
# stream with no fake-device flags at all, which matters -- those flags swap the
# whole AudioManager, output included, so a browser launched with them never
# writes to PulseAudio and a recording of it is empty for reasons that have
# nothing to do with the application.
# The sink runs at the recorder's rate on purpose. At PulseAudio's default of
# 44100 the 48kHz Chromium pipeline and the 48kHz recorder each resample, and the
# two conversions together leave a broadband floor around -50dBFS -- wide enough to
# be mistaken for a quiet tone at a frequency that should be silent.
pactl load-module module-null-sink sink_name=mn_sink \
	sink_properties=device.description=mn_sink rate=48000 channels=2
pactl load-module module-null-source source_name=mn_mic
pactl set-default-sink mn_sink
pactl set-default-source mn_mic

echo "--- pulse sinks/sources ---"
pactl list short sinks
pactl list short sources

# Recording the monitor rather than the sink: a sink input is only in the graph
# once Chromium has opened one, and the monitor is the sum of everything played.
parecord --device=mn_sink.monitor \
	--format=s16le --rate=48000 --channels=2 \
	--file-format=wav "$out/recording.wav" &
recorder=$!

# Headed, because the question is what leaves a media element. Headless Chromium
# is free to render audio into nothing at all, which is indistinguishable from a
# broken application when the only evidence is a recording.
xvfb-run -a --server-args="-screen 0 1280x800x24" \
	node "$script" drive "$@" --recording "$out/recording.wav" --out "$out"
status=$?

# SIGINT rather than SIGTERM: parecord writes the RIFF sizes on a clean stop, so
# an unterminated recording would be a header claiming more samples than exist.
kill -INT "$recorder" 2>/dev/null
wait "$recorder" 2>/dev/null

# The analysis is a separate process, and deliberately *after* the recorder has
# stopped: parecord's WAV header reports a length of zero until it exits, so
# reading it while recording is still running measures an empty file.
scenario=""
previous=""
for arg in "$@"; do
	[ "$previous" = "--scenario" ] && scenario="$arg"
	previous="$arg"
done

node "$script" analyse --scenario "$scenario" \
	--recording "$out/recording.wav" --out "$out" || status=1

exit "$status"
