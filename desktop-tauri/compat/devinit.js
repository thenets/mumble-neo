// Test-only init script for the Tauri window (MUMBLE_NEO_DESKTOP_DEV_INIT):
// forwards console output, a feature report and the client's debug hook to
// the proxy's /__log, and joins the server by itself when #autojoin=<name>.
(() => {
  if (!/^https?:$/.test(location.protocol) || location.hostname === 'tauri.localhost') return
  const LOG = (window.__neoDevLog = location.origin + '/__log')
  const send = (kind, data) => {
    try {
      fetch(LOG, { method: 'POST', body: JSON.stringify({ t: Date.now(), kind, data }), keepalive: true }).catch(() => {})
    } catch {}
  }
  const fmt = (a) => {
    if (a instanceof Error) return `${a.name}: ${a.message}`
    if (typeof a === 'object') {
      try {
        return JSON.stringify(a)
      } catch {
        return String(a)
      }
    }
    return String(a)
  }
  for (const level of ['log', 'info', 'warn', 'error', 'debug']) {
    const orig = console[level].bind(console)
    console[level] = (...args) => {
      send('console.' + level, args.map(fmt).join(' '))
      orig(...args)
    }
  }
  addEventListener('error', (e) => send('window.error', `${e.message} @ ${e.filename}:${e.lineno}`))
  addEventListener('unhandledrejection', (e) => send('unhandledrejection', fmt(e.reason)))
  send('load', { href: location.href, ua: navigator.userAgent, secure: isSecureContext })

  async function features() {
    const r = {}
    const g = globalThis
    const tryP = async (name, f) => {
      try {
        r[name] = await f()
      } catch (e) {
        r[name] = 'THROWS ' + fmt(e)
      }
    }
    r.isSecureContext = isSecureContext
    r.crossOriginIsolated = g.crossOriginIsolated
    r.WebTransport = typeof g.WebTransport
    r.WebTransport_datagrams = typeof g.WebTransport === 'function' && 'datagrams' in g.WebTransport.prototype
    r.WebSocket = typeof g.WebSocket
    r.indexedDB = typeof g.indexedDB
    r.AudioWorkletNode = typeof g.AudioWorkletNode
    r.AudioEncoder = typeof g.AudioEncoder
    r.AudioDecoder = typeof g.AudioDecoder
    r.VideoEncoder = typeof g.VideoEncoder
    r.VideoDecoder = typeof g.VideoDecoder
    r.VideoFrame = typeof g.VideoFrame
    r.AudioData = typeof g.AudioData
    r.EncodedAudioChunk = typeof g.EncodedAudioChunk
    r.MediaStreamTrackProcessor = typeof g.MediaStreamTrackProcessor
    r.requestVideoFrameCallback = 'requestVideoFrameCallback' in HTMLVideoElement.prototype
    r.transferControlToOffscreen = 'transferControlToOffscreen' in HTMLCanvasElement.prototype
    r.OffscreenCanvas = typeof g.OffscreenCanvas
    r.getUserMedia = typeof navigator.mediaDevices?.getUserMedia
    r.getDisplayMedia = typeof navigator.mediaDevices?.getDisplayMedia
    r.enumerateDevices = typeof navigator.mediaDevices?.enumerateDevices
    r.AudioContext_setSinkId = typeof g.AudioContext?.prototype?.setSinkId
    r.HTMLMediaElement_setSinkId = typeof HTMLMediaElement.prototype.setSinkId
    r.Notification = typeof g.Notification
    r.Notification_permission = g.Notification?.permission
    r.wakeLock = typeof navigator.wakeLock
    r.MediaRecorder = typeof g.MediaRecorder
    r.MediaRecorder_webm = g.MediaRecorder?.isTypeSupported?.('audio/webm')
    r.MediaRecorder_mp4 = g.MediaRecorder?.isTypeSupported?.('audio/mp4')
    r.clipboard_writeText = typeof navigator.clipboard?.writeText
    r.permissions_query = typeof navigator.permissions?.query
    r.WebAssembly = typeof g.WebAssembly
    r.Worker = typeof g.Worker
    r.requestIdleCallback = typeof g.requestIdleCallback
    r.ResizeObserver = typeof g.ResizeObserver
    r.createImageBitmap = typeof g.createImageBitmap
    r.requestFullscreen = typeof Element.prototype.requestFullscreen
    r.webkitRequestFullscreen = typeof Element.prototype.webkitRequestFullscreen
    const OPUS = { codec: 'opus', sampleRate: 48000, numberOfChannels: 1 }
    await tryP('opus_decode', async () => (await AudioDecoder.isConfigSupported(OPUS)).supported)
    await tryP('opus_encode', async () => (await AudioEncoder.isConfigSupported({ ...OPUS, bitrate: 40000 })).supported)
    await tryP('opus_encode_full', async () => {
      // what src/audio/encoder.ts asks for
      return (
        await AudioEncoder.isConfigSupported({ ...OPUS, bitrate: 40000, opus: { complexity: 10, frameDuration: 20000, useinbandfec: true, usedtx: false, packetlossperc: 10 } })
      ).supported
    })
    await tryP('vp9_encode', async () => (await VideoEncoder.isConfigSupported({ codec: 'vp09.00.10.08', width: 1280, height: 720, bitrate: 2500000, framerate: 30, latencyMode: 'realtime' })).supported)
    await tryP('vp9_decode', async () => (await VideoDecoder.isConfigSupported({ codec: 'vp09.00.10.08', codedWidth: 1280, codedHeight: 720 })).supported)
    await tryP('h264_encode', async () => (await VideoEncoder.isConfigSupported({ codec: 'avc1.42001f', width: 1280, height: 720 })).supported)
    await tryP('ecdsa_p256_nonextractable', async () => {
      const k = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify'])
      const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, k.privateKey, new Uint8Array([1, 2, 3]))
      // CryptoKey into IndexedDB (structured clone)
      await new Promise((res, rej) => {
        const o = indexedDB.open('compat-probe', 1)
        o.onupgradeneeded = () => o.result.createObjectStore('k')
        o.onerror = () => rej(o.error)
        o.onsuccess = () => {
          const tx = o.result.transaction('k', 'readwrite')
          tx.objectStore('k').put(k, 'x')
          tx.oncomplete = () => res()
          tx.onerror = () => rej(tx.error)
        }
      })
      return `ok sig=${sig.byteLength}B, stored in IDB`
    })
    await tryP('ecdh_p256', async () => {
      const a = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits'])
      return 'ok ' + typeof a.privateKey
    })
    await tryP('x25519', async () => {
      await crypto.subtle.generateKey({ name: 'X25519' }, false, ['deriveBits'])
      return 'ok'
    })
    await tryP('mic_permission_state', async () => (await navigator.permissions.query({ name: 'microphone' })).state)
    await tryP('worker_features', () =>
      new Promise((res) => {
        const src = `postMessage({WebTransport: typeof WebTransport, AudioEncoder: typeof AudioEncoder, AudioDecoder: typeof AudioDecoder, VideoEncoder: typeof VideoEncoder, VideoDecoder: typeof VideoDecoder, OffscreenCanvas: typeof OffscreenCanvas, MediaStreamTrackProcessor: typeof MediaStreamTrackProcessor, indexedDB: typeof indexedDB, subtle: typeof crypto.subtle, WebSocket: typeof WebSocket})`
        const w = new Worker(URL.createObjectURL(new Blob([src], { type: 'text/javascript' })))
        w.onmessage = (e) => res(e.data)
        w.onerror = (e) => res('error ' + e.message)
        setTimeout(() => res('timeout'), 3000)
      }),
    )
    send('features', r)
  }
  addEventListener('load', () => setTimeout(features, 500))

  // Join by itself: #autojoin=<name>
  const m = /autojoin=([^&]+)/.exec(location.hash)
  if (m) {
    const name = decodeURIComponent(m[1])
    const setVal = (el, v) => {
      const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
      set.call(el, v)
      el.dispatchEvent(new Event('input', { bubbles: true }))
    }
    const tick = setInterval(() => {
      const n = document.getElementById('display-name')
      if (!n) return
      clearInterval(tick)
      setVal(n, name)
      setTimeout(() => {
        const form = n.closest('form')
        const btn = form?.querySelector('button[type=submit]')
        send('autojoin', { clicked: !!btn, disabled: btn?.disabled, address: document.getElementById('server-address')?.value })
        btn?.click()
      }, 300)
    }, 200)
  }

  // Log getDisplayMedia calls and results.
  if (navigator.mediaDevices?.getDisplayMedia) {
    const gdm = navigator.mediaDevices.getDisplayMedia.bind(navigator.mediaDevices)
    navigator.mediaDevices.getDisplayMedia = async (c) => {
      send('getDisplayMedia.call', { c, activation: navigator.userActivation?.isActive })
      try {
        const s = await gdm(c)
        send('getDisplayMedia.ok', s.getTracks().map((t) => ({ kind: t.kind, label: t.label, settings: t.getSettings() })))
        return s
      } catch (e) {
        send('getDisplayMedia.error', fmt(e))
        throw e
      }
    }
  }
  // Where a button is on screen (points), for a real click: window.__neoWhere('Share screen')
  window.__neoWhere = (text) => {
    const b = [...document.querySelectorAll('button')].find((x) => x.textContent.trim().includes(text))
    if (!b) return null
    const r = b.getBoundingClientRect()
    const top = window.outerHeight - window.innerHeight
    return { x: Math.round(screenX + r.left + r.width / 2), y: Math.round(screenY + top + r.top + r.height / 2) }
  }
  setInterval(() => {
    const w = window.__neoWhere('Share screen')
    if (w) send('where.share', w)
  }, 3000)

  // #sharetest=send: share a canvas through the UI (the debug display source
  // stands in for getDisplayMedia's picker). #sharetest=watch: click the first
  // LIVE badge in the member list.
  const st = /sharetest=(send|watch)/.exec(location.hash)?.[1]
  if (st) {
    const t = setInterval(() => {
      const h = window.__mumbleNeo
      if (h?.phase !== 'connected') return
      if (st === 'send') {
        const tog = document.querySelector('[data-share-toggle]')
        if (!tog || !h.share?.setDisplaySource) return
        clearInterval(t)
        const c = document.createElement('canvas')
        c.width = 1280
        c.height = 720
        const g = c.getContext('2d')
        let n = 0
        const draw = () => {
          const f = (col, x, y, w, hh) => ((g.fillStyle = col), g.fillRect(x, y, w, hh))
          f('rgb(230,30,30)', 0, 0, 640, 360)
          f('rgb(30,200,30)', 640, 0, 640, 360)
          f('rgb(30,30,230)', 0, 360, 640, 360)
          f('rgb(230,220,30)', 640, 360, 640, 360)
          f('rgb(255,255,255)', ((n++ * 12) % 1360) - 80, 300, 80, 120)
        }
        draw()
        setInterval(draw, 33)
        h.share.setDisplaySource(c, { fps: 30, audio: true, toneHz: 1000 })
        tog.click()
        const p = setInterval(() => {
          const b = document.querySelector('.share-panel [data-share-primary]')
          if (!b) return
          clearInterval(p)
          b.click()
          send('sharetest', 'clicked share primary')
        }, 200)
      } else {
        const b = document.querySelector('.members button.live-badge')
        if (!b) return
        clearInterval(t)
        b.click()
        send('sharetest', 'clicked watch badge')
        setInterval(async () => {
          const hh = window.__mumbleNeo
          const s = Object.keys(hh?.share?.viewers ?? {})[0]
          if (!s) return
          try {
            send('sharetest.pixels', await hh.share.samplePixels(Number(s), [[0.25, 0.25], [0.75, 0.25], [0.25, 0.8], [0.75, 0.8]]))
          } catch (e) {
            send('sharetest.pixels', 'error ' + fmt(e))
          }
        }, 3000)
      }
    }, 500)
  }

  // #probe2: downloads, output devices, notification permission.
  if (/probe2/.test(location.hash)) {
    addEventListener('load', () =>
      setTimeout(async () => {
        const r = {}
        try {
          const a = document.createElement('a')
          a.href = URL.createObjectURL(new Blob(['compat probe ' + Date.now()], { type: 'text/plain' }))
          a.download = 'mumble-neo-compat-probe.txt'
          document.body.appendChild(a)
          a.click()
          r.download = 'clicked'
        } catch (e) {
          r.download = 'THROWS ' + fmt(e)
        }
        try {
          const ds = await navigator.mediaDevices.enumerateDevices()
          r.devices = ds.map((d) => `${d.kind}:${d.label || '(no label)'}:${d.deviceId.slice(0, 8)}`)
          const out = ds.find((d) => d.kind === 'audiooutput' && d.deviceId && d.deviceId !== 'default')
          const ctx = new AC()
          const osc = ctx.createOscillator()
          const g = ctx.createGain()
          g.gain.value = 0.0001
          const dest = ctx.createMediaStreamDestination()
          osc.connect(g).connect(dest)
          osc.start()
          const el = document.createElement('audio')
          el.srcObject = dest.stream
          el.autoplay = true
          document.body.appendChild(el)
          if (out) {
            try {
              await el.setSinkId(out.deviceId)
              r.setSinkId = 'ok ' + out.label
            } catch (e) {
              r.setSinkId = 'THROWS ' + fmt(e)
            }
          } else r.setSinkId = 'no non-default audiooutput listed'
          try {
            await el.play()
            r.mediaStreamAudioPlay = 'playing, paused=' + el.paused
          } catch (e) {
            r.mediaStreamAudioPlay = 'THROWS ' + fmt(e)
          }
          setTimeout(() => (osc.stop(), el.remove(), ctx.close()), 2000)
        } catch (e) {
          r.devicesErr = fmt(e)
        }
        try {
          r.notificationBefore = Notification.permission
          r.notificationRequest = await Promise.race([Notification.requestPermission(), new Promise((res) => setTimeout(() => res('no answer in 3 s'), 3000))])
        } catch (e) {
          r.notificationRequest = 'THROWS ' + fmt(e)
        }
        send('probe2', r)
      }, 1500),
    )
  }

  // #setsink: save a non-default output device in the settings, then reload
  // into #checksink, which auto-joins and reports the output <audio> element.
  if (/setsink/.test(location.hash)) {
    navigator.mediaDevices.getUserMedia({ audio: true }).then(async (st) => {
      st.getTracks().forEach((t) => t.stop())
      const out = (await navigator.mediaDevices.enumerateDevices()).find((d) => d.kind === 'audiooutput' && d.deviceId !== 'default')
      const raw = JSON.parse(localStorage.getItem('mumble-neo:settings:v1') || 'null')
      raw.settings.outputDeviceId = out.deviceId
      localStorage.setItem('mumble-neo:settings:v1', JSON.stringify(raw))
      send('setsink', { saved: out.label })
      location.replace(location.pathname + location.search + '#checksink')
      location.reload()
    })
  }
  if (/checksink/.test(location.hash)) {
    setInterval(() => {
      const els = [...document.querySelectorAll('audio')]
      send('checksink', els.map((a) => ({ sinkId: a.sinkId.slice(0, 8), paused: a.paused, src: !!a.srcObject })))
    }, 3000)
  }

  // #gdm: getDisplayMedia with no user gesture (WebKit should refuse at once).
  if (/gdm/.test(location.hash)) {
    addEventListener('load', () =>
      setTimeout(() => {
        navigator.mediaDevices.getDisplayMedia({ video: true }).then(
          (s) => (send('gdm', 'GOT a stream ' + s.getTracks().length), s.getTracks().forEach((t) => t.stop())),
          (e) => send('gdm', 'refused: ' + fmt(e)),
        )
      }, 1000),
    )
  }

  // Track AudioContexts: state, clock, sample rate, base latency.
  const ctxs = []
  const AC = window.AudioContext
  window.AudioContext = class extends AC {
    constructor(...a) {
      super(...a)
      ctxs.push(this)
      send('audiocontext.new', { opts: a[0], state: this.state, sampleRate: this.sampleRate })
      this.addEventListener('statechange', () => send('audiocontext.state', this.state))
    }
  }

  // The debug hook, every 2 s.
  setInterval(() => {
    const h = window.__mumbleNeo
    if (h) send('hook', { ...h, audioContexts: ctxs.map((c) => ({ state: c.state, t: c.currentTime, sr: c.sampleRate, base: c.baseLatency, out: c.outputLatency })) })
  }, 2000)
})()
