/**
 * Offline tests for the session/turn/tools transport layer:
 *  - lib/session.js: ClaudeSession lifecycle, usage accounting, timeouts
 *  - lib/turn.js: SDK message → DSH stream chunk conversion
 *  - lib/tools.js: PendingTools, name mapping, the in-process MCP server
 *
 * No network and no real Claude Code process: the SDK Query is faked.
 */

import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import {
  ClaudeSession,
  MINIMUM_VERSION,
  abortError,
  atLeast,
  withDeadline,
  withTimeout,
} from '../lib/session.js'
import { Turn } from '../lib/turn.js'
import {
  PREFIX,
  PendingTools,
  SERVER_NAME,
  coerceToolInput,
  createToolServer,
  mcpResult,
  originalName,
  shortName,
  toolHooks,
} from '../lib/tools.js'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'

/** Build a ClaudeSession over a fake SDK Query that yields `messages` once. */
function makeSession(messages = [], opts = {}) {
  const enqueued = []
  const state = { interrupts: 0, closes: 0, model: undefined, flagSettings: undefined }
  const input = {
    enqueued,
    closed: false,
    enqueue(message) {
      if (input.closed) throw new Error('Cannot enqueue into a closed stream')
      enqueued.push(message)
    },
    close() {
      input.closed = true
    },
  }
  const iterator = (async function* () {
    yield* messages
  })()
  const query = {
    initializationResult: async () => {
      if (opts.initError !== undefined) throw opts.initError
      return { claude_code_version: opts.version ?? '2.1.346' }
    },
    interrupt: async () => {
      state.interrupts += 1
    },
    close: () => {
      state.closes += 1
    },
    setModel: async (model) => {
      state.model = model
    },
    applyFlagSettings: async (settings) => {
      state.flagSettings = settings
    },
  }
  const session = new ClaudeSession(query, input, iterator, {
    sessionId: 'sess-1',
    persist: true,
    tools: 2,
  })
  return { session, input, query, state }
}

/** Consume `session.read` fully, capturing yielded messages and any throw. */
async function collect(session, tools = [], signal) {
  const seen = []
  try {
    for await (const message of session.read(signal, undefined, tools)) seen.push(message)
    return { seen, error: undefined }
  } catch (error) {
    return { seen, error }
  }
}

const echoTool = {
  name: 'echo',
  description: 'Echo text',
  parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
}

// ---------------------------------------------------------------------------
// lib/session.js — version gate and deadline helpers
// ---------------------------------------------------------------------------

describe('atLeast', () => {
  test('accepts an equal or newer version', () => {
    assert.equal(atLeast('2.1.248', '2.1.248'), true)
    assert.equal(atLeast('2.1.300', '2.1.248'), true)
    assert.equal(atLeast('3.0.0', '2.1.248'), true)
  })

  test('rejects an older version', () => {
    assert.equal(atLeast('2.0.999', '2.1.248'), false)
    assert.equal(atLeast('1.9.0', MINIMUM_VERSION), false)
  })

  test('ignores prerelease and build suffixes', () => {
    assert.equal(atLeast('2.1.248-beta.1', '2.1.248'), true)
    assert.equal(atLeast('2.1.247+build', '2.1.248'), false)
  })

  test('treats missing components as zero', () => {
    assert.equal(atLeast('2.2', '2.1.248'), true)
    assert.equal(atLeast('2.1', '2.1.248'), false)
  })
})

describe('withTimeout', () => {
  test('resolves as soon as the work settles, without waiting out the timeout', async () => {
    const work = new Promise((resolve) => setTimeout(() => resolve(42), 5))
    const started = Date.now()
    await withTimeout(work, 30_000)
    assert.ok(Date.now() - started < 5000, 'must not wait for the full timeout once work settles')
  })

  test('resolves undefined once the timeout elapses even if work never settles', async () => {
    const started = Date.now()
    const outcome = await withTimeout(new Promise(() => {}), 20)
    assert.equal(outcome, undefined)
    assert.ok(Date.now() - started < 2000, 'timeout must not wait for the work')
  })

  test('swallows a rejected work promise', async () => {
    const work = (async () => {
      throw new Error('work failed')
    })()
    assert.equal(await withTimeout(work, 100), undefined)
  })
})

describe('withDeadline', () => {
  test('passes the work result through', async () => {
    assert.equal(await withDeadline(Promise.resolve('ok'), 1000, 'too slow'), 'ok')
  })

  test('rejects with a START_TIMEOUT error when the deadline elapses', async () => {
    await assert.rejects(
      withDeadline(new Promise(() => {}), 20, 'Claude Code did not start within 30 seconds.'),
      (error) => {
        assert.match(error.message, /did not start within 30 seconds/)
        assert.equal(error.code, 'START_TIMEOUT')
        return true
      },
    )
  })
})

test('abortError produces an AbortError-named failure', () => {
  const error = abortError()
  assert.equal(error.name, 'AbortError')
  assert.match(error.message, /aborted/)
})

// ---------------------------------------------------------------------------
// lib/session.js — ClaudeSession lifecycle
// ---------------------------------------------------------------------------

describe('ClaudeSession lifecycle', () => {
  test('ready resolves with the initialization answer and sets initialized', async () => {
    const { session } = makeSession()
    assert.equal(session.initialized, false)
    const init = await session.ready
    assert.equal(init.claude_code_version, '2.1.346')
    assert.equal(session.initialized, true)
    assert.equal(session.running, true)
    assert.equal(session.id, 'sess-1')
  })

  test('ready rejects when the installed Claude Code is too old', async () => {
    const { session } = makeSession([], { version: '2.0.1' })
    await assert.rejects(session.ready, (error) => {
      assert.equal(error.code, 'INCOMPATIBLE_VERSION')
      assert.match(error.message, /too old/)
      return true
    })
  })

  test('ready rejects when initialization itself fails', async () => {
    const { session } = makeSession([], { initError: new Error('spawn failed') })
    await assert.rejects(session.ready, /spawn failed/)
  })

  test('begin enqueues a plain user message', async () => {
    const { session, input } = makeSession()
    session.begin('hello', 'uuid-1')
    assert.deepEqual(input.enqueued[0], {
      type: 'user',
      uuid: 'uuid-1',
      message: { role: 'user', content: 'hello' },
      parent_tool_use_id: null,
    })
  })

  test('addUser enqueues a priority-next steering message', async () => {
    const { session, input } = makeSession()
    session.addUser('more work')
    const message = input.enqueued[0]
    assert.equal(message.type, 'user')
    assert.equal(message.priority, 'next')
    assert.deepEqual(message.message, { role: 'user', content: 'more work' })
    assert.equal(typeof message.uuid, 'string')
    assert.ok(message.uuid.length > 0)
  })

  test('begin and addUser throw SESSION_CLOSED once the session stopped', async () => {
    const { session } = makeSession()
    await session.ready
    await session.stop()
    assert.throws(() => session.begin('x'), (error) => error.code === 'SESSION_CLOSED')
    assert.throws(() => session.addUser('x'), (error) => error.code === 'SESSION_CLOSED')
  })

  test('read yields every message and observes them through onMessage', async () => {
    const messages = [
      { type: 'system', subtype: 'init', mcp_servers: [] },
      { type: 'assistant', parent_tool_use_id: null, message: { id: 'm1', content: [{ type: 'text', text: 'hi' }] } },
      { type: 'result', subtype: 'success', is_error: false, stop_reason: 'end_turn', usage: {} },
    ]
    const { session } = makeSession(messages)
    const observed = []
    const seen = []
    for await (const message of session.read(undefined, (message) => observed.push(message))) {
      seen.push(message)
    }
    assert.equal(seen.length, 3)
    assert.deepEqual(observed, seen)
    assert.deepEqual(session.outcome, { kind: 'done', result: messages[2] })
  })

  test('read throws the translated failure on an error result', async () => {
    const messages = [
      { type: 'result', subtype: 'error_during_execution', errors: ['boom'], is_error: true },
    ]
    const { session } = makeSession(messages)
    const { error, seen } = await collect(session)
    assert.equal(seen.length, 1)
    assert.ok(error !== undefined)
    assert.equal(error.code, 'PROVIDER_ERROR')
    assert.match(error.message, /boom/)
    assert.equal(session.outcome.kind, 'error')
    assert.equal(session.outcome.error, error)
  })

  test('read translates an assistant authentication error into an AUTH failure', async () => {
    const messages = [
      { type: 'rate_limit_event', rate_limit_info: { status: 'allowed' } },
      { type: 'assistant', parent_tool_use_id: null, error: 'authentication_failed', message: { id: 'm1', content: [] } },
      { type: 'result', subtype: 'success', is_error: true, result: 'Please run /login' },
    ]
    const { session } = makeSession(messages)
    const { error } = await collect(session)
    assert.ok(error !== undefined)
    assert.equal(error.code, 'AUTH')
    assert.match(error.message, /Run `claude auth login` in a terminal/)
    assert.equal(session.diagnostics.assistantError, 'authentication_failed')
    assert.deepEqual(session.diagnostics.rateLimit, { status: 'allowed' })
  })

  test('read reports SESSION_CLOSED and marks the session ended when the iterator finishes', async () => {
    const { session } = makeSession([])
    const { error } = await collect(session)
    assert.ok(error !== undefined)
    assert.equal(error.code, 'SESSION_CLOSED')
    assert.equal(session.ended, true)
    assert.equal(session.running, false)
  })

  test('read stops at the tool boundary and leaves the result unconsumed', async () => {
    const assistantTool = {
      type: 'assistant',
      parent_tool_use_id: null,
      message: {
        id: 'm1',
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'tu-1', name: `${PREFIX}echo`, input: { text: 'ping' } }],
      },
    }
    const messageStop = { type: 'stream_event', parent_tool_use_id: null, event: { type: 'message_stop' } }
    const result = { type: 'result', subtype: 'success', is_error: false, stop_reason: 'end_turn', usage: {} }
    const { session } = makeSession([assistantTool, messageStop, result])
    const { seen } = await collect(session, [echoTool])
    assert.deepEqual(seen, [assistantTool, messageStop])
    assert.deepEqual(session.outcome, { kind: 'tools' })
  })

  test('a call to a tool the harness did not offer does not end the step', async () => {
    const unknownToolCall = {
      type: 'assistant',
      parent_tool_use_id: null,
      message: {
        id: 'm1',
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'tu-9', name: 'some_builtin_tool', input: {} }],
      },
    }
    const messageStop = { type: 'stream_event', parent_tool_use_id: null, event: { type: 'message_stop' } }
    const result = { type: 'result', subtype: 'success', is_error: false, stop_reason: 'end_turn', usage: {} }
    const { session } = makeSession([unknownToolCall, messageStop, result])
    const { seen } = await collect(session, [echoTool])
    assert.equal(seen.length, 3)
    assert.equal(session.outcome.kind, 'done')
  })

  test('read throws AbortError when the signal is already aborted', async () => {
    const controller = new AbortController()
    controller.abort()
    const { session } = makeSession([{ type: 'result', subtype: 'success', is_error: false }])
    const { error, seen } = await collect(session, [], controller.signal)
    assert.equal(seen.length, 0)
    assert.equal(error.name, 'AbortError')
  })

  test('interrupt delegates to the query and is a no-op once ended', async () => {
    const { session, state } = makeSession([])
    await session.ready
    await session.interrupt()
    assert.equal(state.interrupts, 1)
    await session.stop()
    assert.equal(state.interrupts, 2, 'stop interrupts a running session exactly once')
    await session.interrupt()
    assert.equal(state.interrupts, 2, 'interrupt after stop must not re-enter the query')
  })

  test('stop closes input and query, is idempotent, and ends the session', async () => {
    const { session, input, state } = makeSession()
    await session.ready
    const stopping = session.stop()
    assert.equal(session.stop(), stopping, 'second stop returns the same promise')
    await stopping
    assert.equal(input.closed, true)
    assert.equal(state.closes, 1)
    assert.equal(state.interrupts, 1)
    assert.equal(session.ended, true)
    assert.equal(session.running, false)
  })

  test('stop before initialization skips the interrupt', async () => {
    const { session, input, state } = makeSession()
    await session.stop()
    assert.equal(state.interrupts, 0)
    assert.equal(input.closed, true)
    assert.equal(state.closes, 1)
    assert.equal(session.ended, true)
  })

  test('setModel and applyEffort delegate to the query', async () => {
    const { session, state } = makeSession()
    await session.setModel('sonnet')
    assert.equal(state.model, 'sonnet')
    await session.applyEffort('high')
    assert.deepEqual(state.flagSettings, { effortLevel: 'high' })
    await session.applyEffort(undefined)
    assert.deepEqual(state.flagSettings, { effortLevel: null })
  })
})

// ---------------------------------------------------------------------------
// lib/session.js — usage accounting
// ---------------------------------------------------------------------------

describe('ClaudeSession usage', () => {
  test('recordUsage keeps the highest count per message id', () => {
    const { session } = makeSession()
    session.recordUsage('m1', {
      input_tokens: 10,
      cache_read_input_tokens: 5,
      cache_creation_input_tokens: 3,
      output_tokens: 4,
      output_tokens_details: { thinking_tokens: 2 },
    })
    session.recordUsage('m1', { input_tokens: 8, output_tokens: 9 })
    assert.deepEqual(session.usage.get('m1'), {
      input: 10,
      read: 5,
      write: 3,
      output: 9,
      reasoning: 2,
    })
    assert.equal(session.lastUsageId, 'm1')
  })

  test('recordUsage maps non-finite counts to zero and ignores null/undefined', () => {
    const { session } = makeSession()
    session.recordUsage('m1', { input_tokens: Number.NaN, output_tokens: 'lots' })
    assert.equal(session.usage.get('m1').input, 0)
    assert.equal(session.usage.get('m1').output, 0)
    session.recordUsage('m2', undefined)
    session.recordUsage('m3', null)
    assert.equal(session.usage.has('m2'), false)
    assert.equal(session.usage.has('m3'), false)
  })

  test('resultUsage only acts as a fallback when no per-message usage arrived', () => {
    const withMessages = makeSession().session
    withMessages.recordUsage('m1', { input_tokens: 1 })
    withMessages.resultUsage({ input_tokens: 100, output_tokens: 100 })
    assert.equal(withMessages.usage.has('result'), false)

    const empty = makeSession().session
    empty.resultUsage({ input_tokens: 7, output_tokens: 3 })
    assert.deepEqual(empty.usage.get('result'), { input: 7, read: 0, write: 0, output: 3, reasoning: 0 })
  })

  test('usageSnapshot aggregates every message and takes prompt tokens from the last one', () => {
    const { session } = makeSession()
    session.recordUsage('m1', {
      input_tokens: 10,
      cache_read_input_tokens: 5,
      cache_creation_input_tokens: 3,
      output_tokens: 4,
      output_tokens_details: { thinking_tokens: 2 },
    })
    session.recordUsage('m2', { input_tokens: 20, output_tokens: 6 })
    assert.deepEqual(session.usageSnapshot(), {
      inputTokens: 20,
      outputTokens: 10,
      totalTokens: 30,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 2,
    })
  })

  test('usageSnapshot omits reasoning tokens at zero and totals when nothing was recorded', () => {
    const empty = makeSession().session
    assert.deepEqual(empty.usageSnapshot(), { inputTokens: 0, outputTokens: 0 })
    const noReasoning = makeSession().session
    noReasoning.recordUsage('m1', { input_tokens: 2, output_tokens: 3 })
    const snapshot = noReasoning.usageSnapshot()
    assert.equal(snapshot.reasoningTokens, undefined)
    assert.deepEqual(snapshot, { inputTokens: 2, outputTokens: 3, totalTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 })
  })

  test('resetUsage forgets everything so a step reports only its own calls', () => {
    const { session } = makeSession()
    session.recordUsage('m1', { input_tokens: 1, output_tokens: 1 })
    session.resetUsage()
    assert.equal(session.usage.size, 0)
    assert.equal(session.lastUsageId, undefined)
    assert.deepEqual(session.usageSnapshot(), { inputTokens: 0, outputTokens: 0 })
  })
})

// ---------------------------------------------------------------------------
// lib/turn.js — SDK message to DSH chunk conversion
// ---------------------------------------------------------------------------

function makeTurn(tools = []) {
  const { session } = makeSession()
  const pending = new PendingTools()
  const turn = new Turn({ tools, pending, session })
  return { turn, pending, session }
}

const streamEvent = (event, parent = null) => ({ type: 'stream_event', parent_tool_use_id: parent, event })
const assistantMessage = (content, extra = {}) => ({
  type: 'assistant',
  parent_tool_use_id: null,
  message: { id: 'msg-1', role: 'assistant', content, ...extra },
})

describe('Turn.push', () => {
  test('system init requires a connected harness server when tools are offered', () => {
    const { turn } = makeTurn([echoTool])
    assert.throws(
      () => turn.push({ type: 'system', subtype: 'init', mcp_servers: [{ name: 'other', status: 'connected' }] }),
      /harness tool server did not connect/,
    )
    assert.deepEqual(
      turn.push({ type: 'system', subtype: 'init', mcp_servers: [{ name: SERVER_NAME, status: 'connected' }] }),
      [],
    )
  })

  test('system init is not checked when no tools are offered', () => {
    const { turn } = makeTurn([])
    assert.deepEqual(turn.push({ type: 'system', subtype: 'init', mcp_servers: [] }), [])
  })

  test('message_start records usage under the message id and marks it streamed', () => {
    const { turn, session } = makeTurn()
    const chunks = turn.push(streamEvent({
      type: 'message_start',
      message: { id: 'msg-1', usage: { input_tokens: 5, output_tokens: 1 } },
    }))
    assert.deepEqual(chunks, [])
    assert.equal(turn.messageId, 'msg-1')
    assert.ok(turn.streamed.has('msg-1'))
    assert.equal(session.usage.get('msg-1').input, 5)
  })

  test('content_block_start emits block-start plus the initial delta for text', () => {
    const { turn } = makeTurn()
    const chunks = turn.push(streamEvent({
      type: 'content_block_start',
      index: 0,
      content_block: { type: 'text', text: 'Hello' },
    }))
    assert.deepEqual(chunks, [
      { type: 'block-start', index: 0, blockType: 'text' },
      { type: 'text-delta', index: 0, text: 'Hello' },
    ])
  })

  test('content_block_start maps thinking blocks to reasoning', () => {
    const { turn } = makeTurn()
    const chunks = turn.push(streamEvent({
      type: 'content_block_start',
      index: 0,
      content_block: { type: 'thinking', thinking: 'Hmm' },
    }))
    assert.deepEqual(chunks, [
      { type: 'block-start', index: 0, blockType: 'reasoning' },
      { type: 'reasoning-delta', index: 0, text: 'Hmm' },
    ])
  })

  test('content_block_start ignores block types that are not text or thinking', () => {
    const { turn } = makeTurn()
    const chunks = turn.push(streamEvent({
      type: 'content_block_start',
      index: 0,
      content_block: { type: 'tool_use', id: 'tu-1', name: 'x' },
    }))
    assert.deepEqual(chunks, [])
    assert.equal(turn.open.size, 0)
  })

  test('content_block_delta emits text and reasoning deltas and ignores stale or empty ones', () => {
    const { turn } = makeTurn()
    turn.push(streamEvent({ type: 'content_block_start', index: 0, content_block: { type: 'text' } }))
    turn.push(streamEvent({ type: 'content_block_start', index: 1, content_block: { type: 'thinking' } }))
    const chunks = [
      ...turn.push(streamEvent({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: ' world' } })),
      ...turn.push(streamEvent({ type: 'content_block_delta', index: 1, delta: { type: 'thinking_delta', thinking: ' more' } })),
      ...turn.push(streamEvent({ type: 'content_block_delta', index: 99, delta: { type: 'text_delta', text: 'ghost' } })),
      ...turn.push(streamEvent({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '' } })),
      ...turn.push(streamEvent({ type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'x' } })),
    ]
    assert.deepEqual(chunks, [
      { type: 'text-delta', index: 0, text: ' world' },
      { type: 'reasoning-delta', index: 1, text: ' more' },
    ])
  })

  test('content_block_stop closes the block with the accumulated text', () => {
    const { turn } = makeTurn()
    turn.push(streamEvent({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: 'Hel' } }))
    turn.push(streamEvent({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'lo' } }))
    const chunks = turn.push(streamEvent({ type: 'content_block_stop', index: 0 }))
    assert.deepEqual(chunks, [{ type: 'block-end', index: 0, block: { type: 'text', text: 'Hello' } }])
    assert.equal(turn.open.size, 0)
    assert.deepEqual(turn.reply, [{ type: 'text', text: 'Hello' }])
    assert.deepEqual(turn.push(streamEvent({ type: 'content_block_stop', index: 0 })), [])
  })

  test('message_delta records usage against the streamed message id', () => {
    const { turn, session } = makeTurn()
    turn.push(streamEvent({ type: 'message_start', message: { id: 'msg-1' } }))
    assert.deepEqual(turn.push(streamEvent({ type: 'message_delta', usage: { output_tokens: 7 } })), [])
    assert.equal(session.usage.get('msg-1').output, 7)
  })

  test('message_stop ends the step with tool-calls only after tools were called', () => {
    const { turn } = makeTurn([echoTool])
    assert.deepEqual(turn.push(streamEvent({ type: 'message_stop' })), [])
    turn.push(assistantMessage([{ type: 'tool_use', id: 'tu-1', name: 'echo', input: {} }]))
    const chunks = turn.push(streamEvent({ type: 'message_stop' }))
    assert.equal(chunks.length, 2)
    assert.equal(chunks[0].type, 'usage')
    assert.deepEqual(chunks[1], { type: 'finish', reason: { kind: 'tool-calls' } })
    assert.deepEqual(turn.push(streamEvent({ type: 'message_stop' })), [], 'a finished turn emits nothing more')
  })

  test('assistant text and thinking blocks become full block triplets when not streamed', () => {
    const { turn } = makeTurn()
    const chunks = turn.push(assistantMessage([
      { type: 'thinking', thinking: 'ponder' },
      { type: 'text', text: 'answer' },
      { type: 'text', text: '' },
    ]))
    assert.deepEqual(chunks, [
      { type: 'block-start', index: 0, blockType: 'reasoning' },
      { type: 'reasoning-delta', index: 0, text: 'ponder' },
      { type: 'block-end', index: 0, block: { type: 'reasoning', text: 'ponder' } },
      { type: 'block-start', index: 1, blockType: 'text' },
      { type: 'text-delta', index: 1, text: 'answer' },
      { type: 'block-end', index: 1, block: { type: 'text', text: 'answer' } },
    ])
    assert.deepEqual(turn.reply, [
      { type: 'reasoning', text: 'ponder' },
      { type: 'text', text: 'answer' },
    ])
  })

  test('assistant blocks are skipped when the message was already streamed', () => {
    const { turn } = makeTurn()
    turn.push(streamEvent({ type: 'message_start', message: { id: 'msg-1' } }))
    assert.deepEqual(turn.push(assistantMessage([{ type: 'text', text: 'answer' }])), [])
    assert.deepEqual(turn.reply, [])
  })

  test('a synthetic assistant error produces no chunks', () => {
    const { turn } = makeTurn()
    assert.deepEqual(turn.push(assistantMessage([], { error: 'overloaded_error' })), [])
  })

  test('tool_use blocks register with PendingTools and emit tool-call chunks', () => {
    const { turn, pending } = makeTurn([echoTool])
    const chunks = turn.push(assistantMessage([
      { type: 'tool_use', id: 'tu-1', name: `${PREFIX}echo`, input: { text: 'ping' } },
    ]))
    assert.equal(pending.calls.has('tu-1'), true)
    assert.equal(pending.calls.get('tu-1').name, 'echo')
    const args = JSON.stringify({ text: 'ping' })
    assert.deepEqual(chunks, [
      { type: 'block-start', index: 0, blockType: 'tool-call' },
      { type: 'tool-call-delta', index: 0, id: 'tu-1', name: 'echo', argumentsDelta: args },
      { type: 'block-end', index: 0, block: { type: 'tool-call', id: 'tu-1', name: 'echo', arguments: args } },
    ])
    assert.deepEqual(turn.reply, [{ type: 'tool-call', id: 'tu-1', name: 'echo', arguments: args }])
    assert.equal(turn.calledTools, true)
  })

  test('a bare harness name and an unknown tool name behave as offered/not offered', () => {
    const { turn, pending } = makeTurn([echoTool])
    turn.push(assistantMessage([{ type: 'tool_use', id: 'tu-bare', name: 'echo', input: {} }]))
    assert.equal(pending.calls.get('tu-bare').name, 'echo')
    turn.push(assistantMessage([{ type: 'tool_use', id: 'tu-unknown', name: 'not_offered', input: {} }]))
    assert.equal(pending.calls.has('tu-unknown'), false)
  })

  test('stringified tool arguments are coerced to the offered schema types', () => {
    const bashTool = {
      name: 'bash',
      description: 'Run a command',
      parameters: {
        type: 'object',
        properties: {
          command: { type: 'string' },
          timeoutMs: { type: 'number' },
          run_in_background: { type: 'boolean' },
          env: { type: 'object', properties: { port: { type: 'integer' } } },
          paths: { type: 'array', items: { type: 'number' } },
        },
        required: ['command'],
      },
    }
    const { turn } = makeTurn([bashTool])
    const chunks = turn.push(assistantMessage([{
      type: 'tool_use',
      id: 'tu-types',
      name: 'bash',
      input: {
        command: 'echo hi',
        timeoutMs: '900000',
        run_in_background: 'true',
        env: '{"port":"8080"}',
        paths: '["1","2.5"]',
      },
    }]))
    const block = chunks.find((chunk) => chunk.type === 'block-end')?.block
    assert.deepEqual(JSON.parse(block.arguments), {
      command: 'echo hi',
      timeoutMs: 900000,
      run_in_background: true,
      env: { port: 8080 },
      paths: [1, 2.5],
    })
  })

  test('coercion preserves declared strings, unknown values, and invalid JSON strings', () => {
    const schema = {
      type: 'object',
      properties: {
        text: { type: 'string' },
        count: { type: 'number' },
        flag: { type: 'boolean' },
        data: { type: 'object' },
        unchanged: {},
      },
    }
    const input = {
      text: '123',
      count: 'not-a-number',
      flag: 'TRUE',
      data: '{"a":"1"}',
      unchanged: '42',
      extra: '99',
    }
    assert.deepEqual(coerceToolInput(input, schema), {
      text: '123',
      count: 'not-a-number',
      flag: true,
      data: { a: '1' },
      unchanged: '42',
      extra: '99',
    })
  })

  test('a repeated tool_use id is emitted only once', () => {
    const { turn } = makeTurn([echoTool])
    const message = assistantMessage([{ type: 'tool_use', id: 'tu-1', name: 'echo', input: {} }])
    turn.push(message)
    assert.deepEqual(turn.push(message), [])
  })

  test('a result message reports usage once and finishes the turn', () => {
    const { turn, session } = makeTurn()
    const chunks = turn.push({
      type: 'result',
      subtype: 'success',
      is_error: false,
      stop_reason: 'end_turn',
      usage: { input_tokens: 3, output_tokens: 4 },
    })
    assert.deepEqual(chunks[0], {
      type: 'usage',
      usage: { inputTokens: 3, outputTokens: 4, totalTokens: 7, cacheReadTokens: 0, cacheWriteTokens: 0 },
    })
    assert.deepEqual(chunks[1], { type: 'finish', reason: { kind: 'stop' } })
    assert.equal(session.usage.has('result'), true)
    assert.deepEqual(
      turn.push({ type: 'result', subtype: 'success', is_error: false, stop_reason: 'end_turn', usage: {} }),
      [],
      'a second result after finish emits nothing',
    )
  })

  test('max_tokens stop reason maps to the max-tokens finish kind', () => {
    const { turn } = makeTurn()
    const chunks = turn.push({
      type: 'result',
      subtype: 'success',
      is_error: false,
      stop_reason: 'max_tokens',
      usage: { input_tokens: 1, output_tokens: 1 },
    })
    assert.deepEqual(chunks[1], { type: 'finish', reason: { kind: 'max-tokens' } })
  })

  test('messages belonging to a subagent (parent_tool_use_id set) are ignored', () => {
    const { turn } = makeTurn([echoTool])
    assert.deepEqual(turn.push(streamEvent({ type: 'message_stop' }, 'tu-1')), [])
    assert.deepEqual(
      turn.push({
        type: 'assistant',
        parent_tool_use_id: 'tu-1',
        message: { id: 'sub', content: [{ type: 'tool_use', id: 'tu-sub', name: 'echo', input: {} }] },
      }),
      [],
    )
    assert.equal(turn.calledTools, false)
  })

  test('replyBlocks exposes the accumulated assistant blocks', () => {
    const { turn } = makeTurn()
    turn.push(assistantMessage([{ type: 'text', text: 'stored' }]))
    assert.deepEqual(turn.replyBlocks, [{ type: 'text', text: 'stored' }])
  })
})

// ---------------------------------------------------------------------------
// lib/tools.js — PendingTools and name mapping
// ---------------------------------------------------------------------------

describe('shortName and originalName', () => {
  test('shortName passes short safe names through unchanged', () => {
    assert.equal(shortName('echo'), 'echo')
    assert.equal(shortName('read_file-2'), 'read_file-2')
  })

  test('shortName hashes long or unsafe names within the MCP limit', () => {
    const long = `tool_with_${'x'.repeat(80)}`
    const short = shortName(long)
    assert.ok(short.length <= 64, `short name must fit the MCP limit, got ${short.length}`)
    assert.notEqual(short, long)
    assert.match(short, /^[a-zA-Z0-9_-]+$/)
    const tools = [{ name: long }]
    assert.equal(originalName(`${PREFIX}${short}`, tools), long)
    assert.equal(originalName(long, tools), long)
  })

  test('shortName replaces characters outside the MCP charset', () => {
    const short = shortName('my fancy tool!')
    assert.match(short, /^[a-zA-Z0-9_-]+$/)
    assert.ok(short.startsWith('my_fancy_tool'))
  })

  test('originalName resolves prefixed, bare, and unknown names', () => {
    const tools = [{ name: 'echo' }, { name: 'other_tool' }]
    assert.equal(originalName(`${PREFIX}echo`, tools), 'echo')
    assert.equal(originalName('echo', tools), 'echo')
    assert.equal(originalName('other_tool', tools), 'other_tool')
    assert.equal(originalName(`${PREFIX}not_offered`, tools), undefined)
    assert.equal(originalName('not_offered', tools), undefined)
  })
})

describe('PendingTools', () => {
  test('expect registers a call and tolerates a duplicate announcement of the same name', () => {
    const pending = new PendingTools()
    pending.expect('tu-1', 'echo')
    pending.expect('tu-1', 'echo')
    assert.equal(pending.calls.size, 1)
    assert.equal(pending.busy, true)
  })

  test('expect rejects a mismatched name for the same id', () => {
    const pending = new PendingTools()
    pending.expect('tu-1', 'echo')
    assert.throws(() => pending.expect('tu-1', 'write'), /mismatched Claude tool call tu-1/)
  })

  test('before normalizes the reported name and parks the id for the next call', async () => {
    const pending = new PendingTools((name) => originalName(name, [echoTool]) ?? name)
    pending.before('tu-1', `${PREFIX}echo`)
    assert.equal(pending.next, 'tu-1')
    assert.equal(pending.calls.get('tu-1').name, 'echo')
    const call = pending.call('echo')
    pending.resolve('tu-1', { content: [{ type: 'text', text: 'pong' }] })
    assert.deepEqual(await call, { content: [{ type: 'text', text: 'pong' }] })
    assert.equal(pending.next, undefined)
    assert.equal(pending.busy, false)
  })

  test('call prefers the request meta id over the PreToolUse slot', async () => {
    const pending = new PendingTools()
    pending.before('tu-old', 'echo')
    pending.expect('tu-new', 'echo')
    const call = pending.call('echo', 'tu-new')
    pending.resolve('tu-new', { content: [{ type: 'text', text: 'fresh' }] })
    assert.deepEqual(await call, { content: [{ type: 'text', text: 'fresh' }] })
    assert.equal(pending.calls.has('tu-new'), false)
    assert.equal(pending.calls.has('tu-old'), true, 'the unused slot must survive')
  })

  test('call without any id fails loudly', async () => {
    const pending = new PendingTools()
    await assert.rejects(pending.call('echo'), /without its tool_use id/)
  })

  test('resolve on an unknown id fails loudly', () => {
    const pending = new PendingTools()
    assert.throws(() => pending.resolve('tu-ghost', { content: [] }), /no waiting Claude tool call tu-ghost/)
  })

  test('clear cancels every parked call with an error result', async () => {
    const pending = new PendingTools()
    pending.expect('tu-1', 'echo')
    pending.expect('tu-2', 'echo')
    const call = pending.call('echo', 'tu-1')
    pending.clear()
    const result = await call
    assert.equal(result.isError, true)
    assert.match(result.content[0].text, /Cancelled by the user/)
    assert.equal(pending.busy, false)
    assert.equal(pending.next, undefined)
  })
})

describe('mcpResult', () => {
  test('passes text blocks through and keeps the error flag', async () => {
    assert.deepEqual(
      await mcpResult({ content: [{ type: 'text', text: 'hi' }], isError: true }),
      { content: [{ type: 'text', text: 'hi' }], isError: true },
    )
  })

  test('converts an image block through the reader into base64 MCP image content', async () => {
    const result = await mcpResult(
      { content: [{ type: 'image', attachment: { id: 'a1' } }] },
      async (attachment) => {
        assert.equal(attachment.id, 'a1')
        return { mediaType: 'image/png', data: new Uint8Array([1, 2, 3]) }
      },
    )
    assert.deepEqual(result.content, [
      { type: 'image', data: Buffer.from([1, 2, 3]).toString('base64'), mimeType: 'image/png' },
    ])
  })

  test('falls back to a text placeholder for images without a reader or bytes', async () => {
    const noReader = await mcpResult({ content: [{ type: 'image', attachment: {} }] })
    assert.deepEqual(noReader.content, [{ type: 'text', text: '[image result]' }])
    const noBytes = await mcpResult(
      { content: [{ type: 'image', attachment: {} }] },
      async () => undefined,
    )
    assert.deepEqual(noBytes.content, [{ type: 'text', text: '[image result]' }])
  })

  test('empty content becomes the (no output) placeholder', async () => {
    assert.deepEqual(await mcpResult({ content: [] }), { content: [{ type: 'text', text: '(no output)' }] })
    assert.deepEqual(await mcpResult({}), { content: [{ type: 'text', text: '(no output)' }] })
  })
})

// ---------------------------------------------------------------------------
// lib/tools.js — the in-process MCP server and hooks
// ---------------------------------------------------------------------------

async function connectedToolServer(tools, pending) {
  const { config, dshName } = createToolServer(tools, pending)
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await config.instance.connect(serverTransport)
  const client = new Client({ name: 'test-client', version: '0.0.0' })
  await client.connect(clientTransport)
  return {
    client,
    dshName,
    async close() {
      await client.close()
      await config.instance.close()
    },
  }
}

describe('createToolServer', () => {
  test('rejects tools without an object parameter schema', () => {
    assert.throws(
      () => createToolServer([{ name: 'bad', parameters: { type: 'string' } }], new PendingTools()),
      /tool "bad" has a string parameter schema/,
    )
    assert.throws(
      () => createToolServer([{ name: 'bad' }], new PendingTools()),
      /tool "bad" has a missing parameter schema/,
    )
  })

  test('lists tools with short names, verbatim schemas, and read-only hints off', async () => {
    const pending = new PendingTools()
    const { client, close } = await connectedToolServer(
      [{ ...echoTool, description: 'd'.repeat(3000) }],
      pending,
    )
    try {
      const { tools } = await client.listTools()
      assert.equal(tools.length, 1)
      assert.equal(tools[0].name, 'echo')
      assert.equal(tools[0].description.length, 2048)
      assert.deepEqual(tools[0].inputSchema, echoTool.parameters)
      assert.equal(tools[0].annotations.readOnlyHint, false)
      assert.equal(tools[0]._meta['anthropic/alwaysLoad'], true)
    } finally {
      await close()
    }
  })

  test('dshName maps prefixed and bare reported names back to harness names', async () => {
    const longName = `tool_with_${'y'.repeat(80)}`
    const pending = new PendingTools()
    const { dshName, close } = await connectedToolServer([echoTool, { name: longName, parameters: echoTool.parameters }], pending)
    try {
      assert.equal(dshName(`${PREFIX}echo`), 'echo')
      assert.equal(dshName('echo'), 'echo')
      assert.equal(dshName(`${PREFIX}${shortName(longName)}`), longName)
      assert.equal(dshName('something_else'), 'something_else')
    } finally {
      await close()
    }
  })

  test('a tools/call with the toolUseId meta dispatches to the waiting harness result', async () => {
    const pending = new PendingTools()
    const { client, close } = await connectedToolServer([echoTool], pending)
    try {
      pending.expect('tu-1', 'echo')
      const call = client.callTool({
        name: 'echo',
        arguments: { text: 'ping' },
        _meta: { 'claudecode/toolUseId': 'tu-1' },
      })
      pending.resolve('tu-1', { content: [{ type: 'text', text: 'pong' }] })
      const result = await call
      assert.deepEqual(result.content, [{ type: 'text', text: 'pong' }])
      assert.equal(pending.calls.has('tu-1'), false, 'the entry is dropped once answered')
    } finally {
      await close()
    }
  })

  test('a tools/call without meta falls back to the PreToolUse slot', async () => {
    const pending = new PendingTools((name) => originalName(name, [echoTool]) ?? name)
    const { client, close } = await connectedToolServer([echoTool], pending)
    try {
      pending.before('tu-2', `${PREFIX}echo`)
      const call = client.callTool({ name: 'echo', arguments: { text: 'ping' } })
      pending.resolve('tu-2', { content: [{ type: 'text', text: 'fallback' }] })
      const result = await call
      assert.deepEqual(result.content, [{ type: 'text', text: 'fallback' }])
    } finally {
      await close()
    }
  })

  test('calling an unknown tool or one without any id fails the request', async () => {
    const pending = new PendingTools()
    const { client, close } = await connectedToolServer([echoTool], pending)
    try {
      await assert.rejects(client.callTool({ name: 'nope', arguments: {} }), /does not offer tool "nope"/)
      await assert.rejects(client.callTool({ name: 'echo', arguments: {} }), /without its tool_use id/)
    } finally {
      await close()
    }
  })
})

describe('toolHooks', () => {
  test('PreToolUse hands the normalized id and name to PendingTools', async () => {
    const pending = new PendingTools((name) => originalName(name, [echoTool]) ?? name)
    const hooks = toolHooks(pending)
    const handler = hooks.PreToolUse[0].hooks[0]
    const output = await handler({
      hook_event_name: 'PreToolUse',
      tool_use_id: 'tu-1',
      tool_name: `${PREFIX}echo`,
    })
    assert.deepEqual(output, {})
    assert.equal(pending.next, 'tu-1')
    assert.equal(pending.calls.get('tu-1').name, 'echo')
  })

  test('other hook events are ignored', async () => {
    const pending = new PendingTools()
    const hooks = toolHooks(pending)
    const handler = hooks.PreToolUse[0].hooks[0]
    await handler({ hook_event_name: 'PostToolUse', tool_use_id: 'tu-1', tool_name: 'echo' })
    assert.equal(pending.busy, false)
    assert.equal(pending.next, undefined)
  })
})
