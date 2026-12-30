#!/usr/bin/env node
/**
 * The demo scene the product screenshots are taken in (docs/screenshots.md).
 *
 * Starts a throwaway mumble-neo server ("Neo Demo") on 0.0.0.0:<port> (TCP and
 * UDP), runs the bots (server/test/shots: real clients, end-to-end encrypted,
 * one talking without pause) into a small channel tree, and stays up until
 * killed. The chat in Game night is posted whenever the viewer joins Game
 * night, and again on demand:
 *
 *   curl http://127.0.0.1:<port+1>/chat    (answers once it is posted)
 *   kill -USR1 <scene pid>
 *   "chat" on this process's stdin
 *
 * The automatic post can be switched off (--no-auto-chat, or
 * curl http://127.0.0.1:<port+1>/auto-chat/off) and on again
 * (/auto-chat/on), for a capture that wants the channel without the chat.
 *
 * Usage: node scripts/shots/scene.mjs [--port 18473] [--viewer Sam]
 *          [--data-dir DIR] [--server-bin PATH] [--no-auto-chat]
 *
 * Needs core/target/release/mumble-neo (make server) and Go (the bots are built from
 * source on start, from go's cache after the first time).
 *
 * Prints, once everything is in place, one line starting "SCENE READY " with
 * the details as JSON (`info` in main below), and a human-readable summary.
 * --data-dir keeps the server's data (and so its self-signed certificate)
 * between runs, for clients that pin it on first use; otherwise the data
 * lives in a temporary directory removed on exit.
 */
import { spawn, execFileSync } from 'node:child_process'
import { randomBytes, X509Certificate } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { request as httpsRequest } from 'node:https'
import { createServer as createHttpServer } from 'node:http'
import { networkInterfaces, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')

function flag(name, fallback) {
  const i = process.argv.indexOf(`--${name}`)
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback
}

const port = Number(flag('port', process.env.SHOTS_PORT ?? 18473))
const viewer = flag('viewer', process.env.SHOTS_VIEWER ?? 'Sam')
// One path: NEO_SERVER_BIN, or --server-bin (the same thing; naming two different files is an error).
const envBin = process.env.NEO_SERVER_BIN ? resolve(process.env.NEO_SERVER_BIN) : ''
const flagBin = flag('server-bin', '') ? resolve(flag('server-bin', '')) : ''
if (envBin && flagBin && envBin !== flagBin) {
  console.error(`NEO_SERVER_BIN=${envBin} and --server-bin ${flagBin} name different binaries; set one`)
  process.exit(1)
}
// Unset: the production Rust server `make server` builds (as
// scripts/rust-port/server-bin.sh picks it), not the Go reference.
const rustBin = join(process.env.CARGO_TARGET_DIR ? resolve(process.env.CARGO_TARGET_DIR) : join(ROOT, 'core/target'), 'release/mumble-neo')
const serverBin = envBin || flagBin || rustBin
if (!existsSync(serverBin)) {
  console.error(`the server binary ${serverBin} does not exist (NEO_SERVER_BIN, --server-bin or make server)`)
  process.exit(1)
}
const keptDataDir = flag('data-dir', process.env.SHOTS_DATA_DIR ?? '')
const controlPort = port + 1

const tmp = mkdtempSync(join(tmpdir(), 'mumble-neo-shots-'))
const dataDir = keptDataDir ? resolve(keptDataDir) : join(tmp, 'data')
mkdirSync(dataDir, { recursive: true })
const adminToken = randomBytes(16).toString('hex')
const autoChat = !process.argv.includes('--no-auto-chat')
const children = []
let exiting = false

if (!Number.isInteger(port) || port < 1024 || port > 65534) die(`bad --port ${port}`)
if (!existsSync(serverBin)) die(`${serverBin} does not exist; run: make server`)

function log(msg) {
  console.log(`scene: ${msg}`)
}

function die(msg) {
  console.error(`scene: error: ${msg}`)
  shutdown(1)
}

function shutdown(code) {
  if (exiting) return
  exiting = true
  for (const c of children) {
    if (c.exitCode === null && c.signalCode === null) c.kill('SIGTERM')
  }
  const done = () => {
    for (const c of children) if (c.exitCode === null && c.signalCode === null) c.kill('SIGKILL')
    // Only the directory this process made with mkdtemp; a --data-dir is kept.
    if (typeof tmp === 'string' && tmp.startsWith(tmpdir())) rmSync(tmp, { recursive: true, force: true })
    process.exit(code)
  }
  if (children.length) setTimeout(done, 1500)
  else done()
}

process.on('SIGINT', () => shutdown(0))
process.on('SIGTERM', () => shutdown(0))
process.on('uncaughtException', (err) => {
  console.error(err)
  shutdown(1)
})

/** GET over HTTPS ignoring the self-signed certificate; resolves { status, body, cert }. */
function httpsGet(url) {
  return new Promise((res, rej) => {
    const req = httpsRequest(url, { rejectUnauthorized: false, timeout: 3000 }, (r) => {
      const cert = r.socket.getPeerCertificate?.(false)
      let body = ''
      r.on('data', (d) => (body += d))
      r.on('end', () => res({ status: r.statusCode, body, cert }))
    })
    req.on('error', rej)
    req.on('timeout', () => req.destroy(new Error('timeout')))
    req.end()
  })
}

function lanAddresses() {
  return Object.values(networkInterfaces())
    .flat()
    .filter((a) => a && a.family === 'IPv4' && !a.internal)
    .map((a) => a.address)
}

async function startServer() {
  const args = [
    '-listen', `0.0.0.0:${port}`,
    '-data-dir', dataDir,
    '-server-name', 'Neo Demo',
    '-welcome-text', 'Welcome to **Neo Demo**!',
    '-admin-token', adminToken,
    '-mumble-classic=false',
    '-log-level', 'warn',
  ]
  const server = spawn(serverBin, args, { stdio: ['ignore', 'inherit', 'inherit'] })
  children.push(server)
  server.on('exit', (code, sig) => {
    if (!exiting) die(`the server exited (${sig ?? code}); is port ${port} (tcp or udp) in use?`)
  })
  const deadline = Date.now() + 15000
  while (Date.now() < deadline) {
    try {
      const r = await httpsGet(`https://127.0.0.1:${port}/healthz`)
      if (r.status === 200) return
    } catch {
      // not yet
    }
    await new Promise((r) => setTimeout(r, 150))
  }
  die(`the server did not answer https://127.0.0.1:${port}/healthz`)
}

function buildBots() {
  const out = join(tmp, 'shots-bots')
  try {
    execFileSync('go', ['build', '-o', out, './test/shots'], { cwd: join(ROOT, 'server'), stdio: ['ignore', 'inherit', 'inherit'] })
  } catch {
    die('could not build the bots (server/test/shots)')
  }
  return out
}

/** Runs the bots; resolves once they report ready. */
function startBots(bin) {
  const args = ['-url', `https://127.0.0.1:${port}`, '-admin-token', adminToken, '-viewer', viewer]
  if (!autoChat) args.push('-no-auto-chat')
  const bots = spawn(bin, args, {
    stdio: ['pipe', 'pipe', 'inherit'],
  })
  children.push(bots)
  bots.on('exit', (code, sig) => {
    if (!exiting) die(`the bots exited (${sig ?? code})`)
  })
  const waiters = []
  let readyNow
  const ready = new Promise((res) => (readyNow = res))
  createInterface({ input: bots.stdout }).on('line', (line) => {
    console.log(line)
    if (line === 'bots: ready') readyNow()
    if (line === 'chat: posted') waiters.splice(0).forEach((w) => w())
  })
  return {
    ready,
    auto: (on) => bots.stdin.write(on ? 'auto on\n' : 'auto off\n'),
    /** Posts the chat; resolves when it is posted (or after 15 s). */
    chat: () =>
      new Promise((res) => {
        const t = setTimeout(res, 15000)
        waiters.push(() => {
          clearTimeout(t)
          res()
        })
        bots.stdin.write('chat\n')
      }),
  }
}

function startControl(bots, info) {
  const srv = createHttpServer(async (req, res) => {
    if (req.url === '/chat') {
      await bots.chat()
      res.writeHead(200, { 'content-type': 'text/plain' }).end('posted\n')
    } else if (req.url === '/auto-chat/on' || req.url === '/auto-chat/off') {
      bots.auto(req.url.endsWith('/on'))
      res.writeHead(200, { 'content-type': 'text/plain' }).end('ok\n')
    } else if (req.url === '/' || req.url === '/info') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(info, null, 2) + '\n')
    } else {
      res.writeHead(404).end()
    }
  })
  srv.on('error', (err) => die(`control port ${controlPort}: ${err.message}`))
  srv.listen(controlPort, '127.0.0.1')
}

async function main() {
  log(`starting mumble-neo on 0.0.0.0:${port} (tcp + udp), data in ${dataDir}`)
  await startServer()
  const probe = await httpsGet(`https://127.0.0.1:${port}/healthz`)
  const der = probe.cert?.raw
  const fingerprint = der ? new X509Certificate(der).fingerprint256 : null
  log('building and starting the bots')
  const bots = startBots(buildBots())
  await bots.ready
  const info = {
    url: `https://127.0.0.1:${port}/`,
    port,
    addresses: lanAddresses(),
    control: `http://127.0.0.1:${controlPort}/`,
    chat: `http://127.0.0.1:${controlPort}/chat`,
    viewer,
    channel: 'Game night',
    serverName: 'Neo Demo',
    adminToken,
    certSha256: fingerprint,
    dataDir,
    pid: process.pid,
  }
  startControl(bots, info)
  process.on('SIGUSR1', () => bots.chat())
  createInterface({ input: process.stdin }).on('line', (l) => {
    if (l.trim() === 'chat') bots.chat()
  })
  console.log(`SCENE READY ${JSON.stringify(info)}`)
  log(`ready: ${info.url}  (also on port ${port} of: ${info.addresses.join(', ') || 'no other address'})`)
  log(`join as "${viewer}" and enter "Game night": the chat follows; again: curl ${info.chat}`)
  log(`certificate SHA-256 ${fingerprint}`)
  log('Ctrl-C stops it')
}

main()
