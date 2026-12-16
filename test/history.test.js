import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  groups,
  matchPrefix,
  systemText,
  unseenParts,
  userMessagesSince,
} from '../lib/history.js'
import { cleanSystemPrompt } from '../lib/history.js'

const text = (value) => [{ type: 'text', text: value }]
const message = (role, value, source) => ({
  role,
  content: text(value),
  ...(source === undefined ? {} : { source }),
})

test('groups include producer-sourced context and compaction checkpoints', () => {
  const messages = [
    message('system', 'system'),
    message('user', 'hello', { kind: 'user' }),
    message('user', '<compacted-summary>old context</compacted-summary>', {
      kind: 'compact-checkpoint',
      compactionId: 'c1',
    }),
    message('user', 'runtime snapshot', { kind: 'runtime-context', form: 'snapshot', slot: 'runtime' }),
    message('assistant', 'reply', { kind: 'model', provider: 'claude-native' }),
  ]
  const result = groups(messages)
  assert.equal(result.length, 4)
  assert.equal(result[1].role, 'user')
  assert.equal(result[2].role, 'user')
  assert.notEqual(result[1].hash, result[2].hash)
  assert.equal(result[3].provider, 'claude-native')
})

test('matchPrefix rejects edited assistant content and provider switches', () => {
  const first = groups([
    message('user', 'u1', { kind: 'user' }),
    message('assistant', 'a1', { kind: 'model', provider: 'claude-native' }),
    message('user', 'u2', { kind: 'user' }),
  ])
  const edited = groups([
    message('user', 'u1', { kind: 'user' }),
    message('assistant', 'a1-edited', { kind: 'model', provider: 'claude-native' }),
    message('user', 'u2', { kind: 'user' }),
  ])
  assert.equal(matchPrefix(first, edited), 1)

  const switched = groups([
    message('user', 'u1', { kind: 'user' }),
    message('assistant', 'a1', { kind: 'model', provider: 'other' }),
  ])
  assert.equal(matchPrefix(first, switched), 1)

  const replaced = groups([
    message('user', 'u1', { kind: 'user' }),
    message('user', '<compacted-summary>a1</compacted-summary>', { kind: 'compact-checkpoint' }),
  ])
  assert.equal(matchPrefix(first, replaced), 1)
})

test('systemText separates system blocks and keeps headings after persona removal', () => {
  assert.equal(
    cleanSystemPrompt(
      'You are an AI agent powered by DeepSeek Harness. You are a coding agent powered by Claude.\n' +
        '## Task planning with Timeline\n\nPlan.',
    ),
    '## Task planning with Timeline\n\nPlan.',
  )
  assert.equal(
    systemText({
      messages: [
        message('system', 'first block'),
        message('system', 'second block'),
      ],
    }),
    'first block\n\nsecond block',
  )
})

test('unseenParts keeps compaction checkpoints and trailing ambient context in history', async () => {
  const messages = [
    message('user', 'older human input', { kind: 'user' }),
    message('user', '<compacted-summary>checkpoint</compacted-summary>', {
      kind: 'compact-checkpoint',
      compactionId: 'c2',
    }),
    message('assistant', 'older reply', { kind: 'model', provider: 'claude-native' }),
    message('user', 'current human input', { kind: 'user' }),
    message('user', 'runtime snapshot', { kind: 'runtime-context', form: 'snapshot', slot: 'runtime' }),
  ]
  const parts = await unseenParts(messages, 0)
  assert.equal(parts.current.length, 1)
  assert.match(parts.current[0].text, /current human input/)
  const checkpoint = parts.history.map((block) => block.text).join('\n')
  assert.match(checkpoint, /older human input/)
  assert.match(checkpoint, /source="compact-checkpoint"/)
  assert.match(checkpoint, /checkpoint/)
  assert.match(checkpoint, /source="runtime-context"/)
  assert.match(checkpoint, /runtime snapshot/)
  assert.doesNotMatch(checkpoint, /current human input/)

  assert.equal(userMessagesSince(messages, 3).length, 2)
})

test('unseenParts preserves tool call arguments and tool-addition/removal markers', async () => {
  const messages = [
    {
      role: 'assistant',
      source: { kind: 'model', provider: 'claude-native' },
      content: [
        { type: 'text', text: 'calling' },
        { type: 'tool-call', id: 'c1', name: 'bash', arguments: '{"command":"echo hi"}' },
        { type: 'tool-addition', toolName: 'new.tool' },
        { type: 'tool-removal', toolName: 'old.tool' },
      ],
    },
    { role: 'tool', toolCallId: 'c1', content: text('hi'), source: { kind: 'tool', callId: 'c1' } },
  ]
  const parts = await unseenParts(messages, 0)
  const rendered = [...parts.history, ...parts.current].map((block) => block.text).join('\n')
  assert.match(rendered, /<tool-call id="c1" name="bash">/)
  assert.match(rendered, /echo hi/)
  assert.match(rendered, /<tool-addition name="new\.tool" \/>/)
  assert.match(rendered, /<tool-removal name="old\.tool" \/>/)
  assert.match(rendered, /<tool-result call="c1">/)
})
