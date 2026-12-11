/** Portable hook helper: inspect the full submitted prompt before brief truncation.
 * Only bounded work URLs leave the hook; the daemon applies harvest normalization. */
export function boardPromptLinks(value: unknown): string[] {
  if (typeof value !== 'string') return []
  const bounded = Buffer.from(value.slice(0, 64 * 1024)).subarray(0, 64 * 1024).toString('utf8')
  let fence: { char: string; length: number } | undefined
  const visible: string[] = []
  for (const line of bounded.split(/\r?\n/)) {
    const marker = /^\s{0,3}(`{3,}|~{3,})/.exec(line)?.[1]
    if (fence) {
      if (marker && marker[0] === fence.char && marker.length >= fence.length && /^\s*$/.test(line.slice(line.indexOf(marker) + marker.length))) fence = undefined
      continue
    }
    if (marker) { fence = { char: marker[0], length: marker.length }; continue }
    visible.push(line)
  }
  const result: string[] = []
  const seen = new Set<string>()
  for (const match of visible.join('\n').matchAll(/https?:\/\/[^\s<>"'`\u0000-\u001f]+/gi)) {
    if (match[0].length > 2048) continue
    const counts: Record<string, number> = { '(': 0, ')': 0, '[': 0, ']': 0, '{': 0, '}': 0 }
    for (const char of match[0]) if (Object.hasOwn(counts, char)) counts[char]++
    const opening: Record<string, string> = { ')': '(', ']': '[', '}': '{' }
    let raw = match[0]
    while (raw) {
      const char = raw.at(-1)!
      if ('.,;:!?'.includes(char)) raw = raw.slice(0, -1)
      else if (opening[char] && counts[char] > counts[opening[char]]) { counts[char]--; raw = raw.slice(0, -1) }
      else break
    }
    try {
      const url = new URL(raw), host = url.hostname
      if (url.username || url.password) continue
      if (host !== 'linear.app' && host !== 'figma.com' && host !== 'www.figma.com' && !host.endsWith('.atlassian.net') && !(host === 'github.com' && /^\/[^/]+\/[^/]+\/issues\/[1-9]\d*\/?$/.test(url.pathname))) continue
      for (const key of [...url.searchParams.keys()]) if (/^utm_/i.test(key) || /^(fbclid|gclid)$/i.test(key)) url.searchParams.delete(key)
      url.searchParams.sort()
      if (url.pathname !== '/') url.pathname = url.pathname.replace(/\/+$/, '')
      if (!url.hash.startsWith('#/')) url.hash = ''
      if (url.href.length > 2048 || seen.has(url.href)) continue
      seen.add(url.href); result.push(url.href)
      if (result.length === 20) break
    } catch { /* Invalid URLs are not references. */ }
  }
  return result
}
