// About this server: the welcome text, /api/v1/info (version, WebTransport
// URL, QUIC certificate hashes and expiry), a link to the third-party notices
// the server serves, and the ServerConfig limits.

import { useEffect, useState, type ReactNode } from 'react'
import { INFO_PATH, NOTICES_PATH, type InfoResponse } from '../../contracts/api'
import { Modal } from '../Modal'
import { Markdown } from './markdown'
import { useServerState } from './serverState'
import { Notice, copyText, formatDateTime } from './ui'
import { formatSpan } from './banModel'

export async function fetchServerInfo(): Promise<InfoResponse> {
  const r = await fetch(INFO_PATH, { cache: 'no-store' })
  if (!r.ok) throw new Error(`HTTP ${r.status}`)
  return (await r.json()) as InfoResponse
}

function kib(n: number) {
  return n >= 1 << 20 ? `${(n / (1 << 20)).toFixed(n % (1 << 20) ? 1 : 0)} MiB` : `${Math.round(n / 1024)} KiB`
}

export function ServerInfoDialog({ onClose, fetchInfo = fetchServerInfo }: { onClose: () => void; fetchInfo?: () => Promise<InfoResponse> }) {
  const s = useServerState()
  const [info, setInfo] = useState<InfoResponse | null>(null)
  const [error, setError] = useState<string>()
  const [now] = useState(() => Date.now())

  useEffect(() => {
    let live = true
    fetchInfo()
      .then((i) => live && setInfo(i))
      .catch((e: unknown) => live && setError(e instanceof Error ? e.message : String(e)))
    return () => {
      live = false
    }
  }, [fetchInfo])

  const c = s.config
  const notAfter = info?.webtransport.certNotAfter ? Date.parse(info.webtransport.certNotAfter) : NaN

  return (
    <Modal
      title={c?.serverName || info?.name || 'Server'}
      description={info ? `mumble-neo ${info.version} · protocol ${info.protocol}` : undefined}
      onClose={onClose}
      footer={
        <button type="button" className="v-btn dlg-btn" onClick={onClose} data-autofocus="">
          Close
        </button>
      }
    >
      {s.welcomeText.trim() && (
        <>
          <h3 className="dlg-subhead">Welcome</h3>
          <div className="md-preview">
            <Markdown text={s.welcomeText} />
          </div>
        </>
      )}
      <h3 className="dlg-subhead">Server</h3>
      {error && <Notice tone="warn">Could not load {INFO_PATH}: {error}</Notice>}
      {!info && !error && <p className="dlg-hint">Loading…</p>}
      {info && (
        <dl className="dlg-kv">
          <Row k="Name">{info.name}</Row>
          <Row k="Version">{info.version}</Row>
          <Row k="Licences">
            <a href={NOTICES_PATH} target="_blank" rel="noopener noreferrer">
              Third-party notices
            </a>
          </Row>
          <Row k="Online">
            {s.users.size} / {info.maxUsers || c?.maxUsers || '∞'}
          </Row>
          <Row k="Password">{info.passwordRequired ? 'required' : 'none'}</Row>
          <Row k="Address">
            <span className="mono dlg-break">{info.webtransport.url}</span>
          </Row>
          <Row k="Certificate">
            {info.webtransport.certHashes.length === 0
              ? 'CA-signed'
              : `self-signed, pinned by hash${Number.isFinite(notAfter) ? ` · expires ${notAfter > now ? `in ${formatSpan(notAfter - now)}` : 'now'} (${formatDateTime(notAfter)})` : ''}`}
          </Row>
          {info.webtransport.certHashes.map((h, i) => (
            <Row key={h} k={i === 0 ? 'Current hash' : 'Next hash'}>
              <span className="kv-copy">
                <span className="mono dlg-break">{h}</span>
                <button type="button" className="v-btn dlg-btn is-small" aria-label={`Copy ${i === 0 ? 'current' : 'next'} certificate hash`} onClick={() => void copyText(h, 'Hash copied')}>
                  Copy
                </button>
              </span>
            </Row>
          ))}
        </dl>
      )}
      {c && (
        <>
          <h3 className="dlg-subhead">Limits</h3>
          <dl className="dlg-kv">
            <Row k="Bandwidth">{(c.maxBandwidth / 1000).toFixed(0)} kbit/s per speaker</Row>
            <Row k="Text message">{c.textMessageLength.toLocaleString()} characters</Row>
            <Row k="Comment">{c.maxCommentLength.toLocaleString()} bytes</Row>
            <Row k="Avatar">{kib(c.maxAvatarBytes)}</Row>
            <Row k="Attachment">{kib(c.maxAttachmentBytes)}</Row>
            <Row k="Messages">
              {c.messageLimit}/s, bursts of {c.messageBurst}
            </Row>
            <Row k="Channel depth">{c.channelNestingLimit || '∞'}</Row>
            <Row k="Listeners">{c.maxListenersPerUser ? `${c.maxListenersPerUser} per user` : 'unlimited'}</Row>
            <Row k="Registration">{c.registeredOnly ? 'registered users only' : 'anyone may join'}</Row>
            <Row k="Recording">{c.allowRecording ? 'allowed' : 'not allowed'}</Row>
            {(c.suggestPushToTalk || c.suggestPositional) && (
              <Row k="Suggests">{[c.suggestPushToTalk && 'push to talk', c.suggestPositional && 'positional audio'].filter(Boolean).join(', ')}</Row>
            )}
          </dl>
        </>
      )}
    </Modal>
  )
}

function Row({ k, children }: { k: string; children: ReactNode }) {
  return (
    <>
      <dt>{k}</dt>
      <dd>{children}</dd>
    </>
  )
}
