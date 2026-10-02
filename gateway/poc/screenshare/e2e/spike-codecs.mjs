/**
 * Compare codecs against the 993-byte budget.
 *
 * JPEG is a poor fit for screen content: it spends bits on photographic detail
 * that a UI does not have, and its chroma subsampling hurts exactly the flat
 * colour and sharp text that dominate a screen. WebP has a lossless mode built
 * for this, and PNG is the classic choice for flat UI. All three are decodable
 * by a browser <img>, so the choice is purely about bytes.
 */
import { chromium } from 'playwright'
import { createServer } from 'node:http'

const PAGE = `<!doctype html><title>codecs</title><body style="margin:0;background:#123"></body>`
const srv = createServer((_q, res) => { res.writeHead(200, {'content-type':'text/html'}); res.end(PAGE) })
await new Promise(r => srv.listen(0, '127.0.0.1', r))

const browser = await chromium.launch({
  channel: 'chromium', headless: true,
  args: ['--no-sandbox','--disable-dev-shm-usage','--use-fake-device-for-media-stream','--use-fake-ui-for-media-stream','--autoplay-policy=no-user-gesture-required'],
})
const page = await (await browser.newContext({ permissions: ['camera'] })).newPage()
await page.goto(`http://127.0.0.1:${srv.address().port}/`)

const rows = await page.evaluate(async () => {
  const stream = await navigator.mediaDevices.getUserMedia({ video: { frameRate: 10 } })
  const v = document.createElement('video')
  v.srcObject = stream; v.muted = true; v.playsInline = true
  document.body.appendChild(v); await v.play()
  for (let i = 0; i < 60 && !v.videoWidth; i++) await new Promise(r => setTimeout(r, 50))

  // A realistic "shared screen": flat panels, toolbar, some text.
  const paint = (cx, w, h, frame) => {
    cx.fillStyle = '#1e1e2e'; cx.fillRect(0, 0, w, h)
    cx.fillStyle = '#2b2f39'; cx.fillRect(0, 0, w, Math.round(h * 0.18))
    cx.fillStyle = '#5865f2'; cx.fillRect(0, 0, w, Math.round(h * 0.18))
    cx.fillStyle = '#31353f'
    for (let i = 0; i < 6; i++) cx.fillRect(Math.round(w*0.04), Math.round(h*(0.24+i*0.1)), Math.round(w*0.5), Math.round(h*0.07))
    cx.fillStyle = '#9aa1b1'
    cx.font = `${Math.max(5, Math.round(h*0.06))}px monospace`
    cx.fillText('channel #general  ' + frame, Math.round(w*0.04), Math.round(h*0.96))
  }

  // toBlob invokes its callback with the result rather than returning a promise,
  // and returns undefined, so awaiting it directly throws.
  const blobSize = (c, type, q) => new Promise((resolve, reject) => {
    c.toBlob((b) => resolve(b ? b.size : -1), type, q)
    setTimeout(() => reject(new Error(`toBlob(${type}) produced nothing`)), 5000)
  })
  const out = []
  for (const [w, h] of [[160,90],[200,113],[240,135],[256,144],[288,162],[320,180]]) {
    const c = document.createElement('canvas'); c.width = w; c.height = h
    paint(c.getContext('2d'), w, h, 42)
    for (const q of [0.2, 0.3, 0.45]) {
      out.push({ res: `${w}x${h}`, codec: 'jpeg', q, bytes: await blobSize(c, 'image/jpeg', q) })
      out.push({ res: `${w}x${h}`, codec: 'webp', q, bytes: await blobSize(c, 'image/webp', q) })
    }
  }
  return out
})

const LIMIT = 993
console.log(`JPEG/WebP budget = ${LIMIT} bytes\n`)
const fits = rows.filter(r => r.bytes <= LIMIT).sort((a,b) => {
  const [aw,ah] = a.res.split('x').map(Number), [bw,bh] = b.res.split('x').map(Number)
  return (bw*bh) - (aw*ah)
})
console.log('  resolution    codec          q      bytes   fits?')
for (const r of rows) {
  console.log(`  ${r.res.padEnd(12)} ${r.codec.padEnd(13)} ${String(r.q).padEnd(6)} ${String(r.bytes).padStart(7)}   ${r.bytes <= LIMIT ? 'YES' : ''}`)
}
console.log('')
if (fits.length) {
  console.log(`largest that fits: ${fits[0].res} ${fits[0].codec} q=${fits[0].q} (${fits[0].bytes} bytes)`)
} else {
  console.log('nothing fits in a single message at any tested setting')
}

await browser.close(); srv.close()
