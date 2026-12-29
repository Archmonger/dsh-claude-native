import assert from 'node:assert/strict'
import test from 'node:test'
import { buildWireRequest, serializeWireRequestBody, __testing } from '../lib/openai-wire.js'
import { collectToolResults, messageBlocks, offloadedImagePlaceholder } from '../lib/history.js'
import { mcpResult } from '../lib/tools.js'

const { jsonValueLength, jsonStringLength, WIRE_JSON_LIMIT } = __testing

const imageBlock = (id, extra = {}) => ({
  type: 'image',
  attachment: { attachmentId: `sha256:${id}`, mediaType: 'image/png', name: `${id}.png` },
  ...extra,
})

test('json length accounting matches JSON.stringify for unicode, escapes and containers', () => {
  const strings = [
    '',
    'plain ascii',
    'trailing newline\n',
    'quote " and backslash \\',
    'control \u0000 \u0008 \u0009 \u000a \u000c \u000d \u001f',
    'unicode é 中文 \u2028 \u2029',
    'valid pair 😀 and lone \ud800 and \udc00',
  ]
  for (const value of strings) {
    assert.equal(jsonStringLength(value), JSON.stringify(value).length, `string ${JSON.stringify(value)}`)
  }
  const values = [
    null,
    true,
    0,
    -0,
    1.25,
    'x',
    [],
    [1, 'a', null, undefined, () => {}, Symbol('s')],
    { a: 1, b: 'x', c: undefined, d: null, e: ['😀', 'a\nb'], 'k"ey': 'v\\al' },
  ]
  for (const value of values) {
    assert.equal(jsonValueLength(value), JSON.stringify(value).length)
  }
  assert.ok(WIRE_JSON_LIMIT > 0 && WIRE_JSON_LIMIT < 0x20000000)
})

test('offloaded user and tool images serialize as text placeholders without being read', async () => {
  const userImage = imageBlock('user1', { offloaded: true })
  const toolImage = imageBlock('tool1', { offloaded: true })
  let reads = 0
  const messages = [
    { role: 'user', content: [{ type: 'text', text: 'look' }, userImage] },
    { role: 'tool', toolCallId: 'call1', content: [{ type: 'text', text: 'done' }, toolImage] },
  ]
  const { body } = await buildWireRequest({ model: 'm', messages }, async () => {
    reads += 1
    return { mediaType: 'image/png', data: Buffer.from('inline') }
  })
  assert.equal(reads, 0)
  const serialized = JSON.stringify(body)
  assert.ok(!serialized.includes('image_url'))
  const escaped = (text) => JSON.stringify(text).slice(1, -1)
  assert.ok(serialized.includes(escaped(offloadedImagePlaceholder(userImage.attachment))))
  assert.ok(serialized.includes(escaped(offloadedImagePlaceholder(toolImage.attachment))))
  assert.deepEqual(body.messages.map((message) => message.role), ['system', 'user', 'tool'])
  assert.ok(!serialized.includes('dsh-tool-image'), 'an offloaded tool image adds no synthetic carrier')
  assert.ok(serialized.includes(escaped('image omitted to fit request image limits; "user1.png" (sha256:user1).')))

  const results = collectToolResults(messages, new Set(['call1']))
  const result = results.get('call1')
  assert.deepEqual(result.content, [
    { type: 'text', text: 'done' },
    { type: 'text', text: offloadedImagePlaceholder(toolImage.attachment) },
  ])
  assert.deepEqual(
    await mcpResult({ content: [toolImage] }, async () => {
      throw new Error('offloaded image must not be read')
    }),
    { content: [{ type: 'text', text: offloadedImagePlaceholder(toolImage.attachment) }] },
  )
  assert.deepEqual(
    await messageBlocks({ role: 'user', content: [userImage] }, async () => {
      throw new Error('offloaded image must not be read')
    }, true),
    [{ type: 'text', text: offloadedImagePlaceholder(userImage.attachment) }],
  )
})

test('serializeWireRequestBody returns the exact JSON under the limit', async () => {
  const { body } = await buildWireRequest({ model: 'm', messages: [{ role: 'user', content: 'hello' }] })
  const serialized = serializeWireRequestBody(body, jsonValueLength(body) + 1)
  assert.equal(serialized, JSON.stringify(body))
})

test('oversized image requests fail with IMAGE_OFFLOAD_REQUIRED and fit after offloading', async () => {
  const bodyData = 'A'.repeat(100_000)
  const imageMessages = Array.from({ length: 4 }, (_, index) => ({
    role: 'user',
    content: [{ type: 'text', text: `frame ${index}` }, { ...imageBlock(`img${index}`) }],
  }))
  const build = async (messages) =>
    await buildWireRequest({ model: 'm', messages }, async () => ({
      mediaType: 'image/png',
      data: Buffer.from(bodyData),
    }))
  const full = await build(imageMessages)
  const fullLength = jsonValueLength(full.body)
  assert.ok(fullLength > 400_000)

  // Just over the limit needs the oldest image omitted.
  assert.throws(
    () => serializeWireRequestBody(full.body, fullLength - 1),
    (error) => {
      assert.equal(error.code, 'IMAGE_OFFLOAD_REQUIRED')
      assert.equal(error.failure.code, 'IMAGE_OFFLOAD_REQUIRED')
      assert.equal(error.failure.offloadImages, 1)
      return true
    },
  )

  // A tiny limit requires every eligible image omitted, but still reports a
  // count rather than throwing V8's Invalid string length.
  assert.throws(
    () => serializeWireRequestBody(full.body, 100),
    (error) => {
      assert.equal(error.code, 'IMAGE_OFFLOAD_REQUIRED')
      assert.equal(error.failure.offloadImages, 4)
      return true
    },
  )

  // Applying the host projection (mark oldest image offloaded) and rebuilding
  // makes the request serializable again.
  const offloaded = imageMessages.map((message, index) =>
    index === 0
      ? { ...message, content: message.content.map((block) => (block.type === 'image' ? { ...block, offloaded: true } : block)) }
      : message,
  )
  const retry = await build(offloaded)
  const serialized = serializeWireRequestBody(retry.body, fullLength - 1)
  assert.ok(serialized.length <= fullLength - 1)
  assert.ok(serialized.includes(JSON.stringify(offloadedImagePlaceholder(imageMessages[0].content[1].attachment)).slice(1, -1)))
  assert.equal((serialized.match(/"type":"image_url"/g) ?? []).length, 3)
})

test('oversized requests with no eligible images fail as INVALID_REQUEST, never Invalid string length', async () => {
  const hugeSystem = 'B'.repeat(100_000)
  const messages = [
    {
      role: 'system',
      content: [{ type: 'text', text: 'sys' }, { ...imageBlock('system') }],
    },
    { role: 'user', content: 'hello' },
  ]
  const { body } = await buildWireRequest({ model: 'm', messages }, async () => ({
    mediaType: 'image/png',
    data: Buffer.from(hugeSystem),
  }))
  assert.throws(
    () => serializeWireRequestBody(body, 100),
    (error) => {
      assert.equal(error.code, 'INVALID_REQUEST')
      assert.equal(error.failure.offloadImages, undefined)
      assert.doesNotMatch(error.message, /Invalid string length/i)
      return true
    },
  )
})
