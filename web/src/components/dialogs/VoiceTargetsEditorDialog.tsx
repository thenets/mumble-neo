// Voice targets 1–30 (whisper to people, shout to channels with an optional
// group filter, links and children) and the key that talks to each. It edits
// the persisted settings.voiceTargets (settings/schema.ts): people are kept by
// identity fingerprint and "your current channel" is a flag, so a target
// keeps working across reconnects. Save writes the settings; state/bind.ts
// resolves them to sessions and sends the VoiceTargetSet commands (and
// re-sends after every sync), so nothing here talks to the server.

import { useId, useState } from 'react'
import { Perm, ROOT_CHANNEL, type ChannelId } from '../../contracts/domain'
import { keyLabel } from '../../input/hotkeys'
import { setSetting } from '../../settings/store'
import { useSetting } from '../../settings/useSettings'
import { Modal } from '../Modal'
import { toast } from '../Toast'
import { useServerState } from './serverState'
import { Select } from '../../vista'
import { Field, channelTree, indent, selectProps } from './ui'
import {
  MAX_TARGET,
  cleanBindings,
  isPeople,
  keyConflict,
  keyFromEvent,
  nextFreeTargetId,
  splitEntries,
  type StoredVoiceTarget,
  type VoiceTargetBinding,
} from './voiceTargets'

/** The select value for "whichever channel you are in". */
const CURRENT = -1

export function VoiceTargetsEditorDialog({ onClose }: { onClose: () => void }) {
  const saved = useSetting('voiceTargets')
  const pttKey = useSetting('pttKey')
  const micMode = useSetting('micMode')
  const [list, setList] = useState<VoiceTargetBinding[]>(() => saved.map((b) => ({ ...b, targets: splitEntries(b.targets) })))
  const [sel, setSel] = useState<number | null>(saved[0]?.id ?? null)
  const t = list.find((x) => x.id === sel)

  const update = (patch: Partial<VoiceTargetBinding>) => setList((l) => l.map((x) => (x.id === sel ? { ...x, ...patch } : x)))
  const add = () => {
    const id = nextFreeTargetId(list)
    if (id === null) return
    setList([...list, { id, label: `Target ${id}`, key: '', targets: [] }].sort((a, b) => a.id - b.id))
    setSel(id)
  }
  const remove = () => {
    if (sel === null) return
    const next = list.filter((x) => x.id !== sel)
    setList(next)
    setSel(next[0]?.id ?? null)
  }

  const next = cleanBindings(list)
  const dirty = JSON.stringify(next) !== JSON.stringify(cleanBindings(saved))

  const save = () => {
    setSetting('voiceTargets', next)
    toast('Voice targets saved.', { kind: 'success' })
    onClose()
  }

  return (
    <Modal
      size="lg"
      title="Voice targets"
      description="Hold a target's key to whisper to people or shout into channels."
      onClose={onClose}
      footer={
        <>
          <button type="button" className="v-btn dlg-btn" onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="v-btn dlg-btn is-primary" disabled={!dirty} onClick={save}>
            Save
          </button>
        </>
      }
    >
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
                <span className="dlg-truncate">{x.label}</span>
                {x.key && <kbd className="dlg-kbd">{keyLabel(x.key)}</kbd>}
              </li>
            ))}
            {list.length === 0 && <li className="dlg-empty">No voice targets yet.</li>}
          </ul>
          <div className="dlg-row-actions">
            <button type="button" className="v-btn dlg-btn is-small" disabled={list.length >= MAX_TARGET} onClick={add}>
              New target
            </button>
            <button type="button" className="v-btn dlg-btn is-small is-danger-quiet" disabled={!t} onClick={remove}>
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
              conflict={(k) => {
                if (micMode !== 'vad' && k === pttKey) return 'push to talk'
                const other = keyConflict(list, t.id, k)
                return other === undefined ? undefined : `target ${other}`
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
  conflict,
  onChange,
}: {
  target: VoiceTargetBinding
  conflict: (key: string) => string | undefined
  onChange: (p: Partial<VoiceTargetBinding>) => void
}) {
  const setEntry = (i: number, e: StoredVoiceTarget) => onChange({ targets: target.targets.map((x, k) => (k === i ? e : x)) })
  return (
    <div className="vt-editor">
      <Field label="Name">{(p) => <input {...p} className="v-field dlg-input" value={target.label} maxLength={64} onChange={(e) => onChange({ label: e.target.value })} />}</Field>
      <KeyCapture binding={target.key || undefined} conflict={conflict} onBinding={(k) => onChange({ key: k ?? '' })} />
      <h3 className="dlg-subhead">Talks to</h3>
      {target.targets.length === 0 && <p className="dlg-hint">Add people or channels below.</p>}
      {target.targets.map((e, i) => (
        <EntryCard
          key={i}
          index={i}
          entry={e}
          onChange={(x) => setEntry(i, x)}
          onRemove={() => onChange({ targets: target.targets.filter((_, k) => k !== i) })}
        />
      ))}
      <div className="dlg-row-actions">
        <button type="button" className="v-btn dlg-btn is-small" onClick={() => onChange({ targets: [...target.targets, { fingerprints: [] }] })}>
          Add people
        </button>
        <button type="button" className="v-btn dlg-btn is-small" onClick={() => onChange({ targets: [...target.targets, { currentChannel: true }] })}>
          Add channel
        </button>
      </div>
    </div>
  )
}

function KeyCapture({ binding, conflict, onBinding }: { binding: string | undefined; conflict: (key: string) => string | undefined; onBinding: (key: string | null) => void }) {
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
          className={`v-btn dlg-btn key-capture${capturing ? ' is-capturing' : ''}`}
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
            const k = keyFromEvent(e)
            if (!k) return
            const other = conflict(k)
            setWarn(other !== undefined ? `${keyLabel(k)} is also bound to ${other}; the key pressed last wins while both are held.` : undefined)
            onBinding(k)
            setCapturing(false)
          }}
        >
          <span id={`${id}-v`}>{capturing ? 'Press a key…' : binding ? keyLabel(binding) : 'Not bound'}</span>
        </button>
        {binding && !capturing && (
          <button type="button" className="v-btn dlg-btn is-small" onClick={() => onBinding(null)}>
            Clear
          </button>
        )}
      </div>
      <p id={`${id}-h`} className="dlg-hint">
        {capturing ? 'Escape cancels, Backspace clears.' : 'Click, then press the key to hold while talking.'}
      </p>
      {warn && <p className="dlg-hint is-warn">{warn}</p>}
    </div>
  )
}

function EntryCard({ index, entry, onChange, onRemove }: { index: number; entry: StoredVoiceTarget; onChange: (e: StoredVoiceTarget) => void; onRemove: () => void }) {
  const s = useServerState()
  const isChannel = !isPeople(entry)
  const [filter, setFilter] = useState('')
  const self = s.session === null ? undefined : s.users.get(s.session)
  const users = [...s.users.values()].filter((u) => u.session !== s.session).sort((a, b) => a.name.localeCompare(b.name))
  const selected = new Set(entry.fingerprints ?? [])
  const online = new Set(users.map((u) => u.fingerprint).filter(Boolean))
  const offline = [...selected].filter((fp) => !online.has(fp))
  const q = filter.trim().toLowerCase()
  const shown = users.filter((u) => !q || u.name.toLowerCase().includes(q))
  const toggle = (fp: string) => {
    const n = new Set(selected)
    if (n.has(fp)) n.delete(fp)
    else n.add(fp)
    onChange({ fingerprints: [...n] })
  }
  const channel = entry.currentChannel ? self?.channel : entry.channel
  const mask = channel === undefined ? undefined : s.permissions.get(channel)
  const label = isChannel ? `Channel entry ${index + 1}` : `People entry ${index + 1}`
  return (
    <section className="vt-entry" aria-label={label}>
      <header className="vt-entry-head">
        <span className="dlg-label">{isChannel ? 'Channel' : 'People'}</span>
        <button type="button" className="v-btn dlg-btn is-small is-danger-quiet" aria-label={`Remove ${label}`} onClick={onRemove}>
          Remove
        </button>
      </header>
      {isChannel ? (
        <div className="vt-channel">
          <Field label="Channel">
            {(p) => (
              <Select
                {...selectProps(p)}
                className="dlg-select"
                value={String(entry.currentChannel ? CURRENT : (entry.channel ?? ROOT_CHANNEL))}
                options={[
                  { value: String(CURRENT), label: 'Your current channel' },
                  ...channelTree(s.channels).map(({ channel: c, depth }) => ({ value: String(c.id), label: indent(depth) + (c.name || 'Root') })),
                  ...(!entry.currentChannel && entry.channel !== undefined && !s.channels.has(entry.channel)
                    ? [{ value: String(entry.channel), label: `Channel ${entry.channel} (gone)` }]
                    : []),
                ]}
                onChange={(value) => {
                  const v = Number(value)
                  const { channel: _c, currentChannel: _cc, ...rest } = entry
                  onChange(v === CURRENT ? { ...rest, currentChannel: true } : { ...rest, channel: v as ChannelId })
                }}
              />
            )}
          </Field>
          <Field label="Only group" hint="Optional, e.g. admin or ~in. Empty = everyone in it.">
            {(p) => <input {...p} className="v-field dlg-input" value={entry.group ?? ''} spellCheck={false} onChange={(e) => onChange({ ...entry, group: e.target.value })} />}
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
          {mask !== undefined && !(mask & Perm.Whisper) && <p className="dlg-hint is-warn">You do not have Whisper permission in this channel.</p>}
        </div>
      ) : (
        <div className="vt-people">
          {users.length > 6 && (
            <input className="v-field dlg-input dlg-search" type="search" aria-label="Filter people" placeholder="Filter people" value={filter} onChange={(e) => setFilter(e.target.value)} />
          )}
          <ul className="dlg-list is-nested is-compact" aria-label="People">
            {shown.map((u) => (
              <li key={u.session} className="dlg-list-row">
                <label className="dlg-check">
                  <input type="checkbox" disabled={!u.fingerprint} checked={!!u.fingerprint && selected.has(u.fingerprint)} onChange={() => u.fingerprint && toggle(u.fingerprint)} />
                  <span className="dlg-truncate">
                    {u.name}
                    {!u.fingerprint && ' (no identity)'}
                  </span>
                </label>
              </li>
            ))}
            {offline.map((fp) => (
              <li key={fp} className="dlg-list-row is-inherited">
                <label className="dlg-check">
                  <input type="checkbox" checked onChange={() => toggle(fp)} />
                  <span className="dlg-truncate">Offline · {fp.slice(0, 12)}…</span>
                </label>
              </li>
            ))}
            {users.length === 0 && offline.length === 0 && <li className="dlg-empty">Nobody else is online.</li>}
          </ul>
          <p className="dlg-hint">People are remembered by identity, so the target still reaches them after they reconnect.</p>
        </div>
      )}
    </section>
  )
}
