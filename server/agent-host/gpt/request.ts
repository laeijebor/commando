import { createHash } from 'node:crypto'
import { gptModelFor } from './models.js'

type Json = Record<string, unknown>
const isRecord = (value: unknown): value is Json => Boolean(value) && typeof value === 'object' && !Array.isArray(value)
const records = (value: unknown): Json[] => Array.isArray(value) ? value.filter(isRecord) : []
const str = (value: unknown): string => typeof value === 'string' ? value : ''

/** Marks a thinking block's signature as GPT's own reasoning, so it can go back with the next request. */
export const REASONING_SIGNATURE = 'gpt-reasoning:'

/** Content blocks, from Claude's shorthand (a bare string) or the full form. */
const blocks = (content: unknown): Json[] => typeof content === 'string' ? (content ? [{ type: 'text', text: content }] : []) : records(content)

function functionTool(tool: Json): Json {
  const schema = isRecord(tool.input_schema) ? tool.input_schema : {}
  return {
    type: 'function', name: tool.name, description: str(tool.description),
    parameters: { ...schema, type: 'object', properties: isRecord(schema.properties) ? schema.properties : {} },
    // Claude Code's schemas have optional fields, which OpenAI's strict mode refuses.
    strict: false,
  }
}

const isWebSearch = (tool: Json) => str(tool.type).startsWith('web_search_')

function topLevelTool(tool: Json): Json[] {
  if (isWebSearch(tool)) {
    const filters = Object.fromEntries(['allowed_domains', 'blocked_domains'].flatMap((key) => Array.isArray(tool[key]) && tool[key].length ? [[key, tool[key]]] : []))
    return [{ type: 'web_search', ...(Object.keys(filters).length ? { filters } : {}) }]
  }
  // Anthropic's other hosted tools have no equivalent here.
  if (tool.type !== undefined && tool.type !== 'custom') return []
  return [functionTool(tool)]
}

function imagePart(block: Json): Json {
  const source = isRecord(block.source) ? block.source : {}
  const url = source.type === 'base64' ? `data:${str(source.media_type)};base64,${str(source.data)}` : str(source.url)
  return { type: 'input_image', image_url: url }
}

function documentPart(block: Json): Json {
  const source = isRecord(block.source) ? block.source : {}
  if (source.type === 'base64') return { type: 'input_file', filename: str(block.title) || 'document.pdf', file_data: `data:${str(source.media_type) || 'application/pdf'};base64,${str(source.data)}` }
  if (source.type === 'url') return { type: 'input_file', file_url: str(source.url) }
  const text = source.type === 'content' ? blocks(source.content).map((part) => str(part.text)).join('\n') : str(source.data)
  return { type: 'input_text', text }
}

/** A user message's or a tool result's content, for what GPT can take. */
function inputParts(content: unknown): Json[] {
  return blocks(content).flatMap((block): Json[] => {
    switch (block.type) {
      case 'text': return block.text ? [{ type: 'input_text', text: block.text }] : []
      case 'image': return [imagePart(block)]
      case 'document': return [documentPart(block)]
      case 'search_result': return [{ type: 'input_text', text: `${str(block.title)} (${str(block.source)})\n${blocks(block.content).map((part) => str(part.text)).join('\n')}` }]
      default: return []
    }
  })
}

function userItems(content: unknown, deferred: Map<string, Json>): Json[] {
  const results: Json[] = []
  const loaded: Json[] = []
  const rest: Json[] = []
  for (const block of blocks(content)) {
    if (block.type !== 'tool_result') {
      rest.push(block)
      continue
    }
    const references = blocks(block.content).filter((part) => part.type === 'tool_reference').map((part) => str(part.tool_name))
    const parts = inputParts(block.content)
    if (references.length) parts.push({ type: 'input_text', text: `These tools are now available: ${references.join(', ')}` })
    results.push({
      type: 'function_call_output', call_id: block.tool_use_id,
      output: parts.every((part) => part.type === 'input_text') ? parts.map((part) => part.text).join('\n') : parts,
    })
    for (const name of references) {
      const tool = deferred.get(name)
      if (tool) loaded.push(functionTool(tool))
    }
  }
  const parts = inputParts(rest)
  return [
    ...results,
    // Tools found mid-conversation join it here, so the cached start of the prompt stays the same.
    ...(loaded.length ? [{ type: 'additional_tools', role: 'developer', tools: loaded }] : []),
    ...(parts.length ? [{ role: 'user', content: parts }] : []),
  ]
}

function assistantItems(content: unknown): Json[] {
  return blocks(content).flatMap((block): Json[] => {
    switch (block.type) {
      case 'text': return block.text ? [{ role: 'assistant', content: [{ type: 'output_text', text: block.text }] }] : []
      case 'tool_use': return [{ type: 'function_call', call_id: block.id, name: block.name, arguments: JSON.stringify(block.input ?? {}) }]
      case 'thinking': {
        const signature = str(block.signature)
        return signature.startsWith(REASONING_SIGNATURE) && signature.length > REASONING_SIGNATURE.length
          ? [{ type: 'reasoning', summary: [], encrypted_content: signature.slice(REASONING_SIGNATURE.length) }] : []
      }
      default: return []
    }
  })
}

/** Claude Code's notes and tools added mid-conversation. */
function systemItems(content: unknown): Json[] {
  const text = blocks(content).filter((block) => block.type === 'text').map((block) => str(block.text)).join('\n\n')
  const tools = blocks(content).flatMap((block) => {
    const definition = block.type === 'tool_addition' && isRecord(block.tool) ? block.tool.definition : undefined
    return isRecord(definition) ? [functionTool(definition)] : []
  })
  return [
    ...(text ? [{ role: 'developer', content: text }] : []),
    ...(tools.length ? [{ type: 'additional_tools', role: 'developer', tools }] : []),
  ]
}

function toolChoice(choice: unknown, tools: Json[]): unknown {
  if (!isRecord(choice)) return 'auto'
  if (choice.type === 'any') return 'required'
  if (choice.type === 'none') return 'none'
  if (choice.type !== 'tool') return 'auto'
  return tools.some((tool) => isWebSearch(tool) && tool.name === choice.name) ? { type: 'web_search' } : { type: 'function', name: choice.name }
}

/** An Anthropic Messages request as an OpenAI Responses one, within what ChatGPT plan use accepts. */
export function toResponsesRequest(body: Json, conversation: string): Json {
  const tools = records(body.tools)
  const deferred = new Map(tools.filter((tool) => tool.defer_loading === true).map((tool) => [str(tool.name), tool]))
  const input = records(body.messages).flatMap((message) => message.role === 'assistant' ? assistantItems(message.content)
    : message.role === 'system' ? systemItems(message.content) : userItems(message.content, deferred))
  const topLevel = tools.filter((tool) => tool.defer_loading !== true).flatMap(topLevelTool)
  const config = isRecord(body.output_config) ? body.output_config : {}
  const thinking = isRecord(body.thinking) ? body.thinking : {}
  const effort = thinking.type === 'disabled' ? 'low' : str(config.effort)
  const format = isRecord(config.format) && config.format.type === 'json_schema' ? config.format : undefined
  // Claude Code's billing line changes with every request, which would defeat OpenAI's prompt cache.
  const instructions = blocks(body.system).map((block) => str(block.text)).filter((text) => text && !text.startsWith('x-anthropic-billing-header')).join('\n\n')
  const choice = toolChoice(body.tool_choice, tools)
  return {
    model: gptModelFor(body.model),
    ...(instructions ? { instructions } : {}),
    input,
    ...(topLevel.length ? { tools: topLevel, tool_choice: choice, parallel_tool_calls: !(isRecord(body.tool_choice) && body.tool_choice.disable_parallel_tool_use === true) } : {}),
    reasoning: { ...(effort ? { effort } : {}), ...(thinking.type && thinking.type !== 'disabled' ? { summary: 'auto' } : {}) },
    include: ['reasoning.encrypted_content'],
    ...(format ? { text: { format: { type: 'json_schema', name: 'answer', schema: format.schema, strict: false } } } : {}),
    prompt_cache_key: createHash('sha256').update(conversation).digest('hex').slice(0, 32),
    store: false,
    stream: true,
  }
}

/** A rough size, for Claude Code's context meter before OpenAI reports the real one. */
export function estimateTokens(body: Json): number {
  // An image costs about a thousand tokens however long its base64 is.
  let images = 0
  const text = JSON.stringify([body.system, body.messages, records(body.tools).filter((tool) => tool.defer_loading !== true)], (key, value: unknown) => {
    if (key === 'data' && typeof value === 'string' && value.length > 1000) { images += 1; return '' }
    return key === 'signature' ? '' : value
  })
  return Math.ceil(text.length / 4) + images * 1000
}
