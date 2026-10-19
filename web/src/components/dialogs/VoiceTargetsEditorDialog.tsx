// Voice targets 1–30 (whisper to users, shout to channels with an optional
// group filter, links and children) and the keys that talk to them. The
// definitions and bindings are owned by the caller (props), which persists
// them and re-sends targets after a reconnect; Save sends the changed ones.

import { useId, useState } from 'react'
import type { VoiceTargetEntry } from '../../contracts/commands'
import { Perm, ROOT_CHANNEL, type ChannelId } from '../../contracts/domain'
import { Modal } from '../Modal'
import { toast, toastResult } from '../Toast'
import { useEngine } from './engineContext'
import { errorContext } from './resultText'
import { useServerState } from './serverState'
import { Field, Notice, channelTree, useBusy } from './ui'
import {
  MAX_TARGET,
  bindingConflict,
  bindingFromEvent,
  formatBinding,
  nextFreeTargetId,
  targetCommands,
  type VoiceTargetBindings,
  type VoiceTargetConfig,
} from './voiceTargets'

export interface VoiceTargetsEditorProps {
  targets: VoiceTargetConfig[]
  onTargetsChange: (t: VoiceTargetConfig[]) => void
  bindings: VoiceTargetBindings
  onBindingsChange: (b: VoiceTargetBindings) => void
}

export function VoiceTargetsEditorDialog({ targets, onTargetsChange, bindings, onBindingsChange, onClose }: VoiceTargetsEditorProps & { onClose: () => void }) {
  const engine = useEngine()
  const s = useServerState()
  const [list, setList] = useState<VoiceTargetConfig[]>(() => structuredClone(targets))
  const [keys, setKeys] = useState<VoiceTargetBindings>(() => ({ ...bindings }))
  const [sel, setSel] = useState<number | null>(targets[0]?.id ?? null)
  const [busy, run] = useBusy()
  const t = list.find((x) => x.id === sel)

  const update = (patch: Partial<VoiceTargetConfig>) => setList((l) => l.map((x) => (x.id === sel ? { ...x, ...patch } : x)))
  const add = () => {
    const id = nextFreeTargetId(list)
    if (id === null) return
    setList([...list, { id, name: `Target ${id}`, entries: [] }].sort((a, b) => a.id - b.id))
    setSel(id)
  }
  const remove = () => {
    if (sel === null) return
    const next = list.filter((x) => x.id !== sel)
    setList(next)
    const k = { ...keys }
    delete k[sel]
    setKeys(k)
    setSel(next[0]?.id ?? null)
  }

  const dirty = JSON.stringify(list) !== JSON.stringify(targets) || JSON.stringify(keys) !== JSON.stringify(bindings)

  const save = () =>
    run(async () => {
      for (const cmd of targetCommands(targets, list)) {
        const r = await engine.send(cmd)
        if (!toastResult(r, `Setting voice target ${cmd.id}`, { ctx: errorContext(s) })) return
      }
      onTargetsChange(list)
      onBindingsChange(keys)
      toast('Voice targets saved.', { kind: 'success' })
      onClose()
    })

  return (
    <Modal
      size="lg"
      title="Voice targets"
      description="Hold a target's key to whisper to people or shout into channels."
      onClose={onClose}
      footer={
        <>
          <button type="button" className="dlg-btn" onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="dlg-btn is-primary" disabled={busy || !dirty || s.session === null} onClick={() => void save()}>
            Save
          </button>
        </>
      }
    >
      {s.session === null && <Notice tone="warn">Not connected.</Notice>}
      <div className="acl-split">
        <div className="acl-side">
          <ul className="dlg-list" role="listbox" aria-label="Voice targets">
            {list.map((x, i) => (
              <li
                key={x.id}
                role="option"
                aria-selected={x.id === sel}
                tabIndex={x.id === sel ? 0 : -1}
                className={`dlg-list-row is-selectable${x.id === sel ? ' is-selected' : ''}`}
                onClick={() => setSel(x.id)}
                onKeyDown={(e) => {
                  const to = e.key === 'ArrowDown' ? i + 1 : e.key === 'ArrowUp' ? i - 1 : -1
                  if (to < 0 || to >= list.length) return
                  e.preventDefault()
                  setSel(list[to]!.id)
                  ;(e.currentTarget.parentElement?.children[to] as HTMLElement | undefined)?.focus()
                }}
              >
                <span className="dlg-tag is-quiet">{x.id}</span>
                <span className="dlg-truncate">{x.name}</span>
                {keys[x.id] && <kbd className="dlg-kbd">{formatBinding(keys[x.id]!)}</kbd>}
              </li>
            ))}
            {list.length === 0 && <li className="dlg-empty">No voice targets yet.</li>}
          </ul>
          <div className="dlg-row-actions">
            <button type="button" className="dlg-btn is-small" disabled={list.length >= MAX_TARGET} onClick={add}>
              New target
            </button>
            <button type="button" className="dlg-btn is-small is-danger-quiet" disabled={!t} onClick={remove}>
              Delete
            </button>
          </div>
        </div>
        <div className="acl-main">
          {!t ? (
            <p className="dlg-hint">Create a target to whisper to specific people or shout into channels.</p>
          ) : (
            <TargetEditor
              key={t.id}
              target={t}
              binding={keys[t.id]}
              conflict={(b) => bindingConflict(keys, t.id, b)}
              onBinding={(b) => {
                const k = { ...keys }
                if (b) k[t.id] = b
                else delete k[t.id]
                setKeys(k)
              }}
              onChange={update}
            />
          )}
        </div>
      </div>
    </Modal>
  )
}

function TargetEditor({
  target,
  binding,
  conflict,
  onBinding,
  onChange,
}: {
  target: VoiceTargetConfig
  binding: string | undefined
  conflict: (b: string) => number | undefined
  onBinding: (b: string | null) => void
  onChange: (p: Partial<VoiceTargetConfig>) => void
}) {
  const setEntry = (i: number, e: VoiceTargetEntry) => onChange({ entries: target.entries.map((x, k) => (k === i ? e : x)) })
  return (
    <div className="vt-editor">
      <Field label="Name">{(p) => <input {...p} className="dlg-input" value={target.name} maxLength={64} onChange={(e) => onChange({ name: e.target.value })} />}</Field>
      <KeyCapture binding={binding} conflict={conflict} onBinding={onBinding} />
      <h3 className="dlg-subhead">Talks to</h3>
      {target.entries.length === 0 && <p className="dlg-hint">Add people or channels below.</p>}
      {target.entries.map((e, i) => (
        <EntryCard
          key={i}
          index={i}
          entry={e}
          onChange={(x) => setEntry(i, x)}
          onRemove={() => onChange({ entries: target.entries.filter((_, k) => k !== i) })}
        />
      ))}
      <div className="dlg-row-actions">
        <button type="button" className="dlg-btn is-small" onClick={() => onChange({ entries: [...target.entries, { sessions: [] }] })}>
          Add people
        </button>
        <button type="button" className="dlg-btn is-small" onClick={() => onChange({ entries: [...target.entries, { channel: ROOT_CHANNEL, children: false, links: false }] })}>
          Add channel
        </button>
      </div>
    </div>
  )
}

function KeyCapture({ binding, conflict, onBinding }: { binding: string | undefined; conflict: (b: string) => number | undefined; onBinding: (b: string | null) => void }) {
  const [capturing, setCapturing] = useState(false)
  const [warn, setWarn] = useState<string>()
  const id = useId()
  return (
    <div className="dlg-field">
      <span className="dlg-label" id={`${id}-l`}>
        Key
      </span>
      <div className="dlg-inline">
        <button
          type="button"
          className={`dlg-btn key-capture${capturing ? ' is-capturing' : ''}`}
          aria-labelledby={`${id}-l ${id}-v`}
          aria-describedby={`${id}-h`}
          onClick={() => {
            setCapturing(!capturing)
            setWarn(undefined)
          }}
          onBlur={() => setCapturing(false)}
          onKeyDown={(e) => {
            if (!capturing) return
            // Escape cancels capture (and must not close the dialog).
            if (e.key === 'Escape') {
              e.preventDefault()
              e.stopPropagation()
              setCapturing(false)
              return
            }
            if (e.key === 'Tab') return setCapturing(false)
            e.preventDefault()
            e.stopPropagation()
            if ((e.key === 'Backspace' || e.key === 'Delete') && !e.ctrlKey && !e.altKey && !e.metaKey) {
              onBinding(null)
              setCapturing(false)
              return
            }
            const b = bindingFromEvent(e)
            if (!b) return
            const other = conflict(b)
            setWarn(other !== undefined ? `${formatBinding(b)} was also bound to target ${other}; the newest binding wins there.` : undefined)
            onBinding(b)
            setCapturing(false)
          }}
        >
          <span id={`${id}-v`}>{capturing ? 'Press a key…' : binding ? formatBinding(binding) : 'Not bound'}</span>
        </button>
        {binding && !capturing && (
          <button type="button" className="dlg-btn is-small" onClick={() => onBinding(null)}>
            Clear
          </button>
        )}
      </div>
      <p id={`${id}-h`} className="dlg-hint">
        {capturing ? 'Escape cancels, Backspace clears.' : 'Click, then press the key (with modifiers) to hold while talking.'}
      </p>
      {warn && <p className="dlg-hint is-warn">{warn}</p>}
    </div>
  )
}

function EntryCard({ index, entry, onChange, onRemove }: { index: number; entry: VoiceTargetEntry; onChange: (e: VoiceTargetEntry) => void; onRemove: () => void }) {
  const s = useServerState()
  const isChannel = entry.channel !== undefined
  const [filter, setFilter] = useState('')
  const users = [...s.users.values()].filter((u) => u.session !== s.session).sort((a, b) => a.name.localeCompare(b.name))
  const selected = new Set(entry.sessions ?? [])
  const gone = [...selected].filter((sess) => !s.users.has(sess))
  const q = filter.trim().toLowerCase()
  const shown = users.filter((u) => !q || u.name.toLowerCase().includes(q))
  const toggle = (sess: number) => {
    const n = new Set(selected)
    if (n.has(sess)) n.delete(sess)
    else n.add(sess)
    onChange({ sessions: [...n] })
  }
  const label = isChannel ? `Channel entry ${index + 1}` : `People entry ${index + 1}`
  return (
    <section className="vt-entry" aria-label={label}>
      <header className="vt-entry-head">
        <span className="dlg-label">{isChannel ? 'Channel' : 'People'}</span>
        <button type="button" className="dlg-btn is-small is-danger-quiet" aria-label={`Remove ${label}`} onClick={onRemove}>
          Remove
        </button>
      </header>
      {isChannel ? (
        <div className="vt-channel">
          <Field label="Channel">
            {(p) => (
              <select {...p} className="dlg-input" value={entry.channel} onChange={(e) => onChange({ ...entry, channel: Number(e.target.value) as ChannelId })}>
                {channelTree(s.channels).map(({ channel, depth }) => (
                  <option key={channel.id} value={channel.id}>
                    {'  '.repeat(depth)}
                    {channel.name || 'Root'}
                  </option>
                ))}
              </select>
            )}
          </Field>
          <Field label="Only group" hint="Optional, e.g. admin or ~in. Empty = everyone in it.">
            {(p) => <input {...p} className="dlg-input" value={entry.group ?? ''} spellCheck={false} onChange={(e) => onChange({ ...entry, group: e.target.value })} />}
          </Field>
          <div className="dlg-inline">
            <label className="dlg-check">
              <input type="checkbox" checked={!!entry.links} onChange={(e) => onChange({ ...entry, links: e.target.checked })} />
              Linked channels
            </label>
            <label className="dlg-check">
              <input type="checkbox" checked={!!entry.children} onChange={(e) => onChange({ ...entry, children: e.target.checked })} />
              Subchannels
            </label>
          </div>
          {s.permissions.get(entry.channel!) !== undefined && !(s.permissions.get(entry.channel!)! & Perm.Whisper) && (
            <p className="dlg-hint is-warn">You do not have Whisper permission in this channel.</p>
          )}
        </div>
      ) : (
        <div className="vt-people">
          {users.length > 6 && (
            <input className="dlg-input dlg-search" type="search" aria-label="Filter people" placeholder="Filter people" value={filter} onChange={(e) => setFilter(e.target.value)} />
          )}
          <ul className="dlg-list is-nested is-compact" aria-label="People">
            {shown.map((u) => (
              <li key={u.session} className="dlg-list-row">
                <label className="dlg-check">
                  <input type="checkbox" checked={selected.has(u.session)} onChange={() => toggle(u.session)} />
                  <span className="dlg-truncate">{u.name}</span>
                </label>
              </li>
            ))}
            {gone.map((sess) => (
              <li key={sess} className="dlg-list-row is-inherited">
                <label className="dlg-check">
                  <input type="checkbox" checked onChange={() => toggle(sess)} />
                  <span>Session {sess} (left)</span>
                </label>
              </li>
            ))}
            {users.length === 0 && gone.length === 0 && <li className="dlg-empty">Nobody else is online.</li>}
          </ul>
          <p className="dlg-hint">People are matched by session and must be re-picked after they reconnect.</p>
        </div>
      )}
    </section>
  )
}
