// Administration > Bans: the ban list as a list view, Add ban… (one "name,
// address or key" field, reason, duration) and Remove, after the Admin mock.
// Each change is saved at once with BanListSet (the whole list, as the Bans
// dialog does). "Banned by" is the admin the server recorded for the ban
// (older bans have none: "—").

import { useEffect, useState } from 'react'
import type { Ban } from '../../contracts/domain'
import { formatFingerprint } from '../../net/identity'
import { Select } from '../../vista'
import { banFromTarget, DURATION_PRESETS, formatAddress, formatExpiry, isExpired } from '../dialogs/banModel'
import { useEngine } from '../dialogs/engineContext'
import { loadBans, saveBans } from '../dialogs/registryOps'
import { errorContext } from '../dialogs/resultText'
import { useServerState } from '../dialogs/serverState'
import { useBusy } from '../dialogs/ui'
import { AdminIcons, Strip, StripButton } from './parts'
import './admin.css'

/** "203.0.113.0/24", "key 9B:44:0E:7C:A1:2D…", or both. */
export function banTarget(b: Ban): string {
  const key = b.fingerprint ? `key ${formatFingerprint(b.fingerprint).slice(0, 17)}…` : ''
  return [formatAddress(b), key].filter(Boolean).join(' · ') || '—'
}

export function AdminBans({ touch }: { touch: boolean }) {
  const engine = useEngine()
  const s = useServerState()
  const [bans, setBans] = useState<Ban[] | null>(null)
  const [error, setError] = useState<string>()
  const [sel, setSel] = useState<number | null>(null)
  const [adding, setAdding] = useState(false)
  const [busy, run] = useBusy()
  const [now] = useState(() => Date.now())

  const reload = () =>
    loadBans(engine).then((r) => {
      if ('error' in r) return setError(r.error)
      setError(undefined)
      setBans(r.bans)
    })
  useEffect(() => {
    void reload()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [engine])

  const save = (next: Ban[], success: string) =>
    run(async () => {
      if (!(await saveBans(engine, next, errorContext(s), success))) return false
      setSel(null)
      await reload()
      return true
    })

  const selected = sel !== null ? bans?.[sel] : undefined
  const count = bans ? `${bans.length} ${bans.length === 1 ? 'ban' : 'bans'}` : ''

  return (
    <>
      <div className="adm-listpane">
        <Strip label="Ban commands">
          <StripButton icon={AdminIcons.addBan} label="Add ban…" disabled={!bans || adding} onClick={() => setAdding(true)} />
          <StripButton
            icon={AdminIcons.remove}
            label="Remove"
            disabled={!selected || busy}
            onClick={() => {
              if (bans && sel !== null) void save(bans.filter((_, i) => i !== sel), `Lifted the ban on ${selected?.name || banTarget(selected!)}.`)
            }}
          />
          <span className="adm-strip__spacer" />
          <span className="adm-strip__count">{count}</span>
        </Strip>
        <div className="adm-lvbox">
          <table className="adm-lv" aria-label="Bans">
            <thead>
              <tr>
                <th scope="col">Who</th>
                <th scope="col">Address or key</th>
                <th scope="col">Reason</th>
                <th scope="col">Banned by</th>
                <th scope="col" className="adm-lv__fill">
                  Expires
                </th>
              </tr>
            </thead>
            <tbody>
              {(bans ?? []).map((b, i) => (
                <tr
                  key={`${b.start}-${i}`}
                  className="is-pickable"
                  tabIndex={0}
                  aria-selected={sel === i}
                  onClick={() => setSel(i)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault()
                      setSel(i)
                    }
                  }}
                >
                  <td>{b.name || '—'}</td>
                  <td className="adm-mono" title={b.fingerprint}>
                    {banTarget(b)}
                  </td>
                  <td>{b.reason || '—'}</td>
                  <td>{b.bannedBy || '—'}</td>
                  <td className={isExpired(b, now) ? 'adm-lv__muted' : undefined}>{formatExpiry(b, now)}</td>
                </tr>
              ))}
              {bans && bans.length === 0 ? (
                <tr>
                  <td colSpan={5} className="adm-lv__empty">
                    Nobody is banned.
                  </td>
                </tr>
              ) : null}
              {!bans ? (
                <tr>
                  <td colSpan={5} className="adm-lv__empty">
                    {error ?? 'Loading…'}
                  </td>
                </tr>
              ) : null}
            </tbody>
          </table>
        </div>
      </div>
      {adding && bans ? (
        <NewBan
          touch={touch}
          people={[...s.users.values()]}
          busy={busy}
          onCancel={() => setAdding(false)}
          onBan={(ban) => void save([...bans, ban], `Banned ${ban.name || banTarget(ban)}.`).then((ok) => ok && setAdding(false))}
        />
      ) : null}
    </>
  )
}

function NewBan({
  touch,
  people,
  busy,
  onCancel,
  onBan,
}: {
  touch: boolean
  people: { name: string; fingerprint?: string | undefined }[]
  busy: boolean
  onCancel: () => void
  onBan: (b: Ban) => void
}) {
  const [who, setWho] = useState('')
  const [reason, setReason] = useState('')
  const [duration, setDuration] = useState(86_400)
  const [error, setError] = useState<string>()
  return (
    <section className="adm-card adm-panel v-reveal" aria-labelledby="bn-add">
      <h2 id="bn-add" className="adm-panel__head">
        New ban
      </h2>
      <form
        className="adm-form"
        onSubmit={(e) => {
          e.preventDefault()
          const r = banFromTarget(who, people, reason, duration, Date.now())
          if ('error' in r) return setError(r.error)
          setError(undefined)
          onBan(r.ban)
        }}
      >
        <label htmlFor="bn-who">Name, address or key:</label>
        <div>
          <input
            id="bn-who"
            className="v-field adm-field"
            type="text"
            value={who}
            placeholder="203.0.113.0/24 or a fingerprint"
            spellCheck={false}
            autoComplete="off"
            autoFocus
            aria-invalid={error ? true : undefined}
            aria-describedby={error ? 'bn-who-err' : 'bn-who-h'}
            onChange={(e) => setWho(e.currentTarget.value)}
          />
          {error ? (
            <p className="adm-error" id="bn-who-err" role="alert">
              {error}
            </p>
          ) : (
            <p className="adm-note" id="bn-who-h">
              A name bans the key of the person connected under it.
            </p>
          )}
        </div>
        <label htmlFor="bn-reason">Reason:</label>
        <input id="bn-reason" className="v-field adm-field" type="text" value={reason} onChange={(e) => setReason(e.currentTarget.value)} />
        <label id="bn-dur-l" htmlFor="bn-dur">
          Duration:
        </label>
        <Select
          id="bn-dur"
          labelledBy="bn-dur-l"
          className="set-select set-select--short"
          touch={touch}
          value={String(duration)}
          options={DURATION_PRESETS.map((p) => ({ value: String(p.seconds), label: p.label }))}
          onChange={(v) => setDuration(Number(v))}
        />
        <div className="adm-card__actions" style={{ gridColumn: '1 / -1' }}>
          <button type="button" className="v-btn" onClick={onCancel}>
            Cancel
          </button>
          <button type="submit" className={`v-btn${who.trim() ? ' v-btn--default' : ''}`} disabled={!who.trim() || busy}>
            Ban
          </button>
        </div>
      </form>
    </section>
  )
}
