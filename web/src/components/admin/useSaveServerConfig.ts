// Saving server-wide settings from a component: busy while the request is
// out. A refusal that names a setting comes back for the form to show under
// that field; anything else is toasted.

import type { ServerConfigField } from '../../contracts/commands'
import { toast, toastResult } from '../Toast'
import { useEngine } from '../dialogs/engineContext'
import { useBusy } from '../dialogs/ui'
import { saveServerConfig, serverErrorField, type ServerConfigChanges } from './saveServerConfig'

export type SaveOutcome = { ok: true } | { ok: false; field?: ServerConfigField; message?: string }

/** [busy, save]: save resolves ok once the server took the changes. */
export function useSaveServerConfig(): [boolean, (changes: ServerConfigChanges) => Promise<SaveOutcome>] {
  const engine = useEngine()
  const [busy, run] = useBusy()
  const save = async (changes: ServerConfigChanges): Promise<SaveOutcome> => {
    const out = await run(async (): Promise<SaveOutcome> => {
      const r = await saveServerConfig(engine, changes)
      if (r.ok) {
        toast('Server settings saved.', { kind: 'success' })
        return { ok: true }
      }
      const field = r.error.code === 'invalid-argument' ? serverErrorField(r.error.message) : null
      if (field) return { ok: false, field, message: `The server refused it: ${r.error.message.trim()}.` }
      toastResult(r, 'Saving server settings')
      return { ok: false }
    })
    return out ?? { ok: false }
  }
  return [busy, save]
}
