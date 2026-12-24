/**
 * Broad behavior suite for lib/adapter.js against a fake Claude Agent SDK.
 *
 * Covers the non-wire adapter paths the focused suites do not: constructor
 * metadata, catalog probing, launch-option contracts, ephemeral (titles /
 * compaction / summary) calls, record persistence and resume across adapter
 * instances, fresh-replay triggers, parked tool rounds, abort/error mapping,
 * usage accounting, effort/model handling, idle and parked timers, disposal,
 * and content edge cases (empty requests, images).
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mock, test } from 'node:test'

const HOME = mkdtempSync(join(tmpdir(), 'dsh-claude-behavior-'))
process.env.DSH_HOME = HOME

const state = {
  processes: 0,
  queries: [],
  inputs: [],
  knownSessions: new Set(),
  setModel: [],
  applyFlagSettings: [],
  interrupts: 0,
  closes: 0,
  scenario: 'echo',
  toolProcess: 0,
  gate: undefined,
  gateAborted: false,
  onInterrupt: undefined,
  failInit: undefined,
  version: '2.1.346',
  models: [],
  getSessionInfoBehavior: 'known',
}

function resetState(overrides = {}) {
  state.processes = 0
  state.queries = []
  state.inputs = []
  state.knownSessions = new Set()
  state.setModel = []
  state.applyFlagSettings = []
  state.interrupts = 0
  state.closes = 0
  state.scenario = 'echo'
  state.toolProcess = 0
  state.gate = undefined
  state.gateAborted = false
  state.onInterrupt = undefined
  state.failInit = undefined
  state.version = '2.1.346'
  state.models = []
  state.getSessionInfoBehavior = 'known'
  Object.assign(state, overrides)
}

function inputText(value) {
  const blocks = value?.message?.content ?? []
  if (typeof blocks === 'string') return blocks
  return blocks
    .filter((block) => block?.type === 'text')
    .map((block) => block.text)
    .join('\n')
}

function inputBlocks(value) {
  const blocks = value?.message?.content ?? []
  return Array.isArray(blocks) ? blocks : []
}

function assistantMessage(id, content) {
  return { type: 'assistant', parent_tool_use_id: null, message: { id, role: 'assistant', content } }
}

function resultMessage(overrides = {}) {
  return {
    type: 'result',
    subtype: 'success',
    is_error: false,
    stop_reason: 'end_turn',
    usage: { input_tokens: 10, output_tokens: 2 },
    ...overrides,
  }
}

function fakeQuery({ prompt, options }) {
  const processNumber = (state.processes += 1)
  state.queries.push({ processNumber, prompt, options })
  if (options.resume !== undefined) state.knownSessions.add(options.resume)
  else if (options.sessionId !== undefined) state.knownSessions.add(options.sessionId)
  let readerRef
  const iterator = (async function* () {
    const reader = prompt.getReader()
    readerRef = reader
    while (true) {
      const { done, value } = await reader.read()
      if (done) return
      state.inputs.push({ processNumber, text: inputText(value), blocks: inputBlocks(value) })
      if (state.scenario === 'gate') {
        if (state.gate !== undefined) await state.gate
        if (state.gateAborted === true) return
        yield assistantMessage(`msg-gate-${processNumber}`, [{ type: 'text', text: 'gated-reply' }])
        yield resultMessage()
        continue
      }
      if (state.scenario === 'slow-first') {
        yield assistantMessage(`msg-slow-${processNumber}-a`, [{ type: 'text', text: 'first-half' }])
        if (state.gate !== undefined) await state.gate
        yield assistantMessage(`msg-slow-${processNumber}-b`, [{ type: 'text', text: 'second-half' }])
        yield resultMessage()
        continue
      }
      if (state.scenario === 'tool-once' && processNumber === state.toolProcess) {
        state.toolProcess = 0
        yield assistantMessage(`msg-tool-${processNumber}`, [
          { type: 'tool_use', id: 'tool-1', name: 'echo', input: { text: 'ping' } },
        ])
        yield { type: 'stream_event', parent_tool_use_id: null, event: { type: 'message_stop' } }
        // The result of the parked round stays buffered: the continuation turn
        // consumes it when it resumes the process (the parked round is ONE
        // Claude turn that ends only when the results arrive).
        yield resultMessage()
        continue
      }
      if (state.scenario === 'tool-steer' && processNumber === state.toolProcess) {
        state.toolProcess = 0
        yield assistantMessage(`msg-tool-${processNumber}`, [
          { type: 'tool_use', id: 'tool-1', name: 'echo', input: { text: 'ping' } },
        ])
        yield { type: 'stream_event', parent_tool_use_id: null, event: { type: 'message_stop' } }
        // The steering message arrives while the turn is parked; capture it
        // before releasing the buffered round result.
        const steering = await reader.read()
        if (steering.done !== true) {
          state.inputs.push({ processNumber, text: inputText(steering.value), blocks: inputBlocks(steering.value) })
        }
        yield resultMessage()
        continue
      }
      if (state.scenario === 'unknown-tool') {
        yield assistantMessage(`msg-unknown-${processNumber}`, [
          { type: 'tool_use', id: 'tool-x', name: 'not-offered', input: {} },
          { type: 'text', text: 'handled by claude code itself' },
        ])
        yield { type: 'stream_event', parent_tool_use_id: null, event: { type: 'message_stop' } }
        yield resultMessage()
        continue
      }
      if (state.scenario === 'no-result') {
        yield assistantMessage(`msg-nr-${processNumber}`, [{ type: 'text', text: 'text but no result' }])
        return
      }
      if (state.scenario === 'error-result') {
        yield resultMessage({
          subtype: 'error_during_execution',
          is_error: true,
          errors: ['boom during execution'],
        })
        continue
      }
      if (state.scenario === 'overloaded') {
        yield resultMessage({ subtype: 'error_max_turns', is_error: true, api_error_status: 500, errors: [] })
        continue
      }
      if (state.scenario === 'login') {
        yield resultMessage({ subtype: 'error_during_execution', is_error: true, errors: ['Please run /login'] })
        continue
      }
      if (state.scenario === 'max-tokens') {
        yield assistantMessage(`msg-mt-${processNumber}`, [{ type: 'text', text: 'truncated' }])
        yield resultMessage({ stop_reason: 'max_tokens' })
        continue
      }
      if (state.scenario === 'usage-events') {
        yield {
          type: 'stream_event',
          parent_tool_use_id: null,
          event: {
            type: 'message_start',
            message: {
              id: `msg-usage-${processNumber}`,
              usage: { input_tokens: 100, cache_read_input_tokens: 60, cache_creation_input_tokens: 5 },
            },
          },
        }
        yield {
          type: 'stream_event',
          parent_tool_use_id: null,
          event: { type: 'message_delta', usage: { output_tokens: 7, output_tokens_details: { thinking_tokens: 3 } } },
        }
        yield assistantMessage(`msg-usage-${processNumber}`, [{ type: 'text', text: 'usage reply' }])
        // Whole-turn aggregate that must NOT be added on top of per-message usage.
        yield resultMessage({ usage: { input_tokens: 999, output_tokens: 999 } })
        continue
      }
      if (state.scenario === 'thinking') {
        yield {
          type: 'stream_event',
          parent_tool_use_id: null,
          event: { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: 'hmm ' } },
        }
        yield {
          type: 'stream_event',
          parent_tool_use_id: null,
          event: { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'more' } },
        }
        yield {
          type: 'stream_event',
          parent_tool_use_id: null,
          event: { type: 'content_block_stop', index: 0 },
        }
        yield assistantMessage(`msg-think-${processNumber}`, [{ type: 'text', text: 'answered' }])
        yield resultMessage()
        continue
      }
      yield assistantMessage(`msg-${processNumber}-${state.inputs.length}`, [
        { type: 'text', text: `Echo: ${inputText(value)}` },
      ])
      yield resultMessage()
    }
  })()
  return {
    [Symbol.asyncIterator]: () => iterator,
    initializationResult: async () => {
      if (state.failInit !== undefined) throw state.failInit
      return { claude_code_version: state.version, models: state.models }
    },
    interrupt: async () => {
      state.interrupts += 1
      state.onInterrupt?.(readerRef)
    },
    close: () => {
      state.closes += 1
    },
    setModel: async (model) => {
      state.setModel.push(model)
    },
    applyFlagSettings: async (settings) => {
      state.applyFlagSettings.push(settings)
    },
    getContextUsage: async () => ({ rawMaxTokens: 1_000_000 }),
  }
}

mock.module('@anthropic-ai/claude-agent-sdk', {
  exports: {
    query: fakeQuery,
    getSessionInfo: async (id) => {
      if (state.getSessionInfoBehavior === 'throw') throw new Error('transient failure')
      if (state.getSessionInfoBehavior === 'missing') return undefined
      return state.knownSessions.has(id) ? { sessionId: id } : undefined
    },
  },
})

const { ClaudeNativeAdapter, PROVIDER, PROVIDER_NAME } = await import('../lib/adapter.js')

const system = (text) => ({ role: 'system', content: [{ type: 'text', text }], source: { kind: 'system-prompt' } })
const user = (text, source = { kind: 'user' }) => ({ role: 'user', content: [{ type: 'text', text }], source })
const assistant = (content, extra = {}) => ({
  role: 'assistant',
  content: Array.isArray(content) ? content : [{ type: 'text', text: content }],
  source: { kind: 'model', provider: 'claude-native' },
  ...extra,
})
const toolResult = (id, text, extra = {}) => ({
  role: 'tool',
  content: [{ type: 'text', text }],
  toolCallId: id,
  source: { kind: 'tool', callId: id },
  ...extra,
})
const echoTool = {
  name: 'echo',
  description: 'Echo text',
  parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
}

function config(extra = {}) {
  return { executable: process.execPath, cwd: process.cwd(), ...extra }
}

function makeAdapter(extraConfig = {}, ctxExtra = {}) {
  return new ClaudeNativeAdapter({
    config: config(extraConfig),
    ctx: { get: () => undefined, llm: {}, ...ctxExtra },
  })
}

async function runStep(adapter, options) {
  const chunks = []
  for await (const chunk of adapter.stream(options)) chunks.push(chunk)
  return {
    chunks,
    blocks: chunks.filter((chunk) => chunk.type === 'block-end').map((chunk) => chunk.block),
    text: chunks.filter((chunk) => chunk.type === 'text-delta').map((chunk) => chunk.text).join(''),
    finish: chunks.find((chunk) => chunk.type === 'finish')?.reason,
    usage: chunks.find((chunk) => chunk.type === 'usage')?.usage,
  }
}

async function rejectsStream(adapter, options, pattern) {
  await assert.rejects(async () => {
    for await (const _chunk of adapter.stream(options)) void _chunk
  }, pattern)
}

// ---------------------------------------------------------------------------
// Constructor defaults and metadata
// ---------------------------------------------------------------------------

test('provider metadata: providerInfo, image pricing, retry policy', async () => {
  resetState()
  const adapter = makeAdapter()
  try {
    assert.equal(PROVIDER, 'claude-native')
    assert.equal(PROVIDER_NAME, 'Claude Native')
    assert.deepEqual(adapter.providerInfo('claude-native'), { id: 'claude-native', name: 'Claude Native' })
    assert.equal(adapter.imageRequestPricing(), undefined)
    assert.deepEqual(adapter.imageRequestTarget('claude-native', 'sonnet', { width: 10, height: 20, bytes: 30 }), {
      width: 10,
      height: 20,
      maxBytes: 30,
    })
    const policy = adapter.providerRetryPolicy()
    assert.equal(policy.mode, 'normal')
    assert.equal(policy.maxRetries, 0, 'Claude Code retries itself; the harness must not retry')
    assert.deepEqual(policy.retryableCodes, [])
  } finally {
    await adapter.dispose()
  }
})

test('listModels advertises the fallback catalog before any probe answers', async () => {
  resetState()
  const adapter = makeAdapter()
  try {
    const models = await adapter.listModels('claude-native')
    assert.deepEqual(
      models.map((model) => model.id).sort(),
      ['haiku', 'opus', 'sonnet'],
    )
    for (const model of models) {
      assert.equal(model.provider, 'claude-native')
      assert.deepEqual(model.inputModalities, ['text', 'image'])
      assert.equal(typeof model.name, 'string')
    }
  } finally {
    await adapter.dispose()
  }
})

test('catalog probe replaces the fallback list with the models Claude reports', async () => {
  resetState({
    models: [
      { value: 'default' },
      { value: 'sonnet', displayName: 'Sonnet 4', description: 'balanced', supportedEffortLevels: ['low', 'high', 'weird'] },
      { value: 'haiku' },
    ],
  })
  const adapter = makeAdapter()
  try {
    const probed = await adapter.catalog.refresh()
    assert.deepEqual(probed.map((model) => model.id), ['sonnet', 'haiku'], '`default` is filtered out')
    assert.equal(probed[0].name, 'Sonnet 4')
    assert.equal(probed[0].description, 'balanced')
    const models = await adapter.listModels('claude-native')
    assert.deepEqual(models.map((model) => model.id), ['sonnet', 'haiku'])
    assert.equal(models[0].description, 'balanced')
  } finally {
    await adapter.dispose()
  }
})

test('listModels honors the configured allowlist while hidden models still resolve', async () => {
  resetState({
    models: [
      { value: 'opus', displayName: 'Opus', supportedEffortLevels: ['high'] },
      { value: 'sonnet', displayName: 'Sonnet' },
      { value: 'haiku', displayName: 'Haiku' },
    ],
  })
  const adapter = makeAdapter({ models: ['sonnet'] })
  try {
    await adapter.catalog.refresh()
    const models = await adapter.listModels('claude-native')
    assert.deepEqual(models.map((model) => model.id), ['sonnet'])
    const hidden = await adapter.resolveModel('claude-native', 'opus')
    assert.equal(hidden.name, 'Opus')
    assert.deepEqual(hidden.reasoning.efforts.map((effort) => effort.id), ['high'])
  } finally {
    await adapter.dispose()
  }
})

test('resolveModel maps efforts, context window and configured maxOutputTokens', async () => {
  resetState({
    models: [{ value: 'sonnet', displayName: 'Sonnet', supportedEffortLevels: ['low', 'medium', 'xhigh', 'bogus'] }],
  })
  const adapter = makeAdapter({ maxOutputTokens: 4096 })
  try {
    await adapter.catalog.refresh()
    const resolved = await adapter.resolveModel('claude-native', 'sonnet')
    assert.equal(resolved.provider, 'claude-native')
    assert.equal(resolved.id, 'sonnet')
    assert.equal(resolved.name, 'Sonnet')
    assert.equal(resolved.context.contextWindow, 1_000_000, 'discovered via getContextUsage')
    assert.equal(resolved.defaultMaxTokens, 4096)
    assert.deepEqual(resolved.inputModalities, ['text', 'image'])
    assert.deepEqual(
      resolved.reasoning.efforts.map((effort) => effort.id),
      ['low', 'medium', 'xhigh'],
      'unknown effort ids are filtered',
    )
    assert.deepEqual(
      resolved.reasoning.efforts.map((effort) => effort.name),
      ['Low', 'Medium', 'Extra high'],
    )
  } finally {
    await adapter.dispose()
  }
})

test('resolveModel falls back for unknown models and prepareCall wires stream()', async () => {
  resetState()
  const adapter = makeAdapter()
  try {
    const resolved = await adapter.resolveModel('claude-native', 'mystery-model')
    assert.equal(resolved.id, 'mystery-model')
    assert.equal(resolved.name, 'mystery-model')
    assert.equal(resolved.context.contextWindow, 200_000)
    assert.equal(resolved.defaultMaxTokens, undefined)
    assert.equal(resolved.reasoning, undefined)
    assert.deepEqual(resolved.inputModalities, ['text', 'image'])

    const prepared = await adapter.prepareCall('claude-native', 'mystery-model')
    assert.equal(prepared.model.id, 'mystery-model')
    assert.equal(typeof prepared.stream, 'function')
  } finally {
    await adapter.dispose()
  }
})

// ---------------------------------------------------------------------------
// Launch option contract
// ---------------------------------------------------------------------------

test('primary launch passes the isolation contract to the SDK', async () => {
  resetState()
  const adapter = makeAdapter()
  try {
    await runStep(adapter, {
      provider: 'claude-native',
      model: 'sonnet',
      sessionId: 'launch-options',
      messages: [system('be kind'), user('hello')],
      tools: [echoTool],
    })
    const { options } = state.queries[0]
    assert.deepEqual(options.settingSources, [], 'no settings files may be read')
    assert.deepEqual(options.settings, { disableAllHooks: true })
    assert.equal(options.strictMcpConfig, true)
    assert.deepEqual(options.skills, [])
    assert.deepEqual(options.tools, [])
    assert.equal(options.permissionMode, 'dontAsk')
    assert.deepEqual(options.allowedTools, ['mcp__harness__*'])
    assert.deepEqual(options.thinking, { type: 'adaptive', display: 'summarized' })
    assert.equal(options.verbatimPrompts, true)
    assert.equal(options.includePartialMessages, true)
    assert.equal(options.persistSession, true)
    assert.equal(options.model, 'sonnet')
    assert.equal(options.systemPrompt.type, 'preset')
    assert.equal(options.systemPrompt.preset, 'claude_code')
    assert.equal(options.systemPrompt.snapshot, false)
    assert.match(options.systemPrompt.append, /<runtime_info>/)
    assert.match(options.systemPrompt.append, /be kind/)
    assert.ok(options.mcpServers.harness, 'harness MCP server is registered when tools exist')
    assert.deepEqual(options.toolAliases, { echo: 'mcp__harness__echo' })
    assert.ok(options.hooks?.PreToolUse?.[0]?.hooks?.[0], 'PreToolUse hook is installed')
    assert.equal(options.pathToClaudeCodeExecutable, process.execPath)
    assert.equal(options.cwd, process.cwd())
  } finally {
    await adapter.dispose()
  }
})

test('launch without tools registers no MCP server and no tool aliases', async () => {
  resetState()
  const adapter = makeAdapter()
  try {
    await runStep(adapter, {
      provider: 'claude-native',
      model: 'sonnet',
      sessionId: 'no-tools',
      messages: [user('hello')],
    })
    const { options } = state.queries[0]
    assert.deepEqual(options.mcpServers, {})
    assert.equal(options.toolAliases, undefined)
  } finally {
    await adapter.dispose()
  }
})

test('config plumbing: cwd, maxOutputTokens env, connection env, debug stderr', async () => {
  resetState()
  const adapter = makeAdapter({
    cwd: HOME,
    maxOutputTokens: 2048,
    settings: { baseURL: 'https://gateway.example', apiKey: 'sk-test' },
    headers: { 'x-extra': 'yes' },
    body: { temperature: 0.5 },
    debug: true,
  })
  try {
    await runStep(adapter, {
      provider: 'claude-native',
      model: 'sonnet',
      sessionId: 'config-plumbing',
      messages: [user('hello')],
    })
    const { options } = state.queries[0]
    assert.equal(options.cwd, HOME)
    assert.equal(options.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS, '2048')
    assert.equal(options.env.ANTHROPIC_BASE_URL, 'https://gateway.example')
    assert.equal(options.env.ANTHROPIC_API_KEY, 'sk-test')
    assert.equal(options.env.ANTHROPIC_CUSTOM_HEADERS, 'x-extra: yes')
    assert.equal(options.env.CLAUDE_CODE_EXTRA_BODY, '{"temperature":0.5}')
    assert.equal(options.env.CLAUDE_CODE_DISABLE_CLAUDE_MDS, '1', 'isolation env is applied')
    assert.equal(typeof options.stderr, 'function', 'debug mode attaches a stderr sink')
  } finally {
    await adapter.dispose()
  }
})

test('a missing Claude Code executable fails with CLAUDE_MISSING', async () => {
  resetState()
  const adapter = makeAdapter({ executable: join(HOME, 'definitely-not-claude') })
  try {
    await rejectsStream(
      adapter,
      { provider: 'claude-native', model: 'sonnet', sessionId: 'missing-exe', messages: [user('hi')] },
      (error) => {
        assert.equal(error.code, 'CLAUDE_MISSING')
        assert.match(error.message, /definitely-not-claude/)
        return true
      },
    )
  } finally {
    await adapter.dispose()
  }
  const bare = makeAdapter({})
  bare.config.executable = undefined
  const savedPath = process.env.PATH
  try {
    process.env.PATH = HOME
    await rejectsStream(
      bare,
      { provider: 'claude-native', model: 'sonnet', sessionId: 'missing-default', messages: [user('hi')] },
      (error) => {
        assert.equal(error.code, 'CLAUDE_MISSING')
        assert.match(error.message, /claude auth login/)
        return true
      },
    )
  } finally {
    process.env.PATH = savedPath
    await bare.dispose()
  }
})

// ---------------------------------------------------------------------------
// Basic turns and usage accounting
// ---------------------------------------------------------------------------

test('a plain turn streams text, usage and finish, and records the session', async () => {
  resetState()
  const adapter = makeAdapter()
  try {
    const result = await runStep(adapter, {
      provider: 'claude-native',
      model: 'sonnet',
      sessionId: 'plain-turn',
      messages: [system('sys'), user('hello')],
    })
    assert.match(result.text, /Echo: hello/)
    assert.equal(result.finish?.kind, 'stop')
    assert.equal(result.usage?.inputTokens, 10, 'result usage is the fallback when no per-message usage arrived')
    assert.equal(result.usage?.outputTokens, 2)
    const record = adapter.store.get('plain-turn')
    assert.ok(record, 'a record was persisted')
    assert.equal(record.interrupted, false)
    assert.equal(typeof record.claudeSessionId, 'string')
    assert.equal(record.seen.length, 2, 'user group + assistant reply group')
    assert.equal(state.processes, 1)
    assert.equal(adapter.entries.get('plain-turn').process.parked, undefined)
  } finally {
    await adapter.dispose()
  }
})

test('per-message usage wins over the whole-turn aggregate and resets between steps', async () => {
  resetState({ scenario: 'usage-events' })
  const adapter = makeAdapter()
  try {
    const first = await runStep(adapter, {
      provider: 'claude-native',
      model: 'sonnet',
      sessionId: 'usage-1',
      messages: [user('hello')],
    })
    assert.equal(first.usage?.inputTokens, 100)
    assert.equal(first.usage?.cacheReadTokens, 60)
    assert.equal(first.usage?.cacheWriteTokens, 5)
    assert.equal(first.usage?.outputTokens, 7, 'per-message output, not the 999 aggregate')
    assert.equal(first.usage?.reasoningTokens, 3)
    assert.equal(first.usage?.totalTokens, 100 + 60 + 5 + 7, 'totalTokens feeds the cache-hit denominator')

    const second = await runStep(adapter, {
      provider: 'claude-native',
      model: 'sonnet',
      sessionId: 'usage-1',
      messages: [user('hello'), assistant(first.blocks), user('again')],
    })
    assert.equal(second.usage?.inputTokens, 100, 'usage was reset so step two does not double-count')
    assert.equal(second.usage?.outputTokens, 7)
  } finally {
    await adapter.dispose()
  }
})

test('thinking blocks stream as reasoning deltas', async () => {
  resetState({ scenario: 'thinking' })
  const adapter = makeAdapter()
  try {
    const result = await runStep(adapter, {
      provider: 'claude-native',
      model: 'sonnet',
      sessionId: 'thinking-turn',
      messages: [user('think hard')],
    })
    const reasoning = result.chunks.filter((chunk) => chunk.type === 'reasoning-delta').map((chunk) => chunk.text).join('')
    assert.equal(reasoning, 'hmm more')
    assert.equal(result.text, 'answered')
    assert.equal(result.finish?.kind, 'stop')
  } finally {
    await adapter.dispose()
  }
})

test('max_tokens stop reason maps to a max-tokens finish', async () => {
  resetState({ scenario: 'max-tokens' })
  const adapter = makeAdapter()
  try {
    const result = await runStep(adapter, {
      provider: 'claude-native',
      model: 'sonnet',
      sessionId: 'max-tokens-turn',
      messages: [user('go')],
    })
    assert.deepEqual(result.finish, { kind: 'max-tokens' })
  } finally {
    await adapter.dispose()
  }
})

// ---------------------------------------------------------------------------
// Ephemeral calls (titles, compaction, summaries)
// ---------------------------------------------------------------------------

test('a purpose call runs an ephemeral process that never touches the record', async () => {
  resetState()
  const adapter = makeAdapter()
  try {
    const result = await runStep(adapter, {
      provider: 'claude-native',
      model: 'haiku',
      sessionId: 'titles-session',
      purpose: 'titles',
      system: 'Name this conversation in three words.',
      messages: [user('how do I rebase?')],
    })
    assert.equal(result.finish?.kind, 'stop')
    assert.equal(state.processes, 1)
    const { options } = state.queries[0]
    assert.equal(options.persistSession, false, 'ephemeral processes do not persist')
    assert.equal(options.systemPrompt.type, 'custom', 'the harness prompt replaces Claude Code persona')
    assert.equal(options.systemPrompt.prompt, 'Name this conversation in three words.')
    assert.deepEqual(options.mcpServers, {})
    assert.equal(adapter.entries.size, 0, 'no session entry is created')
    assert.equal(adapter.store.get('titles-session'), undefined, 'the persisted record is untouched')
    assert.equal(state.knownSessions.has('titles-session'), false)
  } finally {
    await adapter.dispose()
  }
})

test('every purpose call launches its own fresh process', async () => {
  resetState()
  const adapter = makeAdapter()
  try {
    for (const purpose of ['titles', 'compaction', 'summary']) {
      await runStep(adapter, {
        provider: 'claude-native',
        model: 'haiku',
        sessionId: 'side-calls',
        purpose,
        messages: [user('call')],
      })
    }
    assert.equal(state.processes, 3, 'each side call gets a brand new process')
    assert.equal(adapter.store.get('side-calls'), undefined)
  } finally {
    await adapter.dispose()
  }
})

test('an ephemeral call without a system prompt keeps the Claude preset', async () => {
  resetState()
  const adapter = makeAdapter()
  try {
    await runStep(adapter, {
      provider: 'claude-native',
      model: 'haiku',
      sessionId: 'eph-preset',
      purpose: 'summary',
      messages: [user('summarize')],
    })
    const { options } = state.queries[0]
    assert.equal(options.systemPrompt.type, 'preset')
    assert.equal(options.systemPrompt.preset, 'claude_code')
    assert.match(options.systemPrompt.append, /<runtime_info>/)
  } finally {
    await adapter.dispose()
  }
})

test('an ephemeral summary ending on an assistant message gets a follow instruction', async () => {
  resetState()
  const adapter = makeAdapter()
  try {
    await runStep(adapter, {
      provider: 'claude-native',
      model: 'haiku',
      sessionId: 'eph-tail',
      purpose: 'summary',
      system: 'Summarize the conversation.',
      messages: [user('question'), assistant('answer')],
    })
    const input = state.inputs.at(-1)
    assert.match(input.text, /Follow the system instruction using the conversation above\./)
    assert.match(input.text, /question/)
    assert.match(input.text, /answer/)
  } finally {
    await adapter.dispose()
  }
})

test('an ephemeral call with no readable message fails EMPTY_PROMPT', async () => {
  resetState()
  const adapter = makeAdapter()
  try {
    await rejectsStream(
      adapter,
      {
        provider: 'claude-native',
        model: 'haiku',
        sessionId: 'eph-empty',
        purpose: 'titles',
        messages: [system('only a system prompt')],
      },
      (error) => {
        assert.equal(error.code, 'EMPTY_PROMPT')
        return true
      },
    )
    assert.equal(state.processes, 1, 'the launch happens before content validation')
    assert.equal(state.closes, 1, 'the ephemeral process is always stopped')
    assert.equal(adapter.entries.size, 0)
  } finally {
    await adapter.dispose()
  }
})

test('a primary call with no readable message fails EMPTY_PROMPT and stops the process', async () => {
  resetState()
  const adapter = makeAdapter()
  try {
    await rejectsStream(
      adapter,
      { provider: 'claude-native', model: 'sonnet', sessionId: 'primary-empty', messages: [system('sys')] },
      (error) => {
        assert.equal(error.code, 'EMPTY_PROMPT')
        return true
      },
    )
    assert.equal(state.processes, 1, 'the launch happens before content validation')
    assert.equal(adapter.store.get('primary-empty'), undefined, 'an empty request leaves no record')
    assert.equal(state.closes, 1, 'the started process is torn down on EMPTY_PROMPT')
    assert.equal(adapter.entries.get('primary-empty').process, undefined, 'no process survives the rejected turn')
  } finally {
    await adapter.dispose()
  }
})

// ---------------------------------------------------------------------------
// Record persistence and resume across adapter instances
// ---------------------------------------------------------------------------

test('records survive an adapter restart and warm history resumes the transcript', async () => {
  resetState()
  const first = makeAdapter()
  let claudeSessionId
  try {
    await runStep(first, {
      provider: 'claude-native',
      model: 'sonnet',
      sessionId: 'persist-1',
      messages: [system('sys'), user('hello')],
    })
    claudeSessionId = first.store.get('persist-1').claudeSessionId
  } finally {
    await first.dispose()
  }

  const knownSessions = state.knownSessions
  resetState()
  // Claude Code's own knowledge of its transcripts survives the restart; only
  // the observation counters are reset.
  state.knownSessions = knownSessions
  const second = makeAdapter()
  try {
    const record = second.store.get('persist-1')
    assert.ok(record, 'the new adapter instance reads the persisted record')
    assert.equal(record.claudeSessionId, claudeSessionId)
    const result = await runStep(second, {
      provider: 'claude-native',
      model: 'sonnet',
      sessionId: 'persist-1',
      messages: [system('sys'), user('hello'), assistant('Echo: hello'), user('next question')],
    })
    assert.equal(result.finish?.kind, 'stop')
    assert.equal(state.processes, 1, 'a new process was launched to resume')
    const { options } = state.queries[0]
    assert.equal(options.resume, claudeSessionId, 'the saved Claude transcript is resumed')
    assert.equal(options.sessionId, undefined)
    const input = state.inputs[0]
    assert.match(input.text, /next question/, 'only the new user message is sent')
    assert.doesNotMatch(input.text, /conversation-checkpoint/, 'warm resume does not replay history')
  } finally {
    await second.dispose()
  }
})

test('a vanished Claude transcript degrades to a fresh replay with a checkpoint', async () => {
  resetState()
  const first = makeAdapter()
  try {
    await runStep(first, {
      provider: 'claude-native',
      model: 'sonnet',
      sessionId: 'persist-2',
      messages: [system('sys'), user('hello')],
    })
    await first.dispose()
  } finally {
    await first.dispose()
  }

  resetState({ getSessionInfoBehavior: 'missing' })
  const second = makeAdapter()
  try {
    const result = await runStep(second, {
      provider: 'claude-native',
      model: 'sonnet',
      sessionId: 'persist-2',
      messages: [system('sys'), user('hello'), assistant('Echo: hello'), user('next')],
    })
    assert.equal(result.finish?.kind, 'stop')
    assert.equal(state.queries[0].options.resume, undefined)
    assert.match(state.inputs[0].text, /conversation-checkpoint/)
    assert.match(state.inputs[0].text, /hello/)
    assert.match(state.inputs[0].text, /next/)
  } finally {
    await second.dispose()
  }
})

test('a transient getSessionInfo failure also degrades to a fresh replay', async () => {
  resetState()
  const first = makeAdapter()
  try {
    await runStep(first, {
      provider: 'claude-native',
      model: 'sonnet',
      sessionId: 'persist-3',
      messages: [user('hello')],
    })
    await first.dispose()
  } finally {
    await first.dispose()
  }

  resetState({ getSessionInfoBehavior: 'throw' })
  const second = makeAdapter()
  try {
    const result = await runStep(second, {
      provider: 'claude-native',
      model: 'sonnet',
      sessionId: 'persist-3',
      messages: [user('hello'), assistant('Echo: hello'), user('next')],
    })
    assert.equal(result.finish?.kind, 'stop')
    assert.equal(state.queries[0].options.resume, undefined)
    assert.match(state.inputs[0].text, /conversation-checkpoint/)
  } finally {
    await second.dispose()
  }
})

test('a system prompt change drops the record and replays from scratch', async () => {
  resetState()
  const first = makeAdapter()
  try {
    await runStep(first, {
      provider: 'claude-native',
      model: 'sonnet',
      sessionId: 'persist-4',
      messages: [system('old system'), user('hello')],
    })
    await first.dispose()
  } finally {
    await first.dispose()
  }

  resetState()
  const second = makeAdapter()
  try {
    await runStep(second, {
      provider: 'claude-native',
      model: 'sonnet',
      sessionId: 'persist-4',
      messages: [system('new system'), user('hello'), assistant('Echo: hello'), user('next')],
    })
    assert.equal(state.queries[0].options.resume, undefined, 'the record is not resumable under a new system')
    const input = state.inputs[0]
    assert.match(input.text, /conversation-checkpoint/)
    assert.match(input.text, /new system|hello/)
  } finally {
    await second.dispose()
  }
})

test('retrying a finished turn regenerates in a new transcript instead of resuming', async () => {
  resetState()
  const adapter = makeAdapter()
  let firstClaudeId
  try {
    const first = await runStep(adapter, {
      provider: 'claude-native',
      model: 'sonnet',
      sessionId: 'retry-turn',
      messages: [system('sys'), user('hello')],
    })
    firstClaudeId = adapter.store.get('retry-turn').claudeSessionId
    await adapter.dispose()
  } finally {
    await adapter.dispose()
  }

  // A restart replays the FULL history (the record's seen prefix plus the
  // stored assistant reply): nothing new to say, so the finished turn is
  // regenerated in a new transcript instead of resuming a session that replied.
  resetState()
  const second = makeAdapter()
  try {
    const retry = await runStep(second, {
      provider: 'claude-native',
      model: 'sonnet',
      sessionId: 'retry-turn',
      messages: [system('sys'), user('hello'), assistant('Echo: hello')],
    })
    assert.equal(retry.finish?.kind, 'stop')
    assert.equal(state.processes, 1)
    assert.equal(state.queries[0].options.resume, undefined, 'a retry does not resume the replied transcript')
    assert.match(state.inputs[0].text, /conversation-checkpoint/, 'the full history is replayed')
    assert.match(state.inputs[0].text, /Continue the task from the conversation above\./)
    const recordAfterRetry = second.store.get('retry-turn')
    assert.ok(recordAfterRetry)
    assert.notEqual(recordAfterRetry.claudeSessionId, firstClaudeId)
  } finally {
    await second.dispose()
  }
})

test('editing history retires the warm process and replays fresh', async () => {
  resetState()
  const adapter = makeAdapter()
  try {
    await runStep(adapter, {
      provider: 'claude-native',
      model: 'sonnet',
      sessionId: 'edit-turn',
      messages: [system('sys'), user('hello')],
    })
    assert.equal(state.processes, 1)
    const edited = await runStep(adapter, {
      provider: 'claude-native',
      model: 'sonnet',
      sessionId: 'edit-turn',
      messages: [system('sys'), user('hello there'), assistant('Echo: hello'), user('next')],
    })
    assert.equal(edited.finish?.kind, 'stop')
    assert.equal(state.processes, 2, 'the edited history broke the prefix; a new process took over')
    assert.equal(state.queries[1].options.resume, undefined)
    assert.match(state.inputs.at(-1).text, /conversation-checkpoint/)
  } finally {
    await adapter.dispose()
  }
})

test('a model switch hot-swaps the warm process without a restart', async () => {
  resetState()
  const adapter = makeAdapter()
  try {
    await runStep(adapter, {
      provider: 'claude-native',
      model: 'sonnet',
      sessionId: 'model-swap',
      messages: [user('hello')],
    })
    assert.equal(state.processes, 1)
    const second = await runStep(adapter, {
      provider: 'claude-native',
      model: 'opus',
      sessionId: 'model-swap',
      messages: [user('hello'), assistant('Echo: hello'), user('again')],
    })
    assert.equal(second.finish?.kind, 'stop')
    assert.equal(state.processes, 1, 'no new process for a model switch')
    assert.deepEqual(state.setModel, ['opus'])
    assert.equal(adapter.entries.get('model-swap').process.model, 'opus')
  } finally {
    await adapter.dispose()
  }
})

test('a launch-settings change (tools) retires the warm process', async () => {
  resetState()
  const adapter = makeAdapter()
  try {
    await runStep(adapter, {
      provider: 'claude-native',
      model: 'sonnet',
      sessionId: 'launch-change',
      messages: [user('hello')],
    })
    assert.equal(state.processes, 1)
    await runStep(adapter, {
      provider: 'claude-native',
      model: 'sonnet',
      sessionId: 'launch-change',
      messages: [user('hello'), assistant('Echo: hello'), user('again')],
      tools: [echoTool],
    })
    assert.equal(state.processes, 2, 'the tool surface changed, so the process was retired')
  } finally {
    await adapter.dispose()
  }
})

// ---------------------------------------------------------------------------
// Effort handling
// ---------------------------------------------------------------------------

test('reasoning effort is mapped, clamped and passed at launch', async () => {
  resetState()
  const adapter = makeAdapter()
  try {
    await runStep(adapter, {
      provider: 'claude-native',
      model: 'sonnet',
      sessionId: 'effort-1',
      reasoningEffort: 'minimal',
      messages: [user('a')],
    })
    assert.equal(state.queries[0].options.effort, 'low', 'minimal maps to low')

    await runStep(adapter, {
      provider: 'claude-native',
      model: 'sonnet',
      sessionId: 'effort-2',
      reasoningEffort: 'none',
      messages: [user('a')],
    })
    assert.equal(state.queries[1].options.effort, undefined, 'none drops the effort entirely')

    await runStep(adapter, {
      provider: 'claude-native',
      model: 'sonnet',
      sessionId: 'effort-3',
      reasoningEffort: 'nonsense',
      messages: [user('a')],
    })
    assert.equal(state.queries[2].options.effort, undefined, 'unknown efforts are ignored')

    await runStep(adapter, {
      provider: 'claude-native',
      model: 'sonnet',
      sessionId: 'effort-4',
      reasoningEffort: 'xhigh',
      messages: [user('a')],
    })
    assert.equal(state.queries[3].options.effort, 'xhigh')
  } finally {
    await adapter.dispose()
  }
})

test('an effort change hot-swaps the warm process via applyFlagSettings', async () => {
  resetState()
  const adapter = makeAdapter()
  try {
    await runStep(adapter, {
      provider: 'claude-native',
      model: 'sonnet',
      sessionId: 'effort-swap',
      reasoningEffort: 'low',
      messages: [user('hello')],
    })
    assert.equal(state.processes, 1)
    await runStep(adapter, {
      provider: 'claude-native',
      model: 'sonnet',
      sessionId: 'effort-swap',
      reasoningEffort: 'high',
      messages: [user('hello'), assistant('Echo: hello'), user('again')],
    })
    assert.equal(state.processes, 1, 'no restart for an effort change')
    assert.deepEqual(state.applyFlagSettings, [{ effortLevel: 'high' }])
  } finally {
    await adapter.dispose()
  }
})

test('per-request maxTokens overrides the configured default', async () => {
  resetState()
  const adapter = makeAdapter({ maxOutputTokens: 2048 })
  try {
    await runStep(adapter, {
      provider: 'claude-native',
      model: 'sonnet',
      sessionId: 'max-output',
      maxTokens: 512,
      messages: [user('hello')],
    })
    assert.equal(state.queries[0].options.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS, '512')
  } finally {
    await adapter.dispose()
  }
})

// ---------------------------------------------------------------------------
// Parked tool rounds (non-wire)
// ---------------------------------------------------------------------------

test('a tool round parks the process and remembers the reply group', async () => {
  resetState({ scenario: 'tool-once', toolProcess: 1 })
  const adapter = makeAdapter()
  try {
    const result = await runStep(adapter, {
      provider: 'claude-native',
      model: 'sonnet',
      sessionId: 'park-1',
      messages: [system('sys'), user('call echo')],
      tools: [echoTool],
    })
    assert.equal(result.finish?.kind, 'tool-calls')
    const call = result.blocks.find((block) => block.type === 'tool-call')
    assert.ok(call)
    assert.equal(call.id, 'tool-1')
    assert.equal(call.name, 'echo')
    assert.equal(JSON.parse(call.arguments).text, 'ping')
    const entry = adapter.entries.get('park-1')
    assert.ok(entry.process.parked instanceof Set)
    assert.deepEqual([...entry.process.parked], ['tool-1'])
    const record = adapter.store.get('park-1')
    assert.equal(record.seen.length, 2, 'user group + assistant reply group')
    assert.equal(record.seen[1].role, 'assistant')
  } finally {
    await adapter.dispose()
  }
})

test('delivering tool results resumes the parked turn and clears parked state', async () => {
  resetState({ scenario: 'tool-once', toolProcess: 1 })
  const adapter = makeAdapter()
  try {
    const history = [system('sys'), user('call echo')]
    const first = await runStep(adapter, {
      provider: 'claude-native',
      model: 'sonnet',
      sessionId: 'park-2',
      messages: history,
      tools: [echoTool],
    })
    const call = first.blocks.find((block) => block.type === 'tool-call')
    const second = await runStep(adapter, {
      provider: 'claude-native',
      model: 'sonnet',
      sessionId: 'park-2',
      messages: [...history, assistant(first.blocks), toolResult(call.id, 'pong')],
      tools: [echoTool],
    })
    assert.equal(second.finish?.kind, 'stop')
    assert.equal(state.processes, 1, 'the parked process was reused')
    assert.equal(adapter.entries.get('park-2').process.parked, undefined, 'parked state is cleared')

    const third = await runStep(adapter, {
      provider: 'claude-native',
      model: 'sonnet',
      sessionId: 'park-2',
      messages: [
        ...history,
        assistant(first.blocks),
        toolResult(call.id, 'pong'),
        assistant(second.blocks),
        user('one more'),
      ],
      tools: [echoTool],
    })
    assert.equal(third.finish?.kind, 'stop')
    assert.equal(state.processes, 1, 'the following normal turn is still warm')
  } finally {
    await adapter.dispose()
  }
})

test('a parked continuation carries extra user steering alongside the results', async () => {
  resetState({ scenario: 'tool-steer', toolProcess: 1 })
  const adapter = makeAdapter()
  try {
    const history = [system('sys'), user('call echo')]
    const first = await runStep(adapter, {
      provider: 'claude-native',
      model: 'sonnet',
      sessionId: 'park-3',
      messages: history,
      tools: [echoTool],
    })
    const call = first.blocks.find((block) => block.type === 'tool-call')
    const second = await runStep(adapter, {
      provider: 'claude-native',
      model: 'sonnet',
      sessionId: 'park-3',
      messages: [...history, assistant(first.blocks), toolResult(call.id, 'pong'), user('actually, steer now')],
      tools: [echoTool],
    })
    assert.equal(second.finish?.kind, 'stop')
    assert.equal(state.processes, 1)
    const steering = state.inputs.find((input) => input.text.includes('actually, steer now'))
    assert.ok(steering, 'the steering message was delivered to the parked process')
    assert.equal(steering.processNumber, 1)
  } finally {
    await adapter.dispose()
  }
})

test('partial tool results break the parked round and force a fresh replay', async () => {
  resetState({ scenario: 'tool-once', toolProcess: 1 })
  const adapter = makeAdapter()
  try {
    const history = [system('sys'), user('call echo')]
    const first = await runStep(adapter, {
      provider: 'claude-native',
      model: 'sonnet',
      sessionId: 'park-4',
      messages: history,
      tools: [echoTool],
    })
    const call = first.blocks.find((block) => block.type === 'tool-call')
    // The continuation is missing the tool result: the round can no longer complete.
    const second = await runStep(adapter, {
      provider: 'claude-native',
      model: 'sonnet',
      sessionId: 'park-4',
      messages: [...history, assistant(first.blocks), user('forget the tool, just answer')],
      tools: [echoTool],
    })
    assert.equal(second.finish?.kind, 'stop')
    assert.equal(state.processes, 2, 'the parked process was retired')
    assert.equal(state.queries[1].options.resume, undefined)
    assert.match(state.inputs.at(-1).text, /conversation-checkpoint/)
    assert.ok(call, 'sanity: the tool call existed in the first round')
    void call
  } finally {
    await adapter.dispose()
  }
})

test('an edited history under a parked round also forces a fresh replay', async () => {
  resetState({ scenario: 'tool-once', toolProcess: 1 })
  const adapter = makeAdapter()
  try {
    const history = [system('sys'), user('call echo')]
    const first = await runStep(adapter, {
      provider: 'claude-native',
      model: 'sonnet',
      sessionId: 'park-5',
      messages: history,
      tools: [echoTool],
    })
    const call = first.blocks.find((block) => block.type === 'tool-call')
    const second = await runStep(adapter, {
      provider: 'claude-native',
      model: 'sonnet',
      sessionId: 'park-5',
      messages: [...history, assistant('totally different reply'), toolResult(call.id, 'pong')],
      tools: [echoTool],
    })
    assert.equal(second.finish?.kind, 'stop')
    assert.equal(state.processes, 2)
    assert.equal(state.queries[1].options.resume, undefined)
  } finally {
    await adapter.dispose()
  }
})

test('duplicate tool results are deduplicated to one delivery', async () => {
  resetState({ scenario: 'tool-once', toolProcess: 1 })
  const adapter = makeAdapter()
  try {
    const history = [system('sys'), user('call echo')]
    const first = await runStep(adapter, {
      provider: 'claude-native',
      model: 'sonnet',
      sessionId: 'park-6',
      messages: history,
      tools: [echoTool],
    })
    const call = first.blocks.find((block) => block.type === 'tool-call')
    const second = await runStep(adapter, {
      provider: 'claude-native',
      model: 'sonnet',
      sessionId: 'park-6',
      messages: [
        ...history,
        assistant(first.blocks),
        toolResult(call.id, 'pong'),
        toolResult(call.id, 'pong again'),
      ],
      tools: [echoTool],
    })
    assert.equal(second.finish?.kind, 'stop')
    assert.equal(state.processes, 1)
  } finally {
    await adapter.dispose()
  }
})

test('a call to a tool the harness did not offer never parks the turn', async () => {
  resetState({ scenario: 'unknown-tool' })
  const adapter = makeAdapter()
  try {
    const result = await runStep(adapter, {
      provider: 'claude-native',
      model: 'sonnet',
      sessionId: 'unknown-tool',
      messages: [user('do the thing')],
      tools: [echoTool],
    })
    assert.equal(result.finish?.kind, 'stop', 'Claude Code answered it itself; the turn simply finished')
    assert.equal(adapter.entries.get('unknown-tool').process.parked, undefined)
  } finally {
    await adapter.dispose()
  }
})

// ---------------------------------------------------------------------------
// Abort, error and teardown mapping
// ---------------------------------------------------------------------------

test('mid-stream abort interrupts the process and records an interrupted turn', async () => {
  let release
  resetState({
    scenario: 'gate',
    onInterrupt: () => {
      state.gateAborted = true
      release()
    },
  })
  state.gate = new Promise((resolve) => { release = resolve })
  const adapter = makeAdapter()
  const controller = new AbortController()
  try {
    const iterator = adapter.stream({
      provider: 'claude-native',
      model: 'sonnet',
      sessionId: 'abort-turn',
      messages: [user('hello')],
      signal: controller.signal,
    })[Symbol.asyncIterator]()
    // Let the turn actually start streaming before cancelling it.
    const pending = iterator.next()
    while (state.inputs.length === 0) await new Promise((resolve) => setTimeout(resolve, 5))
    controller.abort()
    await assert.rejects(pending, (error) => {
      assert.equal(error.name, 'AbortError')
      return true
    })
    assert.ok(state.interrupts >= 1, 'the running turn was interrupted')
    const record = adapter.store.get('abort-turn')
    assert.ok(record)
    assert.equal(record.interrupted, true, 'an interrupted turn is remembered as interrupted')
    assert.equal(adapter.entries.get('abort-turn').process, undefined, 'the process was torn down')
  } finally {
    release()
    await adapter.dispose()
  }
})

test('an aborted stream before delivery stops the process and records an interrupted turn', async () => {
  resetState()
  const adapter = makeAdapter()
  const controller = new AbortController()
  controller.abort()
  try {
    await rejectsStream(
      adapter,
      {
        provider: 'claude-native',
        model: 'sonnet',
        sessionId: 'abort-early',
        messages: [user('hello')],
        signal: controller.signal,
      },
      (error) => {
        assert.equal(error.name, 'AbortError')
        return true
      },
    )
    assert.equal(state.processes, 1, 'the process launched but never received input')
    assert.equal(adapter.entries.get('abort-early').process, undefined, 'the process was torn down')
    const record = adapter.store.get('abort-early')
    assert.ok(record)
    assert.equal(record.interrupted, true)
  } finally {
    await adapter.dispose()
  }
})

test('a failed result is rethrown and the record is marked interrupted', async () => {
  resetState({ scenario: 'error-result' })
  const adapter = makeAdapter()
  try {
    await rejectsStream(
      adapter,
      { provider: 'claude-native', model: 'sonnet', sessionId: 'fail-turn', messages: [user('hello')] },
      (error) => {
        assert.match(error.message, /boom during execution/)
        assert.equal(error.code, 'PROVIDER_ERROR')
        return true
      },
    )
    assert.equal(state.processes, 1, 'no retry: Claude Code owns retries')
    assert.equal(adapter.entries.get('fail-turn').process, undefined)
    const record = adapter.store.get('fail-turn')
    assert.ok(record)
    assert.equal(record.interrupted, true)
  } finally {
    await adapter.dispose()
  }
})

test('a 500 status maps to PROVIDER_ERROR', async () => {
  resetState({ scenario: 'overloaded' })
  const adapter = makeAdapter()
  try {
    await rejectsStream(
      adapter,
      { provider: 'claude-native', model: 'sonnet', sessionId: 'fail-500', messages: [user('hello')] },
      (error) => {
        assert.equal(error.code, 'PROVIDER_ERROR')
        assert.match(error.message, /HTTP 500/)
        return true
      },
    )
  } finally {
    await adapter.dispose()
  }
})

test('a login failure rewrites the /login hint', async () => {
  resetState({ scenario: 'login' })
  const adapter = makeAdapter()
  try {
    await rejectsStream(
      adapter,
      { provider: 'claude-native', model: 'sonnet', sessionId: 'fail-login', messages: [user('hello')] },
      (error) => {
        assert.equal(error.code, 'PROVIDER_ERROR')
        assert.match(error.message, /Run `claude auth login` in a terminal/)
        assert.doesNotMatch(error.message, /Please run \/login/)
        return true
      },
    )
  } finally {
    await adapter.dispose()
  }
})

test('a process that ends without a result surfaces SESSION_CLOSED', async () => {
  resetState({ scenario: 'no-result' })
  const adapter = makeAdapter()
  try {
    await rejectsStream(
      adapter,
      { provider: 'claude-native', model: 'sonnet', sessionId: 'no-result-turn', messages: [user('hello')] },
      (error) => {
        assert.equal(error.code, 'SESSION_CLOSED')
        return true
      },
    )
    const record = adapter.store.get('no-result-turn')
    assert.ok(record)
    assert.equal(record.interrupted, true)
  } finally {
    await adapter.dispose()
  }
})

test('abandoning the stream tears the process down and marks the record', async () => {
  resetState({ scenario: 'slow-first' })
  let release
  state.gate = new Promise((resolve) => { release = resolve })
  const adapter = makeAdapter()
  try {
    for await (const chunk of adapter.stream({
      provider: 'claude-native',
      model: 'sonnet',
      sessionId: 'abandon-turn',
      messages: [user('hello')],
    })) {
      if (chunk.type === 'text-delta') break // the consumer walks away mid-turn
    }
    // Give the generator's finally block a chance to run.
    await new Promise((resolve) => setTimeout(resolve, 20))
    assert.equal(adapter.entries.get('abandon-turn').process, undefined, 'the process was stopped')
    assert.ok(state.closes >= 1)
    const record = adapter.store.get('abandon-turn')
    assert.ok(record)
    assert.equal(record.interrupted, true)
  } finally {
    release()
    await adapter.dispose()
  }
})

test('an initialization failure propagates and tears the process down', async () => {
  resetState({ failInit: new Error('sdk exploded during init') })
  const adapter = makeAdapter()
  try {
    await rejectsStream(
      adapter,
      { provider: 'claude-native', model: 'sonnet', sessionId: 'init-fail', messages: [user('hello')] },
      /sdk exploded during init/,
    )
    assert.equal(state.closes, 1)
    assert.equal(adapter.entries.get('init-fail').process, undefined)
  } finally {
    await adapter.dispose()
  }
})

test('an incompatible Claude Code version is rejected with INCOMPATIBLE_VERSION', async () => {
  resetState({ version: '1.9.9' })
  const adapter = makeAdapter()
  try {
    await rejectsStream(
      adapter,
      { provider: 'claude-native', model: 'sonnet', sessionId: 'old-version', messages: [user('hello')] },
      (error) => {
        assert.equal(error.code, 'INCOMPATIBLE_VERSION')
        assert.match(error.message, /too old/)
        return true
      },
    )
  } finally {
    await adapter.dispose()
  }
})

test('dispose stops every live process and closes the store', async () => {
  resetState()
  const adapter = makeAdapter()
  try {
    await runStep(adapter, {
      provider: 'claude-native',
      model: 'sonnet',
      sessionId: 'dispose-1',
      messages: [user('hello')],
    })
    await runStep(adapter, {
      provider: 'claude-native',
      model: 'sonnet',
      sessionId: 'dispose-2',
      messages: [user('hello')],
    })
    assert.equal(state.processes, 2)
    await adapter.dispose()
    assert.equal(adapter.entries.size, 0)
    assert.ok(state.closes >= 2, 'both Claude processes were closed')
  } finally {
    await adapter.dispose()
  }
})

// ---------------------------------------------------------------------------
// Idle and parked timers
// ---------------------------------------------------------------------------

test('the idle timer stops an unused warm process', async () => {
  resetState()
  const adapter = makeAdapter({ idleMinutes: 0.002 }) // ~120 ms
  try {
    await runStep(adapter, {
      provider: 'claude-native',
      model: 'sonnet',
      sessionId: 'idle-turn',
      messages: [user('hello')],
    })
    assert.ok(adapter.entries.get('idle-turn').process, 'the process is warm right after the turn')
    await new Promise((resolve) => setTimeout(resolve, 300))
    assert.equal(adapter.entries.get('idle-turn').process, undefined, 'the idle timer stopped the process')
    assert.equal(state.processes, 1, 'no restart happened in the meantime')
  } finally {
    await adapter.dispose()
  }
})

test('the parked timer stops an abandoned tool round', async () => {
  resetState({ scenario: 'tool-once', toolProcess: 1 })
  const adapter = makeAdapter({ parkedMinutes: 0.002 }) // ~120 ms
  try {
    await runStep(adapter, {
      provider: 'claude-native',
      model: 'sonnet',
      sessionId: 'parked-idle',
      messages: [system('sys'), user('call echo')],
      tools: [echoTool],
    })
    const entry = adapter.entries.get('parked-idle')
    assert.ok(entry.process.parked, 'the round is parked')
    await new Promise((resolve) => setTimeout(resolve, 300))
    assert.equal(entry.process, undefined, 'the parked process was stopped by its timer')
  } finally {
    await adapter.dispose()
  }
})

test('a new turn cancels the pending idle timer', async () => {
  resetState()
  const adapter = makeAdapter({ idleMinutes: 0.005 }) // ~300 ms
  try {
    await runStep(adapter, {
      provider: 'claude-native',
      model: 'sonnet',
      sessionId: 'idle-cancel',
      messages: [user('hello')],
    })
    await new Promise((resolve) => setTimeout(resolve, 150))
    // The timer was armed but the turn arrives before it fires.
    const second = await runStep(adapter, {
      provider: 'claude-native',
      model: 'sonnet',
      sessionId: 'idle-cancel',
      messages: [user('hello'), assistant('Echo: hello'), user('again')],
    })
    assert.equal(second.finish?.kind, 'stop')
    assert.equal(state.processes, 1, 'the warm process served the second turn')
    assert.equal(adapter.entries.get('idle-cancel').process?.ended ?? false, false)
  } finally {
    await adapter.dispose()
  }
})

// ---------------------------------------------------------------------------
// Content edge cases: images and attachments
// ---------------------------------------------------------------------------

test('image attachments are read through the host and sent as base64', async () => {
  resetState()
  const adapter = new ClaudeNativeAdapter({
    config: config(),
    ctx: {
      llm: {},
      get: (name) =>
        name === 'attachments'
          ? { readImage: async (attachment) => ({ data: Buffer.from('fake-image-bytes'), ref: { mediaType: attachment.mediaType } }) }
          : undefined,
    },
  })
  try {
    const withImage = {
      role: 'user',
      source: { kind: 'user' },
      content: [
        { type: 'text', text: 'describe:' },
        { type: 'image', attachment: { attachmentId: 'a1', mediaType: 'image/png', name: 'pic.png', bytes: 16 } },
      ],
    }
    await runStep(adapter, {
      provider: 'claude-native',
      model: 'sonnet',
      sessionId: 'image-turn',
      messages: [withImage],
    })
    const input = state.inputs.at(-1)
    const image = input.blocks.find((block) => block.type === 'image')
    assert.ok(image, 'the image reached Claude as a content block')
    assert.equal(image.source.type, 'base64')
    assert.equal(image.source.media_type, 'image/png')
    assert.equal(Buffer.from(image.source.data, 'base64').toString(), 'fake-image-bytes')
    assert.match(input.text, /describe:/)
  } finally {
    await adapter.dispose()
  }
})

test('an unreadable image attachment degrades to a text placeholder', async () => {
  resetState()
  const adapter = new ClaudeNativeAdapter({
    config: config(),
    ctx: {
      llm: {},
      get: (name) =>
        name === 'attachments' ? { readImage: async () => { throw new Error('attachment store is offline') } } : undefined,
    },
  })
  try {
    const broken = {
      role: 'user',
      source: { kind: 'user' },
      content: [
      { type: 'image', attachment: { attachmentId: 'a2', mediaType: 'image/jpeg', name: 'broken.jpg', bytes: 4 } },
      ],
    }
    await runStep(adapter, {
      provider: 'claude-native',
      model: 'sonnet',
      sessionId: 'image-fail',
      messages: [broken],
    })
    const input = state.inputs.at(-1)
    assert.match(input.text, /\[image: broken\.jpg\]/)
  } finally {
    await adapter.dispose()
  }
})

test('file attachments and tool-call history render as text', async () => {
  resetState()
  const adapter = makeAdapter()
  try {
    const withFile = {
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'file', attachment: { attachmentId: 'f1', name: 'notes.txt', bytes: 120 } }],
    }
    await runStep(adapter, {
      provider: 'claude-native',
      model: 'sonnet',
      sessionId: 'file-turn',
      messages: [
        withFile,
        assistant([
          { type: 'tool-call', id: 'c1', name: 'echo', arguments: '{"text":"x"}' },
        ]),
        user('next'),
      ],
    })
    const input = state.inputs[0]
    assert.match(input.text, /\[file: notes\.txt \(120 bytes\)\]/)
    assert.match(input.text, /<tool-call id="c1" name="echo">/)
  } finally {
    await adapter.dispose()
  }
})

test('a rebuilt transcript ending on a non-user message gets a continue instruction', async () => {
  resetState()
  const adapter = makeAdapter()
  try {
    await runStep(adapter, {
      provider: 'claude-native',
      model: 'sonnet',
      sessionId: 'tail-assistant',
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'first' }] },
        assistant('a reply'),
      ],
    })
    const input = state.inputs.at(-1)
    assert.match(input.text, /Continue the task from the conversation above\./)
  } finally {
    await adapter.dispose()
  }
})

test('trackedContent replaces middleware-decorated message content in the record', async () => {
  resetState()
  const adapter = makeAdapter()
  try {
    const nudged = {
      role: 'user',
      content: [{ type: 'text', text: 'hello' }, { type: 'text', text: '[MIDDLEWARE-NUDGE]' }],
      source: { kind: 'user' },
      trackedContent: [{ type: 'text', text: 'hello' }],
    }
    const result = await runStep(adapter, {
      provider: 'claude-native',
      model: 'sonnet',
      sessionId: 'tracked',
      messages: [nudged],
    })
    assert.equal(result.finish?.kind, 'stop')
    // The nudge text still reaches Claude...
    assert.match(state.inputs[0].text, /hello/)
    // ...but the record fingerprints the tracked content, so a warm resume
    // later in the session does not treat the nudge as history.
    const record = adapter.store.get('tracked')
    assert.ok(record)
    assert.equal(record.seen.length, 2)
  } finally {
    await adapter.dispose()
  }
})

// ---------------------------------------------------------------------------
// Wire-mode outer adapter (where not already covered by wire-mode.test.js)
// ---------------------------------------------------------------------------

test('a retired wire adapter rejects new streams', async () => {
  resetState()
  const adapter = new ClaudeNativeAdapter({ config: config(), ctx: { get: () => undefined }, wire: true })
  try {
    await adapter.dispose()
    assert.equal(adapter.retiring, true)
    await rejectsStream(
      adapter,
      { provider: 'claude-native', model: 'sonnet', sessionId: 'retired-wire', messages: [user('hello')] },
      (error) => {
        assert.equal(error.code, 'PROVIDER_ERROR')
        assert.match(error.message, /shutting down/)
        return true
      },
    )
  } finally {
    await adapter.dispose()
  }
})

test('an already-aborted wire stream fails with AbortError', async () => {
  resetState()
  const adapter = new ClaudeNativeAdapter({ config: config(), ctx: { get: () => undefined }, wire: true })
  try {
    const controller = new AbortController()
    controller.abort()
    await rejectsStream(
      adapter,
      {
        provider: 'claude-native',
        model: 'sonnet',
        sessionId: 'aborted-wire',
        messages: [user('hello')],
        signal: controller.signal,
      },
      (error) => {
        assert.equal(error.name, 'AbortError')
        return true
      },
    )
    assert.equal(state.processes, 0, 'no Claude process was ever launched')
  } finally {
    await adapter.dispose()
  }
})

test('wire mode shares the core catalog and disposes cleanly', async () => {
  resetState()
  const adapter = new ClaudeNativeAdapter({ config: config(), ctx: { get: () => undefined }, wire: true })
  try {
    assert.equal(adapter.wireMode, true)
    assert.equal(adapter.core.wireMode, false)
    assert.equal(adapter.catalog, adapter.core.catalog)
    await adapter.dispose()
    assert.equal(adapter.wireServer.origin, undefined, 'the loopback server is closed')
  } finally {
    await adapter.dispose()
  }
})

test.after(() => rmSync(HOME, { recursive: true, force: true }))
