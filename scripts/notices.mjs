#!/usr/bin/env node
// The third-party notices of each shipped artefact, generated from what is
// actually built (docs/licensing.md):
//
//   node scripts/notices.mjs           write every artefact's notices file
//   node scripts/notices.mjs --check   fail if a written file would change
//   node scripts/notices.mjs --list    print what each artefact contains
//   make notices / make notices-check
//
// Inputs, per artefact in licenses/THIRD_PARTY.json:
//
//   - Go: `go list -deps` over the artefact's packages, for every platform it
//     names, gives the modules compiled in (not the whole module graph). Each
//     module's licence files (LICENSE*, COPYING*, NOTICE*, PATENTS*, AUTHORS*
//     at its root and in every compiled package's directory) come from the
//     module cache, so `go list` may download modules, as a build would.
//     The Go standard library's LICENSE and PATENTS come from GOROOT.
//   - npm: the production packages of the artefact's lockfile (everything not
//     marked dev), with the licence files in node_modules (npm ci first).
//     web/build/notices.ts fails the Vite build if the bundle holds a package
//     the notices do not list.
//   - components: the vendored code and data listed by hand in the manifest.
//
// The project's own LICENSE comes first. Output is plain text, sorted, with
// no timestamps or local paths, so a diff of the tracked file shows exactly
// which component or licence changed. Licence texts are copied verbatim (only
// line endings are normalised); a licence outside the manifest's
// allowed_licences, or one the generator cannot recognise, is an error, to be
// settled with an override after a human has read the text.

import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const MANIFEST = 'licenses/THIRD_PARTY.json'
const LICENCE_FILE = /^(LICEN[CS]E|COPYING|NOTICE|PATENTS|AUTHORS|UNLICENSE)([-._].*)?$/i
const RULE = '='.repeat(80)

const die = (msg) => {
  console.error(`notices: ${msg}`)
  process.exit(1)
}
const read = (p) => fs.readFileSync(p, 'utf8').replace(/\r\n?/g, '\n')
const byName = (a, b) => (a < b ? -1 : a > b ? 1 : 0)

// --- licence identification -------------------------------------------------------

// The SPDX id of a licence text, from phrases each licence always carries; null
// when none matches (an override then names it).
function classify(text) {
  const t = text.toLowerCase().replace(/\s+/g, ' ')
  if (t.includes('gnu lesser general public license')) return 'LGPL'
  if (t.includes('gnu general public license') || t.includes('gnu affero general public license')) return 'GPL'
  if (t.includes('mozilla public license')) return 'MPL-2.0'
  if (t.includes('apache license') && t.includes('version 2.0')) return 'Apache-2.0'
  if (t.includes('permission is hereby granted, free of charge')) return 'MIT'
  if (/permission to use, copy, modify, and(\/or)? distribute this software for any purpose/.test(t)) return 'ISC'
  if (t.includes('redistribution and use in source and binary forms')) {
    return t.includes('neither the name') || t.includes('endorse or promote') ? 'BSD-3-Clause' : 'BSD-2-Clause'
  }
  return null
}

// Whether an SPDX expression is satisfied by the allowed ids: every operand of
// an AND, one of an OR; `X WITH exception` counts as X.
function allowedExpr(expr, allowed) {
  const toks = expr.replace(/\(/g, ' ( ').replace(/\)/g, ' ) ').trim().split(/\s+/)
  let i = 0
  const factor = () => {
    const t = toks[i++]
    if (t === '(') {
      const v = or()
      if (toks[i++] !== ')') throw new Error(`unbalanced: ${expr}`)
      return v
    }
    if (!t || /^(AND|OR|WITH|\))$/.test(t)) throw new Error(`malformed: ${expr}`)
    if (toks[i] === 'WITH') i += 2
    return allowed.includes(t)
  }
  const and = () => {
    let v = factor()
    while (toks[i] === 'AND') {
      i++
      v = factor() && v
    }
    return v
  }
  const or = () => {
    let v = and()
    while (toks[i] === 'OR') {
      i++
      v = and() || v
    }
    return v
  }
  const v = or()
  if (i !== toks.length) throw new Error(`malformed: ${expr}`)
  return v
}

// --- collectors ---------------------------------------------------------------------

function licenceFiles(dir) {
  try {
    return fs.readdirSync(dir).filter((f) => LICENCE_FILE.test(f) && fs.statSync(path.join(dir, f)).isFile()).sort(byName)
  } catch {
    return []
  }
}

function goModules(cfg) {
  const cwd = path.join(ROOT, cfg.module)
  const fmt = '{{if not .Standard}}{{with .Module}}{{.Path}}\t{{.Version}}\t{{.Dir}}{{with .Replace}}\t{{.Path}}\t{{.Version}}\t{{.Dir}}{{end}}{{end}}\t{{.Dir}}{{end}}'
  const mods = new Map() // path -> { path, version, dir, pkgDirs }
  for (const plat of cfg.platforms) {
    const [goos, goarch] = plat.split('/')
    let out
    try {
      out = execFileSync('go', ['list', '-deps', '-f', fmt, ...cfg.packages], {
        cwd,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, GOOS: goos, GOARCH: goarch, CGO_ENABLED: cfg.cgo ? '1' : '0', GOFLAGS: '-mod=readonly' },
      })
    } catch (e) {
      die(`go list for ${plat} failed: ${String(e.stderr || e.message).trim()}`)
    }
    for (const line of out.split('\n').filter(Boolean)) {
      const f = line.split('\t')
      if (f.length < 4) continue // a package without module information
      let [modPath, version, dir] = f
      const pkgDir = f[f.length - 1]
      if (f.length === 7) [, , , modPath, version, dir] = f // replaced: the replacement is what is compiled
      if (!version) continue // the main module (or a local replacement): this project
      const m = mods.get(modPath) ?? { path: modPath, version, dir, pkgDirs: new Set() }
      m.pkgDirs.add(pkgDir)
      mods.set(modPath, m)
    }
  }
  return [...mods.values()].sort((a, b) => byName(a.path, b.path)).map((m) => {
    const files = new Map() // label -> absolute path
    for (const f of licenceFiles(m.dir)) files.set(f, path.join(m.dir, f))
    for (const d of [...m.pkgDirs].sort(byName)) {
      if (d === m.dir) continue
      for (const f of licenceFiles(d)) files.set(`${path.relative(m.dir, d).split(path.sep).join('/')}/${f}`, path.join(d, f))
    }
    return { kind: 'go', name: m.path, version: m.version, url: `https://pkg.go.dev/${m.path}@${m.version}`, files: [...files].map(([label, abs]) => ({ label, abs })) }
  })
}

// The texts are tracked copies of upstream's (licenses/texts/go-*): GOROOT
// does not always hold them (Homebrew moves LICENSE out of it). When the
// local toolchain has a copy, it must match, so a change upstream is noticed.
function goStdlib(cfg) {
  const goroot = execFileSync('go', ['env', 'GOROOT'], { cwd: path.join(ROOT, cfg.module), encoding: 'utf8' }).trim()
  const gomod = read(path.join(ROOT, cfg.module, 'go.mod'))
  const want = /^go\s+(\S+)/m.exec(gomod)?.[1] ?? '?'
  const files = ['LICENSE', 'PATENTS'].map((f) => ({ label: f, abs: path.join(ROOT, 'licenses/texts', `go-${f}`) }))
  for (const f of files) {
    const local = [path.join(goroot, f.label), path.join(goroot, '..', f.label)].find((p) => fs.existsSync(p))
    if (local && read(local) !== read(f.abs)) die(`the Go toolchain's ${f.label} (${local}) differs from licenses/texts/go-${f.label}: copy upstream's new text there`)
  }
  return { kind: 'go', name: 'Go standard library and runtime', version: `go ${want} or later (${cfg.module}/go.mod)`, url: 'https://go.dev/', licence: 'BSD-3-Clause', files }
}

function npmPackages(cfg) {
  const dir = path.join(ROOT, cfg.dir)
  const lock = JSON.parse(read(path.join(dir, 'package-lock.json')))
  const out = []
  for (const [key, e] of Object.entries(lock.packages ?? {})) {
    if (!key || e.dev || e.devOptional || e.link) continue
    const name = key.slice(key.lastIndexOf('node_modules/') + 'node_modules/'.length)
    const pdir = path.join(dir, key)
    let pkg
    try {
      pkg = JSON.parse(read(path.join(pdir, 'package.json')))
    } catch {
      die(`${cfg.dir}/${key} is not installed: run npm ci in ${cfg.dir}/ (make ${cfg.dir}/node_modules)`)
    }
    if (pkg.version !== e.version) die(`${cfg.dir}/${key} is ${pkg.version}, the lockfile says ${e.version}: run npm ci in ${cfg.dir}/`)
    const licence = typeof pkg.license === 'string' ? pkg.license : null
    out.push({
      kind: 'npm',
      name,
      version: e.version,
      licence,
      url: `https://www.npmjs.com/package/${name}/v/${e.version}`,
      files: licenceFiles(pdir).map((f) => ({ label: f, abs: path.join(pdir, f) })),
    })
  }
  // One entry per name and version (a package nested twice at one version is one notice).
  const seen = new Set()
  return out.sort((a, b) => byName(a.name, b.name) || byName(a.version, b.version)).filter((p) => {
    const k = `${p.name}@${p.version}`
    return seen.has(k) ? false : (seen.add(k), true)
  })
}

// --- assembly ------------------------------------------------------------------------

function applyOverride(entry, overrides) {
  const o = overrides[`${entry.kind}:${entry.name}`]
  if (!o) return entry
  if (o.version !== entry.version) {
    die(`${entry.kind}:${entry.name} is ${entry.version} but the override in ${MANIFEST} is for ${o.version}: read the new version's licence and update the override`)
  }
  return {
    ...entry,
    licence: o.licence ?? entry.licence,
    note: o.note,
    files: o.files ? o.files.map((f) => ({ label: path.basename(f), abs: path.join(ROOT, f) })) : entry.files,
  }
}

function settleLicence(entry, allowed) {
  const where = `${entry.kind === 'component' ? '' : `${entry.kind}:`}${entry.name} ${entry.version}`
  if (!entry.files.length) die(`${where} has no licence file: add an override in ${MANIFEST} with upstream's text in licenses/texts/`)
  for (const f of entry.files) if (!fs.existsSync(f.abs)) die(`${where}: ${f.label} does not exist (${path.relative(ROOT, f.abs)})`)
  if (!entry.licence) {
    const main = entry.files.find((f) => /^(LICEN[CS]E|COPYING)(\.(txt|md))?$/i.test(path.basename(f.label))) ?? entry.files[0]
    entry.licence = classify(read(main.abs))
    if (!entry.licence) die(`${where}: cannot tell the licence of ${main.label}; read it and add an override with "licence" in ${MANIFEST}`)
  }
  let ok
  try {
    ok = allowedExpr(entry.licence, allowed)
  } catch (e) {
    die(`${where}: licence "${entry.licence}": ${e.message}`)
  }
  if (!ok) die(`${where} is under ${entry.licence}, which is not in allowed_licences (${MANIFEST}). A copyleft or unusual licence needs a decision first; see docs/licensing.md`)
  return entry
}

function section(entry, where) {
  const field = (k, v) => `${k.padEnd(9)}${wrap(v, 69).replace(/\n/g, `\n${' '.repeat(9)}`)}`
  const head = [RULE, `${entry.name}${entry.version ? ` ${entry.version}` : ''}`, RULE, field('Licence:', entry.licence), field('Source:', entry.url), field('Use:', where)]
  if (entry.note) head.push(field('Note:', entry.note))
  const body = entry.files.map((f) => {
    let text = read(f.abs)
    if (!text.endsWith('\n')) text += '\n'
    return `\n--- ${f.label} ${'-'.repeat(Math.max(3, 75 - f.label.length))}\n\n${text}`
  })
  return `${head.join('\n')}\n${body.join('')}\n`
}

function build(manifest, name, art) {
  const allowed = manifest.allowed_licences
  const overrides = manifest.overrides ?? {}
  const groups = []
  if (art.go) {
    const mods = [...goModules(art.go), goStdlib(art.go)].map((e) => settleLicence(applyOverride(e, overrides), allowed))
    groups.push({ title: `Go modules ${art.go.where}`, tag: 'go', where: `Go module, ${art.go.where}`, entries: mods })
  }
  if (art.npm) {
    const pkgs = npmPackages(art.npm).map((e) => settleLicence(applyOverride(e, overrides), allowed))
    groups.push({ title: `npm packages ${art.npm.where}`, tag: 'npm', where: `npm package, ${art.npm.where}`, entries: pkgs })
  }
  const comps = manifest.components
    .filter((c) => c.ships_in.includes(name))
    .map((c) => settleLicence({ kind: 'component', name: c.name, version: c.version, url: c.url, licence: c.licence, where: c.where, note: c.note, files: c.files.map((f) => ({ label: f, abs: path.join(ROOT, f) })) }, allowed))
    .sort((a, b) => byName(a.name, b.name))
  if (comps.length) groups.push({ title: 'Vendored code and data, and what is built into them', tag: 'vendored', entries: comps })

  const self = { name: 'Mumble Neo', version: '', licence: 'BSD-3-Clause', url: 'https://github.com/thenets/mumble-neo', files: [{ label: 'LICENSE', abs: path.join(ROOT, 'LICENSE') }] }
  const title = `Third-party notices: ${art.title}`
  const lines = [title, '='.repeat(title.length), '']
  for (const p of art.intro) lines.push(wrap(p), '')
  lines.push(wrap('Generated by `make notices` (scripts/notices.mjs) from licenses/THIRD_PARTY.json and what the build compiles in; do not edit by hand. Each licence text below is reproduced verbatim from the component\'s own files.'), '')
  lines.push('Contents', '--------', '', `Mumble Neo itself: ${self.licence}`)
  for (const g of groups) {
    lines.push('', `${g.title} (${g.entries.length}):`)
    for (const e of g.entries) lines.push(`  [${g.tag}] ${e.name}${e.version ? ` ${e.version}` : ''}: ${e.licence}`)
  }
  lines.push('', '')
  let text = lines.join('\n')
  text += section(self, 'this project; the components below are under their own licences')
  for (const g of groups) for (const e of g.entries) text += section(e, e.where ?? g.where)
  return { text: name === 'server' ? `${text.trimEnd()}\n` : text, groups }
}

function wrap(s, width = 78) {
  const out = []
  let line = ''
  for (const w of s.split(/\s+/)) {
    if (line && line.length + 1 + w.length > width) {
      out.push(line)
      line = w
    } else line = line ? `${line} ${w}` : w
  }
  if (line) out.push(line)
  return out.join('\n')
}

// Every directory under web/vendor/ ships in the web bundle: each must be a
// listed component's path, so a new one cannot ship without its notice.
function checkClaims(manifest) {
  const claimed = manifest.components.flatMap((c) => c.paths ?? [])
  for (const c of manifest.components) {
    if (!c.version_from) continue
    const { file, pattern, swift_package: swiftPackage } = c.version_from
    const input = read(path.join(ROOT, file))
    const version = swiftPackage
      ? JSON.parse(input).pins.find((pin) => pin.identity === swiftPackage)?.state.version
      : new RegExp(pattern, 'm').exec(input)?.[1]
    if (version !== c.version) {
      die(`${c.name}: version ${c.version} does not match ${file}`)
    }
  }
  for (const p of claimed) if (!fs.existsSync(path.join(ROOT, p))) die(`${MANIFEST}: path ${p} does not exist`)
  for (const d of fs.readdirSync(path.join(ROOT, 'web/vendor'), { withFileTypes: true })) {
    if (!d.isDirectory()) continue
    const p = `web/vendor/${d.name}/`
    if (!claimed.includes(p)) die(`${p} is vendored but no component in ${MANIFEST} lists it in "paths"`)
  }
}

function checkRustReports() {
  for (const workspace of ['core', 'desktop-tauri']) {
    const output = `licenses/${workspace}/RUST_NOTICES.txt`
    const digest = createHash('sha256').update(read(path.join(ROOT, workspace, 'Cargo.lock'))).digest('hex')
    if (!fs.existsSync(path.join(ROOT, output)) || read(path.join(ROOT, output)).split('\n')[1] !== `Cargo.lock SHA-256: ${digest}`) {
      die(`${output} is out of date: run python3 scripts/rust-notices.py ${workspace}`)
    }
  }
}

// --- main ---------------------------------------------------------------------------------

const mode = process.argv[2] ?? 'write'
const selected = process.argv[3]
if (!['write', '--check', '--list'].includes(mode)) die(`unknown argument ${mode} (--check, --list)`)
const manifest = JSON.parse(read(path.join(ROOT, MANIFEST)))
if (selected && !Object.hasOwn(manifest.artefacts, selected)) die(`unknown artefact ${selected}`)
if (!selected) {
  checkClaims(manifest)
  if (mode === '--check') checkRustReports()
} else if (selected === 'server') {
  checkClaims({ ...manifest, components: manifest.components.filter((c) => c.ships_in.includes('server')) })
}
let stale = 0
for (const [name, art] of Object.entries(manifest.artefacts).sort(([a], [b]) => byName(a, b))) {
  if (selected && name !== selected) continue
  const { text, groups } = build(manifest, name, art)
  const out = path.join(ROOT, art.output)
  if (mode === '--list') {
    console.log(`${name} -> ${art.output}`)
    for (const g of groups) {
      const by = {}
      for (const e of g.entries) by[e.licence] = (by[e.licence] ?? 0) + 1
      console.log(`  ${g.tag}: ${g.entries.length} (${Object.entries(by).sort(([a], [b]) => byName(a, b)).map(([l, n]) => `${l} ${n}`).join(', ')})`)
    }
    continue
  }
  const old = fs.existsSync(out) ? fs.readFileSync(out, 'utf8') : null
  if (mode === '--check') {
    if (old !== text) {
      stale++
      console.error(`notices: ${art.output} is out of date`)
    }
    continue
  }
  if (old !== text) {
    fs.mkdirSync(path.dirname(out), { recursive: true })
    fs.writeFileSync(out, text)
    console.log(`notices: wrote ${art.output}`)
  } else console.log(`notices: ${art.output} is up to date`)
}
if (stale) die('run make notices and commit the result (docs/licensing.md)')
if (mode === '--check') console.log('notices: up to date')
