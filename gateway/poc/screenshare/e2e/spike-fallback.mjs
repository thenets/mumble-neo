/**
 * Does a real MediaStreamTrack work here, so the canvas/JPEG path can be tested?
 *
 * getDisplayMedia cannot produce a video source in this container at all (see
 * spike-matrix.mjs). If a MediaStream from a fake capture device does work, then
 * everything downstream of "we have a video track" -- video element, canvas
 * draw, JPEG encode, byte budget -- can be exercised with the same code the
 * product would use, with only the track's origin swapped.
 */
import { chromium } from 'playwright'
import { createServer } from 'node:http'

const PAGE = `<!doctype html><title>fallback</title><body style="margin:0;background:#123"></body>`
const srv = createServer((_q, res) => { res.writeHead(200, {'content-type':'text/html'}); res.end(PAGE) })
await new Promise(r => srv.listen(0, '127.0.0.1', r))
const url = `http://127.0.0.1:${srv.address().port}/`

const browser = await chromium.launch({
  channel: 'chromium', headless: true,
  args: ['--no-sandbox','--disable-dev-shm-usage','--use-fake-device-for-media-stream','--use-fake-ui-for-media-stream','--autoplay-policy=no-user-gesture-required'],
})
const ctx = await browser.newContext({ permissions: ['camera'] })
const page = await ctx.newPage()
await page.goto(url)

const r = await page.evaluate(async () => {
  const out = { steps: [] }
  try {
    const s = await navigator.mediaDevices.getUserMedia({ video: { frameRate: 10 } })
    const t = s.getVideoTracks()[0]
    const st = t.getSettings()
    out.track = { label: t.label, w: st.width, h: st.height }

    const v = document.createElement('video')
    v.srcObject = s; v.muted = true; v.playsInline = true
    document.body.appendChild(v)
    await v.play()

    // Wait for real dimensions, which only happens once frames arrive.
    for (let i = 0; i < 60 && (!v.videoWidth || !v.videoHeight); i++) await new Promise(r2 => setTimeout(r2, 50))
    out.video = { w: v.videoWidth, h: v.videoHeight }

    // Now the part that matters: canvas -> JPEG, and what it costs per resolution.
    out.sizes = {}
    for (const [w, h] of [[320,180],[480,270],[640,360],[854,480],[1280,720]]) {
      const c = document.createElement('canvas'); c.width = w; c.height = h
      const cx = c.getContext('2d')
      // Draw something with real detail, not a flat fill, so the byte count is honest.
      cx.drawImage(v, 0, 0, w, h)
      cx.font = `${Math.round(h/6)}px sans-serif`
      cx.fillStyle = '#fff'; cx.fillText('SCREEN 42', 6, Math.round(h/3))
      let sizes = {}
      for (const q of [0.2, 0.3, 0.4, 0.5, 0.7]) {
        const blob = await new Promise(res => c.toBlob(res, 'image/jpeg', q))
        sizes[`q${q}`] = blob.size
      }
      out.sizes[`${w}x${h}`] = sizes
    }
  } catch (e) { out.error = `${e.name}: ${e.message}` }
  return out
})

console.log(JSON.stringify(r, null, 2))
await browser.close(); srv.close()
