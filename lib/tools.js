/**
 * The in-process MCP server that serves harness tools to Claude.
 *
 * Claude Code's built-in tools are switched off, so this server is the only
 * thing it can call. Schemas go on the wire verbatim: the Agent SDK's own
 * `createSdkMcpServer` accepts only Zod, and a JSON Schema → Zod → JSON Schema
 * round trip is lossy below the top level.
 *
 * @module dsh-claude-native/tools
 */

import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { createHash } from 'node:crypto'
import { offloadedImagePlaceholder } from './history.js'
import { withResolvers } from './util.js'

/** Server name; it also forms the prefix Claude reports calls under. */
export const SERVER_NAME = 'harness'
export const PREFIX = `mcp__${SERVER_NAME}__`

/** Claude's MCP call carries the originating `tool_use` id in this extension field. */
const TOOL_USE_ID_META = 'claudecode/toolUseId'

/**
 * The MCP-visible name of a harness tool.
 *
 * @param {string} name - harness tool name.
 * @returns {string} a name that fits MCP's 64-character limit and charset.
 */
export function shortName(name) {
  const limit = 64 - PREFIX.length
  if (name.length <= limit && /^[a-zA-Z0-9_-]+$/.test(name)) return name
  const digest = createHash('sha256').update(name).digest('hex').slice(0, 10)
  return `${name.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, limit - 11)}_${digest}`
}

/** The harness name for a name Claude reported, or undefined when not offered. */
export function originalName(reported, tools) {
  for (const tool of tools) {
    if (PREFIX + shortName(tool.name) === reported) return tool.name
    // Claude reports the name the model used. `toolAliases` lets the model call
    // a tool by its harness name, and Claude Code resolves it and dispatches
    // the MCP call — but the assistant message still carries the bare name.
    // Recognizing only the prefixed form would skip the call here while Claude
    // Code parks inside the MCP handler waiting for an answer that never comes.
    if (reported === tool.name) return tool.name
  }
  return undefined
}

/**
 * Coerce stringified JSON-schema scalar/compound values to the types declared
 * by a harness tool.
 *
 * Claude occasionally emits `{"timeoutMs":"900000"}` for a schema that says
 * `number` (especially in long sessions). The harness validates tool input
 * against the same JSON schema, so passing such strings through turns a
 * model quirk into a harness `invalid arguments` failure. Only string values
 * whose schema demands a non-string JSON type are coerced; strings declared as
 * strings and values that do not parse unambiguously are left untouched.
 *
 * @param {unknown} value - tool input or a nested schema value.
 * @param {any} schema - JSON schema describing the value.
 * @returns {unknown} a value with safe coercions applied.
 */
export function coerceToolInput(value, schema) {
  if (schema === null || typeof schema !== 'object') return value

  if (Array.isArray(schema.allOf) && schema.allOf.length > 0) {
    let current = value
    for (const part of schema.allOf) current = coerceToolInput(current, part)
    if (schema.properties === undefined && schema.items === undefined && schema.type === undefined && schema.anyOf === undefined && schema.oneOf === undefined) {
      return current
    }
    const { allOf: _allOf, ...rest } = schema
    return coerceToolInput(current, rest)
  }

  const branches = Array.isArray(schema.anyOf)
    ? schema.anyOf
    : Array.isArray(schema.oneOf)
      ? schema.oneOf
      : undefined
  if (branches !== undefined && schema.type === undefined) {
    for (const branch of branches) {
      const candidate = coerceToolInput(value, branch)
      if (candidate !== value) return candidate
    }
    return value
  }

  if (typeof value === 'string') {
    const types = new Set(
      (Array.isArray(schema.type) ? schema.type : [schema.type]).filter((type) => typeof type === 'string'),
    )
    // A value valid as a declared string must stay untouched (the union
    // author explicitly allowed strings).
    if (types.has('string')) return value

    if (types.has('boolean')) {
      const normalized = value.trim().toLowerCase()
      if (normalized === 'true') return true
      if (normalized === 'false') return false
    }
    if (types.has('number') || types.has('integer')) {
      const normalized = value.trim()
      if (normalized !== '' && /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(normalized)) {
        const number = Number(normalized)
        if (Number.isFinite(number) && (!types.has('integer') || Number.isInteger(number))) return number
      }
    }
    if (types.has('null') && value.trim() === 'null') return null
    if (types.has('object') || types.has('array')) {
      try {
        const parsed = JSON.parse(value)
        if (types.has('array') && Array.isArray(parsed)) {
          return schema.items !== undefined ? parsed.map((item) => coerceToolInput(item, schema.items)) : parsed
        }
        if (types.has('object') && parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
          return coerceToolInput(parsed, schema)
        }
      } catch {
        // Not JSON; leave the model's value for harness validation to report.
      }
    }
    return value
  }

  if (Array.isArray(value)) {
    if (schema.items === undefined) return value
    let changed = false
    const next = value.map((item) => {
      const result = coerceToolInput(item, schema.items)
      if (result !== item) changed = true
      return result
    })
    return changed ? next : value
  }

  if (value !== null && typeof value === 'object' && schema.properties !== undefined && typeof schema.properties === 'object') {
    let changed = false
    const next = { ...value }
    for (const [key, propertySchema] of Object.entries(schema.properties)) {
      if (!(key in next)) continue
      const result = coerceToolInput(next[key], propertySchema)
      if (result !== next[key]) {
        next[key] = result
        changed = true
      }
    }
    if (schema.additionalProperties !== undefined && typeof schema.additionalProperties === 'object') {
      for (const key of Object.keys(next)) {
        if (Object.prototype.hasOwnProperty.call(schema.properties, key)) continue
        const result = coerceToolInput(next[key], schema.additionalProperties)
        if (result !== next[key]) {
          next[key] = result
          changed = true
        }
      }
    }
    return changed ? next : value
  }

  return value
}

/**
 * Tool calls Claude made whose results the harness has not produced yet.
 *
 * Two orderings are possible and both happen: the harness may answer a call
 * before Claude has dispatched it, or Claude may dispatch it before the answer
 * exists. Delivery and waiting are therefore decoupled by {@link call} and
 * {@link resolve}; whichever arrives second finds the other.
 */
export class PendingTools {
  /**
   * @param {(reported: string) => string} [normalize] - maps an MCP-reported name to the harness name.
   */
  constructor(normalize = (name) => name) {
    /** @type {Map<string, {name: string, result: ReturnType<typeof withResolvers>}>} */
    this.calls = new Map()
    /** @type {string | undefined} */
    this.next = undefined
    this.normalize = normalize
  }

  /** Announce a call the harness is about to be asked to run. */
  expect(id, name) {
    const known = this.calls.get(id)
    if (known === undefined) {
      this.calls.set(id, { name, result: withResolvers() })
      return
    }
    if (known.name !== name) throw new Error(`mismatched Claude tool call ${id}`)
  }

  /** Remember the id from the PreToolUse hook, which runs just before the MCP handler. */
  before(id, name) {
    this.expect(id, this.normalize(name))
    this.next = id
  }

  /**
   * Wait for the harness's answer. Called from inside the MCP handler, so this
   * promise is what keeps the Claude turn parked.
   *
   * @param {string} name - harness tool name.
   * @param {string | undefined} metaId - id from the MCP request's `_meta`, when present.
   * @returns {Promise<{content: object[], isError?: boolean}>} MCP result.
   */
  async call(name, metaId) {
    // The request's own id wins when Claude Code provides it: it is the exact
    // call this handler answers. The PreToolUse slot is the fallback for builds
    // that do not forward the extension field.
    const id = metaId ?? this.next
    this.next = undefined
    if (id === undefined) throw new Error('Claude invoked a harness tool without its tool_use id')
    this.expect(id, name)
    const call = this.calls.get(id)
    const result = await call.result.promise
    this.calls.delete(id)
    return result
  }

  /** Hand one result back to the waiting handler. */
  resolve(id, result) {
    const call = this.calls.get(id)
    if (call === undefined) throw new Error(`no waiting Claude tool call ${id}`)
    call.result.resolve(result)
  }

  /** Answer every parked handler, then forget everything. */
  clear() {
    for (const call of this.calls.values()) {
      call.result.resolve({ content: [{ type: 'text', text: 'Cancelled by the user.' }], isError: true })
    }
    this.calls.clear()
    this.next = undefined
  }

  /** Whether anything is waiting for the harness. */
  get busy() {
    return this.calls.size > 0
  }
}

/**
 * Build the MCP server for one Claude process.
 *
 * @param {readonly {name: string, description?: string, parameters: object}[]} tools - harness tools.
 * @param {PendingTools} pending - shared call registry.
 * @returns {{config: object, dshName: (reported: string) => string}} SDK MCP server config.
 */
export function createToolServer(tools, pending) {
  const byName = new Map()
  for (const tool of tools) {
    const schema = tool.parameters
    if (schema === undefined || schema === null || schema.type !== 'object') {
      throw new Error(
        `tool "${tool.name}" has a ${String(schema?.type ?? 'missing')} parameter schema; MCP requires an object schema`,
      )
    }
    byName.set(shortName(tool.name), tool)
  }

  const server = new Server({ name: SERVER_NAME, version: '1.0.0' }, { capabilities: { tools: {} } })
  const byShort = new Map(tools.map((tool) => [shortName(tool.name), tool.name]))
  server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: tools.map((tool) => ({
      name: shortName(tool.name),
      description: (tool.description ?? '').slice(0, 2048),
      inputSchema: tool.parameters,
      // Claude serializes tools it cannot prove are read-only. That is required
      // here: the PreToolUse hook remembers one id at a time.
      annotations: { readOnlyHint: false },
      _meta: { 'anthropic/alwaysLoad': true, 'anthropic/maxResultSizeChars': 500_000 },
    })),
  }))
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const tool = byName.get(request.params.name)
    if (tool === undefined) throw new Error(`Harness does not offer tool "${request.params.name}"`)
    const metaId = request.params._meta?.[TOOL_USE_ID_META]
    return pending.call(tool.name, typeof metaId === 'string' ? metaId : undefined)
  })

  return {
    config: { type: 'sdk', name: SERVER_NAME, instance: server },
    dshName(reported) {
      const stripped = reported.startsWith(PREFIX) ? reported.slice(PREFIX.length) : reported
      return byShort.get(stripped) ?? stripped
    },
  }
}

/**
 * SDK hooks that hand the tool_use id to the MCP handler.
 *
 * The MCP `tools/call` handler cannot see the id on every Claude Code build;
 * `PreToolUse` can. `disableAllHooks` in the settings layer only disables hooks
 * read from settings files, not these SDK-owned callbacks.
 *
 * @param {PendingTools} pending - shared call registry.
 * @returns {object} `Options['hooks']`.
 */
export function toolHooks(pending) {
  return {
    PreToolUse: [
      {
        hooks: [
          async (input) => {
            if (input.hook_event_name === 'PreToolUse') pending.before(input.tool_use_id, input.tool_name)
            return {}
          },
        ],
      },
    ],
  }
}

/**
 * Convert one harness tool result into MCP content.
 *
 * @param {{content: object[], isError?: boolean}} result - collected DSH result.
 * @param {(attachment: any) => Promise<{mediaType: string, data: Uint8Array} | undefined>} [readImage]
 *        resolves image bytes for MCP's image content.
 * @returns {Promise<{content: object[], isError?: boolean}>} MCP call result.
 */
export async function mcpResult(result, readImage) {
  const content = []
  for (const block of result.content ?? []) {
    if (block.type === 'text') {
      content.push({ type: 'text', text: block.text })
      continue
    }
    if (block.type === 'image' && block.offloaded === true) {
      content.push({ type: 'text', text: offloadedImagePlaceholder(block.attachment) })
      continue
    }
    if (block.type === 'image' && readImage !== undefined) {
      const image = await readImage(block.attachment)
      if (image !== undefined) {
        content.push({
          type: 'image',
          data: Buffer.from(image.data).toString('base64'),
          mimeType: image.mediaType,
        })
        continue
      }
    }
    content.push({ type: 'text', text: '[image result]' })
  }
  if (content.length === 0) content.push({ type: 'text', text: '(no output)' })
  return { content, ...(result.isError === true ? { isError: true } : {}) }
}
