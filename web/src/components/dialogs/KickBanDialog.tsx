// Kick (or kick and ban) a connected user, with a reason and a ban duration.

import { useState } from 'react'
import { Perm, type SessionId } from '../../contracts/domain'
import { Modal } from '../Modal'
import { toastResult } from '../Toast'
import { DURATION_PRESETS } from './banModel'
import { useEngine } from './engineContext'
import { errorContext } from './resultText'
import { useCan, useServerState } from './serverState'
import { Field, Notice, useBusy } from './ui'

export function KickBanDialog({ session, ban, onClose }: { session: SessionId; ban: boolean; onClose: () => void }) {
  const engine = useEngine()
  const s = useServerState()
  const target = s.users.get(session)
  const [name] = useState(() => target?.name ?? `session ${session}`)
  const can = useCan(undefined, ban ? Perm.Ban : Perm.Kick)
  const [reason, setReason] = useState('')
  const [duration, setDuration] = useState(DURATION_PRESETS[1]!.seconds)
  const [busy, run] = useBusy()
  const self = session === s.session

  const submit = () =>
    run(async () => {
      const r = await engine.send({
        type: 'kick',
        session,
        ...(reason.trim() ? { reason: reason.trim() } : {}),
        ...(ban ? { ban: true, banDurationS: duration } : {}),
      })
      if (toastResult(r, ban ? 'Banning' : 'Kicking', { ctx: errorContext(s), success: `${ban ? 'Banned' : 'Kicked'} ${name}.` })) onClose()
    })

  return (
    <Modal
      size="sm"
      title={ban ? `Ban ${name}` : `Kick ${name}`}
      description={ban ? 'Disconnects them and blocks their identity and address.' : 'Disconnects them; they can rejoin.'}
      onClose={onClose}
      footer={
        <>
          <button type="button" className="v-btn dlg-btn" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" form="kick-form" className="v-btn dlg-btn is-danger" disabled={busy || can === false || !target || self}>
            {ban ? 'Ban' : 'Kick'}
          </button>
        </>
      }
    >
      {!target && <Notice tone="warn">{name} is no longer connected.</Notice>}
      {self && <Notice tone="warn">You cannot {ban ? 'ban' : 'kick'} yourself.</Notice>}
      {can === false && <Notice tone="warn">You do not have {ban ? 'Ban' : 'Kick'} permission on this server.</Notice>}
      <form
        id="kick-form"
        className="dlg-form"
        onSubmit={(e) => {
          e.preventDefault()
          void submit()
        }}
      >
        <Field label="Reason" hint="Shown to them.">
          {(p) => (
            <textarea {...p} className="v-field dlg-input dlg-textarea" rows={3} maxLength={512} value={reason} data-autofocus="" onChange={(e) => setReason(e.target.value)} />
          )}
        </Field>
        {ban && (
          <fieldset className="dlg-fieldset">
            <legend className="dlg-label">Duration</legend>
            <div className="dlg-segmented is-wrap">
              {DURATION_PRESETS.map((p) => (
                <label key={p.seconds}>
                  <input type="radio" name="ban-duration" checked={duration === p.seconds} onChange={() => setDuration(p.seconds)} />
                  <span>{p.label}</span>
                </label>
              ))}
            </div>
          </fieldset>
        )}
      </form>
    </Modal>
  )
}
