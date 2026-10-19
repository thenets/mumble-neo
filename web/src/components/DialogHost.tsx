// PLACEHOLDER: replaced by the admin agent (Wave 2, agent 11), whose
// components/DialogHost.tsx wins on merge. It exists so the core UI compiles
// and openDialog() visibly does something before the real dialogs land.
//
// Contract: rendered once by App.tsx; reads state/dialogs.ts (useDialog /
// closeDialog) and renders the dialog for the request's kind.

import { useEffect } from 'react'
import { closeDialog, useDialog } from '../state/dialogs'

export function DialogHost() {
  const dialog = useDialog()

  useEffect(() => {
    if (!dialog) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') closeDialog()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [dialog])

  if (!dialog) return null
  return (
    <div className="modal-scrim" onClick={closeDialog}>
      <div className="modal" role="dialog" aria-modal="true" aria-label={dialog.kind} onClick={(e) => e.stopPropagation()} style={{ padding: 20 }}>
        <h2 className="card-title">{dialog.kind}</h2>
        <p className="card-desc">This dialog arrives with the admin UI.</p>
        <pre style={{ whiteSpace: 'pre-wrap', fontSize: 12 }}>{JSON.stringify(dialog)}</pre>
        <button className="button-quiet" type="button" onClick={closeDialog}>
          Close
        </button>
      </div>
    </div>
  )
}
