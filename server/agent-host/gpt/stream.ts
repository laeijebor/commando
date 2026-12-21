import { REASONING_SIGNATURE } from './request.js'

type Json = Record<string, unknown>
const record = (value: unknown): Json => value && typeof value === 'object' && !Array.isArray(value) ? value as Json : {}
const num = (value: unknown): number => typeof value === 'number' ? value : 0

/** One of Anthropic's stream events. */
export type MessageEvent = { type: string } & Json

/** OpenAI ended the response with an error instead of an answer. */
export class ResponseFailed extends Error {
  constructor(readonly code: string, message: string) { super(message) }
}

/** Turns OpenAI's response events into Anthropic's, one content block at a time. */
export class ResponseTranslator {
  private index = -1
  private open: { item: string; kind: 'text' | 'thinking' | 'tool_use'; empty: boolean } | undefined
  private usedTool = false
  private searches: { id: string; query: string }[] = []
  private citations = new Map<string, string>()
  private messageStarted = false
  done = false

  constructor(private readonly id: string, private readonly model: string, private readonly estimatedInput: number) {}

  start(): MessageEvent[] {
    if (this.messageStarted) return []
    this.messageStarted = true
    return [{ type: 'message_start', message: {
      id: this.id, type: 'message', role: 'assistant', model: this.model, content: [], stop_reason: null, stop_sequence: null,
      usage: { input_tokens: this.estimatedInput, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 1 },
    } }]
  }

  push(event: Json): MessageEvent[] {
    const item = record(event.item)
    const itemId = String(event.item_id ?? item.id ?? event.output_index ?? '')
    switch (event.type) {
      case 'response.output_text.delta':
      case 'response.refusal.delta':
        return [...this.begin('text', itemId, { type: 'text', text: '' }), this.delta({ type: 'text_delta', text: String(event.delta ?? '') })]
      case 'response.reasoning_summary_text.delta':
        return [...this.begin('thinking', itemId, { type: 'thinking', thinking: '', signature: '' }), this.delta({ type: 'thinking_delta', thinking: String(event.delta ?? '') })]
      case 'response.reasoning_summary_part.added':
        // The first part opens the block itself; later ones are new paragraphs.
        return this.open?.kind === 'thinking' && this.open.item === itemId ? [this.delta({ type: 'thinking_delta', thinking: '\n\n' })] : []
      case 'response.output_item.added':
        if (item.type !== 'function_call') return []
        this.usedTool = true
        return this.begin('tool_use', itemId, { type: 'tool_use', id: item.call_id, name: item.name, input: {} })
      case 'response.function_call_arguments.delta':
        return this.open?.item === itemId && event.delta ? [this.delta({ type: 'input_json_delta', partial_json: String(event.delta) })] : []
      case 'response.output_item.done': return this.finishItem(item, itemId)
      case 'response.completed':
      case 'response.incomplete': return this.finish(event.type === 'response.incomplete', record(event.response))
      case 'response.failed':
      case 'error': {
        const error = event.type === 'error' ? { ...event, ...record(event.error) } : record(record(event.response).error)
        throw new ResponseFailed(String(error.code ?? ''), String(error.message ?? 'OpenAI could not finish the reply'))
      }
      default: return []
    }
  }

  private begin(kind: 'text' | 'thinking' | 'tool_use', item: string, block: Json): MessageEvent[] {
    if (this.open?.item === item && this.open.kind === kind) return []
    const events = [...this.start(), ...this.close()]
    this.index += 1
    this.open = { item, kind, empty: true }
    return [...events, { type: 'content_block_start', index: this.index, content_block: block }]
  }

  private delta(delta: Json): MessageEvent {
    if (this.open) this.open.empty = false
    return { type: 'content_block_delta', index: this.index, delta }
  }

  private close(): MessageEvent[] {
    if (!this.open) return []
    this.open = undefined
    return [{ type: 'content_block_stop', index: this.index }]
  }

  private block(block: Json): MessageEvent[] {
    const events = [...this.start(), ...this.close()]
    this.index += 1
    return [...events, { type: 'content_block_start', index: this.index, content_block: block }, { type: 'content_block_stop', index: this.index }]
  }

  private finishItem(item: Json, itemId: string): MessageEvent[] {
    if (item.type === 'reasoning') {
      if (!item.encrypted_content) return this.open?.item === itemId ? this.close() : []
      return [
        ...this.begin('thinking', itemId, { type: 'thinking', thinking: '', signature: '' }),
        this.delta({ type: 'signature_delta', signature: `${REASONING_SIGNATURE}${String(item.encrypted_content)}` }),
        ...this.close(),
      ]
    }
    if (item.type === 'function_call') {
      const events = this.begin('tool_use', itemId, { type: 'tool_use', id: item.call_id, name: item.name, input: {} })
      this.usedTool = true
      if (this.open?.empty) events.push(this.delta({ type: 'input_json_delta', partial_json: String(item.arguments || '{}') }))
      return [...events, ...this.close()]
    }
    if (item.type === 'web_search_call') {
      const action = record(item.action)
      if (action.type !== 'search') return []
      const search = { id: `srvtoolu_${String(item.id)}`, query: String(action.query ?? '') }
      this.searches.push(search)
      return this.block({ type: 'server_tool_use', id: search.id, name: 'web_search', input: { query: search.query } })
    }
    if (item.type === 'message') {
      for (const part of Array.isArray(item.content) ? item.content.map(record) : []) {
        for (const note of Array.isArray(part.annotations) ? part.annotations.map(record) : []) {
          if (note.type === 'url_citation') this.citations.set(String(note.url), String(note.title ?? note.url))
        }
      }
    }
    return this.open?.item === itemId ? this.close() : []
  }

  private finish(incomplete: boolean, response: Json): MessageEvent[] {
    this.done = true
    const events = [...this.start(), ...this.close()]
    // OpenAI names its sources with the answer, not per search, so the first search carries them all.
    for (const [position, search] of this.searches.entries()) {
      const content = position ? [] : [...this.citations].map(([url, title]) => ({ type: 'web_search_result', url, title, encrypted_content: '', page_age: null }))
      events.push(...this.block({ type: 'web_search_tool_result', tool_use_id: search.id, content }))
    }
    const usage = record(response.usage)
    const details = record(usage.input_tokens_details)
    const cached = num(details.cached_tokens)
    const filtered = record(response.incomplete_details).reason === 'content_filter'
    return [
      ...events,
      { type: 'message_delta', delta: { stop_reason: filtered ? 'refusal' : incomplete ? 'max_tokens' : this.usedTool ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: {
        input_tokens: Math.max(0, num(usage.input_tokens) - cached), cache_read_input_tokens: cached, cache_creation_input_tokens: 0, output_tokens: num(usage.output_tokens),
        ...(this.searches.length ? { server_tool_use: { web_search_requests: this.searches.length } } : {}),
      } },
      { type: 'message_stop' },
    ]
  }
}

/** The whole message, for a caller that didn't ask for a stream. */
export function collectMessage(events: readonly MessageEvent[]): Json {
  let message: Json = {}
  const content: Json[] = []
  const inputs = new Map<number, string>()
  for (const event of events) {
    const index = num(event.index)
    const delta = record(event.delta)
    if (event.type === 'message_start') message = { ...record(event.message) }
    else if (event.type === 'content_block_start') content[index] = { ...record(event.content_block) }
    else if (event.type === 'content_block_delta') {
      const block = content[index]!
      if (delta.type === 'text_delta') block.text = `${String(block.text)}${String(delta.text)}`
      else if (delta.type === 'thinking_delta') block.thinking = `${String(block.thinking)}${String(delta.thinking)}`
      else if (delta.type === 'signature_delta') block.signature = delta.signature
      else if (delta.type === 'input_json_delta') inputs.set(index, `${inputs.get(index) ?? ''}${String(delta.partial_json)}`)
    } else if (event.type === 'message_delta') message = { ...message, ...delta, usage: event.usage }
  }
  for (const [index, json] of inputs) content[index]!.input = JSON.parse(json)
  return { ...message, content }
}
