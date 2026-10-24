// A textarea with a Write / Preview toggle over the sanitised Markdown subset.

import { useId, useState } from 'react'
import { Markdown } from './markdown'
import { Tabs, tabPanelProps, utf8Length } from './ui'

export function MarkdownEditor({
  label,
  value,
  onChange,
  maxBytes,
  disabled,
  rows = 6,
  placeholder,
  autoFocus,
}: {
  label: string
  value: string
  onChange: (v: string) => void
  /** Show a byte counter against this limit (0 / undefined = none). */
  maxBytes?: number
  disabled?: boolean
  rows?: number
  placeholder?: string
  autoFocus?: boolean
}) {
  const [tab, setTab] = useState<'write' | 'preview'>('write')
  const id = useId()
  const bytes = utf8Length(value)
  const over = maxBytes ? bytes > maxBytes : false
  return (
    <div className="dlg-field md-editor">
      <div className="md-editor-head">
        <label className="dlg-label" htmlFor={`${id}-ta`} id={`${id}-lbl`}>
          {label}
        </label>
        <Tabs
          idBase={id}
          label={`${label} editor`}
          value={tab}
          onChange={setTab}
          tabs={[
            { id: 'write', label: 'Write' },
            { id: 'preview', label: 'Preview' },
          ]}
        />
      </div>
      <div {...tabPanelProps(id, 'write')} hidden={tab !== 'write'}>
        <textarea
          id={`${id}-ta`}
          className="v-field dlg-input dlg-textarea"
          value={value}
          rows={rows}
          disabled={disabled}
          placeholder={placeholder}
          aria-describedby={`${id}-help`}
          aria-invalid={over || undefined}
          data-autofocus={autoFocus ? '' : undefined}
          onChange={(e) => onChange(e.target.value)}
        />
      </div>
      <div {...tabPanelProps(id, 'preview')} hidden={tab !== 'preview'}>
        <div className="md-preview" aria-live="off">
          {value.trim() ? <Markdown text={value} /> : <p className="dlg-hint">Nothing to preview.</p>}
        </div>
      </div>
      <p id={`${id}-help`} className="dlg-hint md-editor-help">
        <span>**bold**, *italic*, `code`, [link](https://…)</span>
        {maxBytes ? (
          <span className={over ? 'is-over' : ''}>
            {bytes.toLocaleString()} / {maxBytes.toLocaleString()} bytes
          </span>
        ) : null}
      </p>
    </div>
  )
}
