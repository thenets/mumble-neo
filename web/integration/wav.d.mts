// Types for wav.mjs, for the unit test that runs a fixture through RNNoise and
// automatic audio (src/audio/voiceFixture.test.ts). The suites themselves are
// plain JavaScript.

export interface VoiceSpec {
  frequencies: number[]
  onMs: number
  periodMs: number
  seconds: number
  amplitude?: number
  f0?: number
}

/** 16-bit little-endian mono PCM at 48 kHz (a Node Buffer). */
export function render(spec: VoiceSpec): Uint8Array
export function wav(samples: Uint8Array): Uint8Array
export const FIXTURE_SECONDS: number
export const VOICES: Record<'alice' | 'bob' | 'carol', VoiceSpec>
export const SIGNATURES: Record<'alice' | 'bob' | 'carol', number[]>
export function writeVoices(dir: string, only?: string[]): Record<string, string>
