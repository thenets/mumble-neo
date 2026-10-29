// The app's own settings: one JSON file in userData (mumble-neo-desktop.json).
// The web client keeps its state (identity key, preferences) in the page's
// own storage, in the persistent session partition; nothing of it is here.
//
// Written atomically (temp file + rename) on every change; small enough that
// that costs nothing.

import { app } from 'electron'
import fs from 'node:fs'
import path from 'node:path'

export interface Bounds {
  x: number
  y: number
  width: number
  height: number
  maximized: boolean
}

export interface Config {
  version: 1
  /** Servers opened before, by address (URL host: "host:port", or "host" for 443). */
  servers: { address: string; lastUsed: number }[]
  /** The server to open on launch; null after "Switch server" (the picker shows). */
  last: string | null
  /** Trust-on-first-use pins: address -> SHA-256 fingerprint of the page certificate (AA:BB:…). */
  pins: Record<string, string>
  bounds: Bounds | null
  pttKey: string | null
  closeToTray: boolean
}

const EMPTY: Config = { version: 1, servers: [], last: null, pins: {}, bounds: null, pttKey: null, closeToTray: true }

let file = ''
let cfg: Config = structuredClone(EMPTY)

export function configPath(): string {
  return file
}

export function load(): Config {
  file = path.join(app.getPath('userData'), 'mumble-neo-desktop.json')
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<Config>
    cfg = {
      ...structuredClone(EMPTY),
      ...raw,
      servers: Array.isArray(raw.servers) ? raw.servers.filter((s) => s && typeof s.address === 'string') : [],
      pins: raw.pins && typeof raw.pins === 'object' ? raw.pins : {},
      version: 1,
    }
  } catch {
    cfg = structuredClone(EMPTY)
  }
  return cfg
}

export function get(): Readonly<Config> {
  return cfg
}

export function update(change: (c: Config) => void): void {
  change(cfg)
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const tmp = `${file}.${process.pid}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2))
    fs.renameSync(tmp, file)
  } catch (err) {
    console.error(`mumble-neo: cannot save ${file}: ${String(err)}`)
  }
}

/** Remember `address` as used now, most recent first. */
export function touchServer(address: string): void {
  update((c) => {
    c.servers = [{ address, lastUsed: Date.now() }, ...c.servers.filter((s) => s.address !== address)].slice(0, 30)
    c.last = address
  })
}

export function forgetServer(address: string): void {
  update((c) => {
    c.servers = c.servers.filter((s) => s.address !== address)
    delete c.pins[address]
    if (c.last === address) c.last = null
  })
}
