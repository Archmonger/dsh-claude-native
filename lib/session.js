/**
 * One live `claude` process, held open across the harness calls a tool round needs.
 *
 * The two sides disagree about who blocks. The harness treats a tool round as
 * two model calls: `stream()` ends with `tool-calls`, the harness runs the
 * tools, and it calls `stream()` again with the results appended. Claude Code
 * treats the same round as one call that never ended: it invokes the MCP tool
 * and its query sits blocked inside the handler. The process is therefore
 * parked at the boundary, never closed, and resumed when the results arrive.
 *
 * @module dsh-claude-native/session
 */

import { llmError, resultError } from './errors.js'
import { originalName } from './tools.js'

/** Older binaries silently ignore options this provider depends on. */
export const MINIMUM_VERSION = '2.1.248'

/** Compare release numbers such as `2.1.248`; prerelease suffixes are ignored. */
export function atLeast(version, minimum) {
  const parse = (value) => value.split(/[-+]/)[0].split('.').map(Number)
  const current = parse(version)
  const required = parse(minimum)
  const index = required.findIndex((part, position) => (current[position] ?? 0) !== part)
  return index === -1 || (current[index] ?? 0) > required[index]
}

/** Resolve after `work` settles or the timeout elapses, whichever is first. */
export async function withTimeout(work, milliseconds) {
  let timer
  const expiry = new Promise((resolve) => {
    timer = setTimeout(resolve, milliseconds)
    timer.unref?.()
  })
  try {
    await Promise.race([Promise.resolve(work).catch(() => {}), expiry])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/** Like {@link withTimeout}, but a timeout rejects instead of resolving undefined. */
export async function withDeadline(work, milliseconds, message) {
  let timer
  const expiry = new Promise((_, reject) => {
    timer = setTimeout(() => reject(llmError(message, 'START_TIMEOUT')), milliseconds)
    timer.unref?.()
  })
  try {
    return await Promise.race([work, expiry])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/** A session that has not started cannot be read; this is that failure. */
function stoppedError() {
  return llmError('Claude Code session has stopped', 'SESSION_CLOSED')
}

export class ClaudeSession {
  /**
   * @param {any} query - the SDK `Query`.
   * @param {ReadableStreamDefaultController<any>} input - the streaming-input controller.
   * @param {AsyncIterator<any>} iterator - the query's message iterator.
   * @param {{sessionId: string, persist: boolean, tools: number}} facts - launch facts.
   */
  constructor(query, input, iterator, facts) {
    this.query = query
    this.input = input
    this.iterator = iterator
    this.id = facts.sessionId
    this.persist = facts.persist
    this.toolCount = facts.tools
    this.initialized = false
    this.ended = false
    this.stopping = undefined
    /** @type {{kind: 'tools'} | {kind: 'done', result: any} | {kind: 'error', error: Error} | undefined} */
    this.outcome = undefined
    /** Highest count reported for each API message, keyed by message id. */
    this.usage = new Map()
    this.lastUsageId = undefined
    /** Request-local diagnostics kept until the terminal result. */
    this.diagnostics = {}
    /**
     * Resolves with the SDK's initialization answer, and rejects when the
     * installed Claude Code is too old or never initializes. Assigning the
     * chained promise here — rather than inside the callback — is what makes
     * `await session.ready` actually wait for initialization.
     */
    this.ready = Promise.resolve(query.initializationResult?.()).then((init) => {
      this.initialized = true
      if (init?.claude_code_version && !atLeast(init.claude_code_version, MINIMUM_VERSION)) {
        throw llmError(
          `Claude Code ${init.claude_code_version} is too old; ${MINIMUM_VERSION} or later is required. Run \`claude update\`.`,
          'INCOMPATIBLE_VERSION',
        )
      }
      return init
    })
    // A caller may stop the process before anything awaits ready.
    this.ready.catch(() => {})
  }

  /** Whether the process is still able to continue the conversation. */
  get running() {
    return !this.ended && this.stopping === undefined
  }

  /** Send the user input that starts a turn. */
  begin(content, uuid = crypto.randomUUID()) {
    if (this.ended || this.stopping !== undefined) throw stoppedError()
    this.input.enqueue({
      type: 'user',
      uuid,
      message: { role: 'user', content },
      parent_tool_use_id: null,
    })
  }

  /** Queue one more user message while a turn is running (steering). */
  addUser(content, uuid = crypto.randomUUID()) {
    if (this.ended || this.stopping !== undefined) throw stoppedError()
    this.input.enqueue({
      type: 'user',
      uuid,
      priority: 'next',
      message: { role: 'user', content },
      parent_tool_use_id: null,
    })
  }

  /**
   * Read until this harness step ends.
   *
   * A tool round RETURNS WITHOUT CLOSING the process: the MCP handlers are still
   * parked and the next call resumes them. Any other ending closes the turn.
   *
   * @param {AbortSignal | undefined} signal - harness cancellation.
   * @param {(message: any) => void} [onMessage] - observes every SDK message before it is yielded.
   * @returns {AsyncGenerator<any, void, void>} SDK messages.
   */
  async *read(signal, onMessage, tools = []) {
    let calledTools = false
    try {
      while (true) {
        if (signal?.aborted) throw abortError()
        const step = await this.iterator.next()
        if (step.done === true) {
          this.ended = true
          throw stoppedError()
        }
        const message = step.value
        if (message.type === 'rate_limit_event') this.diagnostics.rateLimit = message.rate_limit_info
        if (message.type === 'assistant' && message.parent_tool_use_id === null && message.error !== undefined) {
          this.diagnostics.assistantError = message.error
        }
        onMessage?.(message)
        yield message
        if (message.type === 'assistant' && message.parent_tool_use_id === null && message.error === undefined) {
          for (const part of message.message?.content ?? []) {
            // A call to a tool the harness did not offer is answered by Claude
            // Code itself; the turn continues and this is not a boundary.
            if (part.type === 'tool_use' && originalName(part.name, tools) !== undefined) calledTools = true
          }
        }
        const replyEnded =
          message.type === 'stream_event' &&
          message.parent_tool_use_id === null &&
          message.event?.type === 'message_stop'
        if (calledTools && replyEnded) {
          this.outcome = { kind: 'tools' }
          return
        }
        if (message.type === 'result') {
          const failure = resultError(message, this.diagnostics ?? {})
          if (failure !== undefined) {
            this.outcome = { kind: 'error', error: failure }
            throw failure
          }
          this.outcome = { kind: 'done', result: message }
          return
        }
      }
    } catch (error) {
      if (this.outcome === undefined) this.outcome = { kind: 'error', error }
      throw error
    }
  }

  /** Interrupt the running turn, bounded so a wedged child cannot hang teardown. */
  async interrupt() {
    if (this.ended) return
    await withTimeout(this.query.interrupt?.(), 5000)
  }

  /** Change the model for subsequent turns without restarting the process. */
  setModel(model) {
    return this.query.setModel?.(model)
  }

  /** Change the reasoning effort for subsequent turns. */
  applyEffort(effort) {
    return this.query.applyFlagSettings?.({ effortLevel: effort ?? null })
  }

  /** End the process and release its input. Safe to call more than once. */
  stop() {
    if (this.stopping !== undefined) return this.stopping
    this.stopping = (async () => {
      try {
        if (this.initialized && !this.ended) await this.interrupt()
      } finally {
        try {
          this.input.close()
        } catch {
          // Already closed or errored.
        }
        try {
          this.query.close?.()
        } catch {
          // The transport may already be gone.
        }
        this.ended = true
      }
    })()
    return this.stopping
  }

  /** Record one usage report, keeping the highest count per message. */
  recordUsage(id, usage) {
    if (usage === undefined || usage === null) return
    const known = this.usage.get(id) ?? { input: 0, read: 0, write: 0, output: 0, reasoning: 0 }
    if (!this.usage.has(id)) {
      this.usage.set(id, known)
      this.lastUsageId = id
    }
    const count = (value) => (Number.isFinite(value) ? value : 0)
    known.input = Math.max(known.input, count(usage.input_tokens))
    known.read = Math.max(known.read, count(usage.cache_read_input_tokens))
    known.write = Math.max(known.write, count(usage.cache_creation_input_tokens))
    known.output = Math.max(known.output, count(usage.output_tokens))
    known.reasoning = Math.max(known.reasoning, count(usage.output_tokens_details?.thinking_tokens))
  }

  /**
   * Apply the terminal result's usage only when this step produced no
   * per-message usage of its own.
   *
   * `SDKResultMessage.usage` sums the WHOLE Claude turn, which can span many
   * model calls and many harness steps. Applying it beside the per-message
   * reports counts every earlier call twice and inflates the turn's displayed
   * usage (and its cost) by roughly the number of tool rounds.
   */
  resultUsage(usage) {
    if (this.usage.size > 0) return
    this.recordUsage('result', usage)
  }

  /** Snapshot usage in the harness's disjoint-counter shape. */
  usageSnapshot() {
    let output = 0
    let reasoning = 0
    for (const counts of this.usage.values()) {
      output += counts.output
      reasoning += counts.reasoning
    }
    const last = this.lastUsageId === undefined ? undefined : this.usage.get(this.lastUsageId)
    // DSH's turn panel computes the cache-hit percentage as
    // `cacheRead / (totalTokens - outputTokens)`. Omitting the total makes that
    // denominator NaN and the panel reports no/low hit even at 99%.
    const promptTokens = last === undefined ? undefined : last.input + last.read + last.write
    return {
      inputTokens: last?.input ?? 0,
      outputTokens: output,
      ...(promptTokens !== undefined
        ? {
            totalTokens: promptTokens + output,
            cacheReadTokens: last.read,
            cacheWriteTokens: last.write,
          }
        : {}),
      ...(reasoning > 0 ? { reasoningTokens: reasoning } : {}),
    }
  }

  /** Forget usage so one harness step only reports its own calls. */
  resetUsage() {
    this.usage.clear()
    this.lastUsageId = undefined
  }
}

/** The error a cancelled harness step produces. */
export function abortError() {
  if (typeof DOMException === 'function') return new DOMException('This operation was aborted', 'AbortError')
  const error = new Error('This operation was aborted')
  error.name = 'AbortError'
  return error
}
