/**
 * Offline unit tests for lib/openai-wire.js.
 *
 * Covers buildWireRequest, wireToDshOptions, OpenAiStreamEncoder,
 * aggregateChunks, openAiResponseChunks and the __testing helpers without
 * touching the network, the Claude SDK, or any live host.
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  OpenAiStreamEncoder,
  __testing,
  aggregateChunks,
  buildWireRequest,
  openAiResponseChunks,
  wireToDshOptions,
} from '../lib/openai-wire.js'

const { stripMarkers, encodeMarker, parseDataUrl, openAiUsage, dshUsage } = __testing

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const text = (value) => [{ type: 'text', text: value }]
const user = (value, source) => (source === undefined ? { role: 'user', content: text(value) } : { role: 'user', content: text(value), source })

function decodeMarkerValue(encoded) {
  return JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'))
}

function markerValueIn(content, tag) {
  const re = new RegExp(`<!--dsh-${tag}:([A-Za-z0-9_-]+)-->`, 'g')
  const values = []
  let match
  while ((match = re.exec(String(content))) !== null) values.push(decodeMarkerValue(match[1]))
  return values
}

function sseResponse(chunks, contentType = 'text/event-stream') {
  const encoder = new TextEncoder()
  const stream = new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk))
      controller.close()
    },
  })
  return new Response(stream, { headers: { 'content-type': contentType } })
}

async function collect(chunks) {
  const out = []
  for await (const chunk of chunks) out.push(chunk)
  return out
}

function encoderOutputs(encoder, ...pushes) {
  const outputs = []
  for (const push of pushes) outputs.push(encoder.push(push))
  return outputs
}

function parseSseEvents(serialized) {
  return serialized
    .split('\n\n')
    .filter((event) => event.startsWith('data: '))
    .map((event) => event.slice('data: '.length))
}

// ---------------------------------------------------------------------------
// buildWireRequest: request shape, headers and options
// ---------------------------------------------------------------------------

test('buildWireRequest emits a streaming chat-completions body with usage requested', async () => {
  const { body } = await buildWireRequest({ model: 'sonnet', messages: [] })
  assert.equal(body.model, 'sonnet')
  assert.equal(body.stream, true)
  assert.deepEqual(body.stream_options, { include_usage: true })
  // model produces a meta marker, which needs a leading system slot.
  assert.equal(body.messages.length, 1)
  assert.equal(body.messages[0].role, 'system')
  assert.deepEqual(markerValueIn(body.messages[0].content, 'meta'), [{ m: 'sonnet' }])
  assert.equal(body.tools, undefined)
  assert.equal(body.user, undefined)
})

test('buildWireRequest maps reasoningEffort, temperature, maxTokens, stop and toolHistory', async () => {
  const toolHistory = { tools: [], updates: [] }
  const { body } = await buildWireRequest({
    model: 'm',
    messages: [],
    reasoningEffort: 'high',
    temperature: 0.25,
    maxTokens: 4096,
    stop: ['STOP', 'END'],
    toolHistory,
  })
  assert.equal(body.reasoning_effort, 'high')
  assert.equal(body.temperature, 0.25)
  assert.equal(body.max_tokens, 4096)
  assert.deepEqual(body.stop, ['STOP', 'END'])
  assert.deepEqual(body.tool_history, toolHistory)
})

test('buildWireRequest omits optional knobs when they are absent or the wrong type', async () => {
  const { body } = await buildWireRequest({
    model: 'm',
    messages: [],
    temperature: 'hot',
    maxTokens: 'many',
    stop: [],
    reasoningEffort: '',
  })
  assert.equal(body.temperature, undefined)
  assert.equal(body.max_tokens, undefined)
  assert.equal(body.stop, undefined)
  assert.equal(body.reasoning_effort, undefined)
})

test('buildWireRequest hoists system and developer messages ahead of conversation turns', async () => {
  const { body } = await buildWireRequest({
    model: 'm',
    system: 'top-level system',
    messages: [
      user('first user'),
      { role: 'system', content: text('message system') },
      { role: 'developer', content: text('developer note') },
      user('second user'),
    ],
  })
  const roles = body.messages.map((message) => message.role)
  assert.deepEqual(roles.slice(0, 3), ['system', 'system', 'developer'])
  assert.ok(body.messages[0].content.startsWith('top-level system'))
  assert.match(body.messages[1].content, /message system/)
  assert.match(body.messages[2].content, /developer note/)
  assert.deepEqual(roles.slice(3), ['user', 'user'])
})

test('buildWireRequest maps tools with defaults and deferLoading only when true', async () => {
  const { body } = await buildWireRequest({
    model: 'm',
    messages: [],
    tools: [
      { name: 'read_file', description: 'read a file', parameters: { type: 'object', properties: {} } },
      { name: 'bash', deferLoading: true },
      { name: 'no-desc', deferLoading: false },
      {},
    ],
  })
  assert.equal(body.tools.length, 4)
  assert.deepEqual(body.tools[0], {
    type: 'function',
    function: { name: 'read_file', description: 'read a file', parameters: { type: 'object', properties: {} } },
  })
  assert.deepEqual(body.tools[1], {
    type: 'function',
    function: { name: 'bash', parameters: { type: 'object', properties: {} } },
    deferLoading: true,
  })
  assert.equal(body.tools[2].deferLoading, undefined)
  assert.equal(body.tools[3].function.name, '')
})

test('buildWireRequest drops tools for empty or non-array inputs', async () => {
  assert.equal((await buildWireRequest({ model: 'm', messages: [], tools: [] })).body.tools, undefined)
  assert.equal((await buildWireRequest({ model: 'm', messages: [], tools: 'nope' })).body.tools, undefined)
  assert.equal((await buildWireRequest({ model: 'm', messages: [] })).body.tools, undefined)
})

test('buildWireRequest carries session, purpose, model, effort and provider in headers', async () => {
  const { headers } = await buildWireRequest({
    model: 'sonnet',
    sessionId: 'sess-1',
    purpose: 'compaction',
    reasoningEffort: 'low',
    provider: 'claude-native',
    messages: [],
  })
  assert.equal(headers['content-type'], 'application/json')
  assert.equal(headers['x-dsh-session-id'], 'sess-1')
  assert.equal(headers['x-dsh-purpose'], 'compaction')
  assert.equal(headers['x-dsh-model'], 'sonnet')
  assert.equal(headers['x-dsh-reasoning-effort'], 'low')
  assert.equal(headers['x-dsh-provider'], 'claude-native')
})

test('buildWireRequest uses empty header values and body.user for missing session fields', async () => {
  const { body, headers } = await buildWireRequest({ messages: [] })
  assert.equal(headers['x-dsh-session-id'], '')
  assert.equal(headers['x-dsh-purpose'], '')
  assert.equal(headers['x-dsh-model'], '')
  assert.equal(headers['x-dsh-reasoning-effort'], '')
  assert.equal(headers['x-dsh-provider'], '')
  assert.equal(body.user, undefined)
})

test('buildWireRequest sets body.user from sessionId', async () => {
  const { body } = await buildWireRequest({ model: 'm', sessionId: 42, messages: [] })
  assert.equal(body.user, '42')
})

test('buildWireRequest synthesizes a leading system message to carry the meta marker', async () => {
  const { body } = await buildWireRequest({ model: 'm', sessionId: 's-9', messages: [] })
  assert.equal(body.messages.length, 1)
  assert.equal(body.messages[0].role, 'system')
  const meta = markerValueIn(body.messages[0].content, 'meta')
  assert.equal(meta.length, 1)
  assert.equal(meta[0].s, 's-9')
})

test('buildWireRequest appends the meta marker to the first leading message with all metadata keys', async () => {
  const toolHistory = { tools: [] }
  const { body } = await buildWireRequest({
    model: 'sonnet',
    sessionId: 'sess-x',
    purpose: 'chat',
    reasoningEffort: 'medium',
    provider: 'claude-native',
    toolHistory,
    messages: [{ role: 'system', content: 'you are helpful' }],
  })
  assert.match(body.messages[0].content, /you are helpful/)
  const meta = markerValueIn(body.messages[0].content, 'meta')
  assert.deepEqual(meta, [{ s: 'sess-x', u: 'chat', m: 'sonnet', e: 'medium', p: 'claude-native', th: toolHistory }])
})

test('buildWireRequest omits the meta marker entirely when there is no metadata', async () => {
  const { body } = await buildWireRequest({
    messages: [{ role: 'system', content: 'plain system' }],
  })
  assert.equal(body.messages[0].content, 'plain system')
  assert.doesNotMatch(body.messages[0].content, /<!--dsh-/)
})

// ---------------------------------------------------------------------------
// buildWireRequest: message serialization
// ---------------------------------------------------------------------------

test('buildWireRequest passes user string content through and adds a source marker', async () => {
  const { body } = await buildWireRequest({
    messages: [user('hello there', { kind: 'user', form: 'chat', slot: 'main' })],
  })
  const wire = body.messages[0]
  assert.equal(wire.role, 'user')
  const stripped = stripMarkers(wire.content)
  assert.equal(stripped.text, 'hello there')
  assert.equal(stripped.markers.length, 1)
  assert.equal(stripped.markers[0].tag, 'msg')
  assert.deepEqual(stripped.markers[0].value, { k: 'user', f: 'chat', slot: 'main' })
})

test('buildWireRequest omits the source marker for messages without source metadata', async () => {
  const { body } = await buildWireRequest({ messages: [user('no source')] })
  assert.doesNotMatch(body.messages[0].content, /<!--dsh-/)
})

test('buildWireRequest ignores empty source kind/form/slot strings', async () => {
  const { body } = await buildWireRequest({
    messages: [{ role: 'user', content: 'x', source: { kind: '', form: '', slot: '' } }],
  })
  assert.doesNotMatch(body.messages[0].content, /<!--dsh-/)
})

test('buildWireRequest joins multiple user text blocks and appends the marker as an extra part', async () => {
  const { body } = await buildWireRequest({
    messages: [
      {
        role: 'user',
        source: { kind: 'user' },
        content: [{ type: 'text', text: 'para one' }, { type: 'text', text: 'para two' }],
      },
    ],
  })
  // All-text parts collapse to a joined string; the marker appends to it.
  const stripped = stripMarkers(body.messages[0].content)
  assert.equal(stripped.text, 'para one\n\npara two')
  assert.deepEqual(stripped.markers.map((marker) => marker.value), [{ k: 'user' }])
})

test('buildWireRequest serializes assistant reasoning, text and tool calls', async () => {
  const { body } = await buildWireRequest({
    messages: [
      {
        role: 'assistant',
        source: { kind: 'model', provider: 'other-model' },
        content: [
          { type: 'reasoning', text: 'thinking ' },
          { type: 'reasoning', text: 'harder' },
          { type: 'text', text: 'first part' },
          { type: 'text', text: 'second part' },
          { type: 'tool-call', id: 'call_1', name: 'read_file', arguments: '{"path":"a.txt"}' },
        ],
      },
    ],
  })
  const wire = body.messages[0]
  assert.equal(wire.role, 'assistant')
  assert.equal(stripMarkers(wire.content).text, 'first part\n\nsecond part')
  assert.equal(wire.reasoning_content, 'thinking harder')
  assert.deepEqual(wire.tool_calls, [
    { id: 'call_1', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.txt"}' } },
  ])
  assert.deepEqual(markerValueIn(wire.content, 'msg'), [{ p: 'other-model' }])
})

test('buildWireRequest emits null assistant content when only tool calls are present', async () => {
  const { body } = await buildWireRequest({
    messages: [
      {
        role: 'assistant',
        content: [{ type: 'tool-call', id: 'c1', name: 'bash', arguments: {} }],
      },
    ],
  })
  const wire = body.messages[0]
  assert.equal(wire.content, null)
  assert.equal(wire.reasoning_content, undefined)
  assert.deepEqual(wire.tool_calls, [
    { id: 'c1', type: 'function', function: { name: 'bash', arguments: '{}' } },
  ])
})

test('buildWireRequest stringifies object tool-call arguments and tolerates missing ids', async () => {
  const { body } = await buildWireRequest({
    messages: [
      { role: 'assistant', content: [{ type: 'tool-call', name: 'bash', arguments: { command: 'ls' } }] },
    ],
  })
  assert.deepEqual(body.messages[0].tool_calls, [
    { id: '', type: 'function', function: { name: 'bash', arguments: '{"command":"ls"}' } },
  ])
})

test('buildWireRequest marks failed tool results with the error marker', async () => {
  const ok = await buildWireRequest({
    messages: [{ role: 'tool', toolCallId: 'call_1', content: text('all good') }],
  })
  assert.doesNotMatch(ok.body.messages[0].content, /<!--dsh-/)
  assert.equal(ok.body.messages[0].tool_call_id, 'call_1')

  const failed = await buildWireRequest({
    messages: [{ role: 'tool', toolCallId: 'call_2', isError: true, content: 'boom' }],
  })
  assert.deepEqual(markerValueIn(failed.body.messages[0].content, 'msg'), [{ e: 1 }])
  assert.equal(stripMarkers(failed.body.messages[0].content).text, 'boom')
})

test('buildWireRequest renders images as data URLs through the resolver', async () => {
  const imageBytes = Buffer.from('fake-image-bytes')
  const { body } = await buildWireRequest(
    {
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'look:' },
            { type: 'image', attachment: { attachmentId: 'a1', mediaType: 'image/png', name: 'pic.png' } },
          ],
        },
      ],
    },
    async () => ({ mediaType: 'image/jpeg', data: imageBytes }),
  )
  const content = body.messages[0].content
  assert.ok(Array.isArray(content))
  assert.equal(content[0].type, 'text')
  assert.equal(content[1].type, 'image_url')
  assert.equal(content[1].image_url.url, `data:image/jpeg;base64,${imageBytes.toString('base64')}`)
})

test('buildWireRequest falls back to a text placeholder when the image resolver misses', async () => {
  const cases = [
    ['returns undefined', async () => undefined],
    ['returns null', async () => null],
    ['throws', async () => { throw new Error('nope') }],
  ]
  for (const [label, resolver] of cases) {
    const { body } = await buildWireRequest(
      {
        messages: [{ role: 'user', content: [{ type: 'image', attachment: { name: 'pic.png' } }] }],
      },
      resolver,
    )
    assert.equal(body.messages[0].content, '[image: pic.png]', label)
  }
})

test('buildWireRequest falls back to a named placeholder for unnamed attachments', async () => {
  const { body } = await buildWireRequest(
    { messages: [{ role: 'user', content: [{ type: 'image', attachment: {} }] }] },
    async () => undefined,
  )
  assert.equal(body.messages[0].content, '[image: attachment]')
})

test('buildWireRequest accepts a missing resolver as an image failure', async () => {
  const { body } = await buildWireRequest({
    messages: [{ role: 'user', content: [{ type: 'image', attachment: { name: 'x.png' } }] }],
  })
  assert.equal(body.messages[0].content, '[image: x.png]')
})

test('buildWireRequest base64-encodes buffer resolver data and stringifies raw strings', async () => {
  const bytes = Uint8Array.from([1, 2, 3, 4])
  const fromBuffer = await buildWireRequest(
    { messages: [{ role: 'user', content: [{ type: 'image', attachment: { mediaType: 'image/gif' } }] }] },
    async () => ({ data: Buffer.from(bytes) }),
  )
  assert.deepEqual(
    fromBuffer.body.messages[0].content,
    [{ type: 'image_url', image_url: { url: `data:image/gif;base64,${Buffer.from(bytes).toString('base64')}` } }],
  )
  const fromString = await buildWireRequest(
    { messages: [{ role: 'user', content: [{ type: 'image', attachment: { mediaType: 'image/gif' } }] }] },
    async () => ({ data: 'raw-string-data' }),
  )
  assert.equal(
    fromString.body.messages[0].content[0].image_url.url,
    'data:image/gif;base64,raw-string-data',
  )
  // A resolver result without mediaType falls back to the attachment type, then image/png.
  const fallback = await buildWireRequest(
    { messages: [{ role: 'user', content: [{ type: 'image', attachment: {} }] }] },
    async () => ({ data: 'x' }),
  )
  assert.equal(fallback.body.messages[0].content[0].image_url.url, 'data:image/png;base64,x')
})

test('buildWireRequest renders file, tool-addition and tool-removal blocks as text tags', async () => {
  const { body } = await buildWireRequest({
    messages: [
      {
        role: 'user',
        content: [
          { type: 'file', attachment: { name: 'doc.pdf', bytes: 1234 } },
          { type: 'tool-addition', toolName: 'web_search' },
          { type: 'tool-removal', name: 'my tool!' },
          { type: 'custom-thing' },
          {},
        ],
      },
    ],
  })
  const content = body.messages[0].content
  assert.equal(typeof content, 'string')
  assert.deepEqual(content.split('\n\n'), [
    '[file: doc.pdf (1234 bytes)]',
    '<tool-addition name="web_search" />',
    '<tool-removal name="my_tool_" />',
    '[custom-thing]',
    '[unknown]',
  ])
})

test('buildWireRequest renders file blocks without attachment metadata safely', async () => {
  const { body } = await buildWireRequest({
    messages: [{ role: 'user', content: [{ type: 'file' }] }],
  })
  assert.equal(body.messages[0].content, '[file: attachment (0 bytes)]')
})

test('buildWireRequest renders tool-call blocks inside user history as text tags', async () => {
  const { body } = await buildWireRequest({
    messages: [
      {
        role: 'user',
        content: [{ type: 'tool-call', id: 'c9', name: 'bash', arguments: '{"command":"ls"}' }],
      },
    ],
  })
  assert.equal(body.messages[0].content, '<tool-call id="c9" name="bash">\n{"command":"ls"}\n</tool-call>')
  const noArgs = await buildWireRequest({
    messages: [{ role: 'user', content: [{ type: 'tool-call', id: 'c9', name: 'bash' }] }],
  })
  assert.match(noArgs.body.messages[0].content, /\n\{\}\n<\/tool-call>$/)
})

test('buildWireRequest joins system and developer array content with blank lines', async () => {
  const { body } = await buildWireRequest({
    messages: [
      { role: 'system', content: [{ type: 'text', text: 'one' }, { type: 'text', text: 'two' }] },
      { role: 'developer', content: [{ type: 'text', text: 'only' }] },
    ],
  })
  assert.equal(body.messages[0].content, 'one\n\ntwo')
  assert.equal(body.messages[1].content, 'only')
})

test('buildWireRequest keeps image parts in system content as a parts array', async () => {
  const { body } = await buildWireRequest(
    {
      messages: [
        {
          role: 'system',
          content: [{ type: 'text', text: 'see:' }, { type: 'image', attachment: { name: 'sys.png' } }],
        },
      ],
    },
    async () => ({ mediaType: 'image/png', data: 'sys' }),
  )
  const content = body.messages[0].content
  assert.ok(Array.isArray(content))
  assert.equal(content[0].text, 'see:')
  assert.equal(content[1].type, 'image_url')
  // Without a resolver the image degrades to text and everything joins.
  const joined = await buildWireRequest(
    {
      messages: [
        {
          role: 'system',
          content: [{ type: 'text', text: 'see:' }, { type: 'image', attachment: { name: 'sys.png' } }],
        },
      ],
    },
  )
  assert.equal(joined.body.messages[0].content, 'see:\n\n[image: sys.png]')
})

test('buildWireRequest serializes unknown roles as user messages', async () => {
  const { body } = await buildWireRequest({
    messages: [{ role: 'moderator', content: text('policy note') }],
  })
  assert.equal(body.messages[0].role, 'user')
  assert.equal(body.messages[0].content, 'policy note')
})

test('buildWireRequest skips null and non-object messages', async () => {
  const { body } = await buildWireRequest({
    messages: [null, undefined, 'string-message', user('real')],
  })
  assert.equal(body.messages.length, 1)
  assert.equal(body.messages[0].content, 'real')
})

test('buildWireRequest tolerates missing options entirely', async () => {
  const { body, headers } = await buildWireRequest(undefined)
  assert.equal(body.model, '')
  assert.deepEqual(body.messages, [])
  assert.equal(headers['content-type'], 'application/json')
})

// ---------------------------------------------------------------------------
// wireToDshOptions: reconstruction and round-trip
// ---------------------------------------------------------------------------

test('round-trip: full DSH options survive buildWireRequest and wireToDshOptions', async () => {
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
    tools: [{ name: 'read_file', description: 'read', parameters: { type: 'object', properties: {} }, deferLoading: true }],
    toolHistory,
    temperature: 0.2,
    maxTokens: 1234,
    stop: ['STOP'],
    messages: [
      { role: 'system', content: text('leading-system') },
      { role: 'developer', content: text('developer-registry') },
      user('prior user', { kind: 'user' }),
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
      user('current user', { kind: 'user' }),
    ],
  }
  const { body, headers } = await buildWireRequest(options)
  // Markers exist on the wire.
  assert.ok(body.messages.some((message) => /<!--dsh-meta:/.test(String(message.content))))
  assert.ok(body.messages.some((message) => /<!--dsh-msg:/.test(Array.isArray(message.content) ? message.content.map((p) => p.text ?? '').join('') : String(message.content))))

  const restored = wireToDshOptions(body, headers)
  assert.equal(restored.provider, 'claude-native')
  assert.equal(restored.model, 'sonnet')
  assert.equal(restored.sessionId, 'session-wire')
  assert.equal(restored.purpose, 'compaction')
  assert.equal(restored.reasoningEffort, 'high')
  assert.equal(restored.temperature, 0.2)
  assert.equal(restored.maxTokens, 1234)
  assert.deepEqual(restored.stop, ['STOP'])
  assert.deepEqual(restored.toolHistory, toolHistory)
  assert.equal(restored.tools[0].deferLoading, true)
  assert.equal(restored.messages.length, 9)

  assert.equal(restored.messages[0].role, 'system')
  assert.equal(restored.messages[0].content[0].text, 'top-level-system')
  assert.equal(restored.messages[1].role, 'system')
  assert.equal(restored.messages[1].content[0].text, 'leading-system')
  assert.equal(restored.messages[2].role, 'developer')
  assert.equal(restored.messages[3].role, 'user')
  assert.deepEqual(restored.messages[3].source, { kind: 'user' })
  assert.equal(restored.messages[3].dshOrigin, true)
  assert.equal(restored.messages[4].role, 'assistant')
  assert.equal(restored.messages[4].content[0].type, 'reasoning')
  assert.equal(restored.messages[4].source.provider, 'other-model')
  assert.deepEqual(restored.messages[4].content.at(-1), {
    type: 'tool-call',
    id: 'call_1',
    name: 'read_file',
    arguments: '{"path":"a.txt"}',
  })
  assert.equal(restored.messages[5].toolCallId, 'call_1')
  assert.equal(restored.messages[5].isError, true)
  assert.deepEqual(restored.messages[6].source, { kind: 'runtime-context', form: 'snapshot', slot: 's1' })
  assert.deepEqual(restored.messages[7].source, { kind: 'time-context' })
  assert.equal(restored.messages[8].content[0].text, 'current user')

  // No DSH marker survives reconstruction.
  for (const message of restored.messages) {
    const serialized = JSON.stringify(message)
    assert.doesNotMatch(serialized, /<!--dsh-/, `marker leaked into ${message.role}`)
  }
})

test('round-trip: image attachments survive as inline data-URL attachments', async () => {
  const image = Buffer.from('image-bytes')
  const { body } = await buildWireRequest(
    {
      model: 'm',
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'look:' },
            { type: 'image', attachment: { attachmentId: 'a1', mediaType: 'image/png', name: 'pic.png', bytes: 5 } },
          ],
        },
      ],
    },
    async () => ({ mediaType: 'image/png', data: image }),
  )
  const restored = wireToDshOptions(body)
  assert.equal(restored.messages[0].content[0].text, 'look:')
  const imageBlock = restored.messages[0].content[1]
  assert.equal(imageBlock.type, 'image')
  assert.equal(imageBlock.attachment.mediaType, 'image/png')
  assert.equal(imageBlock.attachment.data, image.toString('base64'))
  assert.match(imageBlock.attachment.attachmentId, /^inline:[0-9a-f]{64}$/)
  assert.equal(imageBlock.attachment.name, 'inline image')
  assert.equal(imageBlock.attachment.bytes, image.length)
})

test('wireToDshOptions prefers headers over meta markers and body fields', () => {
  const meta = encodeMarker('meta', { s: 'meta-session', u: 'meta-purpose', m: 'meta-model', e: 'meta-effort', p: 'meta-provider' })
  const options = wireToDshOptions(
    {
      messages: [{ role: 'system', content: `x${meta}` }, { role: 'user', content: 'hi' }],
      model: 'body-model',
      reasoning_effort: 'body-effort',
      user: 'body-user',
    },
    {
      'x-dsh-session-id': 'header-session',
      'x-dsh-purpose': 'header-purpose',
      'x-dsh-model': 'header-model',
      'x-dsh-reasoning-effort': 'header-effort',
      'x-dsh-provider': 'header-provider',
    },
  )
  assert.equal(options.sessionId, 'header-session')
  assert.equal(options.purpose, 'header-purpose')
  assert.equal(options.model, 'header-model')
  assert.equal(options.reasoningEffort, 'header-effort')
  assert.equal(options.provider, 'header-provider')
})

test('wireToDshOptions falls back to meta markers when headers are absent', () => {
  const meta = encodeMarker('meta', { s: 'meta-session', u: 'meta-purpose', m: 'meta-model', e: 'meta-effort', p: 'meta-provider' })
  const options = wireToDshOptions({ messages: [{ role: 'system', content: `x${meta}` }, { role: 'user', content: 'hi' }] }, {})
  assert.equal(options.sessionId, 'meta-session')
  assert.equal(options.purpose, 'meta-purpose')
  assert.equal(options.model, 'meta-model')
  assert.equal(options.reasoningEffort, 'meta-effort')
  assert.equal(options.provider, 'meta-provider')
})

test('wireToDshOptions falls back to body.user, body.reasoning_effort and body.model', () => {
  const options = wireToDshOptions(
    { model: 'body-model', reasoning_effort: 'body-effort', user: 'body-user', messages: [{ role: 'user', content: 'hi' }] },
    {},
  )
  assert.equal(options.sessionId, 'body-user')
  assert.equal(options.reasoningEffort, 'body-effort')
  assert.equal(options.model, 'body-model')
  assert.equal(options.provider, 'claude-native')
})

test('wireToDshOptions defaults provider to claude-native and drops empty effort', () => {
  const options = wireToDshOptions({ messages: [], reasoning_effort: '' }, {})
  assert.equal(options.provider, 'claude-native')
  assert.equal(options.reasoningEffort, undefined)
  assert.equal(options.model, '')
})

test('wireToDshOptions accepts array header values and lowercase lookups', () => {
  const options = wireToDshOptions(
    { messages: [], model: 'm' },
    { 'x-dsh-session-id': ['first', 'second'] },
  )
  assert.equal(options.sessionId, 'first')
})

test('wireToDshOptions passes the abort signal through', () => {
  const controller = new AbortController()
  const options = wireToDshOptions({ messages: [] }, {}, controller.signal)
  assert.equal(options.signal, controller.signal)
  const noSignal = wireToDshOptions({ messages: [] })
  assert.equal(noSignal.signal, undefined)
})

test('wireToDshOptions reconstructs user source metadata and marks dshOrigin', () => {
  const marker = encodeMarker('msg', { k: 'runtime-context', f: 'snapshot', slot: 's2' })
  const options = wireToDshOptions({ messages: [{ role: 'user', content: `payload${marker}` }] })
  assert.equal(options.messages.length, 1)
  assert.deepEqual(options.messages[0].source, { kind: 'runtime-context', form: 'snapshot', slot: 's2' })
  assert.equal(options.messages[0].dshOrigin, true)
  assert.equal(options.messages[0].content[0].text, 'payload')
})

test('wireToDshOptions marks g-flagged user messages as dshOrigin without a source', () => {
  const marker = encodeMarker('msg', { g: 1 })
  const options = wireToDshOptions({ messages: [{ role: 'user', content: `payload${marker}` }] })
  assert.equal(options.messages[0].dshOrigin, true)
  assert.equal(options.messages[0].source, undefined)
})

test('wireToDshOptions trims middleware text appended after the last marker into trackedContent', () => {
  const marker = encodeMarker('msg', { k: 'user' })
  const options = wireToDshOptions({
    messages: [{ role: 'user', content: `durable question ${marker}\n[COMPACTION NUDGE]` }],
  })
  const message = options.messages[0]
  assert.equal(message.content[0].text, 'durable question \n[COMPACTION NUDGE]')
  assert.deepEqual(message.trackedContent, [{ type: 'text', text: 'durable question ' }])
})

test('wireToDshOptions omits trackedContent when nothing follows the last marker', () => {
  const options = wireToDshOptions({ messages: [{ role: 'user', content: 'clean' }] })
  const message = options.messages[0]
  assert.equal(message.content[0].text, 'clean')
  assert.equal(message.trackedContent, undefined)
  assert.equal(message.dshOrigin, undefined)
  // A message that is only a marker is dropped, so no trackedContent either.
  const marker = encodeMarker('msg', { k: 'user' })
  assert.equal(wireToDshOptions({ messages: [{ role: 'user', content: marker }] }).messages.length, 0)
})

test('wireToDshOptions reads assistant reasoning from reasoning_content or reasoning', () => {
  const withContent = wireToDshOptions({
    messages: [{ role: 'assistant', content: 'answer', reasoning_content: 'think' }],
  })
  assert.equal(withContent.messages[0].content[0].type, 'reasoning')
  assert.equal(withContent.messages[0].content[0].text, 'think')
  assert.equal(withContent.messages[0].content[1].text, 'answer')

  const withReasoning = wireToDshOptions({
    messages: [{ role: 'assistant', content: 'answer', reasoning: 'plan' }],
  })
  assert.equal(withReasoning.messages[0].content[0].text, 'plan')
})

test('wireToDshOptions handles flat tool calls without a function wrapper', () => {
  const options = wireToDshOptions({
    messages: [
      {
        role: 'assistant',
        tool_calls: [
          { id: 'call_flat', name: 'bash', arguments: '{"a":1}' },
          { function: { name: 'ls', arguments: { path: '/' } }, id: 'call_nested' },
          null,
          42,
        ],
      },
    ],
  })
  const calls = options.messages[0].content.filter((block) => block.type === 'tool-call')
  assert.equal(calls.length, 2)
  assert.deepEqual(calls[0], { type: 'tool-call', id: 'call_flat', name: 'bash', arguments: '{"a":1}' })
  assert.deepEqual(calls[1], { type: 'tool-call', id: 'call_nested', name: 'ls', arguments: '{"path":"/"}' })
})

test('wireToDshOptions falls back for missing tool-call ids and names', () => {
  const options = wireToDshOptions({
    messages: [{ role: 'assistant', tool_calls: [{ function: { arguments: '{}' } }] }],
  })
  assert.deepEqual(options.messages[0].content[0], { type: 'tool-call', id: '', name: '', arguments: '{}' })
})

test('wireToDshOptions extracts the assistant provider from p or provider markers', () => {
  const p = wireToDshOptions({
    messages: [{ role: 'assistant', content: 'x' + encodeMarker('msg', { p: 'short' }) }],
  })
  assert.equal(p.messages[0].source.provider, 'short')
  const full = wireToDshOptions({
    messages: [{ role: 'assistant', content: 'x' + encodeMarker('msg', { provider: 'long-name' }) }],
  })
  assert.equal(full.messages[0].source.provider, 'long-name')
  const none = wireToDshOptions({ messages: [{ role: 'assistant', content: 'x' }] })
  assert.deepEqual(none.messages[0].source, { kind: 'model' })
})

test('wireToDshOptions keeps assistant source kind model for every assistant message', () => {
  const options = wireToDshOptions({
    messages: [
      { role: 'assistant', content: 'one' },
      { role: 'assistant', content: 'two' + encodeMarker('msg', { p: 'p2' }) },
    ],
  })
  assert.deepEqual(options.messages[0].source, { kind: 'model' })
  assert.deepEqual(options.messages[1].source, { kind: 'model', provider: 'p2' })
})

test('wireToDshOptions reconstructs tool results with error flags and empty content', () => {
  const errMarker = encodeMarker('msg', { e: 1 })
  const options = wireToDshOptions({
    messages: [
      { role: 'tool', tool_call_id: 'c1', content: 'failed' + errMarker },
      { role: 'tool', toolCallId: 'c2', content: '' },
      { role: 'tool', toolCallId: 'c3', content: 'ok' },
    ],
  })
  assert.equal(options.messages.length, 3)
  assert.equal(options.messages[0].toolCallId, 'c1')
  assert.equal(options.messages[0].isError, true)
  assert.equal(options.messages[0].content[0].text, 'failed')
  assert.equal(options.messages[1].toolCallId, 'c2')
  assert.equal(options.messages[1].isError, false)
  assert.deepEqual(options.messages[1].content, [{ type: 'text', text: '' }])
  assert.equal(options.messages[2].toolCallId, 'c3')
})

test('wireToDshOptions converts image_url parts back into image attachments', () => {
  const data = Buffer.from('roundtrip-image').toString('base64')
  const options = wireToDshOptions({
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'see' },
          { type: 'image_url', image_url: { url: `data:image/webp;base64,${data}` } },
        ],
      },
    ],
  })
  const block = options.messages[0].content[1]
  assert.equal(block.type, 'image')
  assert.equal(block.attachment.mediaType, 'image/webp')
  assert.equal(block.attachment.data, data)
})

test('tool-result images survive middleware stripping and return to the tool message', async () => {
  const bytes = Buffer.from('tool-result-image')
  const { body } = await buildWireRequest(
    {
      messages: [
        {
          role: 'assistant',
          content: [
            { type: 'text', text: 'reading' },
            { type: 'tool-call', id: 'call_img', name: 'read_image', arguments: '{}' },
          ],
        },
        {
          role: 'tool',
          toolCallId: 'call_img',
          content: [
            { type: 'text', text: '<image path="photo.jpg">' },
            { type: 'image', attachment: { mediaType: 'image/jpeg' } },
          ],
        },
      ],
    },
    async () => ({ mediaType: 'image/jpeg', data: bytes }),
  )

  // Tool messages carry no non-text parts; the image rides a user message.
  assert.equal(body.messages[1].role, 'tool')
  assert.equal(typeof body.messages[1].content, 'string')
  assert.equal(body.messages[2].role, 'user')
  assert.equal(body.messages[2].content[0].type, 'text')
  assert.match(body.messages[2].content[0].text, /<!--dsh-tool-image:/)
  assert.equal(body.messages[2].content[1].type, 'image_url')

  // Simulate middleware that drops image parts from assistant/tool messages.
  const intermediate = structuredClone(body)
  for (const message of intermediate.messages) {
    if (message.role !== 'user' && Array.isArray(message.content)) {
      message.content = message.content.filter((part) => part?.type !== 'image_url')
    }
  }
  const options = wireToDshOptions(intermediate)
  assert.equal(options.messages.length, 2)
  assert.equal(options.messages[0].role, 'assistant')
  assert.equal(options.messages[1].role, 'tool')
  assert.equal(options.messages[1].content[0].text, '<image path="photo.jpg">')
  assert.equal(options.messages[1].content[1].type, 'image')
  assert.equal(options.messages[1].content[1].attachment.mediaType, 'image/jpeg')
  assert.equal(options.messages[1].content[1].attachment.data, bytes.toString('base64'))
})

test('wireToDshOptions turns non-data image URLs into text placeholders', () => {
  const options = wireToDshOptions({
    messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'https://x.test/a.png' } }] }],
  })
  assert.deepEqual(options.messages[0].content, [{ type: 'text', text: '[image: https://x.test/a.png]' }])
})

test('wireToDshOptions stringifies unknown content parts and merges string entries', () => {
  const options = wireToDshOptions({
    messages: [
      { role: 'user', content: ['plain string', { type: 'text', text: ' block' }, { weird: true }] },
    ],
  })
  const content = options.messages[0].content
  assert.deepEqual(content[0], { type: 'text', text: 'plain string' })
  assert.deepEqual(content[1], { type: 'text', text: ' block' })
  assert.deepEqual(content[2], { type: 'text', text: '{"weird":true}' })
})

test('wireToDshOptions skips empty system, developer and user messages', () => {
  const options = wireToDshOptions({
    messages: [
      { role: 'system', content: '' },
      { role: 'developer', content: [] },
      { role: 'user', content: null },
      { role: 'user', content: 42 },
      { role: 'user', content: 'kept' },
    ],
  })
  assert.equal(options.messages.length, 1)
  assert.equal(options.messages[0].content[0].text, 'kept')
})

test('wireToDshOptions maps unknown wire roles to user messages and drops empties', () => {
  const options = wireToDshOptions({
    messages: [
      { role: 'moderator', content: 'policy' },
      { role: '', content: '' },
      null,
      'not-an-object',
      { role: 7, content: 'numeric role' },
    ],
  })
  assert.equal(options.messages.length, 2)
  assert.deepEqual(options.messages[0], { role: 'user', content: [{ type: 'text', text: 'policy' }] })
  assert.equal(options.messages[1].content[0].text, 'numeric role')
})

test('wireToDshOptions drops assistant messages with no content and no tool calls', () => {
  const options = wireToDshOptions({
    messages: [
      { role: 'assistant', content: null },
      { role: 'assistant', content: '', reasoning_content: '' },
      { role: 'assistant', content: 'real' },
    ],
  })
  assert.equal(options.messages.length, 1)
  assert.equal(options.messages[0].content[0].text, 'real')
})

test('wireToDshOptions parses tools: nested, flat, string and broken parameters', () => {
  const options = wireToDshOptions({
    messages: [],
    tools: [
      { type: 'function', function: { name: 'nested', description: 'd', parameters: '{"type":"object","properties":{}}' } },
      { name: 'flat', deferLoading: true },
      { type: 'function', function: { name: 'broken-params', parameters: '{not json' } },
      { type: 'function', function: { name: 'null-params', parameters: null } },
      { type: 'function', function: { name: 'scalar-params', parameters: 5 } },
      null,
      'garbage',
      { type: 'function', function: { name: 'fn-defer', deferLoading: true } },
    ],
  })
  assert.equal(options.tools.length, 6)
  assert.deepEqual(options.tools[0], {
    name: 'nested',
    description: 'd',
    parameters: { type: 'object', properties: {} },
  })
  assert.equal(options.tools[1].deferLoading, true)
  assert.equal(options.tools[1].description, '')
  assert.deepEqual(options.tools[2].parameters, { type: 'object', properties: {} })
  assert.deepEqual(options.tools[3].parameters, { type: 'object', properties: {} })
  assert.deepEqual(options.tools[4].parameters, { type: 'object', properties: {} })
  assert.equal(options.tools[5].deferLoading, true)
})

test('wireToDshOptions returns an empty tool list for non-array tools', () => {
  assert.deepEqual(wireToDshOptions({ messages: [], tools: 'nope' }).tools, [])
  assert.deepEqual(wireToDshOptions({ messages: [] }).tools, [])
})

test('wireToDshOptions recovers toolHistory from body or the meta marker', () => {
  const history = { tools: [{ name: 'a' }] }
  assert.deepEqual(wireToDshOptions({ messages: [], tool_history: history }).toolHistory, history)
  const meta = encodeMarker('meta', { th: history })
  assert.deepEqual(wireToDshOptions({ messages: [{ role: 'system', content: `x${meta}` }] }).toolHistory, history)
  assert.equal(wireToDshOptions({ messages: [], tool_history: 'string' }).toolHistory, undefined)
})

test('wireToDshOptions maps generation knobs and stringifies stop sequences', () => {
  const options = wireToDshOptions({
    messages: [],
    temperature: 0.7,
    max_tokens: 99,
    stop: [1, 'two'],
  })
  assert.equal(options.temperature, 0.7)
  assert.equal(options.maxTokens, 99)
  assert.deepEqual(options.stop, ['1', 'two'])
})

test('wireToDshOptions prefers max_tokens over max_completion_tokens', () => {
  const options = wireToDshOptions({ messages: [], max_tokens: 1, max_completion_tokens: 2 })
  assert.equal(options.maxTokens, 1)
  const fallback = wireToDshOptions({ messages: [], max_completion_tokens: 2 })
  assert.equal(fallback.maxTokens, 2)
})

test('wireToDshOptions handles null and empty bodies', () => {
  const options = wireToDshOptions(null)
  assert.deepEqual(options.messages, [])
  assert.deepEqual(options.tools, [])
  assert.equal(options.model, '')
  assert.equal(options.provider, 'claude-native')
  const empty = wireToDshOptions({})
  assert.deepEqual(empty.messages, [])
})

test('wireToDshOptions drops messages whose content is only a marker', () => {
  const marker = encodeMarker('msg', { k: 'user' })
  const options = wireToDshOptions({ messages: [{ role: 'user', content: marker }] })
  assert.equal(options.messages.length, 0)
})

test('wireToDshOptions merges multiple msg markers with user-kind precedence rules', () => {
  // A literal 'user' kind wins over a previously merged non-user kind...
  const options = wireToDshOptions({
    messages: [
      {
        role: 'user',
        content: `a${encodeMarker('msg', { k: 'runtime-context' })}${encodeMarker('msg', { k: 'user' })}`,
      },
    ],
  })
  assert.deepEqual(options.messages[0].source, { kind: 'user' })
  // ...but a non-user kind overrides an earlier 'user' kind.
  const overridden = wireToDshOptions({
    messages: [
      {
        role: 'user',
        content: `b${encodeMarker('msg', { k: 'user' })}${encodeMarker('msg', { k: 'time-context' })}`,
      },
    ],
  })
  assert.deepEqual(overridden.messages[0].source, { kind: 'time-context' })
  // Later markers win for other keys (first-wins only within one marker pass).
  const slotMerge = wireToDshOptions({
    messages: [
      {
        role: 'user',
        content: `c${encodeMarker('msg', { k: 'user', slot: 'first' })}${encodeMarker('msg', { slot: 'second' })}`,
      },
    ],
  })
  assert.deepEqual(slotMerge.messages[0].source, { kind: 'user', slot: 'first' })
})

// ---------------------------------------------------------------------------
// __testing: stripMarkers / encodeMarker / parseDataUrl
// ---------------------------------------------------------------------------

test('encodeMarker and stripMarkers round-trip unicode metadata', () => {
  const marker = encodeMarker('meta', { s: 'sess', note: 'ünïcödé ✸' })
  const stripped = stripMarkers(`before ${marker} after`)
  assert.equal(stripped.text, 'before  after')
  assert.equal(stripped.markers.length, 1)
  assert.equal(stripped.markers[0].tag, 'meta')
  assert.deepEqual(stripped.markers[0].value, { s: 'sess', note: 'ünïcödé ✸' })
})

test('stripMarkers handles empty and non-string input', () => {
  assert.deepEqual(stripMarkers(null), { text: '', markers: [] })
  assert.deepEqual(stripMarkers(undefined), { text: '', markers: [] })
  assert.deepEqual(stripMarkers(42), { text: '42', markers: [] })
})

test('stripMarkers ignores malformed markers and non-object payloads', () => {
  const garbage = `<!--dsh-msg:${Buffer.from('not json', 'utf8').toString('base64url')}-->`
  const strippedGarbage = stripMarkers(`x${garbage}y`)
  assert.equal(strippedGarbage.text, 'xy')
  assert.equal(strippedGarbage.markers.length, 0)

  const arrayPayload = `<!--dsh-msg:${Buffer.from(JSON.stringify([1, 2]), 'utf8').toString('base64url')}-->`
  const strippedArray = stripMarkers(`p${arrayPayload}`)
  assert.equal(strippedArray.text, 'p')
  assert.equal(strippedArray.markers.length, 0)

  const scalarPayload = `<!--dsh-msg:${Buffer.from('42', 'utf8').toString('base64url')}-->`
  assert.equal(stripMarkers(`p${scalarPayload}`).markers.length, 0)
})

test('stripMarkers keeps text that merely resembles a marker', () => {
  const near = 'not <!--dshx:abc--> a marker, and <!-- dsh-msg:bad --> too'
  assert.equal(stripMarkers(near).text, near)
  assert.equal(stripMarkers(near).markers.length, 0)
})

test('parseDataUrl decodes base64 and plain data URLs', () => {
  assert.deepEqual(parseDataUrl('data:image/png;base64,aGVsbG8='), {
    mediaType: 'image/png',
    data: Buffer.from('hello', 'utf8').toString('base64'),
  })
  assert.deepEqual(parseDataUrl('data:,raw'), {
    mediaType: 'image/png',
    data: Buffer.from('raw', 'utf8').toString('base64'),
  })
  assert.deepEqual(parseDataUrl('data:text/plain,hi%20there'), {
    mediaType: 'text/plain',
    data: Buffer.from('hi there', 'utf8').toString('base64'),
  })
})

test('parseDataUrl rejects non-data URLs', () => {
  assert.equal(parseDataUrl('https://example.com/a.png'), undefined)
  assert.equal(parseDataUrl(''), undefined)
  assert.equal(parseDataUrl(undefined), undefined)
  assert.equal(parseDataUrl('file:///a.png'), undefined)
})

// ---------------------------------------------------------------------------
// __testing: usage mapping helpers
// ---------------------------------------------------------------------------

test('openAiUsage composes prompt and total tokens from DSH usage', () => {
  const usage = openAiUsage({ inputTokens: 100, cacheReadTokens: 40, cacheWriteTokens: 10, outputTokens: 20, reasoningTokens: 5 })
  assert.deepEqual(usage, {
    prompt_tokens: 150,
    completion_tokens: 20,
    total_tokens: 170,
    prompt_tokens_details: { cached_tokens: 40 },
    completion_tokens_details: { reasoning_tokens: 5 },
  })
})

test('openAiUsage keeps an explicit totalTokens and omits zero details', () => {
  const usage = openAiUsage({ inputTokens: 5, outputTokens: 2, totalTokens: 99 })
  assert.equal(usage.total_tokens, 99)
  assert.equal(usage.prompt_tokens_details, undefined)
  assert.equal(usage.completion_tokens_details, undefined)
})

test('openAiUsage returns undefined for empty, zero or missing usage', () => {
  assert.equal(openAiUsage(undefined), undefined)
  assert.equal(openAiUsage(null), undefined)
  assert.equal(openAiUsage({}), undefined)
  assert.equal(openAiUsage({ inputTokens: 0, outputTokens: 0 }), undefined)
})

test('dshUsage maps OpenAI usage back to DSH fields', () => {
  const usage = dshUsage({
    prompt_tokens: 100,
    completion_tokens: 20,
    total_tokens: 120,
    prompt_tokens_details: { cached_tokens: 40 },
    completion_tokens_details: { reasoning_tokens: 7 },
  })
  assert.deepEqual(usage, {
    inputTokens: 60,
    outputTokens: 20,
    totalTokens: 120,
    cacheReadTokens: 40,
    reasoningTokens: 7,
  })
})

test('dshUsage clamps negative input tokens and returns undefined for zero usage', () => {
  const usage = dshUsage({ prompt_tokens: 10, completion_tokens: 0, prompt_tokens_details: { cached_tokens: 50 } })
  assert.equal(usage.inputTokens, 0)
  assert.equal(dshUsage(undefined), undefined)
  assert.equal(dshUsage({ prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 }), undefined)
})

test('openAiUsage and dshUsage round-trip', () => {
  const dsh = { inputTokens: 200, cacheReadTokens: 80, cacheWriteTokens: 5, outputTokens: 33, reasoningTokens: 12 }
  const round = dshUsage(openAiUsage(dsh))
  // cacheWriteTokens folds into prompt tokens, so the reverse mapping sees
  // inputTokens + cacheWrite (cacheRead is subtracted back out).
  assert.equal(round.inputTokens, dsh.inputTokens + dsh.cacheWriteTokens)
  assert.equal(round.outputTokens, dsh.outputTokens)
  assert.equal(round.cacheReadTokens, dsh.cacheReadTokens)
  assert.equal(round.reasoningTokens, dsh.reasoningTokens)
  assert.equal(round.totalTokens, 200 + 80 + 5 + 33)
})

// ---------------------------------------------------------------------------
// OpenAiStreamEncoder
// ---------------------------------------------------------------------------

test('encoder chunks carry stable identity fields', () => {
  const encoder = new OpenAiStreamEncoder('test-model')
  assert.match(encoder.id, /^chatcmpl-[0-9a-f-]+$/)
  assert.equal(typeof encoder.created, 'number')
  assert.equal(encoder.model, 'test-model')
  const [output] = encoderOutputs(encoder, { type: 'text-delta', text: 'hi' })
  const payload = JSON.parse(parseSseEvents(output)[0])
  assert.equal(payload.id, encoder.id)
  assert.equal(payload.object, 'chat.completion.chunk')
  assert.equal(payload.created, encoder.created)
  assert.equal(payload.model, 'test-model')
  assert.deepEqual(payload.choices[0].delta, { content: 'hi' })
  assert.equal(payload.choices[0].finish_reason, null)
  assert.equal(payload.choices[0].index, 0)
})

test('encoder defaults the model to an empty string', () => {
  const encoder = new OpenAiStreamEncoder()
  assert.equal(encoder.model, '')
})

test('encoder emits text and reasoning deltas and skips empty text', () => {
  const encoder = new OpenAiStreamEncoder('m')
  const [first, empty, missing, reasoning] = encoderOutputs(
    encoder,
    { type: 'text-delta', text: 'a' },
    { type: 'text-delta', text: '' },
    { type: 'text-delta' },
    { type: 'reasoning-delta', text: 'think' },
  )
  assert.deepEqual(JSON.parse(parseSseEvents(first)[0]).choices[0].delta, { content: 'a' })
  assert.equal(empty, '')
  assert.equal(missing, '')
  assert.deepEqual(JSON.parse(parseSseEvents(reasoning)[0]).choices[0].delta, { reasoning_content: 'think' })
})

test('encoder accumulates tool-call deltas per index with a full first delta', () => {
  const encoder = new OpenAiStreamEncoder('m')
  const [first, second, other] = encoderOutputs(
    encoder,
    { type: 'tool-call-delta', index: 0, id: 'call_1', name: 'bash', argumentsDelta: '{"cmd"' },
    { type: 'tool-call-delta', index: 0, argumentsDelta: ': "ls"}' },
    { type: 'tool-call-delta', index: 1, id: 'call_2', name: 'pwd', argumentsDelta: '{}' },
  )
  const firstCall = JSON.parse(parseSseEvents(first)[0]).choices[0].delta.tool_calls[0]
  assert.deepEqual(firstCall, {
    index: 0,
    id: 'call_1',
    type: 'function',
    function: { name: 'bash', arguments: '{"cmd"' },
  })
  const secondCall = JSON.parse(parseSseEvents(second)[0]).choices[0].delta.tool_calls[0]
  assert.deepEqual(secondCall, { index: 0, function: { arguments: ': "ls"}' } })
  const otherCall = JSON.parse(parseSseEvents(other)[0]).choices[0].delta.tool_calls[0]
  assert.equal(otherCall.index, 1)
  assert.equal(otherCall.id, 'call_2')
  assert.equal(otherCall.function.name, 'pwd')
})

test('encoder fills in id and name only once per tool call', () => {
  const encoder = new OpenAiStreamEncoder('m')
  const [first, later] = encoderOutputs(
    encoder,
    { type: 'tool-call-delta', index: 0, argumentsDelta: '' },
    { type: 'tool-call-delta', index: 0, id: 'late-id', name: 'late-name', argumentsDelta: 'x' },
  )
  const firstCall = JSON.parse(parseSseEvents(first)[0]).choices[0].delta.tool_calls[0]
  assert.equal(firstCall.id, '')
  assert.equal(firstCall.function.name, '')
  const laterCall = JSON.parse(parseSseEvents(later)[0]).choices[0].delta.tool_calls[0]
  assert.deepEqual(laterCall, { index: 0, function: { arguments: 'x' } })
})

test('encoder synthesizes a tool call from block-end when no delta arrived', () => {
  const encoder = new OpenAiStreamEncoder('m')
  const synthesized = encoder.push({
    type: 'block-end',
    index: 0,
    block: { type: 'tool-call', id: 'call_x', name: 'echo', arguments: '{"t":1}' },
  })
  const call = JSON.parse(parseSseEvents(synthesized)[0]).choices[0].delta.tool_calls[0]
  assert.deepEqual(call, {
    index: 0,
    id: 'call_x',
    type: 'function',
    function: { name: 'echo', arguments: '{"t":1}' },
  })
  // A second block-end for the same index produces nothing.
  assert.equal(encoder.push({ type: 'block-end', index: 0, block: { type: 'tool-call', id: 'call_x', name: 'echo', arguments: '' } }), '')
})

test('encoder ignores non-tool block-end chunks and unknown chunk types', () => {
  const encoder = new OpenAiStreamEncoder('m')
  assert.equal(encoder.push({ type: 'block-end', index: 0, block: { type: 'text', text: 'done' } }), '')
  assert.equal(encoder.push({ type: 'block-start', index: 0, blockType: 'text' }), '')
  assert.equal(encoder.push({ completely: 'unknown' }), '')
})

test('encoder buffers usage and finish without emitting events', () => {
  const encoder = new OpenAiStreamEncoder('m')
  assert.equal(encoder.push({ type: 'usage', usage: { inputTokens: 3, outputTokens: 2 } }), '')
  assert.equal(encoder.push({ type: 'finish', reason: { kind: 'stop' } }), '')
  assert.deepEqual(encoder.usage, { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 })
})

test('encoder finish() emits the terminal chunk with usage and [DONE]', () => {
  const encoder = new OpenAiStreamEncoder('m')
  encoder.push({ type: 'text-delta', text: 'hi' })
  encoder.push({ type: 'usage', usage: { inputTokens: 1, outputTokens: 2 } })
  encoder.push({ type: 'finish', reason: { kind: 'tool-calls' } })
  const serialized = encoder.finish()
  const events = parseSseEvents(serialized)
  assert.equal(events.length, 2)
  assert.equal(events[1], '[DONE]')
  const final = JSON.parse(events[0])
  assert.equal(final.choices[0].finish_reason, 'tool_calls')
  assert.deepEqual(final.choices[0].delta, {})
  assert.deepEqual(final.usage, { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 })
})

test('encoder maps finish reasons: tool-calls, max-tokens, stop and defaults', () => {
  const cases = [
    ['tool-calls', 'tool_calls'],
    ['max-tokens', 'length'],
    ['stop', 'stop'],
    ['something-else', 'stop'],
    [undefined, 'stop'],
  ]
  for (const [kind, expected] of cases) {
    const encoder = new OpenAiStreamEncoder('m')
    encoder.push(kind === undefined ? { type: 'finish' } : { type: 'finish', reason: { kind } })
    const final = JSON.parse(parseSseEvents(encoder.finish())[0])
    assert.equal(final.choices[0].finish_reason, expected, `reason kind ${String(kind)}`)
  }
})

test('encoder finish() without a finish chunk defaults to stop and omits usage', () => {
  const encoder = new OpenAiStreamEncoder('m')
  const final = JSON.parse(parseSseEvents(encoder.finish())[0])
  assert.equal(final.choices[0].finish_reason, 'stop')
  assert.equal(final.usage, undefined)
})

test('encoder is inert after finish()', () => {
  const encoder = new OpenAiStreamEncoder('m')
  encoder.finish()
  assert.equal(encoder.push({ type: 'text-delta', text: 'late' }), '')
  assert.equal(encoder.finish(), '')
})

// ---------------------------------------------------------------------------
// aggregateChunks
// ---------------------------------------------------------------------------

test('aggregateChunks merges text, reasoning, tool calls, usage and finish', () => {
  const response = aggregateChunks(
    [
      { type: 'reasoning-delta', text: 'plan ' },
      { type: 'reasoning-delta', text: 'step' },
      { type: 'text-delta', text: 'answer:' },
      { type: 'text-delta', text: ' 42' },
      { type: 'tool-call-delta', index: 0, id: 'c1', name: 'bash', argumentsDelta: '{"a"' },
      { type: 'tool-call-delta', index: 0, argumentsDelta: ':1}' },
      { type: 'usage', usage: { inputTokens: 7, outputTokens: 3 } },
      { type: 'finish', reason: { kind: 'tool-calls' } },
    ],
    'agg-model',
  )
  assert.equal(response.object, 'chat.completion')
  assert.equal(response.model, 'agg-model')
  assert.match(response.id, /^chatcmpl-/)
  const choice = response.choices[0]
  assert.equal(choice.index, 0)
  assert.equal(choice.finish_reason, 'tool_calls')
  assert.equal(choice.message.role, 'assistant')
  assert.equal(choice.message.content, 'answer: 42')
  assert.equal(choice.message.reasoning_content, 'plan step')
  assert.deepEqual(choice.message.tool_calls, [
    { id: 'c1', type: 'function', function: { name: 'bash', arguments: '{"a":1}' } },
  ])
  assert.deepEqual(response.usage, { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 })
})

test('aggregateChunks nulls content when only tool calls arrived', () => {
  const response = aggregateChunks(
    [
      { type: 'tool-call-delta', index: 0, id: 'c1', name: 'bash', argumentsDelta: '{}' },
      { type: 'finish', reason: { kind: 'tool-calls' } },
    ],
    'm',
  )
  assert.equal(response.choices[0].message.content, null)
  assert.equal(response.choices[0].message.reasoning_content, undefined)
})

test('aggregateChunks uses an empty string for fully empty output', () => {
  const response = aggregateChunks([{ type: 'finish', reason: { kind: 'stop' } }], 'm')
  assert.equal(response.choices[0].message.content, '')
  assert.equal(response.choices[0].finish_reason, 'stop')
  assert.equal(response.usage, undefined)
})

test('aggregateChunks synthesizes tool calls from block-end and maps finish reasons', () => {
  const response = aggregateChunks(
    [
      { type: 'block-end', index: 2, block: { type: 'tool-call', id: 'c9', name: 'ls', arguments: '{}' } },
      { type: 'block-end', index: 0, block: { type: 'text', text: 'ignored' } },
      { type: 'finish', reason: { kind: 'max-tokens' } },
    ],
    'm',
  )
  assert.equal(response.choices[0].finish_reason, 'length')
  assert.deepEqual(response.choices[0].message.tool_calls, [
    { id: 'c9', type: 'function', function: { name: 'ls', arguments: '{}' } },
  ])
})

test('aggregateChunks defaults the finish reason to stop and the model to empty', () => {
  const response = aggregateChunks([{ type: 'text-delta', text: 'x' }], undefined)
  assert.equal(response.choices[0].finish_reason, 'stop')
  assert.equal(response.model, '')
  assert.equal(response.choices[0].message.content, 'x')
})

// ---------------------------------------------------------------------------
// openAiResponseChunks: SSE
// ---------------------------------------------------------------------------

test('openAiResponseChunks streams a full SSE conversation with usage and DONE', async () => {
  const response = sseResponse([
    'data: {"choices":[{"delta":{"reasoning_content":"thinking"},"finish_reason":null}]}\n\n',
    'data: {"choices":[{"delta":{"content":"hello "}}]}\n\n',
    'data: {"choices":[{"delta":{"content":"world"}}]}\n\n',
    'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":7,"completion_tokens":2,"total_tokens":9}}\n\n',
    'data: [DONE]\n\n',
  ])
  const chunks = await collect(openAiResponseChunks(response))
  assert.equal(chunks[0].type, 'block-start')
  assert.equal(chunks[0].blockType, 'reasoning')
  assert.equal(chunks[1].type, 'reasoning-delta')
  assert.equal(chunks[1].text, 'thinking')
  const textDeltas = chunks.filter((chunk) => chunk.type === 'text-delta').map((chunk) => chunk.text)
  assert.deepEqual(textDeltas, ['hello ', 'world'])
  // Reasoning and text are separate blocks: a block-end separates them.
  const blockEnds = chunks.filter((chunk) => chunk.type === 'block-end').map((chunk) => chunk.block.type)
  assert.deepEqual(blockEnds, ['reasoning', 'text'])
  const usage = chunks.find((chunk) => chunk.type === 'usage')
  assert.deepEqual(usage.usage, { inputTokens: 7, outputTokens: 2, totalTokens: 9 })
  assert.deepEqual(chunks.at(-1), { type: 'finish', reason: { kind: 'stop' } })
})

test('openAiResponseChunks accepts CRLF-delimited SSE', async () => {
  const response = sseResponse([
    'data: {"choices":[{"delta":{"content":"crlf ok"}}]}\r\n\r\n',
    'data: [DONE]\r\n\r\n',
  ])
  const chunks = await collect(openAiResponseChunks(response))
  assert.equal(chunks.find((chunk) => chunk.type === 'text-delta')?.text, 'crlf ok')
  assert.deepEqual(chunks.at(-1).reason, { kind: 'stop' })
})

test('openAiResponseChunks reassembles events split across chunk boundaries', async () => {
  const whole = 'data: {"choices":[{"delta":{"content":"split"}}]}\n\ndata: [DONE]\n\n'
  const encoder = new TextEncoder()
  const bytes = encoder.encode(whole)
  const stream = new ReadableStream({
    start(controller) {
      for (let index = 0; index < bytes.length; index += 7) {
        controller.enqueue(bytes.slice(index, index + 7))
      }
      controller.close()
    },
  })
  const response = new Response(stream, { headers: { 'content-type': 'text/event-stream' } })
  const chunks = await collect(openAiResponseChunks(response))
  assert.equal(chunks.find((chunk) => chunk.type === 'text-delta')?.text, 'split')
  assert.deepEqual(chunks.at(-1).reason, { kind: 'stop' })
})

test('openAiResponseChunks finishes on stream end without a [DONE] sentinel', async () => {
  const response = sseResponse(['data: {"choices":[{"delta":{"content":"no done marker"}}]}\n\n'])
  const chunks = await collect(openAiResponseChunks(response))
  assert.equal(chunks.filter((chunk) => chunk.type === 'text-delta').length, 1)
  assert.deepEqual(chunks.at(-1), { type: 'finish', reason: { kind: 'stop' } })
})

test('openAiResponseChunks skips malformed JSON and non-data SSE lines', async () => {
  const response = sseResponse([
    'event: ping\n\n',
    ': comment line\n\n',
    'data: {definitely not json}\n\n',
    'data: {"choices":[{"delta":{"content":"after junk"}}]}\n\n',
    'data: [DONE]\n\n',
  ])
  const chunks = await collect(openAiResponseChunks(response))
  assert.equal(chunks.find((chunk) => chunk.type === 'text-delta')?.text, 'after junk')
  assert.deepEqual(chunks.at(-1).reason, { kind: 'stop' })
})

test('openAiResponseChunks throws on an SSE error event', async () => {
  const response = sseResponse([
    'data: {"error":{"message":"rate limited","code":"RATE_LIMIT"}}\n\n',
  ])
  await assert.rejects(collect(openAiResponseChunks(response)), (error) => {
    assert.equal(error.message, 'rate limited')
    assert.equal(error.code, 'RATE_LIMIT')
    return true
  })
})

test('openAiResponseChunks uses PROVIDER_ERROR for stringified error events', async () => {
  const response = sseResponse(['data: {"error":"plain failure"}\n\n'])
  await assert.rejects(collect(openAiResponseChunks(response)), (error) => {
    assert.equal(error.code, 'PROVIDER_ERROR')
    assert.match(error.message, /plain failure/)
    return true
  })
})

test('openAiResponseChunks streams incremental tool calls with repeated names', async () => {
  const response = sseResponse([
    'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_9","function":{"name":"read","arguments":""}}]}}]}\n\n',
    'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":"read","arguments":"{\\"p\\""}}]}}]}\n\n',
    'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":":\\"a.txt\\"}"}}]}}]}\n\n',
    'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}\n\n',
    'data: [DONE]\n\n',
  ])
  const chunks = await collect(openAiResponseChunks(response))
  const starts = chunks.filter((chunk) => chunk.type === 'block-start' && chunk.blockType === 'tool-call')
  assert.equal(starts.length, 1)
  const deltas = chunks.filter((chunk) => chunk.type === 'tool-call-delta')
  assert.equal(deltas.length, 3)
  // The name is announced exactly once even though some servers repeat it.
  const withName = deltas.filter((chunk) => chunk.name !== undefined)
  assert.equal(withName.length, 1)
  assert.equal(withName[0].name, 'read')
  const blockEnd = chunks.filter((chunk) => chunk.type === 'block-end' && chunk.block?.type === 'tool-call').at(-1)
  assert.deepEqual(blockEnd.block, { type: 'tool-call', id: 'call_9', name: 'read', arguments: '{"p":"a.txt"}' })
  assert.deepEqual(chunks.at(-1).reason, { kind: 'tool-calls' })
})

test('openAiResponseChunks closes open text blocks when tool calls interleave', async () => {
  const response = sseResponse([
    'data: {"choices":[{"delta":{"content":"before"}}]}\n\n',
    'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c","function":{"name":"f","arguments":"{}"}}]}}]}\n\n',
    'data: {"choices":[{"delta":{"content":"after"}}]}\n\n',
    'data: [DONE]\n\n',
  ])
  const chunks = await collect(openAiResponseChunks(response))
  const types = chunks.map((chunk) => chunk.type)
  const firstEnd = types.indexOf('block-end')
  const toolStart = types.findIndex((type, index) => type === 'block-start' && index > firstEnd)
  assert.ok(firstEnd < toolStart, 'text block must end before the tool-call block starts')
  const textOrder = chunks
    .filter((chunk) => chunk.type === 'text-delta')
    .map((chunk) => chunk.text)
  assert.deepEqual(textOrder, ['before', 'after'])
})

test('openAiResponseChunks throws when the SSE response has no body reader', async () => {
  const fake = {
    ok: true,
    status: 200,
    headers: new Headers({ 'content-type': 'text/event-stream' }),
    body: undefined,
  }
  await assert.rejects(collect(openAiResponseChunks(fake)), /no body/)
})

// ---------------------------------------------------------------------------
// openAiResponseChunks: JSON
// ---------------------------------------------------------------------------

test('openAiResponseChunks converts a non-streaming JSON response into DSH chunks', async () => {
  const response = new Response(
    JSON.stringify({
      choices: [
        {
          message: {
            reasoning_content: 'ponder',
            content: 'final answer',
            tool_calls: [{ id: 'j1', function: { name: 'ls', arguments: '{"path":"/"}' } }],
          },
          finish_reason: 'length',
        },
      ],
      usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 },
    }),
    { headers: { 'content-type': 'application/json' } },
  )
  const chunks = await collect(openAiResponseChunks(response))
  assert.deepEqual(chunks[0], { type: 'block-start', index: 0, blockType: 'reasoning' })
  assert.deepEqual(chunks[1], { type: 'reasoning-delta', index: 0, text: 'ponder' })
  const textDelta = chunks.find((chunk) => chunk.type === 'text-delta')
  assert.equal(textDelta.text, 'final answer')
  const toolDelta = chunks.find((chunk) => chunk.type === 'tool-call-delta')
  assert.deepEqual(
    { id: toolDelta.id, name: toolDelta.name, args: toolDelta.argumentsDelta },
    { id: 'j1', name: 'ls', args: '{"path":"/"}' },
  )
  assert.deepEqual(chunks.find((chunk) => chunk.type === 'usage').usage, {
    inputTokens: 5,
    outputTokens: 3,
    totalTokens: 8,
  })
  assert.deepEqual(chunks.at(-1), { type: 'finish', reason: { kind: 'max-tokens' } })
})

test('openAiResponseChunks maps JSON finish reasons', async () => {
  const cases = [
    ['tool_calls', { kind: 'tool-calls' }],
    ['function_call', { kind: 'tool-calls' }],
    ['length', { kind: 'max-tokens' }],
    ['max_tokens', { kind: 'max-tokens' }],
    ['stop', { kind: 'stop' }],
    [null, { kind: 'stop' }],
    [undefined, { kind: 'stop' }],
  ]
  for (const [finishReason, expected] of cases) {
    const response = new Response(
      JSON.stringify({ choices: [{ message: { content: 'x' }, finish_reason: finishReason }] }),
      { headers: { 'content-type': 'application/json' } },
    )
    const chunks = await collect(openAiResponseChunks(response))
    assert.deepEqual(chunks.at(-1).reason, expected, `finish_reason ${String(finishReason)}`)
  }
})

test('openAiResponseChunks throws on invalid JSON bodies', async () => {
  const response = new Response('not json at all', { headers: { 'content-type': 'application/json' } })
  await assert.rejects(collect(openAiResponseChunks(response)), (error) => {
    assert.match(error.message, /invalid JSON/)
    assert.equal(error.code, 'PROVIDER_ERROR')
    return true
  })
})

test('openAiResponseChunks throws on JSON error payloads', async () => {
  const response = new Response(
    JSON.stringify({ error: { message: 'upstream exploded', code: 'UPSTREAM_500' } }),
    { headers: { 'content-type': 'application/json' } },
  )
  await assert.rejects(collect(openAiResponseChunks(response)), (error) => {
    assert.equal(error.message, 'upstream exploded')
    assert.equal(error.code, 'UPSTREAM_500')
    return true
  })
})

test('openAiResponseChunks renders image content blocks from JSON responses', async () => {
  const data = Buffer.from('json-image').toString('base64')
  const response = new Response(
    JSON.stringify({
      choices: [
        { message: { content: [{ type: 'text', text: 'see' }, { type: 'image_url', image_url: { url: `data:image/png;base64,${data}` } }] }, finish_reason: 'stop' },
      ],
    }),
    { headers: { 'content-type': 'application/json' } },
  )
  const chunks = await collect(openAiResponseChunks(response))
  const end = chunks.filter((chunk) => chunk.type === 'block-end').at(-1)
  assert.equal(end.block.type, 'image')
  assert.equal(end.block.attachment.data, data)
})

// ---------------------------------------------------------------------------
// openAiResponseChunks: HTTP errors and content-type sniffing
// ---------------------------------------------------------------------------

test('openAiResponseChunks raises HTTP errors with the JSON error message and status', async () => {
  const response = new Response(
    JSON.stringify({ error: { message: 'too many requests', code: 'RATE_LIMIT' } }),
    { status: 429, headers: { 'content-type': 'application/json' } },
  )
  await assert.rejects(collect(openAiResponseChunks(response)), (error) => {
    assert.equal(error.message, 'too many requests')
    assert.equal(error.code, 'RATE_LIMIT')
    assert.equal(error.failure.status, 429)
    return true
  })
})

test('openAiResponseChunks appends plain-text error bodies to the status message', async () => {
  const response = new Response('gateway blew up', { status: 502, headers: { 'content-type': 'text/plain' } })
  await assert.rejects(collect(openAiResponseChunks(response)), (error) => {
    assert.equal(error.message, 'Claude wire request failed with HTTP 502: gateway blew up')
    assert.equal(error.code, 'PROVIDER_ERROR')
    assert.equal(error.failure.status, 502)
    return true
  })
})

test('openAiResponseChunks keeps a status-only message for empty error bodies', async () => {
  const response = new Response('', { status: 500 })
  await assert.rejects(collect(openAiResponseChunks(response)), (error) => {
    assert.equal(error.message, 'Claude wire request failed with HTTP 500')
    return true
  })
})

test('openAiResponseChunks sniffs SSE bodies when content-type is missing', async () => {
  const stream = new ReadableStream({
    start(controller) {
      const encoder = new TextEncoder()
      controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"sniffed sse"}}]}\n\n'))
      controller.enqueue(encoder.encode('data: [DONE]\n\n'))
      controller.close()
    },
  })
  const response = new Response(stream)
  const chunks = await collect(openAiResponseChunks(response))
  assert.equal(chunks.find((chunk) => chunk.type === 'text-delta')?.text, 'sniffed sse')
})

test('openAiResponseChunks sniffs JSON bodies when content-type is missing', async () => {
  const response = new Response(JSON.stringify({ choices: [{ message: { content: 'sniffed json' }, finish_reason: 'stop' }] }))
  const chunks = await collect(openAiResponseChunks(response))
  assert.equal(chunks.find((chunk) => chunk.type === 'text-delta')?.text, 'sniffed json')
  assert.deepEqual(chunks.at(-1).reason, { kind: 'stop' })
})

// ---------------------------------------------------------------------------
// openAiResponseChunks: abort handling
// ---------------------------------------------------------------------------

test('openAiResponseChunks aborts an SSE stream before reading when the signal is already aborted', async () => {
  const controller = new AbortController()
  controller.abort()
  const response = sseResponse([
    'data: {"choices":[{"delta":{"content":"never"}}]}\n\n',
    'data: [DONE]\n\n',
  ])
  await assert.rejects(collect(openAiResponseChunks(response, controller.signal)), (error) => {
    assert.equal(error.name, 'AbortError')
    return true
  })
})

test('openAiResponseChunks throws AbortError from JSON responses after emitting chunks', async () => {
  const controller = new AbortController()
  controller.abort()
  const response = new Response(
    JSON.stringify({ choices: [{ message: { content: 'late answer' }, finish_reason: 'stop' }] }),
    { headers: { 'content-type': 'application/json' } },
  )
  const chunks = []
  await assert.rejects(
    (async () => {
      for await (const chunk of openAiResponseChunks(response, controller.signal)) chunks.push(chunk)
    })(),
    (error) => {
      assert.equal(error.name, 'AbortError')
      return true
    },
  )
  assert.ok(chunks.some((chunk) => chunk.type === 'text-delta'), 'chunks emitted before the abort check')
  assert.deepEqual(chunks.at(-1), { type: 'finish', reason: { kind: 'stop' } })
})

test('openAiResponseChunks aborts an in-flight SSE stream mid-read', async () => {
  const controller = new AbortController()
  let pullCount = 0
  const stream = new ReadableStream({
    pull(algorithmController) {
      pullCount += 1
      if (pullCount === 1) {
        algorithmController.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n'))
        return
      }
      // Second read: abort, then deliver one final buffered event and close so
      // the generator reaches its top-of-loop abort check.
      controller.abort()
      algorithmController.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{}}]}\n\n'))
      algorithmController.close()
    },
  })
  const response = new Response(stream, { headers: { 'content-type': 'text/event-stream' } })
  const chunks = []
  await assert.rejects(
    (async () => {
      for await (const chunk of openAiResponseChunks(response, controller.signal)) chunks.push(chunk)
    })(),
    (error) => {
      assert.equal(error.name, 'AbortError')
      return true
    },
  )
  assert.equal(chunks.find((chunk) => chunk.type === 'text-delta')?.text, 'partial')
})

// Regression: billion-context prefixes every wire message with an
// `<acp ...>mNNNNN</acp>` tag, including the wire-only tool-image carrier. The
// tag used to survive as a separate user message that was fingerprinted when
// it sat mid-history but not when it sat at the tail, so the request after
// every image tool round looked like an edited history and forced a full
// uncached replay into a fresh Claude session.
async function taggedImageRound(extraText = '') {
  const { groups } = await import('../lib/history.js')
  const bytes = Buffer.from('jpeg-bytes')
  const history = [
    { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'look' }] },
    {
      role: 'assistant',
      source: { kind: 'model', provider: 'claude-native' },
      content: [{ type: 'tool-call', id: 'call_img', name: 'read_image', arguments: '{}' }],
    },
    {
      role: 'tool',
      toolCallId: 'call_img',
      content: [{ type: 'text', text: 'shot' }, { type: 'image', attachment: { mediaType: 'image/jpeg' } }],
    },
  ]
  const decode = async (messages) => {
    const { body, headers } = await buildWireRequest(
      { sessionId: 's', model: 'sonnet', messages },
      async () => ({ mediaType: 'image/jpeg', data: bytes }),
    )
    let ref = 0
    for (const message of body.messages) {
      if (message.role === 'system') continue
      const tag = `<acp tokens="19" type="text" time="t${Math.random()}">m${String(++ref).padStart(5, '0')}</acp>\n`
      if (typeof message.content === 'string') message.content = tag + message.content
      else if (Array.isArray(message.content)) message.content[0].text = tag + message.content[0].text
      else message.content = tag
    }
    const last = body.messages[body.messages.length - 1]
    if (extraText && Array.isArray(last.content)) last.content.push({ type: 'text', text: extraText })
    return wireToDshOptions(body, headers).messages
  }
  return { groups, history, decode }
}

test('a tagged tool-image carrier leaves no message behind and keeps the fingerprint stable', async () => {
  const { groups, history, decode } = await taggedImageRound()
  const atTail = await decode(history)
  assert.deepEqual(atTail.map((message) => message.role), ['user', 'assistant', 'tool'])
  assert.equal(atTail[2].content.filter((block) => block.type === 'image').length, 1)

  const later = await decode([
    ...history,
    { role: 'assistant', source: { kind: 'model', provider: 'claude-native' }, content: [{ type: 'text', text: 'done' }] },
  ])
  assert.deepEqual(later.map((message) => message.role), ['user', 'assistant', 'tool', 'assistant'])
  assert.deepEqual(
    groups(later).slice(0, 3).map((group) => group.hash),
    groups(atTail).map((group) => group.hash),
  )
})

test('middleware text on a tool-image carrier reaches Claude but is never fingerprinted', async () => {
  const { groups, history, decode } = await taggedImageRound('Please compress the context.')
  const messages = await decode(history)
  assert.deepEqual(messages.map((message) => message.role), ['user', 'assistant', 'tool', 'user'])
  assert.equal(messages[3].synthetic, true)
  assert.match(messages[3].content.map((block) => block.text).join(''), /Please compress the context\./)
  assert.deepEqual(groups(messages).map((group) => group.role), ['user', 'assistant', 'tool'])
  assert.equal(groups(messages)[2].end, 3)
})
