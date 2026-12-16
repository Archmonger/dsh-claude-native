import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mock, test } from 'node:test'

process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'dsh-claude-native-test-'))

let processes = 0

function fakeQuery({ prompt }) {
  processes += 1
  let first = true
  const iterator = (async function* () {
    const reader = prompt.getReader()
    while (true) {
      const { done } = await reader.read()
      if (done) return
      if (first) {
        first = false
        yield {
          type: 'assistant',
          parent_tool_use_id: null,
          message: {
            id: 'msg-tool',
            role: 'assistant',
            content: [{ type: 'tool_use', id: 'tool-1', name: 'echo', input: { text: 'ping' } }],
          },
        }
        yield {
          type: 'stream_event',
          parent_tool_use_id: null,
          event: { type: 'message_stop' },
        }
        yield {
          type: 'result',
          subtype: 'success',
          is_error: false,
          stop_reason: 'end_turn',
          usage: { input_tokens: 1, output_tokens: 1 },
        }
      } else {
        const index = processes
        yield {
          type: 'assistant',
          parent_tool_use_id: null,
          message: {
            id: `msg-text-${index}`,
            role: 'assistant',
            content: [{ type: 'text', text: 'done' }],
          },
        }
        yield {
          type: 'result',
          subtype: 'success',
          is_error: false,
          stop_reason: 'end_turn',
          usage: { input_tokens: 2, output_tokens: 1 },
        }
      }
    }
  })()
  return {
    [Symbol.asyncIterator]: () => iterator,
    initializationResult: async () => ({ claude_code_version: '2.1.346', models: [] }),
    interrupt: async () => {},
    close: () => {},
    setModel: async () => {},
    applyFlagSettings: async () => {},
    getContextUsage: async () => ({ rawMaxTokens: 1_000_000 }),
  }
}

mock.module('@anthropic-ai/claude-agent-sdk', {
  exports: {
    query: fakeQuery,
    getSessionInfo: async () => undefined,
  },
})

const { ClaudeNativeAdapter } = await import('../lib/adapter.js')

const system = (text) => ({ role: 'system', content: [{ type: 'text', text }], source: { kind: 'system-prompt' } })
const user = (text) => ({ role: 'user', content: [{ type: 'text', text }] })
const assistant = (content) => ({
  role: 'assistant',
  content,
  source: { kind: 'model', provider: 'claude-native', model: 'sonnet' },
})
const toolResult = (id, text) => ({
  role: 'tool',
  content: [{ type: 'text', text }],
  toolCallId: id,
  source: { kind: 'tool', callId: id },
})

async function runStep(adapter, options) {
  const blocks = []
  let finish
  for await (const chunk of adapter.stream(options)) {
    if (chunk.type === 'block-end') blocks.push(chunk.block)
    if (chunk.type === 'finish') finish = chunk.reason
  }
  return { blocks, finish }
}

test('a turn after a parked tool round is a normal turn (parked state is cleared)', { timeout: 5000 }, async () => {
  const adapter = new ClaudeNativeAdapter({ config: { idleMinutes: 1 }, ctx: { get: () => undefined, llm: {} } })
  const echo = {
    name: 'echo',
    description: 'Echo text',
    parameters: {
      type: 'object',
      properties: { text: { type: 'string' } },
      required: ['text'],
    },
  }
  const sessionId = 'parked-test'
  const history = [system('test'), user('Call echo with ping')]
  try {
    const toolTurn = await runStep(adapter, {
      provider: 'claude-native',
      model: 'sonnet',
      sessionId,
      messages: history,
      tools: [echo],
    })
    assert.equal(toolTurn.finish?.kind, 'tool-calls')
    const call = toolTurn.blocks.find((block) => block.type === 'tool-call')
    assert.ok(call)
    assert.equal(call.id, 'tool-1')

    const continued = await runStep(adapter, {
      provider: 'claude-native',
      model: 'sonnet',
      sessionId,
      messages: [...history, assistant(toolTurn.blocks), toolResult(call.id, 'pong')],
      tools: [echo],
    })
    assert.equal(continued.finish?.kind, 'stop')
    assert.equal(adapter.entries.get(sessionId).process.parked, undefined)

    const next = await runStep(adapter, {
      provider: 'claude-native',
      model: 'sonnet',
      sessionId,
      messages: [
        ...history,
        assistant(toolTurn.blocks),
        toolResult(call.id, 'pong'),
        assistant(continued.blocks),
        user('Reply with done'),
      ],
      tools: [echo],
    })
    assert.equal(next.finish?.kind, 'stop')
    assert.equal(processes, 1)
  } finally {
    await adapter.dispose()
    rmSync(process.env.DSH_HOME, { recursive: true, force: true })
  }
})
