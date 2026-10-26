// Saving server-wide settings from a component: busy while the request is
// out, a toast either way. Goes through the one seam, saveServerConfig.

import { toastResult } from '../Toast'
import { useEngine } from '../dialogs/engineContext'
import { useBusy } from '../dialogs/ui'
import { saveServerConfig, type ServerConfigChanges } from './saveServerConfig'

/** [busy, save]: save resolves true once the server took the changes. */
export function useSaveServerConfig(): [boolean, (changes: ServerConfigChanges) => Promise<boolean>] {
  const engine = useEngine()
  const [busy, run] = useBusy()
  const save = async (changes: ServerConfigChanges): Promise<boolean> => {
    const ok = await run(async () => {
      if (saveServerConfig === null) return false
      const r = await saveServerConfig(engine, changes)
      return toastResult(r, 'Saving server settings', { success: 'Server settings saved.' })
    })
    return ok ?? false
  }
  return [busy, save]
}
