/** Narrow down which flags, if any, make getDisplayMedia produce frames here. */
import { chromium } from 'playwright'
import { createServer } from 'node:http'
import { startDisplay } from './xvfb.mjs'

const TITLE = 'SCREENSHOT-TARGET'
const PAGE = `<!doctype html><title>${TITLE}</title><body style="margin:0;background:#0a5"><h1 style="color:#fff">hello</h1></body>`

const srv = createServer((_q, res) => { res.writeHead(200, {'content-type':'text/html'}); res.end(PAGE) })
await new Promise(r => srv.listen(0, '127.0.0.1', r))
const url = `http://127.0.0.1:${srv.address().port}/`

const display = await startDisplay()

const COMMON = ['--no-sandbox','--disable-dev-shm-usage','--use-fake-ui-for-media-stream','--auto-accept-this-tab-capture']
const MATRIX = [
  ['baseline', []],
  ['ozone x11', ['--ozone-platform=x11']],
  ['swiftshader', ['--use-gl=swiftshader','--enable-unsafe-swiftshader']],
  ['disable-gpu', ['--disable-gpu']],
  ['ozone+swiftshader', ['--ozone-platform=x11','--use-gl=swiftshader','--enable-unsafe-swiftshader']],
  ['pipewire-capturer', ['--enable-features=WebRTCPipeWireCapturer']],
  ['old-headless-shell', ['--headless=old']],
]

for (const [name, extra] of MATRIX) {
  let browser
  try {
    browser = await chromium.launch({
      channel: 'chromium', headless: false, env: display.env,
      args: [...COMMON, ...extra],
    })
    const page = await (await browser.newContext({ permissions: ['camera'] })).newPage()
    await page.goto(url)
    const r = await page.evaluate(async () => {
      if (!navigator.mediaDevices?.getDisplayMedia) return { why: 'API undefined' }
      try {
        const s = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: 5 } })
        const t = s.getVideoTracks()[0]
        const st = t.getSettings()
        // Actually pull a frame; a track can exist and deliver nothing.
        let drew = false
        const v = document.createElement('video'); v.srcObject = s; v.muted = true
        await v.play().catch(() => {})
        for (let i = 0; i < 40 && !drew; i++) {
          const c = document.createElement('canvas'); c.width = 320; c.height = 200
          c.getContext('2d').drawImage(v, 0, 0, 320, 200)
          const d = c.getContext('2d').getImageData(0, 0, 320, 200).data
          for (let p = 0; p < d.length; p += 4) if (d[p] || d[p+1] || d[p+2]) { drew = true; break }
          if (!drew) await new Promise(r2 => setTimeout(r2, 50))
        }
        const out = { label: t.label, w: st.width, h: st.height, drew }
        t.stop()
        return out
      } catch (e) { return { why: `${e.name}: ${e.message}` } }
    })
    const ok = r.w > 0 && r.drew
    console.log(`  ${name.padEnd(22)} ${ok ? `OK ${r.w}x${r.h} frames=yes` : `no  ${r.why ?? `${r.w}x${r.h} frames=${r.drew}`}`}`)
  } catch (e) {
    console.log(`  ${name.padEnd(22)} launch failed: ${e.message.split('\n')[0]}`)
  } finally { await browser?.close() }
}

srv.close(); await display.close()
