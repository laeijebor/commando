// The draft is also the prompt. Keep the quote readable across queues, stashes,
// handoffs and refused sends, without depending on the source item staying mounted.
export function replyText(passage: string) {
  return `⟦Reply: ${passage.replaceAll('⟧', '⟧⟧')}⟧`
}

export function replyParts(text: string) {
  return text.split(/(⟦Reply: (?:[^⟧]|⟧⟧)*⟧)/u)
}

export function insertReply(text: string, at: number, passage: string) {
  const quote = replyText(passage)
  return { text: text.slice(0, at) + quote + text.slice(at), cursor: at + quote.length }
}

// Spacing belongs to the pill until send, so moving or removing it restores
// the surrounding draft exactly, including indentation.
export function replyPrompt(draft: string) {
  return replyParts(draft).map((part, index, parts) => {
    if (index % 2) return part
    if (!part) return index && index < parts.length - 1 ? ' ' : ''
    const before = index && !/^[\s.,!?;:)]/.test(part) ? ' ' : ''
    const after = index < parts.length - 1 && !/\s$/.test(part) ? ' ' : ''
    return before + part + after
  }).join('').trim()
}
