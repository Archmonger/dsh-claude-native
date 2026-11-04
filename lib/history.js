/**
 * Conversation history: fingerprinting for resume, and the one place a harness
 * message becomes Claude content.
 *
 * Claude cannot be handed turns it did not write. A new Claude session therefore
 * receives the earlier conversation as one `<conversation-checkpoint>` user
 * message, and a live session receives only what it has not seen. This mirrors
 * opencode's `sync/` and `language-model/convert-to-claude-message`.
 *
 * @module dsh-claude-agent/history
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

/** Blocks that carry visible conversation, in the order a model reads them. */
function visible(content) {
  const parts = []
  let text = ''
  for (const block of content ?? []) {
    if (block.type === 'reasoning') continue
    if (block.type === 'text') {
      text += block.text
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
    // Developer tool-addition/removal blocks say nothing a model reads.
  }
  if (text) parts.push({ type: 'text', text })
  return parts
}

/**
 * One fingerprint per conversation message, system prompts excluded.
 *
 * System-role messages are omitted because the harness may re-render the
 * runtime context between turns; the fingerprint answers "did the model see
 * this exact exchange", not "was the prompt byte-identical".
 *
 * @param {readonly any[]} messages - `GenerateOptions.messages`.
 * @returns {{role: string, hash: string, start: number, end: number}[]} groups.
 */
export function groups(messages) {
  const result = []
  for (let index = 0; index < messages.length; index++) {
    const message = messages[index]
    if (message.role === 'system') continue
    // Runtime context, the skill catalog and other injected context are
    // republished as they change. They are not conversation: including them in
    // the fingerprint would retire a perfectly good Claude session whenever a
    // policy or catalog snapshot changed.
    const kind = message.source?.kind
    if (message.role === 'user' && kind !== undefined && kind !== 'user') continue
    const payload = {
      role: message.role,
      content: visible(message.content),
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
 * How many leading groups the live Claude session already covers.
 *
 * Assistant groups are accepted by position, not by content: the harness may
 * normalize a reply that Claude already owns, and re-sending it would duplicate
 * the turn. Every other role must match exactly.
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
    if (before.role === 'assistant') {
      // A turn another provider wrote is not a turn Claude owns, even at the
      // same position. The exact text is not compared because the harness may
      // normalize the reply Claude already has.
      if (before.provider !== undefined && after.provider !== undefined && before.provider !== after.provider) break
      index++
      continue
    }
    if (before.hash !== after.hash) break
    index++
  }
  return index
}

/** The system prompt carried by the request, if the harness sent one. */
export function systemText(options) {
  if (typeof options.system === 'string' && options.system.length > 0) return options.system
  const parts = []
  for (const message of options.messages ?? []) {
    if (message.role !== 'system') continue
    for (const block of message.content ?? []) {
      if (block.type === 'text') parts.push(block.text)
    }
  }
  return parts.join('\n\n')
}

/** Readable text of one content block list, for checkpoints and tool results. */
function textOf(content) {
  const parts = []
  for (const block of content ?? []) {
    if (block.type === 'text') parts.push(block.text)
    else if (block.type === 'reasoning') continue
    else if (block.type === 'image') parts.push('[image attachment]')
    else if (block.type === 'file') parts.push(`[file: ${block.attachment?.name ?? 'attachment'}]`)
  }
  return parts.join('\n')
}

/**
 * Convert one harness message to Anthropic content blocks.
 *
 * @param {any} message - one `GenerateOptions.messages` entry.
 * @param {(attachment: any) => Promise<{mediaType: string, data: Uint8Array} | undefined>} [readImage]
 *        resolves a durable image reference; without it images become placeholders.
 * @param {boolean} withImages - false for history, which is stated as text.
 * @returns {Promise<object[]>} Anthropic content blocks.
 */
export async function messageBlocks(message, readImage, withImages) {
  const blocks = []
  for (const block of message.content ?? []) {
    if (block.type === 'text') {
      blocks.push({ type: 'text', text: block.text })
      continue
    }
    if (block.type === 'image') {
      const image = withImages && readImage ? await readImage(block.attachment) : undefined
      if (image !== undefined) {
        blocks.push({
          type: 'image',
          source: { type: 'base64', media_type: image.mediaType, data: Buffer.from(image.data).toString('base64') },
        })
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
  }
  return blocks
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
 * @returns {Promise<object[]>} Anthropic content blocks.
 */
export async function unseenContent(messages, start, readImage) {
  const picked = messages
    .map((message, index) => ({ message, index }))
    .filter(({ index }) => index >= start && messages[index].role !== 'system')

  // Where the trailing user input begins: everything before it is history.
  let tail = picked.length
  while (tail > 0 && picked[tail - 1].message.role === 'user') tail--
  const history = picked.slice(0, tail)
  const current = picked.slice(tail)

  const blocks = []
  if (history.length > 0) {
    const lines = []
    for (const { message } of history) {
      const body = (await messageBlocks(message, readImage, false))
        .map((block) => (block.type === 'text' ? block.text : ''))
        .filter(Boolean)
        .join('\n')
      if (!body) continue
      if (message.role === 'tool') {
        lines.push(`<tool-result call="${message.toolCallId ?? ''}"${message.isError ? ' error="true"' : ''}>\n${body}\n</tool-result>`)
      } else {
        lines.push(`<${message.role}>\n${body}\n</${message.role}>`)
      }
    }
    if (lines.length > 0) {
      blocks.push({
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
  for (const { message } of current) {
    blocks.push(...(await messageBlocks(message, readImage, true)))
  }
  return blocks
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
        content.push({ type: 'image', attachment: block.attachment })
      } else if (block.type === 'file') {
        content.push({ type: 'text', text: `[file: ${block.attachment?.name ?? 'attachment'}]` })
      }
    }
    found.set(id, { content, ...(message.isError === true ? { isError: true } : {}) })
  }
  return found
}

/**
 * Fingerprint one assistant reply the way {@link groups} would.
 *
 * @param {readonly object[]} blocks - text, reasoning or tool-call blocks.
 * @returns {{role: 'assistant', hash: string}} the reply group.
 */
export function replyGroup(blocks) {
  return { role: 'assistant', hash: hash({ role: 'assistant', content: visible(blocks) }), provider: 'claude-agent' }
}
