import { AUDIO_SLOTS, type ServerMessage, type ServersResponse } from './protocol'

/**
 * Voice is the browser half of the WebRTC bridge.
 *
 * The gateway never decodes audio, so everything here is careful to hand it
 * exactly what the browser's encoder produced: we add the microphone as a
 * sendonly-ish track and never touch its encoding, and we ask for one recvonly
 * audio transceiver per voice slot so that several people can talk at once.
 *
 * Each slot arrives as its own MediaStreamTrack. They are combined into a single
 * MediaStream so the browser's own audio pipeline mixes them, which keeps
 * per-stream jitter buffering and packet loss concealment intact per speaker.
 */
export class Voice {
  private pc: RTCPeerConnection | null = null
  private audio: HTMLAudioElement | null = null
  private localStream: MediaStream | null = null
  private readonly slotTracks: MediaStreamTrack[] = []

  /** Exposed so the voice-activity gate can observe the captured track. */
  onLocalStream?: (stream: MediaStream) => void
  onMuteChange?: (muted: boolean) => void

  /** Constraints applied on the next requestMicrophone, if set beforehand. */
  private pendingInputDeviceId = ''
  /** Applied to the playback element as soon as it exists. */
  private outputDeviceId = ''

  /**
   * Choose the capture device before the microphone is opened.
   *
   * Must be called before requestMicrophone: switching devices afterwards would
   * mean a second getUserMedia, and the original stream's tracks would have to
   * be stopped and orphaned while the peer connection kept referencing them.
   */
  setInputDevice(deviceId: string): void {
    this.pendingInputDeviceId = deviceId
  }

  /**
   * Route playback to a chosen output.
   *
   * Applied immediately when the audio element already exists, and remembered
   * for one that does not yet (a slot can arrive before playback is unlocked).
   */
  async setOutputDevice(deviceId: string): Promise<void> {
    this.outputDeviceId = deviceId
    if (!this.audio || !deviceId) return
    try {
      await this.audio.setSinkId(deviceId)
    } catch {
      // A device that has since been unplugged should not take the session
      // down; the next successful slot re-applies whatever is still valid.
    }
  }

  private audioConstraints(): MediaTrackConstraints {
    const base: MediaTrackConstraints = {
      // Echo cancellation matters most: everyone else is on speakers.
      echoCancellation: true,
      noiseSuppression: true,
      // Automatic gain control tends to pump on music and quiet speech, but
      // without it quiet speakers vanish entirely. It is on, and the user can
      // disable it below.
      autoGainControl: true,
      channelCount: 1,
    }
    // An empty deviceId means "system default", which is what the constraint
    // object omits. Passing deviceId: '' explicitly is rejected.
    return this.pendingInputDeviceId ? { ...base, deviceId: { exact: this.pendingInputDeviceId } } : base
  }

  /** Ask for the microphone with the processing a voice app actually wants. */
  async requestMicrophone(): Promise<MediaStream> {
    if (this.localStream) return this.localStream
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: this.audioConstraints(),
      video: false,
    })
    this.localStream = stream
    this.onLocalStream?.(stream)
    return stream
  }

  /**
   * Create the peer connection and return an SDP offer for the gateway.
   *
   * iceServers come from the gateway's welcome. A TURN relay reached over TCP
   * is the only path for a browser that refuses direct UDP (Brave's "disable
   * non-proxied UDP", uBlock's WebRTC leak protection), which otherwise gathers
   * no candidate at all and hears nothing.
   */
  async createOffer(iceServers: RTCIceServer[] = []): Promise<string> {
    const pc = new RTCPeerConnection({ iceServers, iceCandidatePoolSize: 4 })
    this.pc = pc

    pc.ontrack = (event) => {
      // One track per voice slot. Holding them in an array and rebuilding the
      // MediaStream is what lets several speakers be audible at once.
      this.slotTracks.push(event.track)
      this.attachSlotStream()
      event.track.onended = () => {
        const i = this.slotTracks.indexOf(event.track)
        if (i >= 0) this.slotTracks.splice(i, 1)
        this.attachSlotStream()
      }
    }

    // Reuse the stream requestMicrophone already obtained. Asking twice created
    // a second capture, and the first one's tracks were then orphaned while
    // setMuted controlled the wrong ones.
    const stream =
      this.localStream ??
      (await navigator.mediaDevices.getUserMedia({ audio: this.audioConstraints(), video: false }))
    this.localStream = stream
    this.onLocalStream?.(stream)
    for (const track of stream.getAudioTracks()) {
      pc.addTrack(track, stream)
    }

    // recvonly transceivers for the voice slots. The gateway answers with a
    // matching local track per slot, which is where Opus comes from.
    for (let i = 0; i < AUDIO_SLOTS; i++) {
      pc.addTransceiver('audio', { direction: 'recvonly' })
    }

    const offer = await pc.createOffer()
    await pc.setLocalDescription(offer)
    await this.waitForIce(pc)
    // The description AFTER gathering: the offer object predates every
    // candidate, so sending it told the gateway nothing about where we are.
    const sdp = pc.localDescription?.sdp ?? offer.sdp ?? ''
    if (!/^a=candidate:/m.test(sdp)) {
      throw new Error(
        'this browser offered no network path for audio. A privacy setting is ' +
          'blocking WebRTC (in Brave: Settings > Privacy > WebRTC IP handling ' +
          'policy), and this server offers no relay to fall back on.',
      )
    }
    return sdp
  }

  /** Apply the gateway's answer. */
  async acceptAnswer(sdp: string): Promise<void> {
    if (!this.pc) throw new Error('voice: no peer connection')
    await this.pc.setRemoteDescription({ type: 'answer', sdp })
  }

  close(): void {
    this.pc?.close()
    this.pc = null
    if (this.audio) {
      this.audio.srcObject = null
      this.audio.remove()
      this.audio = null
    }    for (const t of this.slotTracks) t.stop()
    this.slotTracks.length = 0
    for (const t of this.localStream?.getTracks() ?? []) t.stop()
    this.localStream = null
  }

  /** Mute or unmute the microphone without renegotiating. */
  setMuted(muted: boolean): void {
    for (const track of this.localStream?.getAudioTracks() ?? []) {
      track.enabled = !muted
    }
    this.onMuteChange?.(muted)
  }

  /** Switch automatic gain control on the captured track. */
  setAutoGain(enabled: boolean): void {
    const track = this.localStream?.getAudioTracks()[0]
    if (!track) return
    const constraints = track.getConstraints() as MediaTrackConstraints & {
      autoGainControl?: boolean
    }
    void track.applyConstraints({ ...constraints, autoGainControl: enabled })
  }

  /**
   * Wait for ICE gathering so the offer carries candidates.
   *
   * Without this the gateway answers before we have any candidate to match, and
   * the first packets may be dropped. The timeout matters more than the wait:
   * host candidates are usually enough on a LAN, and blocking forever would
   * wedge a connection that would otherwise work.
   */
  private waitForIce(pc: RTCPeerConnection): Promise<void> {
    if (pc.iceGatheringState === 'complete') return Promise.resolve()
    return new Promise((resolve) => {
      const done = () => {
        pc.removeEventListener('icegatheringstatechange', check)
        resolve()
      }
      const check = () => {
        if (pc.iceGatheringState === 'complete') done()
      }
      pc.addEventListener('icegatheringstatechange', check)
      window.setTimeout(done, 2500)
    })
  }

  private attachSlotStream(): void {
    if (!this.audio) {
      this.audio = new Audio()
      this.audio.autoplay = true
      // Autoplay with sound is only permitted after a user gesture, and we may
      // not have had one. Retrying on the next slot is better than giving up.
      void this.audio.play().catch(() => undefined)
      document.body.appendChild(this.audio)
    }
    this.audio.srcObject = new MediaStream(this.slotTracks)
    void this.audio.play().catch(() => undefined)
    if (this.outputDeviceId) void this.setOutputDevice(this.outputDeviceId)
  }
}

/** Open the control websocket and turn messages into callbacks. */
export class Control {
  private ws: WebSocket | null = null
  private closed = false
  private retries = 0

  onMessage?: (msg: ServerMessage) => void
  onPhase?: (phase: 'connecting' | 'reconnecting' | 'closed') => void

  /**
   * connect opens the control socket and greets the gateway.
   *
   * The server choice travels in the greeting rather than in a URL, because the
   * browser must not be trusted to prove that a configured server is one it is
   * allowed to reach: the gateway matches an id against its own list and ignores
   * any address for a server it knows.
   */
  connect(options: { name: string; serverId?: string; serverAddress?: string; serverPassword?: string }): void {
    const { name, serverId, serverAddress, serverPassword } = options
    this.closed = false
    const proto = location.protocol === 'https:' ? 'wss' : 'ws'
    const ws = new WebSocket(`${proto}://${location.host}/ws`)
    this.ws = ws

    ws.onopen = () => {
      this.retries = 0
      const hello: Record<string, string> = { type: 'hello', name, transport: 'webrtc' }
      if (serverId) hello.serverId = serverId
      if (serverAddress) hello.serverAddress = serverAddress
      if (serverPassword) hello.serverPassword = serverPassword
      ws.send(JSON.stringify(hello))
    }
    ws.onmessage = (ev) => {
      try {
        this.onMessage?.(JSON.parse(ev.data as string) as ServerMessage)
      } catch {
        // A malformed frame is not worth tearing the session down for.
      }
    }
    ws.onclose = () => {
      if (this.closed) return
      this.onPhase?.(this.retries > 0 ? 'reconnecting' : 'connecting')
      // Backoff, capped: a server restart should be survived without hammering
      // it, and a transient wifi blip should not leave us stuck waiting.
      const delay = Math.min(500 * 2 ** this.retries, 8000)
      this.retries += 1
      window.setTimeout(() => {
        if (!this.closed) this.connect(options)
      }, delay)
    }
    ws.onerror = () => ws.close()
  }

  send(msg: unknown): void {
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(msg))
    }
  }

  close(): void {
    this.closed = true
    this.ws?.close()
    this.ws = null
  }
}
/**
 * Fetch the servers the gateway offers.
 *
 * Fails soft: a gateway that will not answer this is still usable if it has
 * exactly one server, so the caller falls back to free-form entry rather than
 * showing an error the user cannot act on.
 *
 * `unauthorized` is the one failure worth telling apart: with SSO "required"
 * the gateway answers 401 to a browser that is not signed in (or whose session
 * just expired), and the right response to that is the sign-in screen, not an
 * empty server list.
 */
export async function fetchServers(): Promise<{
  servers: ServersResponse['servers']
  allowAny: boolean
  unauthorized: boolean
}> {
  try {
    const res = await fetch('/api/servers', { headers: { accept: 'application/json' } })
    if (res.status === 401) return { servers: [], allowAny: false, unauthorized: true }
    if (!res.ok) throw new Error(`status ${res.status}`)
    const body = (await res.json()) as ServersResponse
    return { servers: body.servers ?? [], allowAny: body.allowAny ?? true, unauthorized: false }
  } catch {
    return { servers: [], allowAny: true, unauthorized: false }
  }
}
