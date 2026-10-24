// This browser's identity: its fingerprint; registering yourself; a one-time
// link code to add another device to your account; your account's keys.

import { useEffect, useState } from 'react'
import { Perm, type KeyLinkCode } from '../../contracts/domain'
import type { IdentityInfo } from '../../contracts/engine'
import { Modal } from '../Modal'
import { toastResult } from '../Toast'
import { formatSpan } from './banModel'
import { useEngine } from './engineContext'
import { describeError, errorContext } from './resultText'
import { useCan, useServerState } from './serverState'
import { Notice, copyText, formatDateTime, useBusy, useInterval } from './ui'

export function IdentityDialog({ onClose }: { onClose: () => void }) {
  const engine = useEngine()
  const s = useServerState()
  const me = s.session !== null ? s.users.get(s.session) : undefined
  const registered = me?.userId !== undefined
  const canSelfRegister = useCan(undefined, Perm.SelfRegister)
  const [identity, setIdentity] = useState<IdentityInfo | null>(null)
  const [keys, setKeys] = useState<string[] | null>(null)
  const [keysError, setKeysError] = useState<string>()
  const [code, setCode] = useState<KeyLinkCode | null>(null)
  const [confirmKey, setConfirmKey] = useState<string | null>(null)
  const [now, setNow] = useState(() => Date.now())
  const [busy, run] = useBusy()
  const ctx = errorContext(s)

  useEffect(() => {
    void engine.getIdentity().then(setIdentity)
  }, [engine])

  useEffect(() => {
    if (!registered) return
    let live = true
    void engine.send({ type: 'keyList' }).then((r) => {
      if (!live) return
      if (r.ok) setKeys(r.value)
      else setKeysError(describeError(r.error, 'Loading your keys', ctx))
    })
    return () => {
      live = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [engine, registered])

  useInterval(() => setNow(Date.now()), 1000)

  const register = () =>
    run(async () => {
      const r = await engine.send({ type: 'register' })
      toastResult(r, 'Registering', { ctx, success: 'You are registered. This browser’s key now signs in as you.' })
    })

  const createCode = () =>
    run(async () => {
      const r = await engine.send({ type: 'keyLinkCreate' })
      if (toastResult(r, 'Creating a link code', { ctx })) setCode(r.value)
    })

  const removeKey = (fp: string) =>
    run(async () => {
      const r = await engine.send({ type: 'keyRemove', fingerprint: fp })
      if (toastResult(r, 'Removing the key', { ctx, success: 'Key removed.' })) setKeys((k) => (k ?? []).filter((x) => x !== fp))
      setConfirmKey(null)
    })

  const codeLeft = code ? code.expiresAt - now : 0

  return (
    <Modal
      title="Identity"
      description="Your identity is a key pair kept in this browser; there is no password."
      onClose={onClose}
      footer={
        <button type="button" className="v-btn dlg-btn" onClick={onClose}>
          Close
        </button>
      }
    >
      <h3 className="dlg-subhead">This browser</h3>
      <dl className="dlg-kv">
        <dt>Fingerprint</dt>
        <dd>
          <span className="kv-copy">
            <span className="mono dlg-break">{identity?.fingerprint ?? '…'}</span>
            {identity && (
              <button type="button" className="v-btn dlg-btn is-small" data-autofocus="" onClick={() => void copyText(identity.fingerprint, 'Fingerprint copied')}>
                Copy
              </button>
            )}
          </span>
        </dd>
        {identity && identity.created > 0 && (
          <>
            <dt>Created</dt>
            <dd>{formatDateTime(identity.created)}</dd>
          </>
        )}
        <dt>Account</dt>
        <dd>{!me ? 'not connected' : registered ? `registered as ${me.name} (#${me.userId})` : 'not registered'}</dd>
      </dl>

      {me && !registered && (
        <>
          <h3 className="dlg-subhead">Register</h3>
          <p className="dlg-hint">Registering reserves your name and lets you link other devices. Admins can then add you to groups.</p>
          {canSelfRegister === false && <Notice tone="warn">This server does not let you register yourself; ask an admin.</Notice>}
          <button type="button" className="v-btn dlg-btn is-primary" disabled={busy || canSelfRegister === false} onClick={() => void register()}>
            Register as {me.name}
          </button>
        </>
      )}

      {registered && (
        <>
          <h3 className="dlg-subhead">Add another device</h3>
          <p className="dlg-hint">Create a one-time code, then enter it on the other browser’s join screen. It links that browser’s key to your account.</p>
          {code && codeLeft > 0 ? (
            <div className="link-code" aria-live="polite">
              <code className="link-code-value">{code.code}</code>
              <button type="button" className="v-btn dlg-btn is-small" onClick={() => void copyText(code.code, 'Code copied')}>
                Copy
              </button>
              <span className="dlg-hint">expires in {formatSpan(codeLeft)}</span>
            </div>
          ) : (
            <button type="button" className="v-btn dlg-btn" disabled={busy} onClick={() => void createCode()}>
              {code ? 'The code expired; create a new one' : 'Create link code'}
            </button>
          )}

          <h3 className="dlg-subhead">Your keys</h3>
          {keysError && <Notice tone="warn">{keysError}</Notice>}
          {!keys && !keysError && <p className="dlg-hint">Loading…</p>}
          {keys && (
            <ul className="dlg-list" aria-label="Your identity keys">
              {keys.map((k) => {
                const mine = k === identity?.fingerprint
                return (
                  <li key={k} className="dlg-list-row">
                    <span className="mono dlg-truncate" title={k}>
                      {k}
                    </span>
                    {mine && <span className="dlg-tag is-accent">this browser</span>}
                    <button
                      type="button"
                      className={`v-btn dlg-btn is-small ${confirmKey === k ? 'is-danger' : 'is-danger-quiet'}`}
                      disabled={busy || keys.length <= 1}
                      aria-label={confirmKey === k ? `Really remove key ${k.slice(0, 12)}?` : `Remove key ${k.slice(0, 12)}`}
                      title={keys.length <= 1 ? 'The last key cannot be removed' : undefined}
                      onClick={() => (confirmKey === k ? void removeKey(k) : setConfirmKey(k))}
                      onBlur={() => setConfirmKey((c) => (c === k ? null : c))}
                    >
                      {confirmKey === k ? (mine ? 'Sign this browser out?' : 'Really?') : 'Remove'}
                    </button>
                  </li>
                )
              })}
            </ul>
          )}
        </>
      )}
    </Modal>
  )
}
