// Loading and saving one channel's ACL, shared by the ACL editor dialog and
// the Administration sections (Groups & permissions, Registered users'
// admin toggle, Channels' "inherit permissions").

import { useCallback, useEffect, useState } from 'react'
import type { AclState, ChannelId } from '../../contracts/domain'
import type { Engine } from '../../contracts/engine'
import { toastResult } from '../Toast'
import { draftFromState, toAclSet, type AclDraft } from './aclModel'
import { useEngine } from './engineContext'
import { describeError, type ErrorContext } from './resultText'

/**
 * A channel's ACL as the server has it (`original`) and an editable copy
 * (`draft`). Reloads when the channel changes; `reload()` asks again (after
 * a save, or to drop the edits).
 */
export function useAcl(
  channel: ChannelId | null,
  ctx?: ErrorContext,
): {
  original: AclState | null
  draft: AclDraft | null
  setDraft: (d: AclDraft) => void
  loadError: string | undefined
  reload: () => void
} {
  const engine = useEngine()
  const [original, setOriginal] = useState<AclState | null>(null)
  const [draft, setDraft] = useState<AclDraft | null>(null)
  const [loadError, setLoadError] = useState<string>()
  const [epoch, setEpoch] = useState(0)

  useEffect(() => {
    if (channel === null) return
    let live = true
    setLoadError(undefined)
    void engine.send({ type: 'aclGet', channel }).then((r) => {
      if (!live) return
      if (!r.ok) {
        setOriginal(null)
        setDraft(null)
        setLoadError(describeError(r.error, 'Loading the ACL', ctx))
        return
      }
      setOriginal(r.value)
      setDraft(draftFromState(r.value))
    })
    return () => {
      live = false
    }
    // ctx is for messages only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [engine, channel, epoch])

  const reload = useCallback(() => setEpoch((n) => n + 1), [])
  // A draft for another channel is stale while the new one loads.
  const current = draft && draft.channel === channel ? draft : null
  return { original: current ? original : null, draft: current, setDraft, loadError, reload }
}

/** Send a draft with AclSet; toasts the outcome and resolves r.ok. */
export async function saveAcl(engine: Engine, draft: AclDraft, ctx: ErrorContext, success?: string): Promise<boolean> {
  const r = await engine.send(toAclSet(draft))
  return toastResult(r, 'Saving the ACL', { ctx, ...(success ? { success } : {}) })
}

/** Fetch, change and save a channel's ACL in one go (e.g. a membership toggle). */
export async function editAcl(engine: Engine, channel: ChannelId, edit: (d: AclDraft) => AclDraft, ctx: ErrorContext, success?: string): Promise<boolean> {
  const r = await engine.send({ type: 'aclGet', channel })
  if (!toastResult(r, 'Loading the ACL', { ctx })) return false
  return saveAcl(engine, edit(draftFromState(r.value)), ctx, success)
}
