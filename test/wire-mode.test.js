import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mock, test } from 'node:test'

process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'dsh-claude-native-wire-'))

const state = {
  processes: 0,
  inputs: [],
  inputBlocks: [],
  queries: [],
  scenario: 'echo',
  gates: [],
}

function inputText(value) {
  const blocks = value?.message?.content ?? []
  if (typeof blocks === 'string') return blocks
  return blocks
    .filter((block) => block?.type === 'text')
    .map((block) => block.text)
    .join('\n')
}

function assistantMessage(id, content) {
  return {
    type: 'assistant',
    parent_tool_use_id: null,
    message: { id, role: 'assistant', content },
  }
}

function resultMessage() {
  return {
    type: 'result',
    subtype: 'success',
    is_error: false,
    stop_reason: 'end_turn',
    usage: { input_tokens: 10, output_tokens: 2 },
  }
}

function fakeQuery({ prompt, options }) {
  state.processes += 1
  const processNumber = state.processes
  state.queries.push({ prompt, options })
  const iterator = (async function* () {
    const reader = prompt.getReader()
    while (true) {
      const { done, value } = await reader.read()
      if (done) return
      const text = inputText(value)
      state.inputs.push(text)
      state.inputBlocks.push(value?.message?.content ?? [])
      if (state.scenario === 'tool-steering' && processNumber === 1 && state.inputs.length === 1) {
        yield assistantMessage('msg-tool', [
          { type: 'tool_use', id: 'tool-1', name: 'echo', input: { text: 'ping' } },
        ])
        yield {
          type: 'stream_event',
          parent_tool_use_id: null,
          event: { type: 'message_stop' },
        }
        const steering = await reader.read()
        if (steering.done) return
        state.inputs.push(inputText(steering.value))
      }
      if (state.scenario === 'gated') {
        yield assistantMessage(`msg-first-${processNumber}`, [{ type: 'text', text: 'first-half ' }])
        const gate = state.gates.shift()
        if (gate !== undefined) await gate
        yield assistantMessage(`msg-second-${processNumber}`, [{ type: 'text', text: 'second-half' }])
        yield resultMessage()
        continue
      }
      yield assistantMessage(`msg-${processNumber}-${state.inputs.length}`, [
        { type: 'text', text: `Echo: ${text}` },
      ])
      yield resultMessage()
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
const { buildWireRequest, openAiResponseChunks, wireToDshOptions } =
  await import('../lib/openai-wire.js')

const text = (value) => [{ type: 'text', text: value }]
const user = (value, source = { kind: 'user' }) => ({ role: 'user', content: text(value), source })
const assistant = (value, extra = {}) => ({
  role: 'assistant',
  content: Array.isArray(value) ? value : text(value),
  source: { kind: 'model', provider: 'claude-native' },
  ...extra,
})
const toolResult = (id, value) => ({
  role: 'tool',
  content: text(value),
  toolCallId: id,
  source: { kind: 'tool', callId: id },
})
const system = (value) => ({ role: 'system', content: text(value), source: { kind: 'system-prompt' } })

function config(extra = {}) {
  return { executable: process.execPath, cwd: process.cwd(), ...extra }
}

async function collect(adapter, options) {
  const chunks = []
  for await (const chunk of adapter.stream(options)) chunks.push(chunk)
  return {
    chunks,
    text: chunks.filter((chunk) => chunk.type === 'text-delta').map((chunk) => chunk.text).join(''),
    finish: chunks.find((chunk) => chunk.type === 'finish')?.reason,
    blocks: chunks.filter((chunk) => chunk.type === 'block-end').map((chunk) => chunk.block),
  }
}

test('OpenAI wire roundtrip keeps messages, tool calls, source metadata and images', async () => {
  const toolHistory = {
    tools: [{ name: 'bash', description: 'shell', parameters: { type: 'object', properties: {} } }],
    updates: [{ messageId: 'm1', additions: [{ name: 'bash' }] }],
  }
  const options = {
    provider: 'claude-native',
    model: 'sonnet',
    reasoningEffort: 'high',
    sessionId: 'session-wire',
    purpose: 'compaction',
    system: 'top-level-system',
    tools: [
      {
        name: 'read_file',
        description: 'read',
        parameters: { type: 'object', properties: { path: { type: 'string' } } },
        deferLoading: true,
      },
    ],
    toolHistory,
    temperature: 0.2,
    maxTokens: 1234,
    stop: ['STOP'],
    messages: [
      { role: 'system', content: text('leading-system') },
      { role: 'developer', content: text('developer-registry') },
      user('prior user'),
      {
        role: 'assistant',
        source: { kind: 'model', provider: 'other-model' },
        content: [
          { type: 'reasoning', text: 'thought' },
          { type: 'text', text: 'calling tool' },
          { type: 'tool-call', id: 'call_1', name: 'read_file', arguments: '{"path":"a.txt"}' },
        ],
      },
      { role: 'tool', toolCallId: 'call_1', isError: true, content: text('tool failed') },
      user('hidden runtime', { kind: 'runtime-context', form: 'snapshot', slot: 's1' }),
      user('ambient', { kind: 'time-context' }),
      user('current user'),
    ],
  }
  const { body, headers } = await buildWireRequest(options)
  assert.equal(body.model, 'sonnet')
  assert.equal(body.messages.filter((m) => m.role === 'system' || m.role === 'developer').length, 3)
  assert.equal(body.messages.filter((m) => m.role !== 'system' && m.role !== 'developer').length, 6)
  assert.equal(body.tools[0].deferLoading, true)
  assert.equal(headers['x-dsh-session-id'], 'session-wire')
  assert.equal(headers['x-dsh-purpose'], 'compaction')

  const restored = wireToDshOptions(body, headers)
  assert.equal(restored.provider, 'claude-native')
  assert.equal(restored.sessionId, 'session-wire')
  assert.equal(restored.purpose, 'compaction')
  assert.equal(restored.reasoningEffort, 'high')
  assert.deepEqual(restored.toolHistory, toolHistory)
  assert.equal(restored.tools[0].deferLoading, true)
  assert.equal(restored.messages.length, 9)
  assert.equal(restored.messages[4].source.provider, 'other-model')
  assert.equal(restored.messages[5].toolCallId, 'call_1')
  assert.equal(restored.messages[5].isError, true)
  assert.deepEqual(restored.messages[6].source, {
    kind: 'runtime-context',
    form: 'snapshot',
    slot: 's1',
  })
  assert.equal(restored.messages[8].content[0].text, 'current user')

  const image = await buildWireRequest({
    model: 'sonnet',
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'look:' },
          {
            type: 'image',
            attachment: { attachmentId: 'a1', mediaType: 'image/png', name: 'pic.png', bytes: 5 },
          },
        ],
      },
    ],
  }, async () => ({ mediaType: 'image/png', data: Buffer.from('image') }))
  const restoredImage = wireToDshOptions(image.body)
  assert.equal(restoredImage.messages[0].content[1].type, 'image')
  assert.equal(restoredImage.messages[0].content[1].attachment.data, Buffer.from('image').toString('base64'))
})

test('OpenAI wire preserves message boundaries and accepts CRLF SSE responses', async () => {
  const request = await buildWireRequest({
    model: 'sonnet',
    messages: [
      {
        role: 'system',
        content: [
          { type: 'text', text: 'You are an AI agent powered by DeepSeek Harness.' },
          { type: 'text', text: '## Task planning with Timeline\n\nUse timeline_pull.' },
        ],
      },
      { role: 'user', content: [{ type: 'text', text: 'first paragraph' }, { type: 'text', text: 'second paragraph' }] },
    ],
  })
  assert.match(request.body.messages[0].content, /Harness\.\n\n## Task planning with Timeline/)
  const restored = wireToDshOptions(request.body)
  assert.match(restored.messages[0].content[0].text, /## Task planning with Timeline/)

  const encoder = new TextEncoder()
  const stream = new ReadableStream({
    start(controller) {
      for (const event of [
        'data: {"choices":[{"delta":{"content":"hello"},"finish_reason":null}]}\r\n\r\n',
        'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":7,"completion_tokens":2}}\r\n\r\n',
        'data: [DONE]\r\n\r\n',
      ]) controller.enqueue(encoder.encode(event))
      controller.close()
    },
  })
  const response = new Response(stream, { headers: { 'content-type': 'text/event-stream' } })
  const chunks = []
  for await (const chunk of openAiResponseChunks(response)) chunks.push(chunk)
  assert.equal(chunks.find((chunk) => chunk.type === 'text-delta')?.text, 'hello')
  assert.equal(chunks.find((chunk) => chunk.type === 'usage')?.usage.inputTokens, 7)
  assert.equal(chunks.at(-1)?.type, 'finish')
})

test('wire mode forwards an image attachment to Claude as a base64 content block', async (t) => {
  state.processes = 0
  state.inputs = []
  state.inputBlocks = []
  state.queries = []
  state.scenario = 'echo'
  const bytes = Buffer.from('fake-image-bytes')
  const adapter = new ClaudeNativeAdapter({
    config: config(),
    ctx: {
      get: (name) => name === 'attachments'
        ? {
            readImage: async (ref) => {
              if (String(ref?.attachmentId).startsWith('inline:')) {
                throw new Error('Attachment object is missing.')
              }
              return { ref, data: bytes }
            },
          }
        : undefined,
    },
    wire: true,
  })
  t.after(() => adapter.dispose())

  const result = await collect(adapter, {
    provider: 'claude-native',
    model: 'sonnet',
    sessionId: 'session-wire-image',
    messages: [
      system('system prompt'),
      {
        role: 'user',
        source: { kind: 'user' },
        content: [
          { type: 'text', text: 'describe this image' },
          {
            type: 'image',
            attachment: {
              attachmentId: 'a1',
              mediaType: 'image/png',
              name: 'pic.png',
              bytes: bytes.length,
              width: 1,
              height: 1,
            },
          },
        ],
      },
    ],
  })
  assert.equal(result.finish?.kind, 'stop')
  const blocks = state.inputBlocks.at(-1)
  const image = blocks.find((block) => block?.type === 'image')
  assert.ok(image, 'the image reached Claude as a content block')
  assert.equal(image.source.type, 'base64')
  assert.equal(image.source.media_type, 'image/png')
  assert.equal(Buffer.from(image.source.data, 'base64').toString(), 'fake-image-bytes')
  assert.match(state.inputs.at(-1), /describe this image/)
})

test('wire mode sends standard OpenAI wire through host fetch and applies middleware rewrites', async (t) => {
  state.processes = 0
  state.inputs = []
  state.queries = []
  state.scenario = 'echo'
  const captured = []
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    const target = String(url)
    if (!target.endsWith('/v1/chat/completions')) return originalFetch(url, init)
    const body = JSON.parse(init.body)
    captured.push({ url: target, init, body })
    body.messages[0].content = `${body.messages[0].content}\n[WIRE-MIDDLEWARE]`
    const last = body.messages[body.messages.length - 1]
    last.content = `${last.content}\n[REWRITTEN-BY-MIDDLEWARE]`
    const response = await originalFetch(url, { ...init, body: JSON.stringify(body) })
    const original = await response.text()
    return new Response(original.replace('Echo:', 'MiddlewareEcho:'), {
      status: response.status,
      headers: { ...Object.fromEntries(response.headers), 'content-type': 'text/event-stream' },
    })
  }
  t.after(() => { globalThis.fetch = originalFetch })

  const adapter = new ClaudeNativeAdapter({ config: config(), ctx: { get: () => undefined }, wire: true })
  t.after(() => adapter.dispose())
  const result = await collect(adapter, {
    provider: 'claude-native',
    model: 'sonnet',
    sessionId: 'session-wire-e2e',
    messages: [
      system('system prompt'),
      { role: 'developer', content: text('<tool-registry><tool name="bash" /></tool-registry>') },
      user('older user message'),
      assistant('older assistant reply'),
      user('hidden runtime notice', { kind: 'runtime-context' }),
      user('hello claude'),
    ],
    tools: [{ name: 'bash', description: 'shell', parameters: { type: 'object', properties: { command: { type: 'string' } } } }],
  })

  assert.equal(captured.length, 1)
  assert.match(captured[0].url, /^http:\/\/127\.0\.0\.1:\d+\/v1\/chat\/completions$/)
  assert.equal(captured[0].body.messages.filter((m) => m.role === 'system' || m.role === 'developer').length, 2)
  assert.equal(captured[0].body.messages.filter((m) => m.role !== 'system' && m.role !== 'developer').length, 4)
  assert.match(captured[0].body.messages[0].content, /WIRE-MIDDLEWARE/)
  assert.match(captured[0].body.messages.at(-1).content, /REWRITTEN-BY-MIDDLEWARE/)

  const appended = state.queries[0].options.systemPrompt.append
  assert.match(appended, /system prompt/)
  assert.match(appended, /WIRE-MIDDLEWARE/)
  const prompt = state.inputs[0]
  assert.match(prompt, /tool-registry/)
  assert.match(prompt, /older user message/)
  assert.match(prompt, /older assistant reply/)
  assert.match(prompt, /hidden runtime notice/)
  assert.match(prompt, /hello claude/)
  assert.match(prompt, /REWRITTEN-BY-MIDDLEWARE/)
  assert.match(result.text, /MiddlewareEcho:/)
  assert.equal(result.finish?.kind, 'stop')
})

test('wire mode honors middleware that compacts history into a summary', async (t) => {
  state.processes = 0
  state.inputs = []
  state.queries = []
  state.scenario = 'echo'
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    if (!String(url).endsWith('/v1/chat/completions')) return originalFetch(url, init)
    const body = JSON.parse(init.body)
    const compacted = body.messages.find(
      (message) => typeof message.content === 'string' && message.content.includes('older user message'),
    )
    if (compacted !== undefined) {
      const index = body.messages.indexOf(compacted)
      body.messages.splice(index, 2, {
        role: 'user',
        content: '[COMPACTED-SUMMARY: older user asked A, older assistant answered B]',
      })
    }
    return originalFetch(url, { ...init, body: JSON.stringify(body) })
  }
  t.after(() => { globalThis.fetch = originalFetch })

  const adapter = new ClaudeNativeAdapter({ config: config(), ctx: { get: () => undefined }, wire: true })
  t.after(() => adapter.dispose())
  const result = await collect(adapter, {
    provider: 'claude-native',
    model: 'sonnet',
    sessionId: 'session-compact',
    messages: [
      system('system prompt'),
      user('older user message'),
      assistant('older assistant reply'),
      user('latest question'),
    ],
  })
  const prompt = state.inputs[0]
  assert.match(prompt, /COMPACTED-SUMMARY/)
  assert.doesNotMatch(prompt, /older user message/)
  assert.match(prompt, /latest question/)
  assert.equal(result.finish?.kind, 'stop')
})

test('trailing middleware nudge reaches Claude but stays out of warm-session tracking', async (t) => {
  state.processes = 0
  state.inputs = []
  state.queries = []
  state.scenario = 'echo'
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    if (!String(url).endsWith('/v1/chat/completions')) return originalFetch(url, init)
    const body = JSON.parse(init.body)
    const last = body.messages[body.messages.length - 1]
    if (typeof last.content === 'string') last.content = `${last.content}\n[NUDGE]`
    return originalFetch(url, { ...init, body: JSON.stringify(body) })
  }
  t.after(() => { globalThis.fetch = originalFetch })

  const adapter = new ClaudeNativeAdapter({ config: config(), ctx: { get: () => undefined }, wire: true })
  t.after(() => adapter.dispose())
  const first = await collect(adapter, {
    provider: 'claude-native',
    model: 'sonnet',
    sessionId: 'session-nudge',
    messages: [system('system prompt'), user('hello')],
  })
  const second = await collect(adapter, {
    provider: 'claude-native',
    model: 'sonnet',
    sessionId: 'session-nudge',
    messages: [system('system prompt'), user('hello'), assistant(first.text), user('next')],
  })
  assert.equal(state.processes, 1, 'the nudge must not retire the warm Claude process')
  assert.match(state.inputs[0], /hello/)
  assert.match(state.inputs[0], /\n\[NUDGE\]/)
  assert.match(state.inputs[1], /next/)
  assert.match(state.inputs[1], /\n\[NUDGE\]/)
  assert.equal(second.finish?.kind, 'stop')
})

test('parked tool round forwards a user steering message alongside the tool result', async (t) => {
  state.processes = 0
  state.inputs = []
  state.queries = []
  state.scenario = 'tool-steering'
  const adapter = new ClaudeNativeAdapter({ config: config(), ctx: { get: () => undefined }, wire: true })
  t.after(() => adapter.dispose())
  const echo = {
    name: 'echo',
    description: 'Echo text',
    parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
  }
  const history = [system('system prompt'), user('Call echo with ping')]
  const first = await collect(adapter, {
    provider: 'claude-native',
    model: 'sonnet',
    sessionId: 'session-steering',
    messages: history,
    tools: [echo],
  })
  assert.equal(first.finish?.kind, 'tool-calls')
  const call = first.blocks.find((block) => block.type === 'tool-call')
  assert.ok(call)
  const second = await collect(adapter, {
    provider: 'claude-native',
    model: 'sonnet',
    sessionId: 'session-steering',
    messages: [...history, assistant(first.blocks), toolResult(call.id, 'pong'), user('steer now')],
    tools: [echo],
  })
  assert.equal(state.processes, 1)
  assert.match(state.inputs.at(-1), /steer now/)
  assert.equal(second.finish?.kind, 'stop')
})

test('dispose waits for an active wire stream instead of truncating it', async (t) => {
  state.processes = 0
  state.inputs = []
  state.queries = []
  state.scenario = 'gated'
  let release
  state.gates.push(new Promise((resolve) => { release = resolve }))
  const adapter = new ClaudeNativeAdapter({ config: config(), ctx: { get: () => undefined }, wire: true })
  t.after(async () => { release(); await adapter.dispose() })

  const streamPromise = collect(adapter, {
    provider: 'claude-native',
    model: 'sonnet',
    sessionId: 'session-retire',
    messages: [system('system prompt'), user('hello')],
  })
  while (state.inputs.length === 0) await new Promise((resolve) => setTimeout(resolve, 5))
  await adapter.dispose()
  assert.equal(adapter.retiring, true)
  release()
  const result = await streamPromise
  assert.match(result.text, /first-half second-half/)
  assert.equal(result.finish?.kind, 'stop')
  for (let index = 0; index < 100 && adapter.wireServer.origin !== undefined; index++) {
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  assert.equal(adapter.wireServer.origin, undefined, 'deferred cleanup closes the loopback server')
})

test.after(() => rmSync(process.env.DSH_HOME, { recursive: true, force: true }))
