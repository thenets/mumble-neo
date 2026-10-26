// The UI auto-update's notice (update/controller.ts): a Vista information
// bar like the connection banner. In the workspace it sits with the other
// notices above it; on the join form it floats at the top of the page.
// Nothing shows while there is no update, and nothing blocks: the call and
// the form keep working underneath.

import { reloadNow, useUpdateNotice } from '../update/controller'
import { useTheme } from '../settings/theme'

export function UpdateNotice({ floating = false }: { floating?: boolean }) {
  const n = useUpdateNotice()
  const theme = useTheme()
  if (n.kind === 'none') return null
  const cls = `v-${theme} conv-info update-notice${floating ? ' is-floating' : ''}`
  if (n.kind === 'reloading') {
    return (
      <div className={cls} role="status" aria-live="polite" data-update="reloading">
        <span className="v-orb conv-orb--info" aria-hidden="true" />
        <span className="conv-info__text">
          <strong>Updating…</strong>
        </span>
      </div>
    )
  }
  if (n.kind === 'wait') {
    return (
      <div className={cls} role="status" aria-live="polite" data-update="wait">
        <span className="v-orb conv-orb--info" aria-hidden="true" />
        <span className="conv-info__text">
          <strong>Update ready.</strong> Mumble Neo reloads when the channel is quiet and joins again.
        </span>
        <button className="v-btn" type="button" onClick={reloadNow}>
          Reload now
        </button>
      </div>
    )
  }
  return (
    <div className={cls} role="status" aria-live="polite" data-update="offer">
      <span className="v-orb v-orb--away" aria-hidden="true" />
      <span className="conv-info__text">
        <strong>A new version is available.</strong> Reloading did not pick it up; try again.
      </span>
      <button className="v-btn" type="button" onClick={reloadNow}>
        Reload
      </button>
    </div>
  )
}
