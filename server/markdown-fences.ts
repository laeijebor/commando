import remarkGfm from 'remark-gfm'
import remarkParse from 'remark-parse'
import { unified } from 'unified'

const parser = unified().use(remarkParse).use(remarkGfm)
type Node = { type: string; lang?: string | null; value?: string; children?: Node[]; position?: { start: { offset?: number }; end: { offset?: number } } }
/** A closing fence line, after any blockquote markers and list indentation in front of it. */
const CLOSING_FENCE = /^[ \t>]*(?:`{3,}|~{3,})[ \t]*$/

/**
 * The sources of the closed fences of `language` in Markdown, in order (repeats included).
 * A fence that runs to the end of the text without its closing line, as one still streaming
 * does, is skipped, and so is an empty one.
 */
export function closedFences(text: string, language: string): string[] {
  // Cheap exit for the many replies without one.
  if (!text.includes(language)) return []
  const sources: string[] = []
  const visit = (node: Node) => {
    if (node.type === 'code') {
      const raw = text.slice(node.position?.start.offset, node.position?.end.offset)
      // Closed only by its own fence line; one that runs to the end of a streaming reply is still being written.
      const lines = raw.trimEnd().split('\n')
      if (node.lang === language && node.value?.trim() && lines.length > 1 && CLOSING_FENCE.test(lines.at(-1)!)) sources.push(node.value)
      return
    }
    node.children?.forEach(visit)
  }
  visit(parser.parse(text) as Node)
  return sources
}
