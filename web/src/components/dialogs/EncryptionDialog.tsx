// Encryption details while connected: whether voice in your channel is end
// to end encrypted, the classic Mumble clients (User.bridged) that make it
// not so, every other classic user on the server, and this browser's
// fingerprint. The join screen's details (components/EncryptionDetails.tsx)
// describe the identity before you connect; this is the in-call view, opened
// from the not-end-to-end-encrypted bar and the Server menu.

import type { User } from '../../contracts/domain'
import { formatFingerprint } from '../../net/identity'
import { selfUser, useApp } from '../../state/app'
import { CLASSIC_TOOLTIP, CLASSIC_WARNING, classicUsers, classicVia, linkClosure, type ClassicVia } from '../../state/classic'
import type { AppState } from '../../state/reducer'
import { useIdentity } from '../../state/stats'
import { shallowArray } from '../../state/store'
import { Modal } from '../Modal'
import { Notice, channelPath, copyText } from './ui'

interface ClassicRow {
  user: User
  /** How they reach your channel's audience; null = elsewhere on the server. */
  via: ClassicVia | null
  where: string
}

function rows(me: User | null, channels: AppState['channels'], users: readonly User[]): ClassicRow[] {
  const closure = me ? linkClosure(channels, me.channel) : new Set<number>()
  return users
    .filter((u) => u.session !== me?.session)
    .map((u) => {
      const via = me ? classicVia(u, me.channel, closure) : null
      const listened = u.listening.find((c) => closure.has(c))
      const where =
        via === 'here'
          ? 'In this channel'
          : via === 'linked'
            ? `In ${channelPath(channels, u.channel)}, linked to this channel`
            : via === 'listening' && listened !== undefined
              ? `Listening to ${channelPath(channels, listened)}`
              : `In ${channelPath(channels, u.channel)}`
      return { user: u, via, where }
    })
}

export function EncryptionDialog({ onClose }: { onClose: () => void }) {
  const identity = useIdentity()
  const users = useApp(classicUsers, shallowArray)
  const me = useApp(selfUser)
  const channels = useApp((s) => s.channels)
  const all = rows(me, channels, users)
  const audience = all.filter((r) => r.via !== null)
  const elsewhere = all.filter((r) => r.via === null)
  const fp = identity?.fingerprint

  return (
    <Modal
      title="Encryption details"
      description={audience.length ? 'Voice in this channel is not end-to-end encrypted.' : 'Voice in this channel is end-to-end encrypted.'}
      onClose={onClose}
      className="dlg-encryption"
      footer={
        <button type="button" className="v-btn dlg-btn" onClick={onClose} data-autofocus="">
          Close
        </button>
      }
    >
      {audience.length ? (
        <Notice tone="warn">
          <span data-encryption-state="classic">{CLASSIC_WARNING}</span> What you say here, and what you hear from here, can be heard by the server
          process, its host and its operator.
        </Notice>
      ) : (
        <Notice>
          <span data-encryption-state="e2ee">
            End-to-end encrypted (AES-256-GCM): the server relays voice without being able to listen. The keys go to the people in your channel, in
            channels linked to it, listening to it or whispered to; compare fingerprints to be sure who they are.
          </span>
        </Notice>
      )}

      <h3 className="dlg-subhead">Classic Mumble clients</h3>
      <p className="dlg-hint">
        A classic Mumble client cannot encrypt end to end, so the server does it on their behalf: it can hear what they say and what they hear, and
        everything said where they can hear it.
      </p>
      {all.length === 0 ? (
        <p className="dlg-empty" data-classic-none="">
          Nobody on this server uses a classic Mumble client right now.
        </p>
      ) : (
        <ul className="dlg-list dlg-classic-list" aria-label="Classic Mumble clients">
          {[...audience, ...elsewhere].map((r) => (
            <li key={r.user.session} className="dlg-list-row" data-classic-row={r.user.session} data-classic-via={r.via ?? 'elsewhere'}>
              <span className="dlg-truncate">
                <strong>{r.user.name}</strong>
                <span className="dlg-classic-where"> · {r.where}</span>
              </span>
              <span className={`dlg-tag ${r.via ? 'is-warn' : 'is-quiet'}`} title={CLASSIC_TOOLTIP}>
                {r.via ? 'can hear you' : 'not in your audience'}
              </span>
            </li>
          ))}
        </ul>
      )}

      <h3 className="dlg-subhead">This browser</h3>
      <dl className="dlg-kv">
        <dt>Fingerprint</dt>
        <dd>
          <span className="kv-copy">
            <span className="mono dlg-break">{fp ? `SHA-256 ${formatFingerprint(fp)}` : '…'}</span>
            {fp && (
              <button type="button" className="v-btn dlg-btn is-small" onClick={() => void copyText(fp, 'Fingerprint copied')}>
                Copy
              </button>
            )}
          </span>
        </dd>
        <dt>Text and files</dt>
        <dd>Chat, comments, avatars and screen share video are not end-to-end encrypted, whoever is here.</dd>
      </dl>
    </Modal>
  )
}
