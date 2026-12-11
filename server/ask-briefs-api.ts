import type { IncomingMessage, ServerResponse } from 'node:http'
import { ASK_BRIEF_ROUTES } from '../shared/ask-briefs.js'
import type { AskBrief, AskBriefSource } from '../shared/ask-briefs.js'
import type { SessionAsk, SessionBrief } from '../shared/protocol.js'
import type { AskBriefer } from './ask-briefer.js'

function json(response: ServerResponse, status: number, value: unknown): void {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' })
  response.end(JSON.stringify(value))
}
async function body(request: IncomingMessage): Promise<Record<string, unknown>> {
  if (request.headers['content-type']?.split(';', 1)[0]?.trim() !== 'application/json') throw new Error('Content-Type must be application/json')
  const chunks: Buffer[] = []; let bytes = 0
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk); bytes += buffer.length
    if (bytes > 16_384) throw new Error('Request body is too large')
    chunks.push(buffer)
  }
  const value: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Request body must be an object')
  return value as Record<string, unknown>
}
function escape(value: string): string { return value.replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!) }
function renderSource(source: AskBriefSource): string {
  const label = escape(source.label)
  if (!source.ref) return label
  try {
    const url = new URL(source.ref)
    if (url.protocol === 'https:') return `<a href="${escape(url.href)}" rel="noopener noreferrer" target="_blank">${label}</a>`
  } catch { /* Non-URL references are shown as text. */ }
  const ref = source.ref.trim()
  const number = /^#?(\d+)$/.exec(ref)?.[1]
  return ref === source.label.trim() || (number && source.label.match(/\d+/g)?.includes(number))
    ? label : `${label} · ${escape(source.ref)}`
}
export function renderAskBrief(ask: SessionAsk, brief: AskBrief): string {
  const list = (values: string[]) => `<ul>${values.map((value) => `<li>${escape(value)}</li>`).join('')}</ul>`
  const section = (title: string, html: string) => `<section><h2>${title}</h2>${html}</section>`
  const author = brief.author.kind === 'agent' ? 'the asking agent' : brief.author.model.replace(
    /^gpt-(\d+(?:\.\d+)*)-(.+)$/, (_match, version: string, name: string) => `${name.replace(/^./, (letter) => letter.toUpperCase())} ${version}`,
  )
  const time = new Date(brief.createdAt).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false })
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escape(brief.lede)}</title><style>
  :root{color-scheme:dark}*{box-sizing:border-box}body{margin:0;background:#0b0b0f;color:#c9c9d3;font:14px/1.55 system-ui,sans-serif}main{max-width:800px;margin:auto;padding:36px}h1{font-size:24px;line-height:1.3;color:#ededf2}h2{font:600 11px ui-monospace,monospace;text-transform:uppercase;letter-spacing:.08em;color:#8b8b98}section{margin:26px 0}.eyebrow,.recommended,a{color:#c4b5fd}.question,footer{color:#8b8b98}pre{white-space:pre-wrap;overflow-wrap:anywhere;background:#121217;border:1px solid #2a2a33;padding:12px;border-radius:6px}table{width:100%;border-collapse:collapse}th,td{text-align:left;vertical-align:top;border-bottom:1px solid #2a2a33;padding:9px}th{color:#8b8b98;font-size:12px}.timeline{border-left:1px solid #2a2a33;list-style:none;padding-left:18px}.timeline li{margin:10px 0}.ref{font:12px ui-monospace,monospace;color:#a78bfa}li{overflow-wrap:anywhere}footer{border-top:1px solid #2a2a33;padding-top:16px;font-size:12px}@media(max-width:500px){main{padding:20px}td,th{padding:6px}}
  </style></head><body><main><div class="eyebrow">Waiting on you · Ask brief</div><h1>${escape(brief.lede)}</h1><p class="question">The agent asked: ${escape(ask.question)}</p>
  ${brief.timeline.length ? section('How we got here', `<ul class="timeline">${brief.timeline.map((item) => `<li><span class="ref">${escape(item.ref)}</span> ${escape(item.text)}</li>`).join('')}</ul>`) : ''}
  ${section("Why you're being asked", `<p>${escape(brief.why)}</p>`)}
  ${brief.change ? section('What changes', `<pre>${escape(brief.change)}</pre>`) : ''}
  ${section('Your options', `<table><thead><tr><th>Option</th><th>What happens</th><th>Undo</th></tr></thead><tbody>${brief.options.map((option, index) => `<tr${index === ask.recommend ? ' class="recommended"' : ''}><td>${escape(option.option)}${index === ask.recommend ? ' ★' : ''}</td><td>${escape(option.effect)}</td><td>${escape(option.undo ?? '—')}</td></tr>`).join('')}</tbody></table>${brief.recommendation ? `<p>${escape(brief.recommendation)}</p>` : ''}`)}
  ${brief.checks.length ? section('Worth checking', list(brief.checks)) : ''}${brief.gaps.length ? section('Not in the conversation', list(brief.gaps)) : ''}
  ${brief.sources.length ? section('Sources', `<ul>${brief.sources.map((source) => `<li>${renderSource(source)}</li>`).join('')}</ul>`) : ''}
  <footer>Written by ${escape(author)} · ${escape(time)}</footer></main></body></html>`
}

/**
 * Unauthenticated read-only serving, like /redline/*: web-pane tiles have no bearer
 * token or auth session. The daemon enforces its host/origin network gate upstream.
 */
export async function handleAskBriefPage(request: IncomingMessage, response: ServerResponse, url: URL, briefer: AskBriefer, getBrief: (paneId: string) => SessionBrief | null | undefined): Promise<boolean> {
  const page = /^\/ask-briefs\/([^/]+)\/([^/]+)$/.exec(url.pathname)
  if (!page) return false
  try {
    if (request.method !== 'GET') { json(response, 405, { error: 'Method not allowed' }); return true }
    const paneId = decodeURIComponent(page[1]!), key = decodeURIComponent(page[2]!)
    const stored = getBrief(paneId)
    const ask = stored ? (await briefer.decorate(stored)).asks?.find((ask) => ask.key === key) : undefined
    response.writeHead(ask?.brief?.state === 'ready' ? 200 : 404, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'self'" })
    response.end(ask?.brief?.state === 'ready' ? renderAskBrief(ask, ask.brief.brief) : '<!doctype html><html lang="en"><meta charset="utf-8"><title>Brief not found</title><body style="background:#0b0b0f;color:#ededf2;font:16px system-ui;padding:36px"><h1>Brief not found</h1><p>No ready brief is available for this ask.</p></body></html>')
    return true
  } catch (error) { if (!response.headersSent) json(response, 400, { error: error instanceof Error ? error.message : 'Unable to read brief' }) }
  return true
}

/** Settings and generation routes, mounted behind the same owner authorization as session naming. */
export async function handleAskBriefsApi(request: IncomingMessage, response: ServerResponse, url: URL, briefer: AskBriefer): Promise<boolean> {
  if (!Object.values(ASK_BRIEF_ROUTES).some((route) => route === url.pathname)) return false
  try {
    if (url.pathname === ASK_BRIEF_ROUTES.settings && request.method === 'GET') json(response, 200, await briefer.describe())
    else if (url.pathname === ASK_BRIEF_ROUTES.settings && request.method === 'PUT') json(response, 200, await briefer.update(await body(request)))
    else if (url.pathname === ASK_BRIEF_ROUTES.retry && request.method === 'POST') json(response, 200, await briefer.retry())
    else if (url.pathname === ASK_BRIEF_ROUTES.write && request.method === 'POST') {
      const input = await body(request)
      if (typeof input.paneId !== 'string' || !/^%\d+$/.test(input.paneId) || typeof input.key !== 'string' || !/^[\w: .#-]{1,70}$/.test(input.key)) throw new Error('paneId and key must identify an open ask')
      json(response, 202, await briefer.write(input.paneId, input.key))
    } else json(response, 405, { error: 'Method not allowed' })
  } catch (error) { if (!response.headersSent) json(response, 400, { error: error instanceof Error ? error.message : 'Unable to write brief' }) }
  return true
}
