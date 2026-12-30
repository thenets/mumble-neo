// Browser-side audio helpers for the Rust interoperability suites. Both run
// inside the page (page.evaluate), so each is self-contained.

// Creates actual 20 ms Opus packets for a Rust peer without adding an audio
// library to the protocol core: the browser's own encoder, one packet per
// element, hex encoded.
export async function encodeTone(frequencies) {
  const packets = []
  const encoder = new AudioEncoder({
    output(chunk) {
      const bytes = new Uint8Array(chunk.byteLength)
      chunk.copyTo(bytes)
      packets.push(Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join(''))
    },
    error(error) {
      console.error(String(error))
    },
  })
  try {
    encoder.configure({ codec: 'opus', sampleRate: 48000, numberOfChannels: 1, bitrate: 40000, opus: { frameDuration: 20000 } })
    for (let n = 0; n < 50; n++) {
      const data = new Float32Array(960)
      for (let i = 0; i < data.length; i++) {
        data[i] = frequencies.reduce((mixed, hz) => mixed + 0.16 * Math.sin((2 * Math.PI * hz * (n * 960 + i)) / 48000), 0)
      }
      const frame = new AudioData({ data, format: 'f32-planar', numberOfChannels: 1, numberOfFrames: data.length, sampleRate: 48000, timestamp: n * 20000 })
      encoder.encode(frame)
      frame.close()
    }
    await encoder.flush()
  } finally {
    if (encoder.state !== 'closed') encoder.close()
  }
  return packets
}

// Decodes the payloads a Rust peer received. A strong peak at one of the
// frequencies proves real content arrived (not noise, not silence).
export async function measureCapture({ packets, frequencies }) {
  const scores = []
  let failure
  const decoder = new AudioDecoder({
    output(frame) {
      const samples = new Float32Array(frame.numberOfFrames)
      frame.copyTo(samples, { planeIndex: 0, format: 'f32-planar' })
      frame.close()
      if (samples.length < 480) return
      function magnitude(hz) {
        const step = (2 * Math.PI * hz) / 48000
        let real = 0
        let imaginary = 0
        for (let i = 0; i < samples.length; i++) {
          real += samples[i] * Math.cos(step * i)
          imaginary += samples[i] * Math.sin(step * i)
        }
        return Math.hypot(real, imaginary)
      }
      scores.push(
        Math.max(
          ...frequencies.map((hz) => {
            const noise = [-200, -150, -100, 100, 150, 200].map((offset) => magnitude(hz + offset)).sort((a, b) => a - b)
            return magnitude(hz) / Math.max(0.05, (noise[2] + noise[3]) / 2)
          }),
        ),
      )
    },
    error(error) {
      failure = String(error)
    },
  })
  try {
    decoder.configure({ codec: 'opus', sampleRate: 48000, numberOfChannels: 1 })
    packets.forEach((hex, i) => {
      const data = Uint8Array.from(hex.match(/../g), (byte) => Number.parseInt(byte, 16))
      decoder.decode(new EncodedAudioChunk({ data, timestamp: i * 20000, type: 'key' }))
    })
    await decoder.flush()
  } finally {
    if (decoder.state !== 'closed') decoder.close()
  }
  if (failure) throw new Error(failure)
  const clear = scores.filter((ratio) => ratio >= 6).length
  return { clear, decoded: scores.length }
}
