// The server ban list: view, filter, add, edit and remove bans by address
// (with mask), fingerprint and name; expiry shown relative to now. Edits are
// local until Save sends the whole list with BanListSet.

import { useEffect, useState } from 'react'
import { Perm, type Ban } from '../../contracts/domain'
import { Modal } from '../Modal'
import { toastResult } from '../Toast'
import {
  DURATION_PRESETS,
  EMPTY_BAN_DRAFT,
  banFromDraft,
  draftFromBan,
  durationLabel,
  filterBans,
  formatAddress,
  formatExpiry,
  isExpired,
  pruneExpired,
  removeBan,
  upsertBan,
  validateBanDraft,
  type BanDraft,
} from './banModel'
import { useEngine } from './engineContext'
import { describeError, errorContext } from './resultText'
import { useCan, useServerState } from './serverState'
import { Select } from '../../vista'
import { Field, Notice, formatDateTime, selectProps, useBusy } from './ui'

export function BanListDialog({ onClose }: { onClose: () => void }) {
  const engine = useEngine()
  const s = useServerState()
  const can = useCan(undefined, Perm.Ban)
  const [original, setOriginal] = useState<Ban[] | null>(null)
  const [bans, setBans] = useState<Ban[]>([])
  const [loadError, setLoadError] = useState<string>()
  const [filter, setFilter] = useState('')
  const [editing, setEditing] = useState<{ index: number | null; draft: BanDraft } | null>(null)
  const [busy, run] = useBusy()
  const [now] = useState(() => Date.now())

  useEffect(() => {
    let live = true
    void engine.send({ type: 'banListGet' }).then((r) => {
      if (!live) return
      if (!r.ok) return setLoadError(describeError(r.error, 'Loading the ban list'))
      setOriginal(r.value)
      setBans(r.value)
    })
    return () => {
      live = false
    }
  }, [engine])

  const readOnly = can === false
  const dirty = original !== null && JSON.stringify(original) !== JSON.stringify(bans)
  const shown = filterBans(bans, filter)
  const expiredCount = bans.filter((b) => isExpired(b, now)).length

  const save = () =>
    run(async () => {
      const r = await engine.send({ type: 'banListSet', bans })
      if (toastResult(r, 'Saving the ban list', { ctx: errorContext(s), success: 'Ban list saved.' })) onClose()
    })

  return (
    <Modal
      size="lg"
      title="Bans"
      description={original ? `${bans.length} ban${bans.length === 1 ? '' : 's'}` : undefined}
      onClose={onClose}
      footer={
        <>
          {!readOnly && (
            <button type="button" className="v-btn dlg-btn dlg-footer-start" disabled={!original || !!editing} onClick={() => setEditing({ index: null, draft: { ...EMPTY_BAN_DRAFT, durationS: 86_400 } })}>
              Add ban
            </button>
          )}
          <button type="button" className="v-btn dlg-btn" onClick={onClose}>
            {readOnly ? 'Close' : 'Cancel'}
          </button>
          {!readOnly && (
            <button type="button" className="v-btn dlg-btn is-primary" disabled={busy || !dirty || !!editing} onClick={() => void save()}>
              Save
            </button>
          )}
        </>
      }
    >
      {readOnly && <Notice tone="warn">You do not have Ban permission on this server.</Notice>}
      {loadError && <Notice tone="warn">{loadError}</Notice>}
      {!original && !loadError && <p className="dlg-hint">Loading…</p>}
      {editing && (
        <BanForm
          initial={editing.draft}
          isNew={editing.index === null}
          onCancel={() => setEditing(null)}
          onDone={(d) => {
            const start = editing.index === null ? Date.now() : bans[editing.index]!.start
            setBans(upsertBan(bans, editing.index, banFromDraft(d, start)))
            setEditing(null)
          }}
        />
      )}
      {original && !editing && (
        <>
          <div className="dlg-toolbar">
            <input className="v-field dlg-input dlg-search" type="search" placeholder="Filter bans" aria-label="Filter bans" value={filter} onChange={(e) => setFilter(e.target.value)} />
            {expiredCount > 0 && !readOnly && (
              <button type="button" className="v-btn dlg-btn is-small" onClick={() => setBans(pruneExpired(bans, now))}>
                Remove {expiredCount} expired
              </button>
            )}
          </div>
          <ul className="dlg-list ban-list" aria-label="Bans">
            {shown.map((i) => {
              const b = bans[i]!
              const expired = isExpired(b, now)
              return (
                <li key={i} className={`dlg-list-row ban-row${expired ? ' is-inherited' : ''}`}>
                  <div className="ban-main">
                    <div className="ban-title">
                      <span className="dlg-truncate">{b.name || formatAddress(b) || 'Unnamed'}</span>
                      <span className={`dlg-tag${expired ? '' : ' is-quiet'}`}>{formatExpiry(b, now)}</span>
                    </div>
                    <dl className="ban-meta">
                      {b.address && (
                        <>
                          <dt>Address</dt>
                          <dd className="mono">{formatAddress(b)}</dd>
                        </>
                      )}
                      {b.fingerprint && (
                        <>
                          <dt>Fingerprint</dt>
                          <dd className="mono dlg-truncate" title={b.fingerprint}>
                            {b.fingerprint}
                          </dd>
                        </>
                      )}
                      {b.reason && (
                        <>
                          <dt>Reason</dt>
                          <dd>{b.reason}</dd>
                        </>
                      )}
                      <dt>Since</dt>
                      <dd>
                        {formatDateTime(b.start)} · {durationLabel(b.durationS)}
                      </dd>
                    </dl>
                  </div>
                  {!readOnly && (
                    <div className="dlg-row-actions">
                      <button type="button" className="v-btn dlg-btn is-small" aria-label={`Edit ban ${b.name || formatAddress(b)}`} onClick={() => setEditing({ index: i, draft: draftFromBan(b) })}>
                        Edit
                      </button>
                      <button
                        type="button"
                        className="v-btn dlg-btn is-small is-danger-quiet"
                        aria-label={`Remove ban ${b.name || formatAddress(b)}`}
                        onClick={() => setBans(removeBan(bans, i))}
                      >
                        Remove
                      </button>
                    </div>
                  )}
                </li>
              )
            })}
            {shown.length === 0 && <li className="dlg-empty">{bans.length ? 'No bans match.' : 'Nobody is banned.'}</li>}
          </ul>
        </>
      )}
    </Modal>
  )
}

function BanForm({ initial, isNew, onCancel, onDone }: { initial: BanDraft; isNew: boolean; onCancel: () => void; onDone: (d: BanDraft) => void }) {
  const [d, setD] = useState(initial)
  const [tried, setTried] = useState(false)
  const errors = validateBanDraft(d)
  const ok = Object.keys(errors).length === 0
  const custom = !DURATION_PRESETS.some((p) => p.seconds === d.durationS)
  const set = (patch: Partial<BanDraft>) => setD({ ...d, ...patch })
  return (
    <form
      className="dlg-form ban-form"
      aria-label={isNew ? 'New ban' : 'Edit ban'}
      onSubmit={(e) => {
        e.preventDefault()
        setTried(true)
        if (ok) onDone(d)
      }}
    >
      <h3 className="dlg-subhead">{isNew ? 'New ban' : 'Edit ban'}</h3>
      <div className="dlg-grid-2">
        <Field label="Address" hint="IPv4 or IPv6; add /mask for a range." error={tried ? errors.address : undefined}>
          {(p) => <input {...p} className="v-field dlg-input mono" value={d.address} placeholder="203.0.113.0/24" spellCheck={false} data-autofocus="" onChange={(e) => set({ address: e.target.value })} />}
        </Field>
        <Field label="Name" hint="For your reference.">
          {(p) => <input {...p} className="v-field dlg-input" value={d.name} onChange={(e) => set({ name: e.target.value })} />}
        </Field>
      </div>
      <Field label="Fingerprint" hint="The identity's SHA-256, 64 hex characters." error={tried ? errors.fingerprint : undefined}>
        {(p) => <input {...p} className="v-field dlg-input mono" value={d.fingerprint} spellCheck={false} onChange={(e) => set({ fingerprint: e.target.value })} />}
      </Field>
      <Field label="Reason">{(p) => <input {...p} className="v-field dlg-input" value={d.reason} onChange={(e) => set({ reason: e.target.value })} />}</Field>
      <Field label="Duration">
        {(p) => (
          <Select
            {...selectProps(p)}
            className="dlg-select"
            value={String(d.durationS)}
            options={[
              ...(custom ? [{ value: String(d.durationS), label: `${durationLabel(d.durationS)} (current)` }] : []),
              ...DURATION_PRESETS.map((x) => ({ value: String(x.seconds), label: x.label })),
            ]}
            onChange={(v) => set({ durationS: Number(v) })}
          />
        )}
      </Field>
      {tried && errors.match && (
        <p className="dlg-error" role="alert">
          {errors.match}
        </p>
      )}
      <div className="dlg-row-actions is-end">
        <button type="button" className="v-btn dlg-btn" onClick={onCancel}>
          Back
        </button>
        <button type="submit" className="v-btn dlg-btn is-primary">
          {isNew ? 'Add to list' : 'Apply'}
        </button>
      </div>
    </form>
  )
}
