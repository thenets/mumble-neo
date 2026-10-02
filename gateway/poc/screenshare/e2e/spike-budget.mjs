/**
 * Measure what actually fits in Mumble's 1000-byte plugin message budget.
 *
 * The fake capture device is a rolling colour pattern, which is close to a worst
 * case for JPEG. A real screen is mostly flat area and text, so both are measured:
 * the honest answer needs the realistic one, and the pessimistic one bounds the
 * worst case.
 */
import { chromium } from 'playwright'
import { createServer } from 'node:http'

const PAGE = `<!doctype html><title>budget</title><body style="margin:0;background:#123"></body>`
const srv = createServer((_q, res) => { res.writeHead(200, {'content-type':'text/html'}); res.end(PAGE) })
await new Promise(r => srv.listen(0, '127.0.0.1', r))
const url = `http://127.0.0.1:${srv.address().port}/`

const browser = await chromium.launch({
  channel: 'chromium', headless: true,
  args: ['--no-sandbox','--disable-dev-shm-usage','--use-fake-device-for-media-stream','--use-fake-ui-for-media-stream','--autoplay-policy=no-user-gesture-required'],
})
const page = await (await browser.newContext({ permissions: ['camera'] })).newPage()
await page.goto(url)

const rows = await page.evaluate(async () => {
  const stream = await navigator.mediaDevices.getUserMedia({ video: { frameRate: 10 } })
  const v = document.createElement('video')
  v.srcObject = stream; v.muted = true; v.playsInline = true
  document.body.appendChild(v); await v.play()
  for (let i = 0; i < 60 && !v.videoWidth; i++) await new Promise(r => setTimeout(r, 50))

  // A "screen": flat panels, some text, one changing counter. Representative of
  // what someone actually shares.
  const paintTestCard = (cx, w, h, frame) => {
    const bars = ['#c0c0c0', '#c0c000', '#00c0c0', '#00c000', '#c000c0', '#c00000', '#0000c0']
    const bw = w / bars.length
    bars.forEach((c, i) => { cx.fillStyle = c; cx.fillRect(i * bw, 0, bw + 1, h * 0.6) })
    cx.fillStyle = '#1e1e2e'; cx.fillRect(0, h * 0.6, w, h * 0.4)
    cx.fillStyle = '#fff'
    cx.font = `${Math.max(6, Math.round(h * 0.22))}px monospace`
    cx.fillText('SCREEN', 4, h * 0.82)
    cx.fillText(String(frame), w * 0.6, h * 0.82)
  }

  const out = []
  for (const [w, h] of [[160,90],[240,135],[320,180],[400,225],[480,270],[640,360],[854,480]]) {
    const card = document.createElement('canvas'); card.width = w; card.height = h
    const cardCtx = card.getContext('2d')
    const live = document.createElement('canvas'); live.width = w; live.height = h
    const liveCtx = live.getContext('2d')

    for (const q of [0.15, 0.25, 0.35, 0.5]) {
      paintTestCard(cardCtx, w, h, 7)
      const cardBlob = await new Promise(r => card.toBlob(r, 'image/jpeg', q))
      liveCtx.drawImage(v, 0, 0, w, h)
      const liveBlob = await new Promise(r => live.toBlob(r, 'image/jpeg', q))
      out.push({ res: `${w}x${h}`, q, cardBytes: cardBlob.size, liveBytes: liveBlob.size })
    }
  }
  return out
})

const LIMIT = 1000 - 7 // payload payload: minus our header
console.log(`budget for JPEG = ${LIMIT} bytes (1000 minus the 7 byte header)\n`)
console.log('  resolution     q     test-card   live-capture   verdict')
for (const r of rows) {
  const fits = r.cardBytes <= LIMIT
  console.log(`  ${r.res.padEnd(12)} ${String(r.q).padEnd(5)} ${String(r.cardBytes).padStart(9)} ${String(r.liveBytes).padStart(13)}   ${fits ? 'FITS (card)' : 'too big'}`)
}
const best = rows.filter(r => r.cardBytes <= LIMIT).sort((a,b) => b.res.localeCompare(a.res))[0]
console.log('')
console.log(best
  ? `largest test-card fit: ${best.res} at q=${best.q} (${best.cardBytes} bytes)`
  : 'NOTHING fits even a test card at these sizes')

await browser.close(); srv.close()
