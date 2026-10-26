// The settings page's layout pieces, shared by its regular sections and the
// Administration ones (admin/): a group with its blue head, a labelled
// "Label: | control | value" row with its hint, and a checkbox with its
// explanation under it.

import { useId, type ReactNode } from 'react'

export function Group({ title, className, children }: { title: string; className?: string; children: ReactNode }) {
  const id = useId()
  return (
    <section className={`set-group${className ? ` ${className}` : ''}`} aria-labelledby={id}>
      <h2 className="v-group-head" id={id}>
        {title}
      </h2>
      <div className="set-group__body">{children}</div>
    </section>
  )
}

/**
 * One labelled line: "Label:" | control | value, with the hint under the
 * control. The label is `${id}-l` and the hint `${id}-h`, for controls that
 * reference them (Select's labelledBy, aria-describedby).
 */
export function Row(props: { label: string; id: string; hint?: ReactNode; hintClass?: string; value?: string; valueClass?: string; children: ReactNode }) {
  const { label, id, hint, hintClass, value, valueClass, children } = props
  return (
    <div className="set-row">
      <label className="set-row__label" id={`${id}-l`} htmlFor={id}>
        {label}:
      </label>
      <div className="set-row__control">{children}</div>
      <span className={`set-row__value${valueClass ? ` ${valueClass}` : ''}`} aria-hidden={value ? 'true' : undefined}>
        {value}
      </span>
      {hint ? (
        <p className={`set-row__hint${hintClass ? ` ${hintClass}` : ''}`} id={`${id}-h`}>
          {hint}
        </p>
      ) : null}
    </div>
  )
}

/** A checkbox with its explanation under the label, indented to the control column. */
export function Check({
  label,
  hint,
  checked,
  disabled,
  onChange,
}: {
  label: string
  hint?: ReactNode
  checked: boolean
  disabled?: boolean
  onChange: (v: boolean) => void
}) {
  const id = useId()
  return (
    <div className="set-indent">
      <label className="v-check v-check--top set-check">
        <input type="checkbox" checked={checked} disabled={disabled} aria-describedby={hint ? id : undefined} onChange={(e) => onChange(e.currentTarget.checked)} />
        <span className="set-check__label">{label}</span>
      </label>
      {hint ? (
        <p className="set-check__hint set-check__hint--below" id={id}>
          {hint}
        </p>
      ) : null}
    </div>
  )
}
