/**
 * Conversation history: fingerprinting for resume, and the one place a harness
 * message becomes Claude content.
 *
 * Claude cannot be handed turns it did not write. A new Claude session therefore
 * receives the earlier conversation as one `<conversation-checkpoint>` user
 * message, and a live session receives only what it has not seen. This mirrors
 * opencode's `sync/` and `language-model/convert-to-claude-message`.
 *
 * @module dsh-claude-native/history
 */

import { createHash } from 'node:crypto'

/** JSON with sorted keys, used for every fingerprint. */
export function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  if (value !== null && typeof value === 'object') {
    const fields = []
    for (const key of Object.keys(value).sort()) {
      if (value[key] !== undefined) fields.push(`${JSON.stringify(key)}:${canonical(value[key])}`)
    }
    return `{${fields.join(',')}}`
  }
  return JSON.stringify(value) ?? 'null'
}

/** Stable sha256 over canonical JSON. */
export function hash(value) {
  return createHash('sha256').update(canonical(value)).digest('hex')
}

/**
 * Remove middleware addressable-message tags (for example billion-context's
 * `<acp ...>m00001</acp>` prefixes) from one text value.
 *
 * @param {unknown} text
 * @returns {string}
 */
export function stripAddressTags(text) {
  return String(text ?? '').replace(/<acp\b[^>]*>[\s\S]*?<\/acp>\s*/g, '')
}

/**
 * Text addressed to the model in place of an image the harness omitted from
 * the request to stay within a provider limit. Mirrors the host's
 * image-offload projection so an omitted image is never silently re-sent.
 *
 * @param {any} attachment - the omitted image's durable reference.
 * @returns {string} deterministic placeholder text.
 */
export function offloadedImagePlaceholder(attachment) {
  const id = String(attachment?.attachmentId ?? '')
  const identity = attachment?.name === undefined ? id : `${JSON.stringify(attachment.name)} (${id})`
  return `[image omitted to fit request image limits; ${identity}. No local normalized image path is available; ask the user to attach it again if needed.]`
}

/** Blocks that carry visible conversation, in the order a model reads them. */
function visible(content) {
  const parts = []
  let text = ''
  for (const block of content ?? []) {
    if (block.type === 'reasoning') continue
    if (block.type === 'text') {
      // Host middleware may decorate text with addressable-message tags
      // (for example billion-context's <acp ...>m00001</acp> prefixes) that
      // change timestamps/token estimates from request to request. The tags
      // are still sent to the model, but they must not make an otherwise
      // unchanged message look like an edited history.
      text += stripAddressTags(block.text)
      continue
    }
    if (text) parts.push({ type: 'text', text })
    text = ''
    if (block.type === 'image') {
      parts.push({ type: 'image', attachment: block.attachment?.attachmentId, offloaded: block.offloaded === true })
      continue
    }
    if (block.type === 'file') {
      parts.push({ type: 'file', attachment: block.attachment?.attachmentId, name: block.attachment?.name })
      continue
    }
    if (block.type === 'tool-call') {
      parts.push({ type: 'tool-call', id: block.id, name: block.name, arguments: block.arguments })
      continue
    }
    if (block.type === 'tool-addition' || block.type === 'tool-removal') {
      parts.push({ type: block.type, name: block.toolName ?? block.name })
      continue
    }
  }
  if (text) parts.push({ type: 'text', text })
  return parts
}

/**
 * One fingerprint per model-visible message, system prompts excluded.
 *
 * The harness log is append-only, but its model-visible *surface* is not:
 * compaction, pruning and edit plugins replace spans of the surface, and
 * injected context is appended as user-role messages. Every non-system message
 * is therefore part of the fingerprint, including compaction checkpoints and
 * other producer-sourced user messages. Skipping those would let a live Claude
 * conversation silently miss a replaced history or a checkpoint summary.
 *
 * The system prompt is tracked separately by the adapter (it is replayed into
 * the first message of a fresh Claude conversation, not as a message group).
 *
 * @param {readonly any[]} messages - `GenerateOptions.messages`.
 * @returns {{role: string, hash: string, start: number, end: number}[]} groups.
 */
export function groups(messages) {
  const result = []
  for (let index = 0; index < messages.length; index++) {
    const message = messages[index]
    if (message.role === 'system') continue
    // Text that middleware attached to a wire-only carrier message (see
    // openai-wire's tool-image carrier) is not a DSH message. It reaches
    // Claude once, but it must never be fingerprinted: a group that is counted
    // in one request position and skipped in another makes an unchanged
    // history look edited and forces a full uncached replay.
    if (message.synthetic === true) continue
    const payload = {
      role: message.role,
      content: visible(message.content),
      // User-role messages carry a producer kind (compaction checkpoints,
      // runtime-context snapshots, skill catalogs, model-selection notices,
      // ...). The kind and form decide how the message is rendered into the
      // replay, so a change between them is a change of conversation state.
      // Other roles have one fixed source kind and keep the compact payload.
      ...(message.role === 'user'
        ? {
            source: typeof message.source?.kind === 'string' && message.source.kind.length > 0
              ? message.source.kind
              : 'user',
            form: typeof message.source?.form === 'string' ? message.source.form : undefined,
          }
        : {}),
      // Tool messages name the call they answer; without it a result could match
      // a different call with the same text.
      callId: message.role === 'tool' ? String(message.toolCallId ?? '') : undefined,
      isError: message.role === 'tool' ? message.isError === true : undefined,
    }
    result.push({
      role: message.role,
      hash: hash(payload),
      start: index,
      end: index + 1,
      ...(message.role === 'assistant' ? { provider: message.source?.provider } : {}),
    })
  }
  return result
}

/**
 * How many leading groups the saved Claude conversation already covers.
 *
 * Every role must match exactly by content hash. Accepting assistant groups by
 * position alone would hide edits and reply rewrites (including compaction of
 * an earlier assistant turn) and leave Claude holding a history that the harness
 * has replaced. The provider check still retires a conversation when the same
 * assistant position now names a different provider.
 *
 * @param {readonly {role: string, hash: string}[]} seen - groups already delivered.
 * @param {readonly {role: string, hash: string}[]} current - groups of this request.
 * @returns {number} length of the matched prefix.
 */
export function matchPrefix(seen, current) {
  let index = 0
  while (index < seen.length && index < current.length) {
    const before = seen[index]
    const after = current[index]
    if (before.role !== after.role) break
    if (before.hash !== after.hash) break
    if (before.role === 'assistant') {
      if (before.provider !== undefined && after.provider !== undefined && before.provider !== after.provider) break
    }
    index++
  }
  return index
}

/** The system prompt carried by the request, if the harness sent one. */
export function systemText(options) {
  if (typeof options.system === 'string' && options.system.length > 0) return cleanSystemPrompt(options.system)
  const parts = []
  for (const message of options.messages ?? []) {
    if (message.role !== 'system') continue
    for (const block of message.content ?? []) {
      if (block.type === 'text') parts.push(block.text)
    }
  }
  return cleanSystemPrompt(parts.join('\n\n'))
}

/**
 * Remove the vendor persona line from the system prompt.
 *
 * DSH may prefix different providers' prompts with "You are an AI agent
 * powered by ...". That line changes on a model switch and would otherwise
 * make the system-prompt digest look changed, forcing a full fresh replay.
 * It carries no task information for Claude, so removing it keeps the digest
 * stable across switches.
 *
 * @param {string} text
 * @returns {string}
 */
export function cleanSystemPrompt(text) {
  if (typeof text !== 'string') return ''
  return text
    .replace(/^You are an? (?:AI|coding) (?:agent|assistant) powered by [^\n]+\.?\s*$/gim, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/** Source kinds DSH uses for ambient session context, not human input. */
const AMBIENT_SOURCE_KINDS = new Set([
  'runtime-context',
  'time-context',
  'skill-catalog',
  'agent-instructions',
  'user-approval',
  'model-selection',
  'working-directory',
  'plan-mode',
  'ptc-mode',
])

/** Source forms that identify ambient context regardless of role shape. */
const AMBIENT_SOURCE_FORMS = new Set(['snapshot', 'catalog', 'instructions', 'notice', 'relay', 'recall'])

/**
 * Whether a user-role message is ambient harness context rather than a
 * human/steering message. Ambient context must not be mistaken for the
 * current user request at the tail of the transcript.
 *
 * @param {any} message
 * @returns {boolean}
 */
export function isAmbientContext(message) {
  if (message?.role !== 'user') return false
  const source = message.source
  const kind = typeof source?.kind === 'string' ? source.kind : undefined
  const form = typeof source?.form === 'string' ? source.form : undefined
  if (kind !== undefined && AMBIENT_SOURCE_KINDS.has(kind)) return true
  if (form !== undefined && AMBIENT_SOURCE_FORMS.has(form)) return true
  if (kind === 'context-composition' && source?.slot === 'background') return true
  let reminder = false
  for (const block of message.content ?? []) {
    if (block?.type === 'image' || block?.type === 'file') return false
    if (block?.type === 'text' && typeof block.text === 'string' && block.text.trimStart().startsWith('<system-reminder>')) {
      reminder = true
    }
  }
  return reminder
}

/**
 * Convert one harness message to Anthropic content blocks.
 *
 * @param {any} message - one `GenerateOptions.messages` entry.
 * @param {(attachment: any) => Promise<{mediaType: string, data: Uint8Array} | undefined>} [readImage]
 *        resolves a durable image reference; without it images become placeholders.
 * @param {boolean} withImages - false for history, which is stated as text.
 * @returns {Promise<object[]>} content blocks.
 */
export async function messageBlocks(message, readImage, withImages, imageFormat = 'anthropic') {
  const blocks = []
  for (const block of message.content ?? []) {
    if (block.type === 'text') {
      blocks.push({ type: 'text', text: block.text })
      continue
    }
    if (block.type === 'image') {
      if (block.offloaded === true) {
        blocks.push({ type: 'text', text: offloadedImagePlaceholder(block.attachment) })
        continue
      }
      const image =
        withImages && readImage && imageFormat !== 'text' ? await readImage(block.attachment) : undefined
      if (image !== undefined) {
        const data = Buffer.from(image.data).toString('base64')
        if (imageFormat === 'acp') {
          // ACP image content: { type: 'image', data, mimeType }.
          blocks.push({ type: 'image', data, mimeType: image.mediaType })
        } else {
          blocks.push({
            type: 'image',
            source: { type: 'base64', media_type: image.mediaType, data },
          })
        }
      } else {
        blocks.push({ type: 'text', text: `[image: ${block.attachment?.name ?? 'attachment'}]` })
      }
      continue
    }
    if (block.type === 'file') {
      blocks.push({
        type: 'text',
        text: `[file: ${block.attachment?.name ?? 'attachment'} (${block.attachment?.bytes ?? 0} bytes)]`,
      })
      continue
    }
    if (block.type === 'tool-call') {
      blocks.push({
        type: 'text',
        text: `<tool-call id="${block.id}" name="${block.name}">\n${block.arguments ?? '{}'}\n</tool-call>`,
      })
      continue
    }
    if (block.type === 'tool-addition' || block.type === 'tool-removal') {
      const name = String(block.toolName ?? block.name ?? '').replace(/[^a-zA-Z0-9_.:-]/g, '_')
      blocks.push({ type: 'text', text: `<${block.type} name="${name}" />` })
      continue
    }
  }
  return blocks
}

/**
 * Split everything Claude has not seen into prior history and the
 * trailing current user request, before the adapter sends them to Claude.
 *
 * Earlier turns are wrapped in a checkpoint so the model treats them as prior
 * conversation instead of a new request. Only the trailing user messages stay
 * outside it, because those are the actual request.
 *
 * @param {readonly any[]} messages - complete request messages.
 * @param {number} start - index of the first message Claude has not seen.
 * @param {(attachment: any) => Promise<any>} [readImage] - image resolver.
 * @returns {Promise<object[]>} content blocks.
 */
export async function unseenParts(messages, start, readImage, imageFormat = 'anthropic') {
  const picked = messages
    .map((message, index) => ({ message, index }))
    .filter(({ index }) => index >= start && messages[index].role !== 'system')

  // Where the trailing user input begins: everything before it is history.
  // Producer-sourced user messages (compaction checkpoints, runtime-context
  // snapshots, injected notices) are context, not the human's current input,
  // so they belong inside the checkpoint with their origin identified.
  const isUserInput = (message) => {
    if (message.role !== 'user') return false
    const kind = message.source?.kind
    return (kind === undefined || kind === 'user') && !isAmbientContext(message)
  }
  // Harness-injected user-role context may be appended after the human's
  // message. Skip it when locating the current request and keep it in the
  // context/history side so the real trailing message still becomes the
  // answerable request.
  let end = picked.length
  while (end > 0 && picked[end - 1].message.role === 'user' && !isUserInput(picked[end - 1].message)) end--
  let tail = end
  while (tail > 0 && isUserInput(picked[tail - 1].message)) tail--
  const history = [...picked.slice(0, tail), ...picked.slice(end)]
  const current = picked.slice(tail, end)

  const historyBlocks = []
  if (history.length > 0) {
    const lines = []
    for (const { message } of history) {
      const body = (await messageBlocks(message, readImage, false, imageFormat))
        .map((block) => (block.type === 'text' ? block.text : ''))
        .filter(Boolean)
        .join('\n')
      if (!body) continue
      if (message.role === 'tool') {
        lines.push(`<tool-result call="${message.toolCallId ?? ''}"${message.isError ? ' error="true"' : ''}>\n${body}\n</tool-result>`)
      } else {
        // Identify producer-sourced user context (a compaction checkpoint from
        // whichever compaction plugin wrote it, a runtime snapshot, a notice)
        // without hard-coding any one plugin's kind. Unknown kinds still render
        // as ordinary prior history with their source named.
        const kind = typeof message.source?.kind === 'string' && message.source.kind.length > 0 ? message.source.kind : undefined
        const form = typeof message.source?.form === 'string' && message.source.form.length > 0 ? message.source.form : undefined
        const attrs = []
        if (message.role === 'user' && kind !== undefined && kind !== 'user') {
          attrs.push(`source="${kind.replace(/[^a-zA-Z0-9_.:-]/g, '_')}"`)
        }
        if (message.role === 'user' && form !== undefined) {
          attrs.push(`form="${form.replace(/[^a-zA-Z0-9_.:-]/g, '_')}"`)
        }
        const open = attrs.length > 0 ? `${message.role} ${attrs.join(' ')}` : message.role
        lines.push(`<${open}>\n${body}\n</${message.role}>`)
      }
    }
    if (lines.length > 0) {
      historyBlocks.push({
        type: 'text',
        text:
          '<conversation-checkpoint>\n' +
          'The following is conversation history from DeepSeek Harness that you have not seen. ' +
          'Treat it as prior conversation, not as a new request. Continue with the user message after this checkpoint.\n\n' +
          lines.join('\n\n') +
          '\n</conversation-checkpoint>',
      })
    }
  }
  const currentBlocks = []
  for (const { message } of current) {
    currentBlocks.push(...(await messageBlocks(message, readImage, true, imageFormat)))
  }
  return { history: historyBlocks, current: currentBlocks }
}

/**
 * One user message carrying everything Claude has not seen.
 *
 * Earlier turns are wrapped in a checkpoint so the model treats them as prior
 * conversation instead of a new request. Only the trailing user messages stay
 * outside it, because those are the actual request.
 *
 * @param {readonly any[]} messages - complete request messages.
 * @param {number} start - index of the first message Claude has not seen.
 * @param {(attachment: any) => Promise<any>} [readImage] - image resolver.
 * @returns {Promise<object[]>} content blocks.
 */
export async function unseenContent(messages, start, readImage, imageFormat = 'anthropic') {
  const parts = await unseenParts(messages, start, readImage, imageFormat)
  return [...parts.history, ...parts.current]
}

/**
 * Tool results for the calls a parked Claude turn is waiting on.
 *
 * @param {readonly any[]} messages - current request messages.
 * @param {ReadonlySet<string>} wanted - call ids the parked turn announced.
 * @returns {Map<string, {content: object[], isError?: boolean}>} results by call id.
 */
export function collectToolResults(messages, wanted) {
  const found = new Map()
  for (const message of messages) {
    if (message.role !== 'tool') continue
    const id = String(message.toolCallId ?? message.source?.callId ?? '')
    if (!wanted.has(id) || found.has(id)) continue
    const content = []
    for (const block of message.content ?? []) {
      if (block.type === 'text') {
        content.push({ type: 'text', text: block.text })
      } else if (block.type === 'image' && block.attachment !== undefined) {
        if (block.offloaded === true) content.push({ type: 'text', text: offloadedImagePlaceholder(block.attachment) })
        else content.push({ type: 'image', attachment: block.attachment })
      } else if (block.type === 'file') {
        content.push({ type: 'text', text: `[file: ${block.attachment?.name ?? 'attachment'}]` })
      }
    }
    found.set(id, { content, ...(message.isError === true ? { isError: true } : {}) })
  }
  return found
}

/**
 * User-role messages added after a parked assistant turn.
 *
 * Those messages may be harness-injected context (a repeat-tool reminder, a
 * refreshed runtime snapshot) or user steering. They travel with the
 * parked MCP tool result so they reach Claude before its next generation even
 * while the turn is parked.
 *
 * @param {readonly any[]} messages - current request messages.
 * @param {number} after - index just past the last matched assistant group.
 * @returns {object[]} user messages at or after `after`.
 */
export function userMessagesSince(messages, after) {
  const result = []
  for (let index = Math.max(0, after); index < messages.length; index++) {
    if (messages[index]?.role === 'user') result.push(messages[index])
  }
  return result
}

/**
 * Fingerprint one assistant reply the way {@link groups} would.
 *
 * @param {readonly object[]} blocks - text, reasoning or tool-call blocks.
 * @returns {{role: 'assistant', hash: string}} the reply group.
 */
export function replyGroup(blocks) {
  return { role: 'assistant', hash: hash({ role: 'assistant', content: visible(blocks) }), provider: 'claude-native' }
}
