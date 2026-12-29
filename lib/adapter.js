/**
 * The `claude-native` provider: Claude models served by the user's own Claude
 * Code installation through Anthropic's official Claude Agent SDK.
 *
 * DESIGN, COPIED FROM OPENCODE'S `claude-native` PROVIDER
 *
 * - The plugin runs the `claude` program the user installed and logged in with.
 *   It never reads Claude Code's saved login, never runs an OAuth flow, and
 *   never sits between Claude Code and Anthropic: every model request is made
 *   by `claude` itself. A subscription, an API key, a cloud account or an
 *   enterprise gateway all keep working, because authentication stays where
 *   Anthropic put it.
 * - Claude Code's own tools, settings files, hooks, skills, memory, MCP servers,
 *   compaction and fallbacks are all turned off. The harness owns those, and
 *   its tools reach Claude over an in-process MCP server.
 * - A tool round is two harness calls but one Claude turn, so the process is
 *   parked at the tool boundary and resumed with the results.
 *
 * @module dsh-claude-native/adapter
 */

import { AsyncLocalStorage } from 'node:async_hooks'
import { ModelCatalog } from './catalog.js'
import { childEnv, connectionEnv, which } from './env.js'
import { llmError } from './errors.js'
import {
  collectToolResults,
  groups,
  hash,
  matchPrefix,
  replyGroup,
  systemText,
  unseenContent,
  userMessagesSince,
} from './history.js'
import { WireServer } from './mtm-server.js'
import { buildWireRequest, openAiResponseChunks, serializeWireRequestBody } from './openai-wire.js'
import { loadSdk } from './sdk.js'
import { ClaudeSession, abortError, withDeadline } from './session.js'
import { RecordStore } from './store.js'
import { PendingTools, PREFIX, createToolServer, mcpResult, shortName, toolHooks } from './tools.js'
import { Turn } from './turn.js'

export const PROVIDER = 'claude-native'
export const PROVIDER_NAME = 'Claude Native'

const IDLE_MS = 5 * 60_000
const START_TIMEOUT_MS = 30_000
const EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max'])

/**
 * Capture the active async context (including any plugin-owned
 * AsyncLocalStorage) while DSH is dispatching the model call. Requests sent to
 * the loopback wire server run inside this context, so the host's fetch and
 * llm-stream middleware sees and can rewrite the model request.
 */
function captureHostContext() {
  if (typeof AsyncLocalStorage.snapshot === 'function') return AsyncLocalStorage.snapshot()
  return (fn) => fn()
}

/** A small async mutex: one harness step at a time per session. */
class Mutex {
  constructor() {
    this.tail = Promise.resolve()
  }

  async acquire() {
    let release
    const gate = new Promise((resolve) => {
      release = resolve
    })
    const previous = this.tail
    this.tail = previous.then(() => gate)
    await previous
    return release
  }
}

/** Read a config value that may be a plain value or a reactive Schemastery field. */
function value(config, key, fallback) {
  const raw = config?.[key] ?? fallback
  return raw !== null && typeof raw === 'object' && typeof raw.get === 'function' ? raw.get() : raw
}

/** Deeply unwrap a config object. */
function plain(input) {
  if (input === null || input === undefined) return input
  if (typeof input.get === 'function') return plain(input.get())
  if (Array.isArray(input)) return input.map(plain)
  if (typeof input === 'object') {
    const result = {}
    for (const [key, item] of Object.entries(input)) result[key] = plain(item)
    return result
  }
  return input
}

/** Display label for one effort id. */
function effortName(id) {
  return id === 'xhigh' ? 'Extra high' : id.charAt(0).toUpperCase() + id.slice(1)
}

/** The harness effort vocabulary is close to Claude's; map the few differences. */
function mapEffort(id) {
  if (id === undefined || id === null) return undefined
  const text = String(id)
  if (text === 'minimal' || text === 'none') return text === 'none' ? undefined : 'low'
  return EFFORTS.has(text) ? text : undefined
}

export class ClaudeNativeAdapter {
  /**
   * @param {{config: object, ctx: any, log?: any, wire?: boolean}} input
   */
  constructor({ config, ctx, log, wire = false }) {
    this.config = config
    this.ctx = ctx
    this.log = log
    if (wire === true) {
      this.wireMode = true
      this.activeWireStreams = 0
      this.retiring = false
      this.cleanupPromise = undefined
      // The registered provider is a thin OpenAI Chat Completions client. The
      // core adapter still owns Claude, tools, history and the SDK, but is
      // driven from the loopback wire server.
      this.core = new ClaudeNativeAdapter({ config, ctx, log, wire: false })
      this.catalog = this.core.catalog
      this.wireServer = new WireServer({ core: this.core, log })
      return
    }
    this.wireMode = false
    this.entries = new Map()
    this.store = new RecordStore()
    this.catalog = new ModelCatalog({
      baseOptions: () => this.#baseOptions({ persist: false }),
      models: () => plain(value(this.config, 'models')),
      log,
      onChange: () => ctx.llm?.emitAdaptersUpdated?.(),
    })
  }

  /** Stop every Claude process and flush state. */
  async dispose() {
    if (this.wireMode) {
      this.retiring = true
      if (this.activeWireStreams === 0) return this.#cleanupWire()
      // An HMR reload can dispose this adapter while a chat turn is streaming
      // through its loopback server. Do not cut the active stream; it keeps
      // the old server and core alive and cleans them up once it finishes.
      return
    }
    const entries = [...this.entries.values()]
    this.entries.clear()
    await Promise.all(
      entries.map(async (entry) => {
        this.#cancelIdle(entry)
        await this.#stop(entry)
      }),
    )
    this.store.close()
  }

  #cleanupWire() {
    if (this.cleanupPromise === undefined) {
      this.cleanupPromise = (async () => {
        await this.wireServer.close()
        await this.core.dispose()
      })()
    }
    return this.cleanupPromise
  }

  providerInfo(provider) {
    return { id: provider, name: PROVIDER_NAME }
  }

  /** This route declares no provider-side image pricing. */
  imageRequestPricing() {
    return undefined
  }

  /** Send normalized images unchanged; Claude accepts the four normalized types. */
  imageRequestTarget(_provider, _model, image) {
    return { width: image.width, height: image.height, maxBytes: image.bytes }
  }

  /** Claude Code retries its own requests, so the harness must not retry again. */
  providerRetryPolicy() {
    return {
      mode: 'normal',
      maxRetries: 0,
      retryableCodes: [],
      initialDelayMs: 500,
      maxDelayMs: 500,
      jitterRatio: 0,
    }
  }

  async listModels(provider) {
    return this.catalog.list().map((model) => ({
      provider,
      id: model.id,
      name: model.name,
      ...(typeof model.description === 'string' ? { description: model.description } : {}),
      inputModalities: ['text', 'image'],
    }))
  }

  async resolveModel(provider, model) {
    const known = await this.catalog.get(model)
    const efforts = Array.isArray(known.efforts) ? known.efforts.filter((id) => EFFORTS.has(id)) : []
    const maxOutput = Number(value(this.config, 'maxOutputTokens'))
    return {
      provider,
      id: model,
      name: known.name ?? model,
      ...(typeof known.description === 'string' ? { description: known.description } : {}),
      inputModalities: ['text', 'image'],
      context: { contextWindow: known.contextWindow ?? 200_000 },
      ...(Number.isFinite(maxOutput) && maxOutput > 0 ? { defaultMaxTokens: maxOutput } : {}),
      ...(efforts.length > 0
        ? {
            reasoning: {
              efforts: efforts.map((id) => ({ id, name: effortName(id) })),
            },
          }
        : {}),
    }
  }

  async prepareCall(provider, model) {
    return {
      model: await this.resolveModel(provider, model),
      stream: (options) => this.stream(options),
    }
  }

  /**
   * Stream one harness step.
   *
   * @param {any} options - `GenerateOptions`.
   * @returns {AsyncGenerator<object, void, void>} stream chunks.
   */
  async *stream(options) {
    const hostContext = captureHostContext()
    if (this.wireMode) {
      if (this.retiring) {
        throw llmError('Claude Native provider is shutting down', 'PROVIDER_ERROR')
      }
      yield* this.#wireStream(options, hostContext)
      return
    }
    const primary = options.sessionId !== undefined && options.purpose === undefined
    if (!primary) {
      yield* this.#ephemeral(options)
      return
    }

    const key = String(options.sessionId)
    const entry = this.#entry(key)
    const release = await entry.lock.acquire()
    this.#cancelIdle(entry)
    try {
      yield* this.#turn(entry, options)
    } finally {
      release()
      this.#armIdle(entry)
    }
  }

  /**
   * Standard OpenAI wire path used by the registered provider. The request
   * runs through the host's `globalThis.fetch` inside the async context
   * captured from the DSH model call, so fetch/llm-stream middleware sees a
   * normal Chat Completions request and may rewrite it before the loopback
   * wire server feeds the result to Claude.
   */
  async *#wireStream(options, hostContext) {
    this.activeWireStreams += 1
    const controller = new AbortController()
    const onAbort = () => controller.abort()
    try {
      const request = await buildWireRequest(options, (attachment) => this.#readImage(attachment))
      const origin = await this.wireServer.ensure()
      if (options.signal?.aborted === true) controller.abort()
      else options.signal?.addEventListener('abort', onAbort, { once: true })
      const response = await hostContext(() =>
        globalThis.fetch(`${origin}/v1/chat/completions`, {
          method: 'POST',
          headers: {
            ...request.headers,
            authorization: `Bearer ${this.wireServer.token}`,
          },
          body: serializeWireRequestBody(request.body),
          signal: controller.signal,
        }),
      )
      yield* openAiResponseChunks(response, controller.signal)
    } catch (error) {
      if (options.signal?.aborted === true) throw abortError()
      if (error?.name === 'AbortError' && controller.signal.aborted) throw abortError()
      throw error
    } finally {
      options.signal?.removeEventListener('abort', onAbort)
      this.activeWireStreams -= 1
      if (this.retiring && this.activeWireStreams === 0) {
        await this.#cleanupWire().catch((error) => {
          this.log?.warn?.('claude-native: deferred dispose failed: %s', error?.message ?? error)
        })
      }
    }
  }

  #entry(key) {
    let entry = this.entries.get(key)
    if (entry === undefined) {
      entry = {
        key,
        lock: new Mutex(),
        process: undefined,
        record: this.store.get(key),
        idle: undefined,
      }
      this.entries.set(key, entry)
    }
    return entry
  }

  #connection() {
    const settings = plain(value(this.config, 'settings', {})) ?? {}
    const top = {}
    for (const key of ['baseURL', 'apiKey', 'authToken', 'headerTimeout', 'chunkTimeout']) {
      const item = plain(value(this.config, key))
      if (item !== undefined && item !== '') top[key] = item
    }
    return connectionEnv(
      { ...top, ...settings },
      plain(value(this.config, 'headers', {})) ?? {},
      plain(value(this.config, 'body', {})) ?? {},
    )
  }

  #maxOutput() {
    const fromConfig = Number(value(this.config, 'maxOutputTokens'))
    return Number.isFinite(fromConfig) && fromConfig > 0 ? fromConfig : undefined
  }

  #executable() {
    const configured =
      value(this.config, 'executable') ?? value(this.config, 'pathToClaudeCodeExecutable') ?? undefined
    const found = which(typeof configured === 'string' && configured.length > 0 ? configured : 'claude')
    if (found === undefined) {
      throw llmError(
        configured
          ? `Claude Code executable "${configured}" was not found or is not executable.`
          : 'Claude Code is not installed or `claude` is not on PATH. Install Claude Code and run `claude auth login` in a terminal.',
        'CLAUDE_MISSING',
      )
    }
    return found
  }

  #cwd() {
    const configured = value(this.config, 'cwd')
    return typeof configured === 'string' && configured.length > 0 ? configured : process.cwd()
  }

  /**
   * Options shared by full sessions and the probe.
   *
   * Every choice here is passed at launch. Reading no settings file is
   * deliberate: omitting `settingSources` is not neutral, because the SDK then
   * reads the user, project and local tiers and brings the operator's own
   * hooks, plugins and skills into every turn.
   */
  async #baseOptions({ persist, model, effort, maxOutput }) {
    const connection = this.#connection()
    const env = childEnv(connection)
    const output = maxOutput ?? this.#maxOutput()
    if (output !== undefined) env.CLAUDE_CODE_MAX_OUTPUT_TOKENS = String(output)
    return {
      pathToClaudeCodeExecutable: this.#executable(),
      cwd: this.#cwd(),
      env,
      settingSources: [],
      settings: { disableAllHooks: true },
      strictMcpConfig: true,
      skills: [],
      tools: [],
      permissionMode: 'dontAsk',
      allowedTools: [`${PREFIX}*`],
      thinking: { type: 'adaptive', display: 'summarized' },
      verbatimPrompts: true,
      includePartialMessages: true,
      persistSession: persist,
      ...(model !== undefined ? { model } : {}),
      ...(effort !== undefined ? { effort } : {}),
      ...(value(this.config, 'debug') === true
        ? { stderr: (line) => this.log?.debug?.('claude-native: %s', String(line).trimEnd()) }
        : {}),
    }
  }

  #launchFacts({ system, tools, connection, maxOutput }) {
    return JSON.stringify([
      this.#executable(),
      this.#cwd(),
      connection,
      maxOutput ?? null,
      system,
      tools.map((tool) => ({ name: tool.name, description: tool.description, parameters: tool.parameters })),
    ])
  }

  async #sessionExists(id) {
    try {
      const { getSessionInfo } = await loadSdk()
      return (await getSessionInfo(id)) !== undefined
    } catch {
      return false
    }
  }

  async #start(entry, options, facts) {
    const { tools, model, effort, maxOutput, system, resume, persist } = facts
    const sessionId = resume ?? crypto.randomUUID()
    const pending = new PendingTools()
    const toolServer = tools.length > 0 ? createToolServer(tools, pending) : undefined
    if (toolServer !== undefined) pending.normalize = toolServer.dshName
    const sdk = await loadSdk()
    const base = await this.#baseOptions({ persist, model, effort, maxOutput })

    let controller
    const input = new ReadableStream({
      start(next) {
        controller = next
      },
    })
    const query = sdk.query({
      prompt: input,
      options: {
        ...base,
        systemPrompt: {
          type: 'preset',
          preset: 'claude_code',
          // Agent changes must take effect when a process resumes the session.
          snapshot: false,
          append: this.#append(system),
        },
        hooks: toolHooks(pending),
        mcpServers: toolServer === undefined ? {} : { harness: toolServer.config },
        ...(tools.length > 0
          ? { toolAliases: Object.fromEntries(tools.map((tool) => [tool.name, PREFIX + shortName(tool.name)])) }
          : {}),
        ...(resume !== undefined ? { resume } : { sessionId }),
      },
    })
    const session = new ClaudeSession(query, controller, query[Symbol.asyncIterator](), {
      sessionId,
      persist,
      tools: tools.length,
    })
    entry.process = {
      session,
      pending,
      toolServer,
      launch: this.#launchFacts(facts),
      model,
      effort,
      maxOutput,
      parked: undefined,
    }
    try {
      await withDeadline(session.ready, START_TIMEOUT_MS, 'Claude Code did not start within 30 seconds.')
      return session
    } catch (error) {
      await this.#stop(entry)
      throw error
    }
  }

  #append(system) {
    const blocks = [
      '<runtime_info>You are running in DeepSeek Harness through Claude Native. Mention this only when asked.</runtime_info>',
    ]
    if (typeof system === 'string' && system.trim().length > 0) blocks.push(system)
    return blocks.join('\n\n')
  }

  async *#turn(entry, options) {
    const messages = options.messages ?? []
    // Middleware may append synthetic user messages (for example a compaction
    // nudge) to the wire request. They must reach Claude for this turn, but
    // they are not part of DSH's durable history: forgetting them in the
    // session record keeps a warm Claude conversation reusable on the next DSH
    // turn instead of forcing a fresh replay whenever a nudge was injected.
    let trackedMessages = messages.some((message) => message.trackedContent !== undefined)
      ? messages.map((message) => message.trackedContent !== undefined
        ? { ...message, content: message.trackedContent }
        : message)
      : messages
    if (messages.some((message) => message.role === 'user' && message.dshOrigin === true)) {
      let end = trackedMessages.length
      while (end > 0 && trackedMessages[end - 1].role === 'user' && trackedMessages[end - 1].dshOrigin !== true) end--
      if (end < trackedMessages.length) trackedMessages = trackedMessages.slice(0, end)
    }
    const current = groups(trackedMessages)
    const tools = options.tools ?? []
    const system = systemText(options)
    const systemKey = hash(system ?? '')
    const model = options.model
    const effort = mapEffort(options.reasoningEffort)
    const requested = Number(options.maxTokens)
    const maxOutput =
      Number.isFinite(requested) && requested > 0 ? requested : this.#maxOutput()
    const connection = this.#connection()
    const launch = this.#launchFacts({ system, tools, connection, maxOutput })

    const sessionKey = String(options.sessionId)
    let record = entry.record ?? this.store.get(sessionKey)
    let continuation
    let continuationAfter = 0
    if (entry.process?.parked !== undefined) {
      const seen = record?.seen ?? []
      const matched = matchPrefix(seen, current)
      const results = collectToolResults(messages, entry.process.parked)
      const complete = [...entry.process.parked].every((id) => results.has(id))
      if (complete && matched === seen.length) {
        continuation = results
        continuationAfter = matched > 0 ? current[matched - 1].end : 0
      } else {
        await this.#stop(entry, 'the tool round no longer matches the history')
        // The parked Claude turn cannot be resumed, and the saved transcript is
        // no longer a prefix of this history. Start over from the checkpoint.
        this.store.delete(sessionKey)
        record = undefined
      }
    }

    // A live process may only continue a history it has actually seen. An edit,
    // an undo or a model switch breaks that prefix and the process is retired.
    if (entry.process !== undefined && entry.process.parked === undefined) {
      const seen = record?.seen ?? []
      const matched = matchPrefix(seen, current)
      if (record === undefined || entry.process.session.ended || matched !== seen.length) {
        await this.#stop(entry, 'the history changed')
        continuation = undefined
      } else if (entry.process.launch !== launch && entry.process.parked === undefined) {
        await this.#stop(entry, 'launch settings changed')
        continuation = undefined
      }
    }

    let fresh = entry.process === undefined
    let resume
    let start = 0
    if (!fresh) {
      // A live process already owns the matched prefix. Only the messages after
      // its last delivered message are new, plus any context republished since.
      const matched = record === undefined ? 0 : matchPrefix(record.seen, current)
      start = matched === 0 ? 0 : current[matched - 1].end
    }
    if (fresh && continuation === undefined) {
      // Decide whether this history continues the saved Claude transcript.
      if (record !== undefined) {
        const matched = matchPrefix(record.seen, current)
        const sameSystem = (record.system ?? hash('')) === systemKey
        if (matched === record.seen.length && sameSystem) {
          resume = record.claudeSessionId
          // Start right after the last message Claude saw so any context
          // republished since then travels with the new user input.
          start = matched === 0 ? 0 : current[matched - 1].end
          if (matched >= current.length) {
            // Nothing new to say: this is a retry of a finished turn. Regenerate
            // it in a new transcript rather than resuming a turn that replied.
            resume = undefined
            record = undefined
            this.store.delete(sessionKey)
          }
        } else {
          this.store.delete(sessionKey)
          record = undefined
        }
      }
      if (resume !== undefined && !(await this.#sessionExists(resume))) {
        resume = undefined
        record = undefined
        this.store.delete(sessionKey)
      }
      fresh = resume === undefined
    }

    if (entry.process === undefined) {
      await this.#start(entry, options, {
        system,
        tools,
        connection,
        maxOutput,
        model,
        effort,
        resume,
        persist: true,
      })
    }
    const process = entry.process
    if (process === undefined) throw llmError('Claude Code session failed to start', 'START_FAILED')

    // Apply hot-swappable controls before sending input or releasing results.
    if (!fresh && process.model !== model) {
      await process.session.setModel(model)
      process.model = model
    }
    if (!fresh && process.effort !== effort) {
      await process.session.applyEffort(effort)
      process.effort = effort
    }

    if (continuation !== undefined) {
      const extraMessages = userMessagesSince(messages, continuationAfter)
      if (extraMessages.length > 0) {
        const extra = await unseenContent(extraMessages, 0, (attachment) => this.#readImage(attachment))
        if (extra.length > 0) process.session.addUser(extra)
      }
      for (const [id, result] of continuation) {
        process.pending.resolve(id, await mcpResult(result, (attachment) => this.#readImage(attachment)))
      }
      // The parked round is complete once its results are handed back. Leaving
      // the set behind makes the next ordinary turn look like another
      // continuation and try to resolve tool calls that no longer exist.
      process.parked = undefined
    } else {
      const content = await unseenContent(messages, fresh ? 0 : start, (attachment) => this.#readImage(attachment))
      if (content.length === 0) {
        // The process was already launched above. Do not leave it running
        // without a request when validation rejects this turn.
        await this.#stop(entry, 'the request was empty')
        throw llmError('The request carries no message Claude can read.', 'EMPTY_PROMPT')
      }
      // A rebuilt transcript can end on tool results rather than a user turn.
      // Say what to do instead of leaving Claude waiting for a message.
      const last = messages[messages.length - 1]
      if (last !== undefined && last.role !== 'user') {
        content.push({ type: 'text', text: 'Continue the task from the conversation above.' })
      }
      process.session.begin(content)
    }

    const turn = new Turn({ tools, pending: process.pending, session: process.session })
    process.session.resetUsage()

    let completed = false
    let parked = false
    let promptDelivered = false
    const seen = current.map((group) => ({
      role: group.role,
      hash: group.hash,
      ...(group.provider !== undefined ? { provider: group.provider } : {}),
    }))
    let abortTimer
    const onAbort = () => {
      void process.session.interrupt()
      // A child that is alive but wedged never answers the interrupt. Closing
      // the query is the one teardown that does not need its cooperation.
      abortTimer = setTimeout(() => {
        if (options.signal?.aborted === true) void process.session.stop()
      }, 5000)
      abortTimer.unref?.()
    }
    options.signal?.addEventListener('abort', onAbort, { once: true })

    try {
      promptDelivered = true
      const iterator = process.session.read(options.signal, undefined, tools)
      while (true) {
        const step = await iterator.next()
        if (step.done === true) break
        for (const chunk of turn.push(step.value)) yield chunk
      }
      const outcome = process.session.outcome
      if (outcome?.kind === 'tools') {
        parked = true
        process.parked = new Set(turn.replyBlocks.filter((block) => block.type === 'tool-call').map((block) => block.id))
        this.#remember(entry, options, [...seen, replyGroup(turn.replyBlocks)], false)
      } else if (outcome?.kind === 'done') {
        this.#remember(entry, options, [...seen, replyGroup(turn.replyBlocks)], false)
      } else {
        throw llmError('Claude Code ended the turn without a result.', 'PROVIDER_ERROR')
      }
      completed = true
    } catch (error) {
      if (options.signal?.aborted === true || error?.name === 'AbortError') {
        // Keep what Claude already owns when input reached it; otherwise drop
        // the record so the next attempt replays instead of resuming a session
        // that never received its history.
        if (promptDelivered) this.#remember(entry, options, seen, true)
        else {
          this.store.delete(sessionKey)
          entry.record = undefined
        }
        await this.#stop(entry, 'the turn was cancelled')
        throw abortError()
      }
      if (resume !== undefined || !promptDelivered) {
        // A resumed transcript failed, or a fresh replay failed before the
        // final request was delivered: replay from scratch next time.
        this.store.delete(sessionKey)
        entry.record = undefined
      } else {
        this.#remember(entry, options, seen, true)
      }
      await this.#stop(entry, 'the turn failed')
      throw error
    } finally {
      options.signal?.removeEventListener('abort', onAbort)
      if (abortTimer !== undefined) clearTimeout(abortTimer)
      if (!completed && !parked) {
        // The consumer abandoned the stream. Nothing is waiting for its turn,
        // so the process is not worth keeping.
        this.#remember(entry, options, seen, true)
        await this.#stop(entry, 'the stream was abandoned')
      }
    }
  }

  #remember(entry, options, seen, interrupted) {
    const id = String(options.sessionId)
    const process = entry.process
    if (process === undefined) return
    const record = {
      claudeSessionId: process.session.id,
      seen,
      interrupted,
      system: hash(systemText(options)),
    }
    entry.record = record
    this.store.set(id, record)
  }

  /** One-shot calls (titles, summaries) get their own ephemeral process. */
  async *#ephemeral(options) {
    const messages = options.messages ?? []
    const tools = []
    const system = systemText(options)
    const model = options.model
    const effort = mapEffort(options.reasoningEffort)
    const requested = Number(options.maxTokens)
    const maxOutput =
      Number.isFinite(requested) && requested > 0 ? requested : this.#maxOutput()
    const base = await this.#baseOptions({ persist: false, model, effort, maxOutput })
    const sdk = await loadSdk()

    let controller
    const input = new ReadableStream({
      start(next) {
        controller = next
      },
    })
    const query = sdk.query({
      prompt: input,
      options: {
        ...base,
        // A side call (title, summary) is a standalone task. Claude Code's own
        // prompt would compete with the harness's instruction, so the harness's
        // prompt replaces it, as opencode does for its utility calls.
        systemPrompt:
          system.trim().length > 0
            ? { type: 'custom', prompt: system, snapshot: false }
            : {
                type: 'preset',
                preset: 'claude_code',
                snapshot: false,
                append: this.#append(''),
              },
        mcpServers: {},
      },
    })
    const session = new ClaudeSession(query, controller, query[Symbol.asyncIterator](), {
      sessionId: crypto.randomUUID(),
      persist: false,
      tools: 0,
    })
    const pending = new PendingTools()
    const turn = new Turn({ tools, pending, session })
    try {
      const content = await unseenContent(messages, 0, (attachment) => this.#readImage(attachment))
      if (content.length === 0) throw llmError('The request carries no message Claude can read.', 'EMPTY_PROMPT')
      // A summary request often ends on an assistant message: the history is the
      // input and the system prompt is the instruction. Say so instead of
      // leaving a checkpoint that tells Claude to wait for a user message.
      const last = messages[messages.length - 1]
      if (last !== undefined && last.role !== 'user') {
        content.push({ type: 'text', text: 'Follow the system instruction using the conversation above.' })
      }
      await withDeadline(session.ready, START_TIMEOUT_MS, 'Claude Code did not start within 30 seconds.')
      session.begin(content)
      const iterator = session.read(options.signal, undefined, tools)
      while (true) {
        const step = await iterator.next()
        if (step.done === true) break
        for (const chunk of turn.push(step.value)) yield chunk
      }
    } finally {
      await session.stop()
    }
  }

  async #readImage(attachment) {
    if (attachment === undefined || attachment === null) return undefined
    // Images decoded from a Chat Completions wire request carry their bytes
    // inline instead of a durable attachment-store reference.
    const inline = attachment.data
    if (typeof inline === 'string' || inline instanceof Uint8Array) {
      return {
        mediaType: attachment.mediaType ?? 'image/png',
        data: typeof inline === 'string' ? Buffer.from(inline, 'base64') : inline,
      }
    }
    const attachments = this.ctx?.get?.('attachments')
    if (attachments === undefined || typeof attachments.readImage !== 'function') return undefined
    try {
      const stored = await attachments.readImage(attachment)
      return { mediaType: attachment.mediaType ?? stored?.ref?.mediaType ?? 'image/png', data: stored.data }
    } catch (error) {
      this.log?.debug?.('claude-native: could not read image attachment: %s', error?.message ?? error)
      return undefined
    }
  }

  async #armIdle(entry) {
    this.#cancelIdle(entry)
    const process = entry.process
    if (process === undefined) return
    // A turn parked on tool results may wait on a subagent or a permission
    // prompt for a long time. Keep it, but never forever: an abandoned round
    // would otherwise leave a Claude process alive until DSH exits.
    const minutes = Number(
      value(this.config, process.parked !== undefined ? 'parkedMinutes' : 'idleMinutes', process.parked !== undefined ? 30 : 5),
    )
    const delay = Number.isFinite(minutes) && minutes > 0 ? minutes * 60_000 : IDLE_MS
    entry.idle = setTimeout(() => {
      entry.idle = undefined
      void this.#stop(entry, 'idle')
    }, delay)
    entry.idle.unref?.()
  }

  #cancelIdle(entry) {
    if (entry.idle !== undefined) clearTimeout(entry.idle)
    entry.idle = undefined
  }

  async #stop(entry, reason) {
    const process = entry.process
    entry.process = undefined
    if (process === undefined) return
    this.log?.debug?.('claude-native: stopping Claude process (%s)', reason ?? 'no reason')
    process.pending.clear()
    await process.session.stop()
  }
}
