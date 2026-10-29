// Trust on first use for the chosen server's page certificate.
//
// mumble-neo servers commonly run on a self-signed certificate (docs:
// "Certificates"). A browser asks once and remembers per profile; the app
// does the same, more strictly: the first time a server presents a
// certificate no authority vouches for, it shows the SHA-256 fingerprint and
// asks; a yes pins that fingerprint for the address (store.ts), later
// connections with it are accepted silently, and a different one is refused
// with a loud warning (the picker shows it too) until the user forgets the
// server.
//
// It is a certificate verify proc on the app's session rather than the
// certificate-error event: the proc sees every TLS connection of the
// session, the page and its fetches, the engine worker's and the WebSocket
// relay's (wss://, same origin), where certificate-error only covers some.
// A certificate that verifies normally (an ACME or CA-issued one) never gets
// here: Chromium's own result stands. So does every host but the chosen
// server's.
//
// The server's UDP side has a second certificate: the short-lived QUIC one
// (ECDSA, rotated daily; README "Certificates"). The WebTransport session
// trusts it through serverCertificateHashes, which Chromium checks itself,
// but the page's HTTPS also advertises HTTP/3 (Alt-Svc), and Chromium then
// fetches the page over QUIC too and asks this proc about that certificate.
// It cannot be pinned (it rotates), so it is accepted when the server
// vouches for it over the pinned channel: its SHA-256 is one of the
// certHashes in /api/v1/info fetched here over TLS whose certificate is the
// pinned one. Anything else is a changed certificate.

import { X509Certificate } from 'node:crypto'
import https from 'node:https'
import type { TLSSocket } from 'node:tls'
import { dialog, type BrowserWindow, type Session } from 'electron'

import * as store from './store'
import { record, testTofuAnswer } from './testmode'

// net::OK, net::ERR_FAILED, "use Chromium's verdict".
const ACCEPT = 0
const REJECT = -2
const DEFAULT = -3

export interface TrustHooks {
  /** The chosen server's address, or null (the picker is showing). */
  current(): string | null
  window(): BrowserWindow | null
  /** A pinned certificate changed: show the picker with this message. */
  refused(address: string, message: string): void
}

/** SHA-256 of the DER certificate, as openssl prints it (AA:BB:…). */
export function fingerprint(pem: string): string {
  return new X509Certificate(pem).fingerprint256
}

function hostnameOf(address: string): string {
  return new URL(`https://${address}`).hostname.replace(/^\[|\]$/g, '')
}

let hooks: TrustHooks
// One question per address and certificate at a time, however many
// connections ask at once.
const asking = new Map<string, Promise<boolean>>()
// One refusal warning per address and certificate per run.
const warned = new Set<string>()

export function install(session: Session, h: TrustHooks): void {
  hooks = h
  reset(session)
}

/**
 * (Re)install the proc. The network service caches its verdicts; setting
 * the proc again starts from a clean cache, so a forgotten pin or a "no"
 * answered earlier is asked again.
 */
export function reset(session: Session): void {
  session.setCertificateVerifyProc((req, callback) => {
    void verify(req.hostname, req.verificationResult, req.certificate.data).then(callback, (err) => {
      console.error(`mumble-neo: certificate check failed: ${String(err)}`)
      callback(REJECT)
    })
  })
}

async function verify(hostname: string, result: string, pem: string): Promise<number> {
  if (result === 'net::OK') return DEFAULT
  const address = hooks.current()
  if (!address || hostnameOf(address) !== hostname.replace(/^\[|\]$/g, '')) return DEFAULT
  let fp: string
  try {
    fp = fingerprint(pem)
  } catch {
    return REJECT
  }
  // While the user is answering about one certificate of this server, the
  // others (the QUIC one) wait for that answer.
  const open = [...asking.entries()].find(([k]) => k.startsWith(`${address} `) && k !== `${address} ${fp}`)
  if (open) {
    await open[1].catch(() => false)
    return verify(hostname, result, pem)
  }
  const pinned = store.get().pins[address]
  if (pinned === fp) return ACCEPT
  if (pinned) {
    if (await vouched(address, pinned, fp)) return ACCEPT
    refuse(address, pinned, fp)
    return REJECT
  }
  const key = `${address} ${fp}`
  let answer = asking.get(key)
  if (!answer) {
    answer = ask(address, fp, result).finally(() => asking.delete(key))
    asking.set(key, answer)
  }
  if (!(await answer)) return REJECT
  // The user may have answered for a server they have since left.
  if (hooks.current() !== address) return REJECT
  return ACCEPT
}

// address + fingerprint -> the server's answer, for the run (a rotated QUIC
// certificate is a new fingerprint, so it is checked again).
const vouches = new Map<string, Promise<boolean>>()

/** Whether the server, reached with its pinned certificate, lists `fp` among its QUIC certificate hashes. */
function vouched(address: string, pinned: string, fp: string): Promise<boolean> {
  const key = `${address} ${fp}`
  let p = vouches.get(key)
  if (!p) {
    p = fetchCertHashes(address, pinned).then((hashes) => {
      const b64 = Buffer.from(fp.replace(/:/g, ''), 'hex').toString('base64')
      const ok = hashes.includes(b64)
      record({ kind: 'quic-cert', address, fingerprint: fp, vouched: ok })
      if (!ok) vouches.delete(key)
      return ok
    })
    vouches.set(key, p)
  }
  return p
}

/** /api/v1/info's webtransport.certHashes, over TLS that must present the pinned certificate. */
function fetchCertHashes(address: string, pinned: string): Promise<string[]> {
  const u = new URL(`https://${address}/api/v1/info`)
  return new Promise((resolve) => {
    const req = https.get(
      u,
      {
        // Not the CA check (it is self-signed): the pin is the check.
        rejectUnauthorized: false,
        checkServerIdentity: () => undefined,
        timeout: 5000,
        agent: false,
      },
      (res) => {
        const peer = (res.socket as TLSSocket).getPeerCertificate()
        if (!peer?.fingerprint256 || peer.fingerprint256 !== pinned || res.statusCode !== 200) {
          res.resume()
          return resolve([])
        }
        let body = ''
        res.setEncoding('utf8')
        res.on('data', (d: string) => (body = body.length < 1 << 16 ? body + d : body))
        res.on('end', () => {
          try {
            const h = (JSON.parse(body) as { webtransport?: { certHashes?: unknown } }).webtransport?.certHashes
            resolve(Array.isArray(h) ? h.filter((x): x is string => typeof x === 'string') : [])
          } catch {
            resolve([])
          }
        })
      },
    )
    req.on('timeout', () => req.destroy())
    req.on('error', () => resolve([]))
  })
}

async function ask(address: string, fp: string, why: string): Promise<boolean> {
  record({ kind: 'tofu-ask', address, fingerprint: fp, why })
  let yes = testTofuAnswer()
  if (yes === null) {
    const win = hooks.window()
    const opts = {
      type: 'warning' as const,
      title: 'Unverified certificate',
      message: `${address} uses a certificate that no certificate authority vouches for.`,
      detail:
        `That is normal for a mumble-neo server with its own self-signed certificate. ` +
        `Its SHA-256 fingerprint is:\n\n${fp}\n\n` +
        `If it matches the one the server's administrator gave you, trust it. ` +
        `The app remembers it for this server and refuses to connect if it ever changes. ` +
        `(Chromium says: ${why})`,
      buttons: ['Trust and connect', 'Cancel'],
      defaultId: 1,
      cancelId: 1,
      noLink: true,
    }
    const r = win ? await dialog.showMessageBox(win, opts) : await dialog.showMessageBox(opts)
    yes = r.response === 0
  }
  record({ kind: 'tofu-answer', address, fingerprint: fp, trusted: yes })
  if (yes) store.update((c) => (c.pins[address] = fp))
  return yes
}

function refuse(address: string, pinned: string, seen: string): void {
  const key = `${address} ${seen}`
  if (warned.has(key)) return
  warned.add(key)
  record({ kind: 'tofu-refused', address, pinned, seen })
  const message =
    `${address} presented a different certificate from the one you trusted. ` +
    `Someone may be intercepting the connection, or the server's certificate was replaced. ` +
    `Trusted: ${pinned}. Presented: ${seen}. ` +
    `If the administrator confirms the new one, forget the server here and connect again.`
  hooks.refused(address, message)
  if (testTofuAnswer() !== null) return
  const win = hooks.window()
  const opts = {
    type: 'error' as const,
    title: 'Certificate changed',
    message: `The certificate of ${address} has changed. The app refused to connect.`,
    detail:
      `Trusted fingerprint:\n${pinned}\n\nPresented now:\n${seen}\n\n` +
      `Someone may be intercepting the connection, or the server's certificate was replaced. ` +
      `If the server's administrator confirms the new fingerprint, choose "Forget" for this server ` +
      `in the server list and connect again.`,
    buttons: ['OK'],
  }
  void (win ? dialog.showMessageBox(win, opts) : dialog.showMessageBox(opts))
}
