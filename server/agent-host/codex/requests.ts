import { MAX_CHAT_OPTION_LABEL, MAX_CHAT_OPTIONS, MAX_CHAT_QUESTION_TEXT, MAX_CHAT_QUESTIONS, type ChatAnswer, type ChatItem, type ChatQuestion, type ChatRequestAnswer } from '../../../shared/agent-chat.js'
import { list, parsePermissions, record, string, type RpcRequest } from './protocol.js'

/**
 * Codex's server requests as chat request cards, and the card's answer as
 * Codex's reply: command, file-change and permission approvals, the
 * request_user_input tool's questions, and MCP elicitations (forms, links and
 * Codex's own MCP tool approvals).
 */
export type CodexRequestFields = Pick<Extract<ChatItem, { kind: 'request' }>, 'requestKind' | 'toolName' | 'title' | 'detail' | 'reason' | 'noAlwaysAllow' | 'alwaysAllowLabel' | 'url' | 'questions'>
/** Codex's reply, the answer the chat keeps (secrets hidden), and a notice when the reply isn't what the user meant. */
export interface CodexReply { result: unknown; stored: ChatRequestAnswer; notice?: string }

const COMMAND = 'item/commandExecution/requestApproval'
const FILE_CHANGE = 'item/fileChange/requestApproval'
const PERMISSIONS = 'item/permissions/requestApproval'
const QUESTION = 'item/tool/requestUserInput'
const ELICITATION = 'mcpServer/elicitation/request'
export const CODEX_REQUESTS: ReadonlySet<string> = new Set([COMMAND, FILE_CHANGE, PERMISSIONS, QUESTION, ELICITATION])
export const isElicitation = (request: RpcRequest) => request.method === ELICITATION
/** What the chat keeps in place of a secret answer. */
export const HIDDEN_ANSWER = '••••••'
const SESSION = 'Allow for this session'
const MAX_DETAIL = 16_384

const trimmed = (value: unknown) => string(value)?.trim() || undefined
const short = (value: string, max = 60) => value.length > max ? `${value.slice(0, max - 1)}…` : value
const json = (value: unknown) => { try { return JSON.stringify(value, null, 2) ?? '' } catch { return '' } }
const lines = (...values: (string | undefined)[]) => values.filter(Boolean).join('\n').slice(0, MAX_DETAIL) || undefined

export function inputQuestions(value: unknown): { id: string; question: ChatQuestion }[] {
  return list(value).flatMap((value) => {
    const entry = record(value)
    const id = string(entry.id)
    const text = string(entry.question)
    if (!id || !text) return []
    const secret = entry.isSecret === true
    const options = secret ? [] : list(entry.options).flatMap((value) => {
      const option = record(value)
      return string(option.label) ? [{ label: option.label as string, ...(string(option.description) ? { description: option.description as string } : {}) }] : []
    })
    return [{ id, question: {
      question: text,
      ...(string(entry.header) ? { header: entry.header as string } : {}),
      // Codex's choices are mutually exclusive: its schema has no multi-select.
      multiSelect: false,
      options,
      // isOther is Codex's free-form "Other" answer.
      ...(options.length && entry.isOther === false ? { optionsOnly: true } : {}),
      ...(secret ? { secret: true } : {}),
    } }]
  })
}

function permissionLines(value: unknown): string | undefined {
  const profile = parsePermissions(value)
  if (!profile) return undefined
  const files = profile.fileSystem
  // Entries replace the older read and write lists, which Codex still sends alongside them.
  const access = files?.entries?.length
    ? files.entries.map((value) => {
        const entry = record(value)
        const path = record(entry.path)
        const access = String(entry.access)
        return `${access.charAt(0).toUpperCase()}${access.slice(1)}: ${string(path.path) ?? string(path.pattern) ?? string(record(path.value).kind) ?? ''}`
      })
    : [files?.read?.length ? `Read: ${files.read.join(', ')}` : undefined, files?.write?.length ? `Write: ${files.write.join(', ')}` : undefined]
  return lines(profile.network?.enabled ? 'Network access' : undefined, ...access)
}

/** The decision Codex keeps for later requests, when it offers one: a persistent rule first (as Claude's "Always allow"), then this session. */
function commandAlways(params: Record<string, unknown>): { label: string; decision: unknown } | undefined {
  const available = params.availableDecisions
  // Older servers don't list decisions; they take all four basic ones.
  if (!Array.isArray(available)) return { label: SESSION, decision: 'acceptForSession' }
  for (const decision of available) {
    const prefix = record(record(decision).acceptWithExecpolicyAmendment).execpolicy_amendment
    if (Array.isArray(prefix) && prefix.length && prefix.every((part) => typeof part === 'string')) return { label: `Always allow “${short(prefix.join(' '))}”`, decision }
    const network = record(record(record(decision).applyNetworkPolicyAmendment).network_policy_amendment)
    if (network.action === 'allow' && string(network.host)) return { label: `Always allow ${short(network.host as string)}`, decision }
  }
  return available.includes('acceptForSession') ? { label: SESSION, decision: 'acceptForSession' } : undefined
}

type FieldKind = 'string' | 'number' | 'integer' | 'boolean' | 'single' | 'multi'
interface FormField { name: string; title: string; kind: FieldKind; values: { label: string; value: string }[]; required: boolean; minItems: number; maxItems?: number; minimum?: number; maximum?: number; question: ChatQuestion }
type Elicitation =
  | { kind: 'approval'; server: string; title: string; detail?: string; persist?: 'always' | 'session' }
  | { kind: 'url'; server: string; message: string; url: string }
  | { kind: 'form'; server: string; message: string; fields: FormField[] }

/**
 * Labels that fit a request card: at most `max` long and distinct, since answers are matched by
 * label. A repeat gets its key added (then a number), never a label another entry has as its own.
 */
function distinctLabels(entries: readonly { label: string; key: string }[], max: number): string[] {
  // Answers come back trimmed, so a label never ends in whitespace.
  const fit = (label: string, extra = '') => `${label.slice(0, max - extra.length).trimEnd()}${extra}`
  const base = entries.map((entry) => fit(entry.label))
  const taken = new Set(base)
  const used = new Set<string>()
  return base.map((label, index) => {
    const { label: full, key } = entries[index]!
    let result = label
    for (let n = 1; used.has(result) || result !== label && taken.has(result); n++) result = fit(full, ` (${short(key, 40)}${n > 1 ? ` ${n}` : ''})`)
    used.add(result)
    return result
  })
}

function enumValues(schema: Record<string, unknown>): { label: string; value: string }[] | undefined {
  if (Array.isArray(schema.oneOf) || Array.isArray(schema.anyOf)) {
    const values = list(schema.oneOf ?? schema.anyOf).map(record).flatMap((option) => string(option.const) ? [{ value: option.const as string, label: string(option.title) || option.const as string }] : [])
    return values.length ? values : undefined
  }
  if (!Array.isArray(schema.enum)) return undefined
  const names = list(schema.enumNames)
  const values = schema.enum.flatMap((value, index) => typeof value === 'string' ? [{ value, label: string(names[index]) || value }] : [])
  return values.length ? values : undefined
}

function formField(name: string, raw: unknown, required: boolean): FormField | undefined {
  const schema = record(raw)
  const title = trimmed(schema.title) ?? name
  const description = trimmed(schema.description)
  let kind: FieldKind
  let values: { label: string; value: string }[] = []
  const minItems = typeof schema.minItems === 'number' && schema.minItems > 0 ? schema.minItems : 0
  const maxItems = typeof schema.maxItems === 'number' && Number.isFinite(schema.maxItems) && schema.maxItems >= 0 ? schema.maxItems : undefined
  if (schema.type === 'array') {
    const items = enumValues(record(schema.items))
    if (!items) return undefined
    kind = 'multi'
    values = items
  } else if (schema.type === 'string') {
    const options = enumValues(schema)
    kind = options ? 'single' : 'string'
    values = options ?? []
  } else if (schema.type === 'boolean') {
    kind = 'boolean'
    values = [{ label: 'Yes', value: 'true' }, { label: 'No', value: 'false' }]
  } else if (schema.type === 'number' || schema.type === 'integer') {
    kind = schema.type
  } else return undefined
  // A card shows at most MAX_CHAT_OPTIONS options; a field with more couldn't be answered in full.
  if (values.length > MAX_CHAT_OPTIONS) return undefined
  const labels = distinctLabels(values.map(({ label, value }) => ({ label, key: value })), MAX_CHAT_OPTION_LABEL)
  values = values.map((option, index) => ({ ...option, label: labels[index]! }))
  const numeric = kind === 'number' || kind === 'integer'
  const bound = (value: unknown) => numeric && typeof value === 'number' && Number.isFinite(value) ? value : undefined
  const minimum = bound(schema.minimum)
  const maximum = bound(schema.maximum)
  const range = minimum !== undefined && maximum !== undefined ? `, ${minimum}–${maximum}` : minimum !== undefined ? `, at least ${minimum}` : maximum !== undefined ? `, at most ${maximum}` : ''
  const hint = kind === 'integer' ? ` (whole number${range})` : kind === 'number' ? ` (number${range})` : kind === 'multi' && maxItems !== undefined ? ` (up to ${maxItems})` : ''
  // A required array may still be empty unless it sets a positive minItems.
  const optional = !required || kind === 'multi' && !minItems
  return { name, title, kind, values, required, minItems, ...(kind === 'multi' && maxItems !== undefined ? { maxItems } : {}), ...(minimum !== undefined ? { minimum } : {}), ...(maximum !== undefined ? { maximum } : {}), question: {
    question: `${description ?? title}${hint}`,
    ...(description ? { header: short(title, 40) } : {}),
    options: values.map(({ label }) => ({ label })),
    multiSelect: kind === 'multi',
    ...(values.length ? { optionsOnly: true } : {}),
    ...(optional ? { optional: true } : {}),
  } }
}

function elicitation(params: Record<string, unknown>): Elicitation | undefined {
  const server = trimmed(params.serverName) ?? 'MCP server'
  const message = trimmed(params.message) ?? ''
  if (params.mode === 'url') {
    const url = string(params.url)
    return url && /^https?:\/\//i.test(url) ? { kind: 'url', server, message, url } : undefined
  }
  if (params.mode !== 'form' && params.mode !== 'openai/form' && params.mode !== 'openaiForm') return undefined
  const schema = record(params.requestedSchema)
  if (schema.type !== undefined && schema.type !== 'object') return undefined
  const required = new Set(list(schema.required).filter((name): name is string => typeof name === 'string'))
  const properties = Object.entries(record(schema.properties))
  const fields = properties.flatMap(([name, value]) => { const field = formField(name, value, required.has(name)); return field ? [field] : [] })
  if (fields.length < properties.length) return undefined
  // A card carries at most MAX_CHAT_QUESTIONS questions; a longer form couldn't be completed, so it is cancelled as unshowable.
  if (fields.length > MAX_CHAT_QUESTIONS) return undefined
  // Answers are keyed by question text, so each must fit the card and be distinct.
  const questions = distinctLabels(fields.map((field) => ({ label: field.question.question, key: field.name })), MAX_CHAT_QUESTION_TEXT)
  fields.forEach((field, index) => { field.question = { ...field.question, question: questions[index]! } })
  const meta = record(params._meta)
  if (fields.length || typeof meta.codex_approval_kind !== 'string') return { kind: 'form', server, message, fields }
  // Codex asks for its own approvals (an MCP tool call) this way, with what it can remember.
  const persist = list(meta.persist)
  const tool = trimmed(meta.tool_name)
  const args = record(meta.tool_params)
  return {
    kind: 'approval', server,
    title: meta.codex_approval_kind === 'mcp_tool_call' && tool ? `Allow ${server} · ${tool}?` : `Allow ${server}?`,
    detail: lines(meta.codex_approval_kind === 'mcp_tool_call' ? undefined : message, Object.keys(args).length ? json(args) : undefined),
    ...(persist.includes('always') ? { persist: 'always' as const } : persist.includes('session') ? { persist: 'session' as const } : {}),
  }
}

/** The card for a request; undefined when the chat can't show it. */
export function codexRequestFields(request: RpcRequest): CodexRequestFields | undefined {
  const params = record(request.params)
  const reason = trimmed(params.reason)
  switch (request.method) {
    case QUESTION: {
      const questions = inputQuestions(params.questions).map((entry) => entry.question)
      return questions.length ? { requestKind: 'question', toolName: 'request_user_input', title: 'Codex is asking', questions } : undefined
    }
    case COMMAND: {
      const always = commandAlways(params)
      const host = trimmed(record(params.networkApprovalContext).host)
      return {
        requestKind: 'approval', toolName: 'shell',
        title: params.kind === 'writeStdin' ? 'Allow input to a running command?' : host ? `Allow network access to ${host}?` : 'Allow this command?',
        detail: lines(string(params.command), params.additionalPermissions ? permissionLines(params.additionalPermissions) : undefined),
        ...(reason ? { reason } : {}),
        ...(always ? { alwaysAllowLabel: always.label } : { noAlwaysAllow: true }),
      }
    }
    case FILE_CHANGE: return {
      requestKind: 'approval', toolName: 'apply_patch', title: 'Allow these file changes?',
      detail: lines(trimmed(params.grantRoot) ? `Write access under ${params.grantRoot as string}` : undefined),
      ...(reason ? { reason } : {}), alwaysAllowLabel: SESSION,
    }
    case PERMISSIONS: {
      if (!parsePermissions(params.permissions)) return undefined
      return { requestKind: 'approval', toolName: 'request_permissions', title: 'Allow more permissions?', detail: permissionLines(params.permissions), ...(reason ? { reason } : {}), alwaysAllowLabel: SESSION }
    }
    case ELICITATION: {
      const asked = elicitation(params)
      if (!asked) return undefined
      if (asked.kind === 'approval') return {
        requestKind: 'approval', toolName: asked.server, title: asked.title, detail: asked.detail,
        ...(asked.persist === 'session' ? { alwaysAllowLabel: SESSION } : asked.persist ? {} : { noAlwaysAllow: true }),
      }
      if (asked.kind === 'url') return { requestKind: 'approval', toolName: asked.server, title: `Open a ${asked.server} link?`, detail: lines(asked.message, asked.url), url: asked.url, noAlwaysAllow: true }
      if (!asked.fields.length) return { requestKind: 'approval', toolName: asked.server, title: `${asked.server} asks`, detail: lines(asked.message), noAlwaysAllow: true }
      return { requestKind: 'question', toolName: asked.server, title: `${asked.server} is asking`, detail: lines(asked.message), questions: asked.fields.map((field) => field.question) }
    }
    default: return undefined
  }
}

/**
 * The labels a multi-select answer joined with ", " (labels may hold ", " themselves): the whole answer when it is one
 * label, else the only way to split it into distinct labels. Undefined when no split fits; 'ambiguous' when several do.
 */
function splitLabels(value: string, labels: readonly string[]): string[] | 'ambiguous' | undefined {
  if (labels.includes(value)) return [value]
  const parts = value.split(', ')
  const splits: string[][] = []
  const walk = (from: number, chosen: string[]) => {
    if (splits.length > 1) return
    if (from === parts.length) { splits.push(chosen); return }
    for (let to = parts.length; to > from; to--) {
      const label = parts.slice(from, to).join(', ')
      if (labels.includes(label) && !chosen.includes(label)) walk(to, [...chosen, label])
    }
  }
  walk(0, [])
  return splits.length > 1 ? 'ambiguous' : splits[0]
}

function formContent(fields: readonly FormField[], answers: Record<string, string>): { content: Record<string, unknown> } | { error: string } {
  const content: Record<string, unknown> = {}
  for (const field of fields) {
    const raw = (answers[field.question.question] ?? answers[field.name] ?? '').trim()
    if (!raw) {
      if (field.kind === 'multi' && field.required && !field.minItems) { content[field.name] = []; continue }
      if (field.question.optional) continue
      return { error: `${field.title} needs an answer` }
    }
    const value = (label: string) => field.values.find((option) => option.label === label)?.value
    if (field.kind === 'number' || field.kind === 'integer') {
      const number = Number(raw)
      if (!Number.isFinite(number) || field.kind === 'integer' && !Number.isInteger(number)) return { error: `${field.title} isn't a ${field.kind === 'integer' ? 'whole number' : 'number'}` }
      const { minimum, maximum } = field
      if (minimum !== undefined && number < minimum || maximum !== undefined && number > maximum) {
        return { error: minimum !== undefined && maximum !== undefined ? `${field.title} must be between ${minimum} and ${maximum}` : minimum !== undefined ? `${field.title} must be at least ${minimum}` : `${field.title} must be at most ${maximum}` }
      }
      content[field.name] = number
    } else if (field.kind === 'boolean' || field.kind === 'single') {
      const chosen = value(raw)
      if (chosen === undefined) return { error: `${field.title} isn't one of its options` }
      content[field.name] = field.kind === 'boolean' ? chosen === 'true' : chosen
    } else if (field.kind === 'multi') {
      const labels = splitLabels(raw, field.values.map((option) => option.label))
      if (labels === 'ambiguous') return { error: `${field.title} could be read more than one way` }
      if (!labels) return { error: `${field.title} isn't one of its options` }
      if (labels.length < field.minItems) return { error: `${field.title} needs at least ${field.minItems} choices` }
      if (field.maxItems !== undefined && labels.length > field.maxItems) return { error: `${field.title} takes at most ${field.maxItems} ${field.maxItems === 1 ? 'choice' : 'choices'}` }
      content[field.name] = labels.map((label) => value(label))
    } else content[field.name] = raw
  }
  return { content }
}

const elicited = (action: 'accept' | 'decline' | 'cancel', content: unknown = null, meta: unknown = null) => ({ action, content, _meta: meta })

/** Codex's reply to an answer; undefined when the answer doesn't fit the request. */
export function codexReply(request: RpcRequest, answer: ChatAnswer): CodexReply | undefined {
  const params = record(request.params)
  if (request.method === QUESTION) {
    const questions = inputQuestions(params.questions)
    // A question dismissed on the island or phone arrives as a denial.
    if (answer.kind === 'approval') return answer.decision === 'deny'
      ? { result: { answers: Object.fromEntries(questions.map(({ id }) => [id, { answers: [] }])) }, stored: { kind: 'cancelled', reason: 'Dismissed' } }
      : undefined
    const values = questions.map(({ id, question }) => {
      const raw = answer.answers[question.question] ?? answer.answers[id]
      // A secret is sent exactly as typed.
      const value = question.secret ? raw || undefined : raw?.trim()
      return value && (!question.optionsOnly || question.options.some((option) => option.label === value)) ? value : undefined
    })
    if (values.some((value) => value === undefined)) return undefined
    return {
      result: { answers: Object.fromEntries(questions.map(({ id }, index) => [id, { answers: [values[index]] }])) },
      stored: { kind: 'question', answers: Object.fromEntries(questions.map(({ question }, index) => [question.question, question.secret ? HIDDEN_ANSWER : values[index]!])) },
    }
  }
  if (request.method === ELICITATION) {
    const asked = elicitation(params)
    if (!asked) return undefined
    const form = asked.kind === 'form' && asked.fields.length ? asked : undefined
    if (answer.kind === 'approval' && answer.decision === 'deny') return { result: elicited('decline'), stored: form ? { kind: 'cancelled', reason: 'Declined' } : answer }
    if (form) {
      if (answer.kind !== 'question') return undefined
      const filled = formContent(form.fields, answer.answers)
      if ('error' in filled) return { result: elicited('decline'), stored: { kind: 'cancelled', reason: filled.error }, notice: `${filled.error}, so the ${form.server} form was declined.` }
      return { result: elicited('accept', filled.content), stored: { kind: 'question', answers: answer.answers } }
    }
    if (answer.kind !== 'approval') return undefined
    const remember = answer.decision === 'allow_always' && asked.kind === 'approval' ? asked.persist : undefined
    return {
      result: elicited('accept', asked.kind === 'form' ? {} : null, remember ? { persist: remember } : null),
      stored: remember ? answer : { ...answer, decision: 'allow' },
    }
  }
  if (answer.kind !== 'approval') return undefined
  if (request.method === PERMISSIONS) {
    const permissions = parsePermissions(params.permissions) ?? {}
    return {
      result: {
        permissions: answer.decision !== 'deny' ? {
          ...(permissions.network ? { network: permissions.network } : {}),
          ...(permissions.fileSystem ? { fileSystem: permissions.fileSystem } : {}),
        } : {},
        scope: answer.decision === 'allow_always' ? 'session' : 'turn',
      },
      stored: answer,
    }
  }
  if (answer.decision === 'deny') return { result: { decision: 'decline' }, stored: answer }
  const always = answer.decision === 'allow_always' ? request.method === COMMAND ? commandAlways(params) : { decision: 'acceptForSession' } : undefined
  // An "always" Codex doesn't offer (say, from the island) runs once.
  return { result: { decision: always?.decision ?? 'accept' }, stored: always ? answer : { ...answer, decision: 'allow' } }
}

/** The reply when the chat won't ask: cancelled (interrupt, close), or declined in a quick answer, as Claude's quick answers decline. */
export function codexDismissal(request: RpcRequest, declined: boolean): unknown {
  if (request.method === QUESTION) return declined
    ? { answers: Object.fromEntries(inputQuestions(record(request.params).questions).map(({ id }) => [id, { answers: [] }])) }
    : { answers: {} }
  if (request.method === PERMISSIONS) return { permissions: {}, scope: 'turn' }
  if (request.method === ELICITATION) return elicited(declined ? 'decline' : 'cancel')
  return { decision: declined ? 'decline' : 'cancel' }
}
