/**
 * Convert one Claude turn into the harness's stream chunks.
 *
 * Text and reasoning come from the SDK's partial stream events so the UI sees
 * tokens as they arrive. Tool calls are emitted from the complete assistant
 * message: the wire format's `partial_json` is not guaranteed to be valid JSON
 * until the block closes, and the harness stores the raw argument string.
 *
 * @module dsh-claude-native/turn
 */

import { coerceToolInput, originalName } from './tools.js'

/**
 * One harness step's worth of chunks.
 */
export class Turn {
  /**
   * @param {{tools: readonly any[], pending: import('./tools.js').PendingTools, session: import('./session.js').ClaudeSession}} input
   */
  constructor({ tools, pending, session }) {
    this.tools = tools
    this.pending = pending
    this.session = session
    this.nextIndex = 0
    /** @type {Map<number, {index: number, kind: 'text' | 'reasoning', text: string}>} */
    this.open = new Map()
    /** @type {Set<string>} */
    this.streamed = new Set()
    /** @type {Set<string>} */
    this.emittedTools = new Set()
    /** @type {object[]} */
    this.reply = []
    this.calledTools = false
    this.finished = false
    this.messageId = undefined
  }

  /** The assistant blocks this turn produced, for the history fingerprint. */
  get replyBlocks() {
    return this.reply
  }

  /**
   * Translate one SDK message.
   *
   * @param {any} message - SDK message.
   * @returns {object[]} stream chunks to yield in order.
   */
  push(message) {
    const chunks = []
    if (message.type === 'system' && message.subtype === 'init' && this.tools.length > 0) {
      const connected = (message.mcp_servers ?? []).some(
        (server) => server.name === 'harness' && server.status === 'connected',
      )
      if (!connected) throw new Error('The harness tool server did not connect to Claude Code')
    }
    if (message.type === 'stream_event' && message.parent_tool_use_id === null) {
      this.#streamEvent(message.event, chunks)
      return chunks
    }
    if (message.type === 'assistant' && message.parent_tool_use_id === null) {
      this.#assistant(message, chunks)
      return chunks
    }
    if (message.type === 'result') {
      // Never record this report directly: it is the whole turn's aggregate,
      // not this step's call. `resultUsage` uses it only as a fallback when no
      // per-message usage arrived at all.
      this.session.resultUsage(message.usage)
      if (this.finished) return chunks
      this.finished = true
      chunks.push({ type: 'usage', usage: this.session.usageSnapshot() })
      chunks.push({
        type: 'finish',
        reason: message.stop_reason === 'max_tokens' ? { kind: 'max-tokens' } : { kind: 'stop' },
      })
      return chunks
    }
    return chunks
  }

  #streamEvent(event, chunks) {
    if (event === undefined) return
    switch (event.type) {
      case 'message_start': {
        this.messageId = event.message?.id
        if (this.messageId !== undefined) this.streamed.add(this.messageId)
        this.session.recordUsage(this.messageId ?? 'message', event.message?.usage)
        return
      }
      case 'content_block_start': {
        const block = event.content_block
        if (block?.type !== 'text' && block?.type !== 'thinking') return
        const kind = block.type === 'text' ? 'text' : 'reasoning'
        const entry = { index: this.nextIndex++, kind, text: '' }
        this.open.set(event.index, entry)
        chunks.push({ type: 'block-start', index: entry.index, blockType: kind })
        const initial = kind === 'text' ? block.text : block.thinking
        if (typeof initial === 'string' && initial.length > 0) {
          entry.text += initial
          chunks.push({
            type: kind === 'text' ? 'text-delta' : 'reasoning-delta',
            index: entry.index,
            text: initial,
          })
        }
        return
      }
      case 'content_block_delta': {
        const entry = this.open.get(event.index)
        if (entry === undefined) return
        const delta = event.delta
        const text =
          delta?.type === 'text_delta'
            ? delta.text
            : delta?.type === 'thinking_delta'
              ? delta.thinking
              : undefined
        if (typeof text !== 'string' || text.length === 0) return
        entry.text += text
        chunks.push({
          type: entry.kind === 'text' ? 'text-delta' : 'reasoning-delta',
          index: entry.index,
          text,
        })
        return
      }
      case 'content_block_stop': {
        const entry = this.open.get(event.index)
        if (entry === undefined) return
        this.open.delete(event.index)
        const block = { type: entry.kind, text: entry.text }
        this.reply.push(block)
        chunks.push({ type: 'block-end', index: entry.index, block })
        return
      }
      case 'message_delta': {
        this.session.recordUsage(this.messageId ?? 'message', event.usage)
        return
      }
      case 'message_stop': {
        if (!this.calledTools || this.finished) return
        this.finished = true
        chunks.push({ type: 'usage', usage: this.session.usageSnapshot() })
        chunks.push({ type: 'finish', reason: { kind: 'tool-calls' } })
        return
      }
      default:
        return
    }
  }

  #assistant(message, chunks) {
    // Synthetic API errors are diagnostics; the terminal result reports them.
    if (message.error !== undefined) return
    const id = message.message?.id
    const streamed = id !== undefined && this.streamed.has(id)
    const content = message.message?.content ?? []
    for (let position = 0; position < content.length; position++) {
      const block = content[position]
      if (block.type === 'text' || block.type === 'thinking') {
        if (streamed) continue
        const kind = block.type === 'text' ? 'text' : 'reasoning'
        const text = block.type === 'text' ? block.text : block.thinking
        if (typeof text !== 'string' || text.length === 0) continue
        const index = this.nextIndex++
        chunks.push({ type: 'block-start', index, blockType: kind })
        chunks.push({
          type: kind === 'text' ? 'text-delta' : 'reasoning-delta',
          index,
          text,
        })
        chunks.push({ type: 'block-end', index, block: { type: kind, text } })
        this.reply.push({ type: kind, text })
        continue
      }
      if (block.type !== 'tool_use') continue
      const name = originalName(block.name, this.tools)
      // A call to a tool the harness did not offer is answered by Claude Code
      // itself; it never reaches the harness and does not end the step.
      if (name === undefined) continue
      if (this.emittedTools.has(block.id)) continue
      this.emittedTools.add(block.id)
      this.calledTools = true
      this.pending.expect(block.id, name)
      const tool = this.tools.find((candidate) => candidate.name === name)
      const input = coerceToolInput(block.input ?? {}, tool?.parameters)
      const args = JSON.stringify(input)
      const index = this.nextIndex++
      chunks.push({ type: 'block-start', index, blockType: 'tool-call' })
      chunks.push({ type: 'tool-call-delta', index, id: block.id, name, argumentsDelta: args })
      chunks.push({ type: 'block-end', index, block: { type: 'tool-call', id: block.id, name, arguments: args } })
      this.reply.push({ type: 'tool-call', id: block.id, name, arguments: args })
    }
  }
}
