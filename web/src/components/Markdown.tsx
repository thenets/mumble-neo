// Wave 2 (agent 10: UI core) owns this file.
//
// Renders the sanitised Markdown subset (markdown.ts) as React elements.
// Dialogs that show comments or descriptions can reuse it: <Markdown text={...} />.

import { Fragment, useMemo, type ReactNode } from 'react'
import { parseMarkdown, type Block, type Inline } from './markdown'

function inline(nodes: Inline[]): ReactNode[] {
  return nodes.map((n, i) => {
    switch (n.t) {
      case 'text':
        return <Fragment key={i}>{n.text}</Fragment>
      case 'strong':
        return <strong key={i}>{inline(n.children)}</strong>
      case 'em':
        return <em key={i}>{inline(n.children)}</em>
      case 'del':
        return <del key={i}>{inline(n.children)}</del>
      case 'code':
        return <code key={i}>{n.text}</code>
      case 'link':
        return (
          <a key={i} href={n.href} target="_blank" rel="noopener noreferrer nofollow">
            {inline(n.children)}
          </a>
        )
      case 'br':
        return <br key={i} />
    }
  })
}

function blocks(nodes: Block[]): ReactNode[] {
  return nodes.map((b, i) => {
    switch (b.t) {
      case 'p':
        return <p key={i}>{inline(b.children)}</p>
      case 'pre':
        return (
          <pre key={i}>
            <code>{b.text}</code>
          </pre>
        )
      case 'quote':
        return <blockquote key={i}>{blocks(b.children)}</blockquote>
      case 'list': {
        const items = b.items.map((it, j) => <li key={j}>{inline(it)}</li>)
        return b.ordered ? <ol key={i}>{items}</ol> : <ul key={i}>{items}</ul>
      }
    }
  })
}

export function Markdown({ text, className = 'md' }: { text: string; className?: string }) {
  const tree = useMemo(() => parseMarkdown(text), [text])
  return <div className={className}>{blocks(tree)}</div>
}
