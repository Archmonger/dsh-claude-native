// End-to-end smoke test for the adapter, outside DSH.
//
// It makes REAL Claude calls and therefore spends tokens. It uses a temporary
// DSH_HOME so it does not touch your real provider state.
//
//   npm run smoke
//   CLAUDE_NATIVE_MODEL=opus npm run smoke
//   CLAUDE_NATIVE_EXECUTABLE=/path/to/claude npm run smoke

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.DSH_HOME ??= mkdtempSync(join(tmpdir(), 'dsh-claude-native-'))
const { ClaudeNativeAdapter } = await import('../lib/adapter.js')

const MODEL = process.env.CLAUDE_NATIVE_MODEL ?? 'sonnet'
const EXECUTABLE = process.env.CLAUDE_NATIVE_EXECUTABLE

const system = (text) => ({ role: 'system', content: [{ type: 'text', text }], source: { kind: 'system-prompt' } })
const user = (text) => ({ role: 'user', content: [{ type: 'text', text }] })
const assistant = (content) => ({ role: 'assistant', content, source: { kind: 'model', provider: 'claude-native', model: MODEL } })
const toolResult = (id, text) => ({
  role: 'tool',
  content: [{ type: 'text', text }],
  toolCallId: id,
  source: { kind: 'tool', callId: id },
})

const adapter = new ClaudeNativeAdapter({
  config: { ...(EXECUTABLE ? { executable: EXECUTABLE } : {}), idleMinutes: 1 },
  ctx: { get: () => undefined, llm: {} },
  log: { debug: () => {}, info: () => {} },
})

function hit(usage) {
  const prompt = (usage?.totalTokens ?? 0) - (usage?.outputTokens ?? 0)
  if (prompt <= 0) return 'n/a'
  return `${((usage.cacheReadTokens ?? 0) / prompt * 100).toFixed(1)}%`
}

async function step(label, options) {
  const blocks = []
  let usage
  let finish
  console.log(`\n=== ${label} ===`)
  for await (const chunk of adapter.stream(options)) {
    if (chunk.type === 'text-delta') process.stdout.write(chunk.text)
    if (chunk.type === 'usage') usage = chunk.usage
    if (chunk.type === 'block-end') blocks.push(chunk.block)
    if (chunk.type === 'finish') finish = chunk.reason
  }
  console.log(`\n[${label}] finish=${finish?.kind} cacheHit=${hit(usage)} usage=${JSON.stringify(usage)}`)
  return { blocks, usage }
}

const base = system('You are a smoke test. Follow the user instruction exactly and answer in one short sentence.')
const sessionId = `smoke-${Date.now()}`

try {
  const first = await step('turn 1', {
    provider: 'claude-native',
    model: MODEL,
    sessionId,
    messages: [base, user('Reply with exactly: hola')],
    tools: [],
  })

  // DSH would persist this assistant message and append the next user message.
  await step('turn 2 (resume)', {
    provider: 'claude-native',
    model: MODEL,
    sessionId,
    messages: [
      base,
      user('Reply with exactly: hola'),
      assistant(first.blocks),
      user('Reply with exactly: adios'),
    ],
    tools: [],
  })

  const echo = {
    name: 'echo',
    description: 'Echoes the given text. Call it when the user asks for an echo.',
    parameters: {
      type: 'object',
      properties: { text: { type: 'string', description: 'text to echo' } },
      required: ['text'],
    },
  }
  const toolHistory = [base, user('Call the echo tool with text "ping", then tell me what it returned.')]
  const toolSession = `smoke-tool-${Date.now()}`
  const toolTurn = await step('tool round', {
    provider: 'claude-native',
    model: MODEL,
    sessionId: toolSession,
    messages: toolHistory,
    tools: [echo],
  })
  const call = toolTurn.blocks.find((block) => block.type === 'tool-call')
  if (call === undefined) throw new Error('Claude did not call the echo tool')
  const toolContinuation = await step('tool continuation', {
    provider: 'claude-native',
    model: MODEL,
    sessionId: toolSession,
    messages: [...toolHistory, assistant(toolTurn.blocks), toolResult(call.id, 'pong')],
    tools: [echo],
  })
  // A third turn after the tool round must be a normal turn, not another
  // continuation of already-answered tool calls.
  await step('turn after tool round', {
    provider: 'claude-native',
    model: MODEL,
    sessionId: toolSession,
    messages: [
      ...toolHistory,
      assistant(toolTurn.blocks),
      toolResult(call.id, 'pong'),
      assistant(toolContinuation.blocks),
      user('Reply with exactly: done'),
    ],
    tools: [echo],
  })
} finally {
  await adapter.dispose()
  if (process.env.DSH_HOME.startsWith(tmpdir())) rmSync(process.env.DSH_HOME, { recursive: true, force: true })
}

console.log('\nSmoke test completed.')
process.exit(0)
