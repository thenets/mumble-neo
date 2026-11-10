// Test-only (COMPAT.md): http://localhost:20081 -> the server's loopback HTTP listener
// (127.0.0.1:20080), with plain requests' Host rewritten to the TLS
// listener's authority so /api/v1/info advertises the real WebTransport port.
// WebSocket upgrades pass through untouched. Also collects console lines that
// an init script in the web view POSTs to /__log.
import http from 'node:http'
import net from 'node:net'
import fs from 'node:fs'

const UP = { host: '127.0.0.1', port: 20080 }
const WT_HOST = process.env.WT_HOST || '127.0.0.1:20443'
const LOG = process.env.LOG || 'webview.log'

const server = http.createServer((req, res) => {
  if (req.url === '/__log' && req.method === 'POST') {
    let body = ''
    req.on('data', (c) => (body += c))
    req.on('end', () => {
      fs.appendFileSync(LOG, body + '\n')
      res.writeHead(204, { 'access-control-allow-origin': '*' })
      res.end()
    })
    return
  }
  if (req.url === '/__log' && req.method === 'OPTIONS') {
    res.writeHead(204, { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*' })
    res.end()
    return
  }
  const headers = { ...req.headers, host: WT_HOST }
  const up = http.request({ ...UP, method: req.method, path: req.url, headers }, (r) => {
    res.writeHead(r.statusCode, r.headers)
    r.pipe(res)
  })
  up.on('error', () => res.destroy())
  req.pipe(up)
})

server.on('upgrade', (req, sock, head) => {
  const up = net.connect(UP.port, UP.host, () => {
    let raw = `${req.method} ${req.url} HTTP/1.1\r\n`
    for (let i = 0; i < req.rawHeaders.length; i += 2) raw += `${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}\r\n`
    up.write(raw + '\r\n')
    if (head.length) up.write(head)
    up.pipe(sock)
    sock.pipe(up)
  })
  up.on('error', () => sock.destroy())
  sock.on('error', () => up.destroy())
})

server.listen(20081, '127.0.0.1', () => console.log('proxy on http://localhost:20081'))
