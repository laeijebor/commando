import { expect, it } from 'vitest'
import { gptModelFor } from './models.js'
import { estimateTokens, REASONING_SIGNATURE, toResponsesRequest } from './request.js'

const tool = (name: string, extra = {}) => ({ name, description: `${name} it`, input_schema: { type: 'object', properties: { path: { type: 'string' } } }, ...extra })
const request = (body: Record<string, unknown>) => toResponsesRequest({ model: 'gpt-6.3-astra', messages: [], ...body }, 'session-1') as Record<string, any>

it('stands a GPT model in for every Claude name, and never sends one on', () => {
  expect(['gpt-6.1-sol', 'gpt-6.2-sol[1m]', 'claude-haiku-5-5', 'sonnet', 'claude-opus-5-5', undefined].map(gptModelFor))
    .toEqual(['gpt-6.1-sol', 'gpt-6.2-sol', 'gpt-6-luna', 'gpt-6.2-sol', 'gpt-6.3-astra', 'gpt-6.3-astra'])
})

it('asks for a stored-nowhere stream and leaves out the fields plan use refuses', () => {
  const sent = request({ max_tokens: 32000, temperature: 1, metadata: { user_id: 'someone@example.com' }, stream: true, output_config: { effort: 'high' }, thinking: { type: 'adaptive' },
    system: [{ type: 'text', text: 'x-anthropic-billing-header: cch=1' }, { type: 'text', text: 'You are helpful.' }] })
  expect(sent).toMatchObject({ store: false, stream: true, instructions: 'You are helpful.', reasoning: { effort: 'high', summary: 'auto' } })
  for (const field of ['max_output_tokens', 'temperature', 'metadata', 'user', 'system']) expect(sent).not.toHaveProperty(field)
  expect(JSON.stringify(sent)).not.toContain('someone@example.com')
  expect(sent.prompt_cache_key).toBe(request({}).prompt_cache_key)
})

it('carries a tool call, its result with an image, and GPT’s own reasoning back in order', () => {
  const { input } = request({ messages: [
    { role: 'user', content: 'look' },
    { role: 'assistant', content: [
      { type: 'thinking', thinking: 'hm', signature: `${REASONING_SIGNATURE}sealed` },
      { type: 'thinking', thinking: 'from Claude', signature: 'claude-signature' },
      { type: 'text', text: 'Reading.' },
      { type: 'tool_use', id: 'call_1', name: 'Read', input: { path: 'a' } }] },
    { role: 'user', content: [
      { type: 'tool_result', tool_use_id: 'call_1', content: [{ type: 'text', text: 'a.png' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } }] },
      { type: 'text', text: 'and?' }] },
  ] })
  expect(input).toEqual([
    { role: 'user', content: [{ type: 'input_text', text: 'look' }] },
    { type: 'reasoning', summary: [], encrypted_content: 'sealed' },
    { role: 'assistant', content: [{ type: 'output_text', text: 'Reading.' }] },
    { type: 'function_call', call_id: 'call_1', name: 'Read', arguments: '{"path":"a"}' },
    { type: 'function_call_output', call_id: 'call_1', output: [{ type: 'input_text', text: 'a.png' }, { type: 'input_image', image_url: 'data:image/png;base64,AAAA' }] },
    { role: 'user', content: [{ type: 'input_text', text: 'and?' }] },
  ])
})

it('adds tools where the conversation found them, keeping the start of the prompt unchanged', () => {
  const sent = request({
    tools: [tool('Read'), tool('mcp__slack__send', { defer_loading: true }), tool('Placeholder', { defer_loading: true })],
    messages: [
      { role: 'system', content: [{ type: 'text', text: 'Note.' }, { type: 'tool_addition', tool: { type: 'tool_definition', definition: tool('mcp__late') } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 's', content: [{ type: 'tool_reference', tool_name: 'mcp__slack__send' }, { type: 'tool_reference', tool_name: 'Read' }] }] },
    ],
  })
  expect(sent.tools.map((entry: { name: string }) => entry.name)).toEqual(['Read'])
  expect(sent.input.map((item: any) => item.type === 'additional_tools' ? item.tools.map((entry: any) => entry.name) : item.output ?? item.content)).toEqual([
    'Note.', ['mcp__late'], 'These tools are now available: mcp__slack__send, Read', ['mcp__slack__send'],
  ])
})

it('maps web search, tool choice and structured answers', () => {
  const search = request({ tools: [{ type: 'web_search_20250305', name: 'web_search', allowed_domains: ['nodejs.org'] }], tool_choice: { type: 'tool', name: 'web_search' } })
  expect(search).toMatchObject({ tools: [{ type: 'web_search', filters: { allowed_domains: ['nodejs.org'] } }], tool_choice: { type: 'web_search' } })
  expect(request({ tools: [{ type: 'web_search_20250305', name: 'web_search', blocked_domains: ['example.com'] }] })).toMatchObject({ tools: [{ type: 'web_search', filters: { blocked_domains: ['example.com'] } }] })
  expect(request({ tools: [tool('Read')], tool_choice: { type: 'tool', name: 'Read', disable_parallel_tool_use: true } })).toMatchObject({ tool_choice: { type: 'function', name: 'Read' }, parallel_tool_calls: false })
  expect(request({ output_config: { format: { type: 'json_schema', schema: { type: 'object' } } } }).text.format).toMatchObject({ type: 'json_schema', schema: { type: 'object' } })
})

it('counts an image as an image, not as its base64', () => {
  const image = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'A'.repeat(400_000) } }
  expect(estimateTokens({ messages: [{ role: 'user', content: [image] }] })).toBeLessThan(1200)
})
