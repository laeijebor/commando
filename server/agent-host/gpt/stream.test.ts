import { expect, it } from 'vitest'
import { collectMessage, ResponseFailed, ResponseTranslator } from './stream.js'

const translate = (events: Record<string, unknown>[]) => {
  const translator = new ResponseTranslator('msg_1', 'gpt-6.3-astra', 5)
  return events.flatMap((event) => translator.push(event))
}
const completed = (usage = {}) => ({ type: 'response.completed', response: { usage } })

it('streams reasoning, text and parallel tool calls as separate blocks', () => {
  const events = translate([
    { type: 'response.reasoning_summary_part.added', item_id: 'r' },
    { type: 'response.reasoning_summary_text.delta', item_id: 'r', delta: 'One' },
    { type: 'response.reasoning_summary_part.added', item_id: 'r' },
    { type: 'response.reasoning_summary_text.delta', item_id: 'r', delta: 'Two' },
    { type: 'response.output_item.done', item: { id: 'r', type: 'reasoning', encrypted_content: 'sealed' } },
    { type: 'response.output_text.delta', item_id: 'm', delta: 'Hel' },
    { type: 'response.output_text.delta', item_id: 'm', delta: 'lo' },
    { type: 'response.output_item.done', item: { id: 'm', type: 'message', content: [] } },
    { type: 'response.output_item.added', item: { id: 'f1', type: 'function_call', call_id: 'c1', name: 'Read' } },
    { type: 'response.function_call_arguments.delta', item_id: 'f1', delta: '{"path":' },
    { type: 'response.function_call_arguments.delta', item_id: 'f1', delta: '"a"}' },
    { type: 'response.output_item.done', item: { id: 'f1', type: 'function_call', call_id: 'c1', name: 'Read', arguments: '{"path":"a"}' } },
    { type: 'response.output_item.added', item: { id: 'f2', type: 'function_call', call_id: 'c2', name: 'List' } },
    { type: 'response.output_item.done', item: { id: 'f2', type: 'function_call', call_id: 'c2', name: 'List', arguments: '' } },
    completed({ input_tokens: 100, input_tokens_details: { cached_tokens: 80 }, output_tokens: 7 }),
  ])
  expect(events[0]!.type).toBe('message_start')
  expect(events.filter((event) => event.type === 'content_block_start').map((event) => event.index)).toEqual([0, 1, 2, 3])
  expect(events.filter((event) => event.type === 'content_block_stop').map((event) => event.index)).toEqual([0, 1, 2, 3])
  expect(collectMessage(events)).toMatchObject({
    model: 'gpt-6.3-astra', stop_reason: 'tool_use', usage: { input_tokens: 20, cache_read_input_tokens: 80, output_tokens: 7 },
    content: [
      { type: 'thinking', thinking: 'One\n\nTwo', signature: 'gpt-reasoning:sealed' },
      { type: 'text', text: 'Hello' },
      { type: 'tool_use', id: 'c1', name: 'Read', input: { path: 'a' } },
      { type: 'tool_use', id: 'c2', name: 'List', input: {} },
    ],
  })
})

it('keeps reasoning that came without a summary', () => {
  expect(collectMessage(translate([{ type: 'response.output_item.done', item: { id: 'r', type: 'reasoning', encrypted_content: 'sealed' } }, completed()])).content)
    .toEqual([{ type: 'thinking', thinking: '', signature: 'gpt-reasoning:sealed' }])
})

it('reports a web search with the sources the answer cites', () => {
  const message = collectMessage(translate([
    { type: 'response.output_item.done', item: { id: 'w', type: 'web_search_call', action: { type: 'search', query: 'node lts' } } },
    { type: 'response.output_item.done', item: { id: 'w2', type: 'web_search_call', action: { type: 'open_page', url: 'https://nodejs.org' } } },
    { type: 'response.output_text.delta', item_id: 'm', delta: 'v26' },
    { type: 'response.output_item.done', item: { id: 'm', type: 'message', content: [{ type: 'output_text', annotations: [{ type: 'url_citation', url: 'https://nodejs.org', title: 'Node.js' }] }] } },
    completed(),
  ]))
  expect(message).toMatchObject({ stop_reason: 'end_turn', content: [
    { type: 'server_tool_use', id: 'srvtoolu_w', input: { query: 'node lts' } },
    { type: 'text', text: 'v26' },
    { type: 'web_search_tool_result', tool_use_id: 'srvtoolu_w', content: [{ type: 'web_search_result', url: 'https://nodejs.org', title: 'Node.js' }] },
  ] })
})

it('tells a cut-off answer from a finished one, and throws on a failed one', () => {
  expect(collectMessage(translate([{ type: 'response.incomplete', response: { incomplete_details: { reason: 'max_output_tokens' } } }])).stop_reason).toBe('max_tokens')
  expect(() => translate([{ type: 'response.failed', response: { error: { code: 'server_error', message: 'Oops' } } }])).toThrow(ResponseFailed)
})
