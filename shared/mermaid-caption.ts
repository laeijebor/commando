/** How a Mermaid diagram is named: its kind, and its own title when it has one. */

/** "sequenceDiagram" reads as "Sequence diagram"; the caption names the kind of diagram. */
export function mermaidKind(source: string): string {
  const body = source.replace(/^---\n[\s\S]*?\n---\n/, '').replace(/^\s*%%.*$/gm, '').trim()
  const word = /^[A-Za-z-]+/.exec(body)?.[0] ?? ''
  const name = word.replace(/-?(?:beta|v2)$/i, '').replace(/([a-z])([A-Z])/g, '$1 $2').replace(/^graph$/i, 'flowchart').toLowerCase()
  return name ? name[0].toUpperCase() + name.slice(1) : 'Diagram'
}

/** A Mermaid diagram's own title (front matter `title:` or `accTitle:`), if it has one. */
export function mermaidTitle(source: string): string | undefined {
  const front = /^---\n([\s\S]*?)\n---\n/.exec(source)?.[1]
  const title = (front && /^title:\s*(.+)$/m.exec(front)?.[1]) ?? /^\s*accTitle:\s*(.+)$/m.exec(source)?.[1]
  return title?.trim().replace(/^(['"])(.*)\1$/, '$2') || undefined
}
