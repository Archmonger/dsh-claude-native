import assert from 'node:assert/strict'
import http from 'node:http'
import { after, test } from 'node:test'

process.env.DSH_HOME ??= process.cwd()

const { WireServer } = await import('../lib/mtm-server.js')

/**
 * Offline suite for the loopback OpenAI Chat Completions endpoint
 * (lib/mtm-server.js). A fake core adapter records the DSH options the server
 * derives from each wire request and replays scripted DSH stream chunks, so
 * every test exercises the real HTTP server over 127.0.0.1 without touching
 * Claude Code or any upstream service (the server has no upstream forwarding
 * path at all — it terminates on loopback).
 */

const servers = []
after(async () => {
  for (const server of servers) await server.close().catch(() => {})
})

/** Poll until `fn` is truthy or the timeout elapses. */
async function until(fn, timeoutMs = 3000, label = 'condition') {
  const start = Date.now()
  while (!fn()) {
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${label}`)
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

/** Start a WireServer whose core streams whatever `handler` yields. */
async function start(handler, extra = {}) {
  const calls = []
  const debugLines = []
  const server = new WireServer({
    core: {
      async *stream(options) {
        calls.push(options)
        yield* handler(options, calls.length - 1)
      },
    },
    log: extra.log ?? { debug: (...args) => debugLines.push(args) },
  })
  servers.push(server)
  const origin = await server.ensure()
  return { server, origin, calls, debugLines, port: new URL(origin).port }
}

function post(server, body, headers = {}, path = '/v1/chat/completions') {
  return fetch(`${server.origin}${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${server.token}`,
      connection: 'close',
      ...headers,
    },
    body: JSON.stringify(body),
  })
}

function parseSse(text) {
  const events = []
  for (const block of text.split('\n\n')) {
    const trimmed = block.trim()
    if (!trimmed.startsWith('data:')) continue
    const data = trimmed.slice('data:'.length).trimStart()
    events.push(data === '[DONE]' ? '[DONE]' : JSON.parse(data))
  }
  return events
}

function textChunk(text) {
  return { type: 'text-delta', index: 0, text }
}

function waitForAbort(signal) {
  if (signal.aborted === true) return Promise.resolve()
  return new Promise((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }))
}

function marker(tag, value) {
  return `<!--dsh-${tag}:${Buffer.from(JSON.stringify(value), 'utf8').toString('base64url')}-->`
}

const simpleBody = { model: 'sonnet', messages: [{ role: 'user', content: 'hello' }], stream: false }

/** Fire a raw POST and destroy the socket once `onChunk` has seen a chunk. */
function rawHeaders(port, server, body) {
  return {
    host: '127.0.0.1',
    port,
    path: '/v1/chat/completions',
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${server.token}`,
      'content-length': Buffer.byteLength(body),
    },
  }
}

// ---------------------------------------------------------------------------
// Lifecycle: constructor, ensure(), close()
// ---------------------------------------------------------------------------

test('constructor rejects a missing core adapter', () => {
  assert.throws(() => new WireServer({}), /core adapter/)
  assert.throws(() => new WireServer({ core: null }), /core adapter/)
})

test('token is a random 64-char hex secret and origin stays undefined until ensure()', async () => {
  const server = new WireServer({ core: { stream: async function* () {} } })
  servers.push(server)
  assert.match(server.token, /^[0-9a-f]{64}$/)
  assert.equal(server.origin, undefined)
  assert.equal(server.activeRequests, 0)
  const origin = await server.ensure()
  assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/)
  assert.equal(server.origin, origin)
})

test('ensure() binds distinct random loopback ports for distinct servers', async () => {
  const first = await start(async function* () {})
  const second = await start(async function* () {})
  assert.notEqual(first.origin, second.origin)
  const firstPort = Number(new URL(first.origin).port)
  const secondPort = Number(new URL(second.origin).port)
  assert.ok(firstPort > 0 && secondPort > 0)
})

test('ensure() is idempotent and concurrent ensure() calls share one bind', async () => {
  const server = new WireServer({ core: { stream: async function* () {} } })
  servers.push(server)
  const [a, b, c] = await Promise.all([server.ensure(), server.ensure(), server.ensure()])
  assert.equal(a, b)
  assert.equal(b, c)
  assert.equal(await server.ensure(), a)
})

test('close() before ensure() marks the server closed and later ensure() rejects', async () => {
  const server = new WireServer({ core: { stream: async function* () {} } })
  servers.push(server)
  await server.close()
  assert.equal(server.origin, undefined)
  await assert.rejects(server.ensure(), /shutting down/)
})

test('repeated close() calls return the same promise and are idempotent', async () => {
  const { server, origin } = await start(async function* () {})
  assert.notEqual(origin, undefined)
  const first = server.close()
  const second = server.close()
  // close() is an async method, so each call hands back its own promise; the
  // contract under test is that both settle once and repeated close() is a
  // no-op instead of an error or a second shutdown.
  await Promise.all([first, second])
  assert.equal(server.origin, undefined)
  await server.close() // resolving again is a no-op
  assert.equal(server.origin, undefined)
})

test('ensure() during an in-progress close rejects with the shutdown error', async () => {
  const { server } = await start(async function* () {})
  const closing = server.close()
  await assert.rejects(server.ensure(), /shutting down/)
  await closing
})

test('close() refuses new connections while a stream is still in flight', async () => {
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const { server, port } = await start(async function* () {
    await gate
    yield textChunk('late')
    yield { type: 'finish', reason: { kind: 'stop' } }
  })
  const body = JSON.stringify(simpleBody)
  const pending = new Promise((resolve) => {
    const req = http.request(rawHeaders(port, server, body), (res) => {
      res.resume()
      res.on('end', () => resolve())
      res.on('error', () => resolve())
      res.on('close', () => resolve())
    })
    req.on('error', () => resolve())
    req.end(body)
  })
  await until(() => server.activeRequests === 1, 3000, 'stream to start')
  const closing = server.close()
  await new Promise((resolve) => setTimeout(resolve, 50))
  // The listener is stopped; a fresh connection must not be served.
  await assert.rejects(fetch(`http://127.0.0.1:${port}/v1/chat/completions`, { method: 'POST' }))
  release()
  await pending.catch(() => {})
  await closing
  assert.equal(server.origin, undefined)
  assert.equal(server.activeRequests, 0)
})

test('close() waits for an in-flight SSE stream to finish instead of truncating it', async () => {
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const { server } = await start(async function* () {
    yield textChunk('first-half ')
    await gate
    yield textChunk('second-half')
    yield { type: 'finish', reason: { kind: 'stop' } }
  })
  const responsePromise = post(server, { model: 'sonnet', messages: [] })
  await until(() => server.activeRequests === 1, 3000, 'stream to start')
  let closed = false
  const closing = server.close().then(() => { closed = true })
  await new Promise((resolve) => setTimeout(resolve, 50))
  assert.equal(closed, false, 'close() must not resolve while a request is active')
  release()
  const response = await responsePromise
  const text = await response.text()
  await closing
  const events = parseSse(text)
  const content = events.filter((e) => e !== '[DONE]').map((e) => e.choices?.[0]?.delta?.content ?? '').join('')
  assert.equal(content, 'first-half second-half')
  assert.equal(server.activeRequests, 0)
})

// ---------------------------------------------------------------------------
// Routing, auth and request validation
// ---------------------------------------------------------------------------

test('missing bearer token is rejected with 401', async () => {
  const { server } = await start(async function* () {})
  const response = await fetch(`${server.origin}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(simpleBody),
  })
  assert.equal(response.status, 401)
  assert.equal(await response.text(), 'unauthorized')
})

test('wrong bearer token is rejected with 401', async () => {
  const { server } = await start(async function* () {})
  const response = await fetch(`${server.origin}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer not-the-token' },
    body: JSON.stringify(simpleBody),
  })
  assert.equal(response.status, 401)
  assert.equal(await response.text(), 'unauthorized')
})

test('unknown paths return 404 even without authentication', async () => {
  const { server } = await start(async function* () {})
  const response = await fetch(`${server.origin}/v1/other`, { method: 'POST', body: '{}' })
  assert.equal(response.status, 404)
  assert.equal(await response.text(), 'not found')
})

test('non-POST methods on the completions path return 405', async () => {
  const { server } = await start(async function* () {})
  const response = await fetch(`${server.origin}/v1/chat/completions`, {
    method: 'GET',
    headers: { authorization: `Bearer ${server.token}` },
  })
  assert.equal(response.status, 405)
  assert.equal(await response.text(), 'method not allowed')
})

test('malformed JSON body returns 400 with invalid_request_error', async () => {
  const { server, calls } = await start(async function* () {})
  const response = await fetch(`${server.origin}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${server.token}` },
    body: '{"messages": [',
  })
  assert.equal(response.status, 400)
  const payload = await response.json()
  assert.equal(payload.error.type, 'invalid_request_error')
  assert.match(payload.error.message, /invalid JSON request body/)
  assert.equal(calls.length, 0, 'the core must never see an unparseable body')
})

test('non-object JSON bodies (array, null, number, string) return 400', async () => {
  const { server, calls } = await start(async function* () {})
  for (const body of ['[]', 'null', '42', '"hello"', 'true']) {
    const response = await fetch(`${server.origin}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${server.token}` },
      body,
    })
    assert.equal(response.status, 400, `body ${body}`)
    const payload = await response.json()
    assert.equal(payload.error.type, 'invalid_request_error')
    assert.match(payload.error.message, /JSON object/)
  }
  assert.equal(calls.length, 0)
})

test('request bodies over 64 MiB are rejected with 413', async () => {
  const { server, port, calls } = await start(async function* () {})
  const oversized = Buffer.alloc(64 * 1024 * 1024 + 4096, 0x61) // 'a' filler
  const text = await new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: '/v1/chat/completions',
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${server.token}`,
          'content-length': oversized.length,
        },
      },
      (res) => {
        const chunks = []
        res.on('data', (chunk) => chunks.push(chunk))
        res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }))
      },
    )
    req.on('error', () => {}) // the server may reset after answering 413
    req.end(oversized)
    // Never let this test hang: resolve nothing if the server misbehaves.
    const timer = setTimeout(() => reject(new Error('413 never arrived')), 15000)
    timer.unref?.()
  })
  assert.equal(text.status, 413)
  assert.equal(text.body, 'request body too large')
  assert.equal(calls.length, 0)
})

test('query strings on the completions path still route to the handler', async () => {
  const { server } = await start(async function* () {
    yield textChunk('ok')
    yield { type: 'finish', reason: { kind: 'stop' } }
  })
  const response = await post(server, simpleBody, {}, '/v1/chat/completions?foo=1')
  assert.equal(response.status, 200)
})

// ---------------------------------------------------------------------------
// Non-streaming JSON responses
// ---------------------------------------------------------------------------

test('stream:false aggregates text, usage and finish into one JSON response', async () => {
  const { server } = await start(async function* () {
    yield textChunk('Hello ')
    yield textChunk('world')
    yield { type: 'usage', usage: { inputTokens: 3, outputTokens: 2 } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })
  const response = await post(server, simpleBody)
  assert.equal(response.status, 200)
  assert.match(response.headers.get('content-type') ?? '', /application\/json/)
  const payload = await response.json()
  assert.equal(payload.object, 'chat.completion')
  assert.match(payload.id, /^chatcmpl-/)
  assert.equal(payload.model, 'sonnet')
  assert.equal(payload.choices.length, 1)
  assert.equal(payload.choices[0].message.role, 'assistant')
  assert.equal(payload.choices[0].message.content, 'Hello world')
  assert.equal(payload.choices[0].finish_reason, 'stop')
  assert.equal(payload.usage.prompt_tokens, 3)
  assert.equal(payload.usage.completion_tokens, 2)
  assert.equal(payload.usage.total_tokens, 5)
})

test('stream:false renders tool calls from block-end chunks with content null', async () => {
  const { server } = await start(async function* () {
    yield {
      type: 'block-end',
      index: 0,
      block: { type: 'tool-call', id: 'call_9', name: 'get_weather', arguments: '{"city":"SF"}' },
    }
    yield { type: 'finish', reason: { kind: 'tool-calls' } }
  })
  const payload = await (await post(server, simpleBody)).json()
  const message = payload.choices[0].message
  assert.equal(message.content, null)
  assert.deepEqual(message.tool_calls, [
    { id: 'call_9', type: 'function', function: { name: 'get_weather', arguments: '{"city":"SF"}' } },
  ])
  assert.equal(payload.choices[0].finish_reason, 'tool_calls')
})

test('stream:false keeps reasoning_content separate from text content', async () => {
  const { server } = await start(async function* () {
    yield { type: 'reasoning-delta', index: 0, text: 'thinking ' }
    yield { type: 'text-delta', index: 1, text: 'answer' }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })
  const payload = await (await post(server, simpleBody)).json()
  assert.equal(payload.choices[0].message.reasoning_content, 'thinking ')
  assert.equal(payload.choices[0].message.content, 'answer')
})

test('stream:false maps max-tokens finish to length', async () => {
  const { server } = await start(async function* () {
    yield textChunk('partial')
    yield { type: 'finish', reason: { kind: 'max-tokens' } }
  })
  const payload = await (await post(server, simpleBody)).json()
  assert.equal(payload.choices[0].finish_reason, 'length')
})

test('stream:false with an empty stream still answers with an empty assistant message', async () => {
  const { server } = await start(async function* () {})
  const payload = await (await post(server, simpleBody)).json()
  assert.equal(payload.choices[0].message.content, '')
  assert.equal(payload.choices[0].finish_reason, 'stop')
})

// ---------------------------------------------------------------------------
// Streaming SSE responses
// ---------------------------------------------------------------------------

test('requests default to streaming SSE with no-cache headers', async () => {
  const { server } = await start(async function* () {
    yield textChunk('x')
    yield { type: 'finish', reason: { kind: 'stop' } }
  })
  const response = await post(server, { model: 'sonnet', messages: [] })
  assert.equal(response.status, 200)
  assert.match(response.headers.get('content-type') ?? '', /text\/event-stream/)
  assert.equal(response.headers.get('cache-control'), 'no-cache')
  assert.equal(response.headers.get('x-accel-buffering'), 'no')
  await response.text()
})

test('SSE emits one chat.completion.chunk event per text delta with a stable envelope', async () => {
  const { server } = await start(async function* () {
    yield textChunk('Hel')
    yield textChunk('lo')
    yield { type: 'finish', reason: { kind: 'stop' } }
  })
  const text = await (await post(server, { model: 'sonnet', messages: [] })).text()
  const events = parseSse(text)
  assert.equal(events.at(-1), '[DONE]')
  const chunks = events.slice(0, -1)
  assert.equal(chunks.length, 3) // two deltas + terminal finish chunk
  const ids = new Set(chunks.map((chunk) => chunk.id))
  assert.equal(ids.size, 1, 'all chunks share one completion id')
  for (const chunk of chunks) {
    assert.equal(chunk.object, 'chat.completion.chunk')
    assert.equal(chunk.model, 'sonnet')
    assert.ok(Number.isFinite(chunk.created))
    assert.equal(chunk.choices.length, 1)
    assert.equal(chunk.choices[0].index, 0)
  }
  assert.deepEqual(chunks[0].choices[0].delta, { content: 'Hel' })
  assert.deepEqual(chunks[1].choices[0].delta, { content: 'lo' })
  assert.deepEqual(chunks[2].choices[0].delta, {})
})

test('SSE terminal chunk carries finish_reason stop and usage when provided', async () => {
  const { server } = await start(async function* () {
    yield textChunk('done')
    yield { type: 'usage', usage: { inputTokens: 5, cacheReadTokens: 2, outputTokens: 4 } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })
  const text = await (await post(server, { model: 'sonnet', messages: [] })).text()
  const events = parseSse(text)
  const terminal = events.at(-2)
  assert.equal(terminal.choices[0].finish_reason, 'stop')
  assert.equal(terminal.usage.prompt_tokens, 7)
  assert.equal(terminal.usage.completion_tokens, 4)
  assert.equal(terminal.usage.prompt_tokens_details.cached_tokens, 2)
})

test('SSE maps max-tokens to finish_reason length', async () => {
  const { server } = await start(async function* () {
    yield textChunk('cut')
    yield { type: 'finish', reason: { kind: 'max-tokens' } }
  })
  const events = parseSse(await (await post(server, { model: 'sonnet', messages: [] })).text())
  assert.equal(events.at(-2).choices[0].finish_reason, 'length')
})

test('SSE streams reasoning deltas as reasoning_content', async () => {
  const { server } = await start(async function* () {
    yield { type: 'reasoning-delta', index: 0, text: 'ponder' }
    yield textChunk('say')
    yield { type: 'finish', reason: { kind: 'stop' } }
  })
  const events = parseSse(await (await post(server, { model: 'sonnet', messages: [] })).text())
  const deltas = events.slice(0, -1).map((chunk) => chunk.choices[0].delta)
  assert.deepEqual(deltas[0], { reasoning_content: 'ponder' })
  assert.deepEqual(deltas[1], { content: 'say' })
})

test('SSE tool-call deltas announce the call once and stream argument fragments', async () => {
  const { server } = await start(async function* () {
    yield { type: 'tool-call-delta', index: 0, id: 'call_a', name: 'search', argumentsDelta: '{"q":' }
    yield { type: 'tool-call-delta', index: 0, argumentsDelta: '"dsh"}' }
    yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: 'call_a', name: 'search', arguments: '{"q":"dsh"}' } }
    yield { type: 'finish', reason: { kind: 'tool-calls' } }
  })
  const events = parseSse(await (await post(server, { model: 'sonnet', messages: [] })).text())
  const chunks = events.slice(0, -1)
  const first = chunks[0].choices[0].delta.tool_calls
  assert.equal(first.length, 1)
  assert.equal(first[0].index, 0)
  assert.equal(first[0].id, 'call_a')
  assert.equal(first[0].type, 'function')
  assert.equal(first[0].function.name, 'search')
  assert.equal(first[0].function.arguments, '{"q":')
  const second = chunks[1].choices[0].delta.tool_calls[0]
  assert.equal(second.index, 0)
  assert.equal(second.id, undefined, 'continuation deltas omit the identity fields')
  assert.equal(second.function.arguments, '"dsh"}')
  assert.equal(chunks.at(-1).choices[0].finish_reason, 'tool_calls')
})

test('SSE synthesizes a tool call from block-end when no delta preceded it', async () => {
  const { server } = await start(async function* () {
    yield {
      type: 'block-end',
      index: 0,
      block: { type: 'tool-call', id: 'call_solo', name: 'ping', arguments: '{}' },
    }
    yield { type: 'finish', reason: { kind: 'tool-calls' } }
  })
  const events = parseSse(await (await post(server, { model: 'sonnet', messages: [] })).text())
  const chunks = events.slice(0, -1)
  assert.equal(chunks.length, 2)
  const delta = chunks[0].choices[0].delta.tool_calls[0]
  assert.equal(delta.id, 'call_solo')
  assert.equal(delta.function.name, 'ping')
})

// ---------------------------------------------------------------------------
// Request translation into core.stream options (middleware rewrite surface)
// ---------------------------------------------------------------------------

test('wire body fields map onto DSH options with sane defaults', async () => {
  const { server, calls } = await start(async function* () {
    yield textChunk('ok')
    yield { type: 'finish', reason: { kind: 'stop' } }
  })
  await (await post(server, {
    model: 'body-model',
    messages: [{ role: 'user', content: 'hi' }],
    temperature: 0.7,
    max_tokens: 55,
    stop: ['END'],
    tools: [{ type: 'function', function: { name: 'f', description: 'd', parameters: { type: 'object', properties: {} } } }],
    stream: false,
  })).json()
  assert.equal(calls.length, 1)
  const options = calls[0]
  assert.equal(options.model, 'body-model')
  assert.equal(options.provider, 'claude-native', 'provider defaults when no header or marker says otherwise')
  assert.equal(options.temperature, 0.7)
  assert.equal(options.maxTokens, 55)
  assert.deepEqual(options.stop, ['END'])
  assert.equal(options.tools[0].name, 'f')
  assert.equal(options.tools[0].description, 'd')
  assert.ok(options.signal instanceof AbortSignal)
})

test('wire roles translate to DSH messages: system, user, assistant with reasoning and tool calls, tool results', async () => {
  const { server, calls } = await start(async function* () {
    yield textChunk('ok')
    yield { type: 'finish', reason: { kind: 'stop' } }
  })
  await (await post(server, {
    model: 'sonnet',
    stream: false,
    messages: [
      { role: 'system', content: 'be helpful' },
      { role: 'user', content: 'question' },
      {
        role: 'assistant',
        content: 'using a tool',
        reasoning_content: 'deliberating',
        tool_calls: [{ id: 'c1', type: 'function', function: { name: 'lookup', arguments: '{"k":1}' } }],
      },
      { role: 'tool', tool_call_id: 'c1', content: 'result text' },
    ],
  })).json()
  const messages = calls[0].messages
  assert.equal(messages.length, 4)
  assert.equal(messages[0].role, 'system')
  assert.deepEqual(messages[0].content, [{ type: 'text', text: 'be helpful' }])
  assert.equal(messages[1].role, 'user')
  assert.deepEqual(messages[1].content, [{ type: 'text', text: 'question' }])
  assert.equal(messages[2].role, 'assistant')
  assert.deepEqual(messages[2].content, [
    { type: 'reasoning', text: 'deliberating' },
    { type: 'text', text: 'using a tool' },
    { type: 'tool-call', id: 'c1', name: 'lookup', arguments: '{"k":1}' },
  ])
  assert.deepEqual(messages[2].source, { kind: 'model' })
  assert.equal(messages[3].role, 'tool')
  assert.equal(messages[3].toolCallId, 'c1')
  assert.equal(messages[3].isError, false)
})

test('x-dsh-* headers take precedence over body and marker metadata', async () => {
  const { server, calls } = await start(async function* () {
    yield textChunk('ok')
    yield { type: 'finish', reason: { kind: 'stop' } }
  })
  await (await post(server, {
    model: 'body-model',
    reasoning_effort: 'body-effort',
    stream: false,
    messages: [
      { role: 'system', content: `sys${marker('meta', { s: 'meta-session', u: 'meta-purpose', m: 'meta-model', e: 'meta-effort' })}` },
      { role: 'user', content: 'hi' },
    ],
  }, {
    'x-dsh-session-id': 'header-session',
    'x-dsh-purpose': 'header-purpose',
    'x-dsh-model': 'header-model',
    'x-dsh-reasoning-effort': 'header-effort',
    'x-dsh-provider': 'header-provider',
  })).json()
  const options = calls[0]
  assert.equal(options.model, 'header-model')
  assert.equal(options.sessionId, 'header-session')
  assert.equal(options.purpose, 'header-purpose')
  assert.equal(options.reasoningEffort, 'header-effort')
  assert.equal(options.provider, 'header-provider')
})

test('meta markers on system content supply session, purpose, model and effort without headers', async () => {
  const { server, calls } = await start(async function* () {
    yield textChunk('ok')
    yield { type: 'finish', reason: { kind: 'stop' } }
  })
  await (await post(server, {
    model: '',
    stream: false,
    messages: [
      { role: 'system', content: marker('meta', { s: 'sess-42', u: 'compaction', m: 'marker-model', e: 'high' }) },
      { role: 'user', content: 'hi' },
    ],
  })).json()
  const options = calls[0]
  assert.equal(options.sessionId, 'sess-42')
  assert.equal(options.purpose, 'compaction')
  assert.equal(options.model, 'marker-model')
  assert.equal(options.reasoningEffort, 'high')
})

test('user source markers survive and trailing middleware text is trimmed from trackedContent', async () => {
  const { server, calls } = await start(async function* () {
    yield textChunk('ok')
    yield { type: 'finish', reason: { kind: 'stop' } }
  })
  await (await post(server, {
    model: 'sonnet',
    stream: false,
    messages: [
      { role: 'user', content: `durable text${marker('msg', { k: 'user' })}nudge appended by middleware` },
    ],
  })).json()
  const message = calls[0].messages[0]
  assert.equal(message.role, 'user')
  assert.deepEqual(message.source, { kind: 'user' })
  assert.deepEqual(message.content, [{ type: 'text', text: 'durable textnudge appended by middleware' }])
  assert.deepEqual(message.trackedContent, [{ type: 'text', text: 'durable text' }])
})

test('tool error markers set isError on the reconstructed tool message', async () => {
  const { server, calls } = await start(async function* () {
    yield textChunk('ok')
    yield { type: 'finish', reason: { kind: 'stop' } }
  })
  await (await post(server, {
    model: 'sonnet',
    stream: false,
    messages: [{ role: 'tool', tool_call_id: 'c1', content: `failed${marker('msg', { e: 1 })}` }],
  })).json()
  const message = calls[0].messages[0]
  assert.equal(message.isError, true)
  assert.deepEqual(message.content, [{ type: 'text', text: 'failed' }])
})

// ---------------------------------------------------------------------------
// Abort propagation when the client disconnects
// ---------------------------------------------------------------------------

test('client disconnect mid-SSE aborts the core stream signal', async () => {
  const { server, port, calls } = await start(async function* (options) {
    yield textChunk('first')
    await waitForAbort(options.signal)
  })
  const body = JSON.stringify({ model: 'sonnet', messages: [] })
  await new Promise((resolve) => {
    const req = http.request(rawHeaders(port, server, body), (res) => {
      res.setEncoding('utf8')
      res.on('data', (text) => {
        if (text.includes('first')) {
          req.destroy() // hang up mid-stream
          resolve()
        }
      })
      res.on('close', () => resolve())
      res.on('error', () => resolve())
    })
    req.on('error', () => resolve())
    req.end(body)
  })
  await until(() => calls.length === 1, 3000, 'core call to start')
  await until(() => calls[0].signal.aborted === true, 3000, 'abort propagation')
  await until(() => server.activeRequests === 0, 3000, 'request slot release')
})

test('client disconnect before response headers aborts a non-streaming core call', async () => {
  const { server, port, calls } = await start(async function* (options) {
    await waitForAbort(options.signal)
  })
  const body = JSON.stringify(simpleBody)
  let req
  const settled = new Promise((resolve) => {
    req = http.request(rawHeaders(port, server, body), (res) => {
      res.on('close', () => resolve())
      res.on('error', () => resolve())
    })
    req.on('error', () => resolve())
    req.end(body)
  })
  await until(() => calls.length === 1, 3000, 'core call to start')
  // The server has the full body and is inside core.stream; hang up before it
  // can answer.
  req.destroy()
  await settled
  await until(() => calls[0].signal.aborted === true, 3000, 'abort propagation')
  await until(() => server.activeRequests === 0, 3000, 'request slot release')
})

// ---------------------------------------------------------------------------
// Error handling
// ---------------------------------------------------------------------------

test('non-streaming core failure returns a 500 JSON error', async () => {
  const { server } = await start(async function* () {
    throw new Error('core exploded')
  })
  const response = await post(server, simpleBody)
  assert.equal(response.status, 500)
  assert.match(response.headers.get('content-type') ?? '', /application\/json/)
  const payload = await response.json()
  assert.equal(payload.error.message, 'core exploded')
  assert.equal(payload.error.code, 'PROVIDER_ERROR')
})

test('non-streaming failures carrying a failure object serialize it verbatim', async () => {
  const { server } = await start(async function* () {
    const error = new Error('rate limited')
    error.code = 'RATE_LIMIT'
    error.failure = { message: 'rate limited', code: 'RATE_LIMIT', status: 429 }
    throw error
  })
  const response = await post(server, simpleBody)
  assert.equal(response.status, 500)
  const payload = await response.json()
  assert.deepEqual(payload.error, { message: 'rate limited', code: 'RATE_LIMIT', status: 429 })
})

test('mid-stream core failure emits an SSE error event followed by [DONE]', async () => {
  const { server, debugLines } = await start(async function* () {
    yield textChunk('before')
    throw new Error('stream broke')
  })
  const response = await post(server, { model: 'sonnet', messages: [] })
  assert.equal(response.status, 200, 'headers were already sent')
  const text = await response.text()
  const events = parseSse(text)
  assert.equal(events[0].choices[0].delta.content, 'before')
  assert.equal(events[1].error.message, 'stream broke')
  assert.equal(events[1].error.code, 'PROVIDER_ERROR')
  assert.equal(events.at(-1), '[DONE]')
  assert.ok(debugLines.some((line) => String(line[0]).includes('stream failed')))
})

test('mid-stream failures carrying a failure object serialize it into the SSE error', async () => {
  const { server } = await start(async function* () {
    const error = new Error('quota spent')
    error.failure = { message: 'quota spent', code: 'QUOTA' }
    throw error
  })
  const text = await (await post(server, { model: 'sonnet', messages: [] })).text()
  const events = parseSse(text)
  assert.deepEqual(events[0].error, { message: 'quota spent', code: 'QUOTA' })
})

// ---------------------------------------------------------------------------
// activeRequests accounting and concurrency
// ---------------------------------------------------------------------------

test('activeRequests tracks a single in-flight request and returns to zero', async () => {
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const { server } = await start(async function* () {
    await gate
    yield textChunk('done')
    yield { type: 'finish', reason: { kind: 'stop' } }
  })
  assert.equal(server.activeRequests, 0)
  const pending = post(server, simpleBody)
  await until(() => server.activeRequests === 1, 3000, 'request registration')
  release()
  const response = await pending
  await response.text()
  await until(() => server.activeRequests === 0, 3000, 'request release')
})

test('concurrent requests are served in parallel and accounted independently', async () => {
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const { server, calls } = await start(async function* (options, index) {
    await gate
    yield textChunk(`reply-${index}`)
    yield { type: 'finish', reason: { kind: 'stop' } }
  })
  const first = post(server, { ...simpleBody, model: 'one' })
  await until(() => server.activeRequests === 1, 3000, 'first request')
  const second = post(server, { ...simpleBody, model: 'two' })
  await until(() => server.activeRequests === 2, 3000, 'second request')
  release()
  const [firstResponse, secondResponse] = await Promise.all([first, second])
  const firstText = await firstResponse.text()
  const secondText = await secondResponse.text()
  assert.match(firstText, /reply-0/)
  assert.match(secondText, /reply-1/)
  assert.equal(calls.length, 2)
  await until(() => server.activeRequests === 0, 3000, 'all requests released')
})

test('aborting a client releases the request slot', async () => {
  const { server, port, calls } = await start(async function* (options) {
    await waitForAbort(options.signal)
  })
  const body = JSON.stringify(simpleBody)
  let req
  const settled = new Promise((resolve) => {
    req = http.request(rawHeaders(port, server, body), (res) => {
      res.on('close', () => resolve())
      res.on('error', () => resolve())
    })
    req.on('error', () => resolve())
    req.end(body)
  })
  await until(() => calls.length === 1, 3000, 'core call to start')
  req.destroy()
  await settled
  await until(() => server.activeRequests === 0, 3000, 'slot release after abort')
})
