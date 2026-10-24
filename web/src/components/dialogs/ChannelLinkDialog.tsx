// Link / unlink a channel with others. Linked channels hear each other's
// normal speech (for speakers with Speak in the linked channel).

import { useMemo, useState } from 'react'
import { Perm, type ChannelId } from '../../contracts/domain'
import { Modal } from '../Modal'
import { toastResult } from '../Toast'
import { useEngine } from './engineContext'
import { errorContext } from './resultText'
import { useCan, useServerState } from './serverState'
import { Notice, channelPath, channelTree, useBusy } from './ui'

/** linksAdd / linksRemove between the current links and the wanted set (pure). */
export function linkDiff(current: readonly ChannelId[], wanted: ReadonlySet<ChannelId>): { add: ChannelId[]; remove: ChannelId[] } {
  const cur = new Set(current)
  return {
    add: [...wanted].filter((c) => !cur.has(c)).sort((a, b) => a - b),
    remove: [...cur].filter((c) => !wanted.has(c)).sort((a, b) => a - b),
  }
}

export function ChannelLinkDialog({ channelId, onClose }: { channelId: ChannelId; onClose: () => void }) {
  const engine = useEngine()
  const s = useServerState()
  const ch = s.channels.get(channelId)
  const can = useCan(channelId, Perm.LinkChannel)
  const [wanted, setWanted] = useState<Set<ChannelId>>(() => new Set(ch?.links ?? []))
  const [filter, setFilter] = useState('')
  const [busy, run] = useBusy()

  const rows = useMemo(() => channelTree(s.channels).filter(({ channel }) => channel.id !== channelId), [s.channels, channelId])
  const q = filter.trim().toLowerCase()
  const shown = q ? rows.filter((r) => r.channel.name.toLowerCase().includes(q)) : rows
  const diff = linkDiff(ch?.links ?? [], wanted)
  const dirty = diff.add.length + diff.remove.length > 0

  const toggle = (id: ChannelId) =>
    setWanted((w) => {
      const n = new Set(w)
      if (n.has(id)) n.delete(id)
      else n.add(id)
      return n
    })

  const save = () =>
    run(async () => {
      if (!dirty) return onClose()
      const r = await engine.send({ type: 'channelUpdate', channel: channelId, linksAdd: diff.add, linksRemove: diff.remove })
      if (toastResult(r, 'Updating links', { ctx: errorContext(s), success: 'Links updated.' })) onClose()
    })

  return (
    <Modal
      title={`Links of #${ch?.name ?? channelId}`}
      description="People in linked channels hear each other."
      onClose={onClose}
      footer={
        <>
          <span className="dlg-footer-start dlg-hint" aria-live="polite">
            {dirty ? `${diff.add.length} to link, ${diff.remove.length} to unlink` : `${wanted.size} linked`}
          </span>
          <button type="button" className="v-btn dlg-btn" onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="v-btn dlg-btn is-primary" disabled={busy || can === false || !ch || !dirty} onClick={() => void save()}>
            Save
          </button>
        </>
      }
    >
      {!ch && <Notice tone="warn">This channel no longer exists.</Notice>}
      {can === false && <Notice tone="warn">You do not have Link channel permission here.</Notice>}
      <input
        className="v-field dlg-input dlg-search"
        type="search"
        placeholder="Filter channels"
        aria-label="Filter channels"
        value={filter}
        onChange={(e) => setFilter(e.target.value)}
      />
      <ul className="dlg-list" aria-label="Channels">
        {shown.map(({ channel, depth }) => {
          const on = wanted.has(channel.id)
          return (
            <li key={channel.id} className="dlg-list-row">
              <label className="dlg-check" style={{ paddingInlineStart: 4 + depth * 14 }}>
                <input type="checkbox" checked={on} disabled={can === false} onChange={() => toggle(channel.id)} />
                <span className="dlg-truncate" title={channelPath(s.channels, channel.id)}>
                  # {channel.name || 'Root'}
                </span>
                {(ch?.links ?? []).includes(channel.id) !== on && <span className="dlg-tag">{on ? 'link' : 'unlink'}</span>}
              </label>
            </li>
          )
        })}
        {shown.length === 0 && <li className="dlg-empty">No channels match.</li>}
      </ul>
    </Modal>
  )
}
