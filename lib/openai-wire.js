/**
 * OpenAI Chat Completions wire translation for the Claude Native provider.
 *
 * The provider's child process is hidden from host-level request middleware:
 * `Claude Code` owns its own HTTP client. To let any DSH plugin that intercepts
 * `llm/stream` or `globalThis.fetch` (context managers, compaction plugins,
 * logging, routing) see and rewrite the conversation, the adapter exposes the
 * whole request as standard OpenAI Chat Completions on a loopback endpoint and
 * drives `Claude Code` from the possibly-rewritten request.
 *
 * DSH message boundaries are preserved one-to-one on non-system roles, except
 * that tool-result images ride in a synthetic following user message: some
 * middleware (notably billion-context) reduces non-text parts on tool/assistant
 * messages to text but preserves user-message parts. The local wire server
 * moves those images back into the tool message before Claude Code sees them.
 * The small HTML-comment markers carry non-standard DSH metadata (ambient
 * source kind/form, assistant provider, tool error flag) through standard wire
 * representations and are removed before the prompt reaches Claude Code. Messages
 * rewritten by middleware simply lack markers and are treated as ordinary
 * context.
 *
 * @module dsh-claude-native/openai-wire
 */

import { createHash, randomUUID } from 'node:crypto'
import { constants as bufferConstants } from 'node:buffer'
import { llmError } from './errors.js'
import { offloadedImagePlaceholder, stripAddressTags } from './history.js'
import { abortError } from './session.js'

const MARKER_RE = /<!--dsh-(meta|msg):([A-Za-z0-9_-]+)-->/g
const TOOL_IMAGE_MARKER_RE = /<!--dsh-tool-image:([A-Za-z0-9_-]+)-->/g
/** Leave ample headroom below V8's single-string cap for JSON frames/engine details. */
const WIRE_JSON_LIMIT = Math.max(1, (bufferConstants.MAX_STRING_LENGTH ?? 0x1fffffe8) - 8 * 1024 * 1024)
/** Conservative bound on the text placeholder that replaces one omitted image part. */
const OFFLOADED_PLACEHOLDER_LENGTH = 1024

function encodeMarker(tag, value) {
  return `<!--dsh-${tag}:${Buffer.from(JSON.stringify(value), 'utf8').toString('base64url')}-->`
}

function decodeMarker(tag, encoded) {
  try {
    const value = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'))
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : undefined
  } catch {
    return undefined
  }
}

/**
 * Middleware such as billion-context preserves non-text parts on user
 * messages but reduces image_url parts on assistant/tool messages to text.
 * Tool-result images therefore travel in a synthetic user message directly
 * after the tool message; this marker lets the local wire server move them
 * back into the tool result before Claude sees the request.
 */
function encodeToolImageMarker(toolCallId) {
  const encoded = Buffer.from(JSON.stringify({ id: String(toolCallId ?? '') }), 'utf8').toString('base64url')
  return `<!--dsh-tool-image:${encoded}-->`
}

function decodeToolImageMarker(encoded) {
  try {
    const value = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'))
    return value !== null && typeof value === 'object' ? String(value.id ?? '') : undefined
  } catch {
    return undefined
  }
}

/**
 * Strip DSH transport markers from one text value.
 * @returns {{text: string, markers: {tag: 'meta'|'msg', value: object}[]}}
 */
function stripMarkers(text) {
  const markers = []
  const cleaned = String(text ?? '').replace(MARKER_RE, (_match, tag, encoded) => {
    const value = decodeMarker(tag, encoded)
    if (value !== undefined) markers.push({ tag, value })
    return ''
  })
  return { text: cleaned, markers }
}

function hasMarkerValue(value) {
  return value !== undefined && value !== null && value !== ''
}

function messageMarkers(message) {
  const meta = {}
  const all = []
  const content = message?.content
  if (typeof content === 'string') {
    const stripped = stripMarkers(content)
    all.push(...stripped.markers)
  } else if (Array.isArray(content)) {
    for (const part of content) {
      if (part?.type === 'text' && typeof part.text === 'string') {
        all.push(...stripMarkers(part.text).markers)
      }
    }
  }
  for (const marker of all) {
    if (marker.tag === 'meta') {
      for (const [key, value] of Object.entries(marker.value)) {
        if (hasMarkerValue(value)) meta[key] = value
      }
    }
  }
  const msgMarkers = all.filter((marker) => marker.tag === 'msg').map((marker) => marker.value)
  return { meta, msgMarkers }
}

function appendMarker(content, marker) {
  if (typeof content === 'string') return `${content}${marker}`
  if (Array.isArray(content)) return [...content, { type: 'text', text: marker }]
  return marker
}

function insideAttachment(data, mediaType = 'image/png') {
  const digest = createHash('sha256').update(data).digest('hex')
  return {
    attachmentId: `inline:${digest}`,
    mediaType,
    data,
    name: 'inline image',
    bytes: Buffer.byteLength(data, 'base64'),
  }
}

function textBlock(text) {
  return { type: 'text', text }
}

async function readWireImage(attachment, readImage) {
  if (readImage === undefined) return undefined
  try {
    const image = await readImage(attachment)
    if (image === undefined || image === null) return undefined
    return {
      mediaType: image.mediaType ?? attachment?.mediaType ?? 'image/png',
      data: Buffer.isBuffer(image.data) || image.data instanceof Uint8Array
        ? Buffer.from(image.data).toString('base64')
        : String(image.data),
    }
  } catch {
    return undefined
  }
}

async function imagePart(block, readImage) {
  const attachment = block?.attachment
  if (block?.offloaded === true) {
    return { type: 'text', text: offloadedImagePlaceholder(attachment) }
  }
  const image = await readWireImage(attachment, readImage)
  if (image === undefined) return { type: 'text', text: `[image: ${attachment?.name ?? 'attachment'}]` }
  return {
    type: 'image_url',
    image_url: { url: `data:${image.mediaType};base64,${image.data}` },
  }
}

function blockTextTag(block) {
  if (block.type === 'file') {
    return `[file: ${block.attachment?.name ?? 'attachment'} (${block.attachment?.bytes ?? 0} bytes)]`
  }
  if (block.type === 'tool-call') {
    return `<tool-call id="${block.id}" name="${block.name}">\n${block.arguments ?? '{}'}\n</tool-call>`
  }
  if (block.type === 'tool-addition' || block.type === 'tool-removal') {
    const name = String(block.toolName ?? block.name ?? '').replace(/[^a-zA-Z0-9_.:-]/g, '_')
    return `<${block.type} name="${name}" />`
  }
  return `[${block.type ?? 'unknown'}]`
}

async function serializeUserContent(content, readImage) {
  if (typeof content === 'string') return content
  const blocks = Array.isArray(content) ? content : []
  const parts = []
  for (const block of blocks) {
    if (block?.type === 'text') {
      parts.push({ type: 'text', text: typeof block.text === 'string' ? block.text : String(block.text ?? '') })
    } else if (block?.type === 'image') {
      parts.push(await imagePart(block, readImage))
    } else if (block?.type === 'file' || block?.type === 'tool-addition' || block?.type === 'tool-removal') {
      parts.push({ type: 'text', text: blockTextTag(block) })
    } else if (block?.type === 'tool-call') {
      parts.push({ type: 'text', text: blockTextTag(block) })
    } else if (block !== undefined && block !== null) {
      // Preserve an unknown content block for middleware and the server.
      parts.push({ type: 'text', text: blockTextTag(block) })
    }
  }
  if (parts.length === 0) return ''
  if (parts.length === 1 && parts[0].type === 'text') return parts[0].text
  if (parts.every((part) => part.type === 'text')) return parts.map((part) => part.text).join('\n\n')
  return parts
}

async function serializeToolContent(content, readImage) {
  if (typeof content === 'string') return content
  const blocks = Array.isArray(content) ? content : []
  const parts = []
  const images = []
  for (const block of blocks) {
    if (block?.type === 'text') {
      parts.push({ type: 'text', text: typeof block.text === 'string' ? block.text : String(block.text ?? '') })
    } else if (block?.type === 'image') {
      const part = await imagePart(block, readImage)
      if (part.type === 'image_url') images.push(part)
      else parts.push(part)
    } else if (block?.type === 'file' || block?.type === 'tool-addition' || block?.type === 'tool-removal' || block?.type === 'tool-call') {
      parts.push({ type: 'text', text: blockTextTag(block) })
    } else if (block !== undefined && block !== null) {
      parts.push({ type: 'text', text: blockTextTag(block) })
    }
  }
  const text = parts.length === 1
    ? parts[0].text
    : parts.map((part) => part.text).join('\n\n')
  return images.length === 0 ? text : { content: text, images }
}

async function serializeSystemOrDeveloper(message, readImage) {
  // System/developer content is normally text. Keep a standard parts array
  // when an image or file appears so nothing is silently discarded.
  const content = message.content
  if (typeof content === 'string') return { role: message.role, content }
  const parts = []
  for (const block of Array.isArray(content) ? content : []) {
    if (block?.type === 'text') {
      parts.push({ type: 'text', text: typeof block.text === 'string' ? block.text : String(block.text ?? '') })
    } else if (block?.type === 'image') {
      parts.push(await imagePart(block, readImage))
    } else if (block !== undefined && block !== null) {
      parts.push({ type: 'text', text: blockTextTag(block) })
    }
  }
  const value = parts.length === 1 && parts[0].type === 'text'
    ? parts[0].text
    : parts.every((part) => part.type === 'text')
      ? parts.map((part) => part.text).join('\n\n')
      : parts
  return { role: message.role, content: value }
}

async function serializeNonSystem(message, readImage) {
  if (message === null || typeof message !== 'object') return []
  if (message.role === 'user') {
    let content = await serializeUserContent(message.content, readImage)
    // DSH user messages carry their source metadata as a marker; middleware
    // may append synthetic user messages (for example a compaction nudge),
    // which have no marker and must not become part of the durable record.
    const marker = {}
    const source = message.source
    if (typeof source?.kind === 'string' && source.kind.length > 0) marker.k = source.kind
    if (typeof source?.form === 'string' && source.form.length > 0) marker.f = source.form
    if (typeof source?.slot === 'string' && source.slot.length > 0) marker.slot = source.slot
    if (Object.keys(marker).length > 0) content = appendMarker(content, encodeMarker('msg', marker))
    return [{ role: 'user', content }]
  }
  if (message.role === 'assistant') {
    const texts = []
    const reasoning = []
    const toolCalls = []
    const blocks = Array.isArray(message.content)
      ? message.content
      : typeof message.content === 'string'
        ? [{ type: 'text', text: message.content }]
        : []
    for (const block of blocks) {
      if (block?.type === 'text') {
        texts.push(typeof block.text === 'string' ? block.text : String(block.text ?? ''))
      } else if (block?.type === 'reasoning') {
        reasoning.push(typeof block.text === 'string' ? block.text : String(block.text ?? ''))
      } else if (block?.type === 'tool-call') {
        const args = typeof block.arguments === 'string'
          ? block.arguments
          : JSON.stringify(block.arguments ?? {})
        toolCalls.push({
          id: String(block.id ?? ''),
          type: 'function',
          function: {
            name: String(block.name ?? ''),
            arguments: args,
          },
        })
      } else if (block?.type === 'image') {
        texts.push(blockTextTag(block))
      } else if (block !== undefined && block !== null) {
        texts.push(blockTextTag(block))
      }
    }
    const marker = {}
    if (typeof message.source?.provider === 'string' && message.source.provider.length > 0) {
      marker.p = message.source.provider
    }
    let content = texts.join('\n\n')
    if (Object.keys(marker).length > 0) content = appendMarker(content, encodeMarker('msg', marker))
    const wire = { role: 'assistant' }
    if (content.length > 0 || toolCalls.length === 0) wire.content = content
    else wire.content = null
    if (reasoning.length > 0) wire.reasoning_content = reasoning.join('')
    if (toolCalls.length > 0) wire.tool_calls = toolCalls
    return [wire]
  }
  if (message.role === 'tool') {
    const serialized = await serializeToolContent(message.content, readImage)
    let content = typeof serialized === 'string' ? serialized : serialized.content
    if (message.isError === true) content = appendMarker(content, encodeMarker('msg', { e: 1 }))
    const toolMessage = {
      role: 'tool',
      tool_call_id: String(message.toolCallId ?? ''),
      content,
    }
    if (typeof serialized === 'string' || serialized.images.length === 0) return [toolMessage]
    const imageMessage = {
      role: 'user',
      content: [
        { type: 'text', text: encodeToolImageMarker(message.toolCallId) },
        ...serialized.images,
      ],
    }
    return [toolMessage, imageMessage]
  }
  // Unknown non-system role: keep its text visible instead of dropping it.
  const content = await serializeUserContent(message.content, readImage)
  return [{ role: 'user', content }]
}

function wireTools(tools) {
  if (!Array.isArray(tools) || tools.length === 0) return undefined
  return tools.map((tool) => ({
    type: 'function',
    function: {
      name: String(tool?.name ?? ''),
      ...(typeof tool?.description === 'string' ? { description: tool.description } : {}),
      parameters: tool?.parameters ?? { type: 'object', properties: {} },
    },
    ...(tool?.deferLoading === true ? { deferLoading: true } : {}),
  }))
}

/**
 * Serialize DSH `GenerateOptions` into a standard OpenAI Chat Completions
 * request. All non-system DSH messages become exactly one OpenAI message, in
 * the same order, so role-slot companders can align the wire to the DSH
 * session. System/developer messages are moved to the leading slot because
 * OpenAI-compatible middleware only permits them before conversation turns.
 *
 * @param {any} options - DSH GenerateOptions.
 * @param {(attachment: any) => Promise<any>} [readImage] - image resolver.
 * @returns {Promise<{body: object, headers: Record<string, string>}>}
 */
export async function buildWireRequest(options, readImage) {
  const messages = Array.isArray(options?.messages) ? options.messages : []
  const leading = []
  const rest = []
  if (typeof options?.system === 'string' && options.system.length > 0) {
    leading.push({ role: 'system', content: options.system })
  }
  for (const message of messages) {
    if (message?.role === 'system' || message?.role === 'developer') leading.push(message)
    else rest.push(message)
  }
  const meta = {}
  if (options?.sessionId !== undefined && options.sessionId !== null) meta.s = String(options.sessionId)
  if (options?.purpose !== undefined && options.purpose !== null) meta.u = String(options.purpose)
  if (typeof options?.model === 'string' && options.model.length > 0) meta.m = options.model
  if (typeof options?.reasoningEffort === 'string' && options.reasoningEffort.length > 0) meta.e = options.reasoningEffort
  if (typeof options?.provider === 'string' && options.provider.length > 0) meta.p = options.provider
  if (options?.toolHistory !== undefined && options.toolHistory !== null) meta.th = options.toolHistory
  const metaMarker = Object.keys(meta).length > 0 ? encodeMarker('meta', meta) : undefined
  const wireMessages = []
  if (leading.length === 0 && metaMarker !== undefined) leading.push({ role: 'system', content: '' })
  for (let index = 0; index < leading.length; index++) {
    const wire = await serializeSystemOrDeveloper(leading[index], readImage)
    if (index === 0 && metaMarker !== undefined) wire.content = appendMarker(wire.content, metaMarker)
    wireMessages.push(wire)
  }
  for (const message of rest) {
    for (const wire of await serializeNonSystem(message, readImage)) {
      if (wire !== undefined) wireMessages.push(wire)
    }
  }
  const body = {
    model: String(options?.model ?? ''),
    messages: wireMessages,
    stream: true,
    stream_options: { include_usage: true },
  }
  if (typeof options?.reasoningEffort === 'string' && options.reasoningEffort.length > 0) {
    body.reasoning_effort = options.reasoningEffort
  }
  if (typeof options?.temperature === 'number') body.temperature = options.temperature
  if (typeof options?.maxTokens === 'number') body.max_tokens = options.maxTokens
  if (Array.isArray(options?.stop) && options.stop.length > 0) body.stop = options.stop
  const tools = wireTools(options?.tools)
  if (tools !== undefined) body.tools = tools
  if (options?.toolHistory !== undefined) body.tool_history = options.toolHistory
  if (options?.sessionId !== undefined && options.sessionId !== null) body.user = String(options.sessionId)
  const headers = {
    'content-type': 'application/json',
    'x-dsh-session-id': options?.sessionId === undefined || options.sessionId === null ? '' : String(options.sessionId),
    'x-dsh-purpose': options?.purpose === undefined || options.purpose === null ? '' : String(options.purpose),
    'x-dsh-model': typeof options?.model === 'string' ? options.model : '',
    'x-dsh-reasoning-effort': typeof options?.reasoningEffort === 'string' ? options.reasoningEffort : '',
    'x-dsh-provider': typeof options?.provider === 'string' ? options.provider : '',
  }
  return { body, headers }
}

/** True for strings JSON.stringify emits verbatim between its quotes. */
const JSON_SAFE_ASCII = /^[\x20-\x21\x23-\x5b\x5d-\x7e]*(?![\s\S])/

/**
 * Length in UTF-16 code units of JSON.stringify(value) for a string, without
 * materializing the escaped copy. Large base64 image URLs take the fast path.
 * @param {string} value
 * @returns {number}
 */
function jsonStringLength(value) {
  if (JSON_SAFE_ASCII.test(value)) return value.length + 2
  let length = 2
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index)
    if (code === 0x22 || code === 0x5c) {
      length += 2
    } else if (code < 0x20) {
      length += code === 0x08 || code === 0x09 || code === 0x0a || code === 0x0c || code === 0x0d ? 2 : 6
    } else if (code >= 0xd800 && code <= 0xdbff) {
      const next = index + 1 < value.length ? value.charCodeAt(index + 1) : 0
      if (next >= 0xdc00 && next <= 0xdfff) {
        length += 2
        index += 1
      } else {
        // Well-formed JSON.stringify escapes lone surrogates.
        length += 6
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      length += 6
    } else {
      length += 1
    }
  }
  return length
}

/**
 * Exact length in UTF-16 code units of JSON.stringify(value), without
 * materializing the JSON string. Throws for values JSON.stringify rejects
 * (BigInt, circular objects) before an allocation can fail.
 * @param {unknown} value
 * @returns {number}
 */
function jsonValueLength(value) {
  if (value === null) return 4
  const type = typeof value
  if (type === 'string') return jsonStringLength(value)
  if (type === 'number') return Number.isFinite(value) ? String(value).length : 4
  if (type === 'boolean') return value ? 4 : 5
  if (type === 'bigint') throw new TypeError('Do not know how to serialize a BigInt')
  if (type !== 'object') return 0
  if (Array.isArray(value)) {
    let total = 2
    for (let index = 0; index < value.length; index++) {
      if (index > 0) total += 1
      const item = value[index]
      const itemType = typeof item
      total += item === undefined || itemType === 'function' || itemType === 'symbol' ? 4 : jsonValueLength(item)
    }
    return total
  }
  let total = 2
  let first = true
  for (const key of Object.keys(value)) {
    const item = value[key]
    const itemType = typeof item
    if (item === undefined || itemType === 'function' || itemType === 'symbol') continue
    if (!first) total += 1
    first = false
    total += jsonStringLength(key) + 1 + jsonValueLength(item)
  }
  return total
}

/**
 * Count the oldest offloadable wire images needed to bring a body under the
 * string limit. The host image-offload projection only omits input images in
 * user/tool messages; system/developer images are not eligible. Wire message
 * order matches their chronological order (tool-result images ride in the
 * synthetic user message directly after their tool message).
 * @param {{messages?: unknown}} body
 * @param {number} excess - code units that must be removed.
 * @returns {number}
 */
function offloadImageCount(body, excess) {
  let count = 0
  let freed = 0
  const messages = Array.isArray(body?.messages) ? body.messages : []
  for (const message of messages) {
    if (message?.role !== 'user' && message?.role !== 'tool') continue
    if (!Array.isArray(message.content)) continue
    for (const part of message.content) {
      if (part?.type !== 'image_url') continue
      count += 1
      freed += Math.max(0, jsonValueLength(part) - OFFLOADED_PLACEHOLDER_LENGTH)
      if (freed >= excess) return count
    }
  }
  return count
}

/**
 * Serialize a wire request body after checking V8's maximum string length.
 * When the request is too large, fail with `IMAGE_OFFLOAD_REQUIRED` and the
 * count of oldest images the host should permanently omit; the harness
 * records that decision and retries automatically. Without eligible images,
 * fail with a regular `INVALID_REQUEST` instead of throwing `Invalid string
 * length`.
 * @param {object} body - OpenAI Chat Completions request body.
 * @param {number} [maxLength] - maximum serialized UTF-16 length.
 * @returns {string} JSON request body.
 */
export function serializeWireRequestBody(body, maxLength = WIRE_JSON_LIMIT) {
  const length = jsonValueLength(body)
  if (length <= maxLength) return JSON.stringify(body)
  const excess = length - maxLength
  const offloadImages = offloadImageCount(body, excess)
  if (offloadImages > 0) {
    throw llmError(
      `Claude request is too large to serialize (${length} UTF-16 code units; limit ${maxLength}); ${offloadImages} older image(s) must be offloaded.`,
      'IMAGE_OFFLOAD_REQUIRED',
      { offloadImages },
    )
  }
  throw llmError(
    `Claude request cannot be serialized (${length} UTF-16 code units; limit ${maxLength}) and has no remaining images to offload.`,
    'INVALID_REQUEST',
  )
}

function parseDataUrl(url) {
  const match = /^data:([^;,]+)?(;base64)?,(.*)$/s.exec(String(url ?? ''))
  if (match === null) return undefined
  const mediaType = match[1] ?? 'image/png'
  const raw = match[3] ?? ''
  const data = match[2] === ';base64'
    ? raw
    : Buffer.from(decodeURIComponent(raw), 'utf8').toString('base64')
  return { mediaType, data }
}

function stripContentValue(content) {
  const markers = []
  if (typeof content === 'string') {
    const stripped = stripMarkers(content)
    markers.push(...stripped.markers)
    return { content: stripped.text, markers }
  }
  if (!Array.isArray(content)) return { content: content ?? '', markers }
  const parts = []
  for (const part of content) {
    if (part?.type === 'text' && typeof part.text === 'string') {
      const stripped = stripMarkers(part.text)
      markers.push(...stripped.markers)
      if (stripped.text.length > 0 || stripped.markers.length === 0) {
        parts.push({ ...part, text: stripped.text })
      }
    } else if (part !== undefined && part !== null) {
      parts.push(part)
    }
  }
  if (parts.length === 0) return { content: '', markers }
  if (parts.length === 1 && parts[0].type === 'text') return { content: parts[0].text, markers }
  return { content: parts, markers }
}

const DSH_MARKER_RE = /<!--dsh-(?:meta|msg):[A-Za-z0-9_-]+-->/g

/**
 * Drop text that middleware appended after the last DSH marker. The marker is
 * serialized at the end of a DSH message; middleware such as bili appends its
 * compaction nudge to the trailing user message *after* it. Keep everything
 * up to the last marker for durable-history tracking while the full rewritten
 * content still goes to Claude Code for the current turn.
 */
function trimAfterLastMarker(content) {
  if (typeof content === 'string') {
    let cut = -1
    DSH_MARKER_RE.lastIndex = 0
    let match
    while ((match = DSH_MARKER_RE.exec(content)) !== null) cut = match.index
    return cut < 0 ? content : content.slice(0, cut)
  }
  if (!Array.isArray(content)) return content
  let lastPart = -1
  let cut = -1
  for (let i = 0; i < content.length; i++) {
    const part = content[i]
    if (part?.type !== 'text' || typeof part.text !== 'string') continue
    let index = -1
    DSH_MARKER_RE.lastIndex = 0
    let match
    while ((match = DSH_MARKER_RE.exec(part.text)) !== null) index = match.index
    if (index >= 0) { lastPart = i; cut = index }
  }
  if (lastPart < 0) return content
  const trimmedPart = content[lastPart].text.slice(0, cut)
  return [
    ...content.slice(0, lastPart),
    ...(trimmedPart.length > 0 ? [{ ...content[lastPart], text: trimmedPart }] : []),
  ]
}

function blocksFromWireContent(content) {
  const blocks = []
  if (typeof content === 'string') {
    if (content.length > 0) blocks.push(textBlock(content))
    return blocks
  }
  if (!Array.isArray(content)) return blocks
  for (const part of content) {
    if (typeof part === 'string') {
      if (part.length > 0) blocks.push(textBlock(part))
    } else if (part?.type === 'text' && typeof part.text === 'string') {
      if (part.text.length > 0) blocks.push(textBlock(part.text))
    } else if (part?.type === 'image_url' && typeof part.image_url?.url === 'string') {
      const image = parseDataUrl(part.image_url.url)
      if (image !== undefined) blocks.push({ type: 'image', attachment: insideAttachment(image.data, image.mediaType) })
      else blocks.push(textBlock(`[image: ${part.image_url.url}]`))
    } else if (part !== undefined && part !== null) {
      blocks.push(textBlock(JSON.stringify(part)))
    }
  }
  return blocks
}

function extractToolImageMarker(content) {
  let id
  const strip = (value) => value.replace(TOOL_IMAGE_MARKER_RE, (_match, encoded) => {
    if (id === undefined) id = decodeToolImageMarker(encoded)
    return ''
  })
  if (typeof content === 'string') {
    const text = strip(content)
    return { id, content: text.trim().length > 0 ? text : '' }
  }
  if (!Array.isArray(content)) return { id, content }
  const parts = []
  for (const part of content) {
    if (part?.type === 'text' && typeof part.text === 'string') {
      const text = strip(part.text)
      if (text.trim().length > 0) parts.push({ ...part, text })
    } else if (part !== undefined && part !== null) {
      parts.push(part)
    }
  }
  return { id, content: parts }
}

function pickMessageMeta(msgMarkers) {
  const merged = {}
  for (const marker of msgMarkers) {
    for (const [key, value] of Object.entries(marker)) {
      if (key === 'k') {
        if (value === 'user') merged.k = 'user'
        else if (merged.k === undefined || merged.k === 'user') merged.k = value
      } else if (merged[key] === undefined) {
        merged[key] = value
      }
    }
  }
  return merged
}

function sourceFromMeta(meta) {
  if (typeof meta.k !== 'string' && typeof meta.f !== 'string' && typeof meta.slot !== 'string') return undefined
  return {
    ...(typeof meta.k === 'string' && meta.k.length > 0 ? { kind: meta.k } : {}),
    ...(typeof meta.f === 'string' && meta.f.length > 0 ? { form: meta.f } : {}),
    ...(typeof meta.slot === 'string' && meta.slot.length > 0 ? { slot: meta.slot } : {}),
  }
}

function parseTools(tools) {
  if (!Array.isArray(tools)) return []
  const result = []
  for (const tool of tools) {
    const fn = tool?.type === 'function' ? tool.function : tool
    if (fn === null || typeof fn !== 'object') continue
    let parameters = fn.parameters
    if (typeof parameters === 'string') {
      try {
        parameters = JSON.parse(parameters)
      } catch {
        parameters = { type: 'object', properties: {} }
      }
    }
    if (parameters === null || typeof parameters !== 'object') parameters = { type: 'object', properties: {} }
    result.push({
      name: String(fn.name ?? ''),
      description: typeof fn.description === 'string' ? fn.description : '',
      parameters,
      ...(tool?.deferLoading === true || fn?.deferLoading === true ? { deferLoading: true } : {}),
    })
  }
  return result
}

/**
 * Reconstruct DSH `GenerateOptions` from a (possibly middleware-rewritten)
 * OpenAI Chat Completions request.
 *
 * @param {any} body - parsed JSON request body.
 * @param {Record<string, string|string[]|undefined>} [headers] - HTTP headers.
 * @param {AbortSignal} [signal] - abort signal for the core call.
 */
export function wireToDshOptions(body, headers = {}, signal) {
  const headerValue = (name) => {
    const raw = headers[name] ?? headers[name.toLowerCase()]
    if (Array.isArray(raw)) return raw[0]
    return typeof raw === 'string' ? raw : undefined
  }
  const wireMessages = Array.isArray(body?.messages) ? body.messages : []
  const allMeta = {}
  const messages = []
  for (const wire of wireMessages) {
    if (wire === null || typeof wire !== 'object') continue
    const role = wire.role
    const stripped = stripContentValue(wire.content)
    let content = stripped.content
    const metaMarkers = stripped.markers.filter((marker) => marker.tag === 'meta').map((marker) => marker.value)
    const msgMarkers = stripped.markers.filter((marker) => marker.tag === 'msg').map((marker) => marker.value)
    for (const meta of metaMarkers) {
      for (const [key, value] of Object.entries(meta)) {
        if (hasMarkerValue(value)) allMeta[key] = value
      }
    }
    const messageMeta = pickMessageMeta(msgMarkers)
    if (role === 'system' || role === 'developer') {
      const blocks = blocksFromWireContent(content)
      if (blocks.length === 0) continue
      messages.push({ role, content: blocks })
      continue
    }
    if (role === 'user') {
      const toolImage = extractToolImageMarker(content)
      if (toolImage.id !== undefined && toolImage.id.length > 0) {
        const imageBlocks = blocksFromWireContent(toolImage.content)
        const images = imageBlocks.filter((block) => block.type === 'image')
        const rest = imageBlocks.filter((block) => block.type !== 'image')
        const target = messages.findLast((message) =>
          message.role === 'tool' && message.toolCallId === toolImage.id)
        if (target !== undefined && images.length > 0) {
          target.content.push(...images)
          // The carrier is a wire-only message, so whatever text is left on it
          // was put there by middleware. An addressable-message tag alone
          // (billion-context prefixes every message with one) says nothing and
          // is dropped; real text such as a compaction nudge still reaches
          // Claude, flagged so it never enters the history fingerprint.
          const said = rest.some((block) => stripAddressTags(block.text).trim().length > 0)
          if (said) {
            messages.push({ role: 'user', content: rest, synthetic: true })
          }
          continue
        }
        content = toolImage.content
      }
      const blocks = blocksFromWireContent(content)
      if (blocks.length === 0) continue
      const source = sourceFromMeta(messageMeta)
      const trimmed = trimAfterLastMarker(wire.content)
      const tracked = JSON.stringify(trimmed) === JSON.stringify(wire.content)
        ? undefined
        : blocksFromWireContent(stripContentValue(trimmed).content)
      messages.push({
        role: 'user',
        content: blocks,
        ...(source !== undefined ? { source } : {}),
        ...(source !== undefined || messageMeta.g === 1 ? { dshOrigin: true } : {}),
        ...(tracked !== undefined && tracked.length > 0 ? { trackedContent: tracked } : {}),
      })
      continue
    }
    if (role === 'assistant') {
      const blocks = []
      const reasoning = wire.reasoning_content ?? wire.reasoning
      if (typeof reasoning === 'string' && reasoning.length > 0) {
        blocks.push({ type: 'reasoning', text: reasoning })
      }
      blocks.push(...blocksFromWireContent(content))
      const toolCalls = Array.isArray(wire.tool_calls) ? wire.tool_calls : []
      for (const call of toolCalls) {
        if (call === null || typeof call !== 'object') continue
        const fn = call.function ?? call
        const args = typeof fn.arguments === 'string' ? fn.arguments : JSON.stringify(fn.arguments ?? {})
        blocks.push({
          type: 'tool-call',
          id: String(call.id ?? fn.id ?? ''),
          name: String(fn.name ?? call.name ?? ''),
          arguments: args,
        })
      }
      if (blocks.length === 0) continue
      const provider = typeof messageMeta.p === 'string' && messageMeta.p.length > 0
        ? messageMeta.p
        : typeof messageMeta.provider === 'string' && messageMeta.provider.length > 0
          ? messageMeta.provider
          : undefined
      messages.push({
        role: 'assistant',
        content: blocks,
        source: { kind: 'model', ...(provider !== undefined ? { provider } : {}) },
      })
      continue
    }
    if (role === 'tool') {
      const blocks = blocksFromWireContent(content)
      if (blocks.length === 0) blocks.push(textBlock(''))
      messages.push({
        role: 'tool',
        toolCallId: String(wire.tool_call_id ?? wire.toolCallId ?? ''),
        isError: messageMeta.e === 1 || messageMeta.e === true,
        content: blocks,
      })
      continue
    }
    // Unknown role from middleware: keep the text in a user message.
    const blocks = blocksFromWireContent(content)
    if (blocks.length > 0) messages.push({ role: 'user', content: blocks })
  }
  const bodyToolHistory = body?.tool_history !== null && typeof body?.tool_history === 'object'
    ? body.tool_history
    : (allMeta.th !== null && typeof allMeta.th === 'object' ? allMeta.th : undefined)
  const sessionFromHeader = headerValue('x-dsh-session-id')
  const purposeFromHeader = headerValue('x-dsh-purpose')
  const modelFromHeader = headerValue('x-dsh-model')
  const effortFromHeader = headerValue('x-dsh-reasoning-effort')
  const providerFromHeader = headerValue('x-dsh-provider')
  const sessionId = sessionFromHeader || allMeta.s || (typeof body?.user === 'string' ? body.user : undefined)
  const purpose = purposeFromHeader || allMeta.u
  const model = modelFromHeader || (typeof body?.model === 'string' ? body.model : undefined) || allMeta.m || ''
  const reasoningEffort = effortFromHeader || (typeof body?.reasoning_effort === 'string' ? body.reasoning_effort : undefined) || allMeta.e
  const provider = providerFromHeader || allMeta.p || 'claude-native'
  const options = {
    provider,
    model,
    ...(reasoningEffort !== undefined && reasoningEffort !== '' ? { reasoningEffort } : {}),
    messages,
    tools: parseTools(body?.tools),
    ...(bodyToolHistory !== undefined ? { toolHistory: bodyToolHistory } : {}),
    ...(typeof body?.temperature === 'number' ? { temperature: body.temperature } : {}),
    ...(typeof body?.max_tokens === 'number'
      ? { maxTokens: body.max_tokens }
      : typeof body?.max_completion_tokens === 'number' ? { maxTokens: body.max_completion_tokens } : {}),
    ...(Array.isArray(body?.stop) ? { stop: body.stop.map(String) } : {}),
    ...(sessionId !== undefined && sessionId !== '' ? { sessionId } : {}),
    ...(purpose !== undefined && purpose !== '' ? { purpose } : {}),
    ...(signal !== undefined ? { signal } : {}),
  }
  return options
}

function openAiUsage(usage) {
  if (usage === undefined || usage === null) return undefined
  const cached = typeof usage.cacheReadTokens === 'number' ? usage.cacheReadTokens : 0
  const cacheWrite = typeof usage.cacheWriteTokens === 'number' ? usage.cacheWriteTokens : 0
  const input = typeof usage.inputTokens === 'number' ? usage.inputTokens : 0
  const output = typeof usage.outputTokens === 'number' ? usage.outputTokens : 0
  const prompt = input + cached + cacheWrite
  const total = typeof usage.totalTokens === 'number' ? usage.totalTokens : prompt + output
  if (prompt === 0 && output === 0 && total === 0) return undefined
  return {
    prompt_tokens: prompt,
    completion_tokens: output,
    total_tokens: total,
    ...(cached > 0 ? { prompt_tokens_details: { cached_tokens: cached } } : {}),
    ...(typeof usage.reasoningTokens === 'number' && usage.reasoningTokens > 0
      ? { completion_tokens_details: { reasoning_tokens: usage.reasoningTokens } }
      : {}),
  }
}

function dshUsage(usage) {
  if (usage === undefined || usage === null) return undefined
  const prompt = typeof usage.prompt_tokens === 'number' ? usage.prompt_tokens : 0
  const completion = typeof usage.completion_tokens === 'number' ? usage.completion_tokens : 0
  const cached = usage.prompt_tokens_details?.cached_tokens
  const reasoning = usage.completion_tokens_details?.reasoning_tokens
  const cacheRead = typeof cached === 'number' ? cached : 0
  const inputTokens = Math.max(0, prompt - cacheRead)
  const total = typeof usage.total_tokens === 'number' ? usage.total_tokens : prompt + completion
  if (inputTokens === 0 && completion === 0 && total === 0) return undefined
  return {
    inputTokens,
    outputTokens: completion,
    ...(typeof usage.total_tokens === 'number' ? { totalTokens: total } : {}),
    ...(cacheRead > 0 ? { cacheReadTokens: cacheRead } : {}),
    ...(typeof reasoning === 'number' && reasoning > 0 ? { reasoningTokens: reasoning } : {}),
  }
}

/**
 * Encode DSH stream chunks as OpenAI-compatible Server-Sent Events.
 * The encoder is incremental; call `finish()` for the terminal chunk and
 * `[DONE]` sentinel.
 */
export class OpenAiStreamEncoder {
  constructor(model) {
    this.id = `chatcmpl-${randomUUID()}`
    this.created = Math.floor(Date.now() / 1000)
    this.model = model ?? ''
    this.finishReason = null
    this.usage = undefined
    this.blocks = new Map()
    this.toolCalls = new Map()
    this.nextTool = 0
    this.done = false
  }

  #chunk(delta, finishReason = null, extra = {}) {
    return {
      id: this.id,
      object: 'chat.completion.chunk',
      created: this.created,
      model: this.model,
      choices: [{ index: 0, delta, finish_reason: finishReason }],
      ...extra,
    }
  }

  #event(payload) {
    return `data: ${JSON.stringify(payload)}\n\n`
  }

  push(chunk) {
    if (this.done) return ''
    if (chunk.type === 'text-delta') {
      if (typeof chunk.text === 'string' && chunk.text.length > 0) {
        return this.#event(this.#chunk({ content: chunk.text }))
      }
      return ''
    }
    if (chunk.type === 'reasoning-delta') {
      if (typeof chunk.text === 'string' && chunk.text.length > 0) {
        return this.#event(this.#chunk({ reasoning_content: chunk.text }))
      }
      return ''
    }
    if (chunk.type === 'tool-call-delta') {
      const key = chunk.index
      let state = this.toolCalls.get(key)
      if (state === undefined) {
        state = {
          outputIndex: this.nextTool++,
          id: chunk.id,
          name: chunk.name,
          arguments: '',
          started: false,
        }
        this.toolCalls.set(key, state)
      }
      if (chunk.id !== undefined && typeof chunk.id === 'string' && state.id === undefined) state.id = chunk.id
      if (chunk.name !== undefined && typeof chunk.name === 'string' && state.name === undefined) state.name = chunk.name
      const args = typeof chunk.argumentsDelta === 'string' ? chunk.argumentsDelta : ''
      state.arguments += args
      const call = { index: state.outputIndex }
      if (!state.started) {
        call.id = state.id ?? ''
        call.type = 'function'
        call.function = { name: state.name ?? '', arguments: args }
        state.started = true
      } else {
        call.function = { arguments: args }
      }
      return this.#event(this.#chunk({ tool_calls: [call] }))
    }
    if (chunk.type === 'block-end') {
      if (chunk.block?.type === 'tool-call') {
        // Some adapters omit tool-call-delta; synthesize it from block-end.
        const key = chunk.index
        if (!this.toolCalls.has(key)) {
          return this.push({
            type: 'tool-call-delta',
            index: key,
            id: chunk.block.id,
            name: chunk.block.name,
            argumentsDelta: chunk.block.arguments ?? '',
          })
        }
      }
      return ''
    }
    if (chunk.type === 'usage') {
      this.usage = openAiUsage(chunk.usage)
      return ''
    }
    if (chunk.type === 'finish') {
      const reason = chunk.reason?.kind
      this.finishReason = reason === 'tool-calls'
        ? 'tool_calls'
        : reason === 'max-tokens'
          ? 'length'
          : 'stop'
      return ''
    }
    return ''
  }

  finish() {
    if (this.done) return ''
    this.done = true
    const extra = {}
    if (this.usage !== undefined) extra.usage = this.usage
    const final = this.#chunk({}, this.finishReason ?? 'stop', extra)
    return `${this.#event(final)}data: [DONE]\n\n`
  }
}

/**
 * Aggregate DSH chunks into an OpenAI non-streaming Chat Completions response.
 */
export function aggregateChunks(chunks, model) {
  let content = ''
  let reasoning = ''
  let finishReason = 'stop'
  let usage
  const toolCalls = []
  for (const chunk of chunks) {
    if (chunk.type === 'text-delta') content += chunk.text ?? ''
    else if (chunk.type === 'reasoning-delta') reasoning += chunk.text ?? ''
    else if (chunk.type === 'tool-call-delta') {
      let state = toolCalls.find((entry) => entry.index === chunk.index)
      if (state === undefined) {
        state = { index: chunk.index, id: chunk.id, name: chunk.name ?? '', arguments: '' }
        toolCalls.push(state)
      }
      if (chunk.id !== undefined && state.id === undefined) state.id = chunk.id
      if (chunk.name !== undefined && state.name.length === 0) state.name = chunk.name
      state.arguments += chunk.argumentsDelta ?? ''
    } else if (chunk.type === 'block-end' && chunk.block?.type === 'tool-call') {
      let state = toolCalls.find((entry) => entry.index === chunk.index)
      if (state === undefined) {
        state = { index: chunk.index, id: chunk.block.id, name: chunk.block.name, arguments: chunk.block.arguments ?? '' }
        toolCalls.push(state)
      }
    } else if (chunk.type === 'usage') {
      usage = openAiUsage(chunk.usage)
    } else if (chunk.type === 'finish') {
      finishReason = chunk.reason?.kind === 'tool-calls'
        ? 'tool_calls'
        : chunk.reason?.kind === 'max-tokens'
          ? 'length'
          : 'stop'
    }
  }
  const message = {
    role: 'assistant',
    content: content.length > 0 ? content : toolCalls.length > 0 ? null : '',
  }
  if (reasoning.length > 0) message.reasoning_content = reasoning
  if (toolCalls.length > 0) {
    message.tool_calls = toolCalls.map((call) => ({
      id: call.id ?? '',
      type: 'function',
      function: { name: call.name ?? '', arguments: call.arguments ?? '' },
    }))
  }
  return {
    id: `chatcmpl-${randomUUID()}`,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model: model ?? '',
    choices: [{ index: 0, message, finish_reason: finishReason }],
    ...(usage !== undefined ? { usage } : {}),
  }
}

function openAiFinishReason(reason) {
  if (reason === 'tool_calls' || reason === 'tool-calls' || reason === 'function_call') return { kind: 'tool-calls' }
  if (reason === 'length' || reason === 'max_tokens') return { kind: 'max-tokens' }
  return { kind: 'stop' }
}

async function* openAiJsonChunks(response, signal) {
  const text = await response.text()
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    throw llmError(`Claude wire returned invalid JSON: ${text.slice(0, 300)}`, 'PROVIDER_ERROR')
  }
  if (parsed?.error !== undefined) {
    const message = parsed.error?.message ?? String(parsed.error)
    throw llmError(message, typeof parsed.error?.code === 'string' ? parsed.error.code : 'PROVIDER_ERROR')
  }
  const choice = Array.isArray(parsed?.choices) ? parsed.choices[0] : undefined
  const message = choice?.message ?? {}
  let blockIndex = 0
  const reasoning = message.reasoning_content ?? message.reasoning
  if (typeof reasoning === 'string' && reasoning.length > 0) {
    yield { type: 'block-start', index: blockIndex, blockType: 'reasoning' }
    yield { type: 'reasoning-delta', index: blockIndex, text: reasoning }
    yield { type: 'block-end', index: blockIndex, block: { type: 'reasoning', text: reasoning } }
    blockIndex++
  }
  const contentBlocks = blocksFromWireContent(message.content)
  for (const block of contentBlocks) {
    if (block.type === 'text') {
      yield { type: 'block-start', index: blockIndex, blockType: 'text' }
      yield { type: 'text-delta', index: blockIndex, text: block.text }
      yield { type: 'block-end', index: blockIndex, block: block }
      blockIndex++
    } else {
      yield { type: 'block-start', index: blockIndex, blockType: block.type }
      yield { type: 'block-end', index: blockIndex, block }
      blockIndex++
    }
  }
  for (const call of Array.isArray(message.tool_calls) ? message.tool_calls : []) {
    const fn = call.function ?? {}
    const args = typeof fn.arguments === 'string' ? fn.arguments : JSON.stringify(fn.arguments ?? {})
    yield { type: 'block-start', index: blockIndex, blockType: 'tool-call' }
    yield { type: 'tool-call-delta', index: blockIndex, id: String(call.id ?? ''), name: String(fn.name ?? ''), argumentsDelta: args }
    yield { type: 'block-end', index: blockIndex, block: { type: 'tool-call', id: String(call.id ?? ''), name: String(fn.name ?? ''), arguments: args } }
    blockIndex++
  }
  const usage = dshUsage(parsed?.usage)
  if (usage !== undefined) yield { type: 'usage', usage }
  yield { type: 'finish', reason: openAiFinishReason(choice?.finish_reason) }
  if (signal?.aborted === true) throw abortError()
}

async function* openAiSseChunks(response, signal) {
  const reader = response.body?.getReader()
  if (reader === undefined) throw llmError('Claude wire response has no body.', 'PROVIDER_ERROR')
  const decoder = new TextDecoder()
  let buffer = ''
  let blockIndex = 0
  let openKind
  let openIndex
  let openText = ''
  const toolStates = new Map()
  let usage
  let finishReason
  const closeOpen = function* () {
    if (openKind === undefined) return
    yield { type: 'block-end', index: openIndex, block: { type: openKind, text: openText } }
    openKind = undefined
    openIndex = undefined
    openText = ''
  }
  const closeTools = function* () {
    for (const state of toolStates.values()) {
      if (!state.started) {
        yield { type: 'block-start', index: state.index, blockType: 'tool-call' }
        yield {
          type: 'tool-call-delta',
          index: state.index,
          id: state.id ?? '',
          name: state.name ?? '',
          argumentsDelta: state.arguments,
        }
        state.started = true
      }
      yield {
        type: 'block-end',
        index: state.index,
        block: { type: 'tool-call', id: state.id ?? '', name: state.name ?? '', arguments: state.arguments },
      }
    }
    toolStates.clear()
  }
  const ensureOpen = function* (kind) {
    if (openKind === kind) return
    if (openKind !== undefined) yield* closeOpen()
    openKind = kind
    openIndex = blockIndex++
    openText = ''
    yield { type: 'block-start', index: openIndex, blockType: kind }
  }
  try {
    while (true) {
      if (signal?.aborted === true) throw abortError()
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      while (true) {
        const lf = buffer.indexOf('\n\n')
        const crlf = buffer.indexOf('\r\n\r\n')
        let separator
        let separatorLength
        if (lf >= 0 && (crlf < 0 || lf < crlf)) {
          separator = lf
          separatorLength = 2
        } else if (crlf >= 0) {
          separator = crlf
          separatorLength = 4
        } else {
          break
        }
        const event = buffer.slice(0, separator)
        buffer = buffer.slice(separator + separatorLength)
        const dataLines = []
        for (const rawLine of event.split('\n')) {
          const line = rawLine.replace(/\r$/, '')
          if (!line.startsWith('data:')) continue
          const valueLine = line.slice(5).trimStart()
          dataLines.push(valueLine)
        }
        if (dataLines.length === 0) continue
        const data = dataLines.join('\n')
        if (data === '[DONE]') {
          yield* closeOpen()
          yield* closeTools()
          if (usage !== undefined) yield { type: 'usage', usage }
          yield { type: 'finish', reason: finishReason ?? { kind: 'stop' } }
          return
        }
        let parsed
        try {
          parsed = JSON.parse(data)
        } catch {
          continue
        }
        if (parsed?.error !== undefined) {
          const message = parsed.error?.message ?? String(parsed.error)
          throw llmError(message, typeof parsed.error?.code === 'string' ? parsed.error.code : 'PROVIDER_ERROR')
        }
        const usageValue = dshUsage(parsed?.usage)
        if (usageValue !== undefined) usage = usageValue
        const choices = Array.isArray(parsed?.choices) ? parsed.choices : []
        for (const choice of choices) {
          const delta = choice?.delta ?? {}
          const reasoningDelta = delta.reasoning_content ?? delta.reasoning
          if (typeof reasoningDelta === 'string' && reasoningDelta.length > 0) {
            yield* closeTools()
            yield* ensureOpen('reasoning')
            openText += reasoningDelta
            yield { type: 'reasoning-delta', index: openIndex, text: reasoningDelta }
          }
          if (typeof delta.content === 'string' && delta.content.length > 0) {
            yield* closeTools()
            yield* ensureOpen('text')
            openText += delta.content
            yield { type: 'text-delta', index: openIndex, text: delta.content }
          }
          if (Array.isArray(delta.tool_calls)) {
            yield* closeOpen()
            for (const call of delta.tool_calls) {
              const key = call?.index ?? toolStates.size
              let state = toolStates.get(key)
              if (state === undefined) {
                state = {
                  index: blockIndex++,
                  id: typeof call.id === 'string' ? call.id : undefined,
                  name: undefined,
                  arguments: '',
                  started: false,
                }
                toolStates.set(key, state)
              }
              if (typeof call.id === 'string' && call.id.length > 0 && (state.id === undefined || state.id.length === 0)) {
                state.id = call.id
              }
              const fn = call.function ?? {}
              if (typeof fn.name === 'string' && fn.name.length > 0) {
                if (state.name === undefined) state.name = fn.name
                else if (state.name !== fn.name) {
                  // Some compatible servers repeat the full name on every
                  // delta; others fragment it across deltas.
                  if (!state.name.endsWith(fn.name)) state.name += fn.name
                }
              }
              const argsDelta = typeof fn.arguments === 'string' ? fn.arguments : ''
              state.arguments += argsDelta
              if (!state.started) {
                state.started = true
                yield { type: 'block-start', index: state.index, blockType: 'tool-call' }
                yield {
                  type: 'tool-call-delta',
                  index: state.index,
                  id: state.id ?? '',
                  ...(state.name !== undefined && state.sentName !== state.name
                    ? { name: state.name }
                    : {}),
                  argumentsDelta: argsDelta,
                }
                state.sentName = state.name
              } else {
                yield {
                  type: 'tool-call-delta',
                  index: state.index,
                  id: state.id ?? '',
                  ...(state.name !== undefined && state.sentName !== state.name
                    ? { name: state.name }
                    : {}),
                  argumentsDelta: argsDelta,
                }
                state.sentName = state.name
              }
            }
          }
          if (choice?.finish_reason !== undefined && choice.finish_reason !== null) {
            yield* closeOpen()
            yield* closeTools()
            finishReason = openAiFinishReason(choice.finish_reason)
          }
        }
      }
    }
    yield* closeOpen()
    yield* closeTools()
    if (usage !== undefined) yield { type: 'usage', usage }
    yield { type: 'finish', reason: finishReason ?? { kind: 'stop' } }
  } finally {
    reader.cancel().catch(() => {})
  }
}

/**
 * Convert an OpenAI Chat Completions HTTP response (SSE or JSON) into the
 * DSH stream chunk vocabulary.
 *
 * @param {Response} response
 * @param {AbortSignal} [signal]
 */
export async function* openAiResponseChunks(response, signal) {
  if (!response.ok) {
    let body = ''
    try {
      body = await response.text()
    } catch {
      // Keep the status-only message.
    }
    let message = `Claude wire request failed with HTTP ${response.status}`
    let code = 'PROVIDER_ERROR'
    try {
      const parsed = JSON.parse(body)
      if (parsed?.error?.message !== undefined) message = String(parsed.error.message)
      if (typeof parsed?.error?.code === 'string') code = parsed.error.code
    } catch {
      if (body.trim().length > 0) message += `: ${body.trim().slice(0, 400)}`
    }
    throw llmError(message, code, { status: response.status })
  }
  const contentType = response.headers.get('content-type') ?? ''
  if (contentType.includes('application/json')) {
    yield* openAiJsonChunks(response, signal)
    return
  }
  if (contentType.includes('text/event-stream')) {
    yield* openAiSseChunks(response, signal)
    return
  }
  // No useful content type: peek at a clone to pick the decoder.
  const preview = await response.clone().text()
  if (preview.trimStart().startsWith('data:')) yield* openAiSseChunks(response, signal)
  else yield* openAiJsonChunks(response, signal)
}

export const __testing = {
  stripMarkers,
  encodeMarker,
  parseDataUrl,
  openAiUsage,
  dshUsage,
  jsonValueLength,
  jsonStringLength,
  WIRE_JSON_LIMIT,
}
