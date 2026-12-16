import assert from 'node:assert/strict'
import { test } from 'node:test'
import { PendingTools, originalName, shortName } from '../lib/tools.js'
import { withResolvers } from '../lib/util.js'

test('withResolvers returns a resolvable/rejectable promise pair on Node 18', async () => {
  const resolved = withResolvers()
  resolved.resolve(7)
  assert.equal(await resolved.promise, 7)
  const rejected = withResolvers()
  rejected.reject(new Error('nope'))
  await assert.rejects(rejected.promise, /nope/)
})

test('PendingTools decouples dispatch and result delivery', async () => {
  const pending = new PendingTools()
  pending.expect('call-1', 'echo')
  const call = pending.call('echo', 'call-1')
  pending.resolve('call-1', { content: [{ type: 'text', text: 'pong' }] })
  assert.deepEqual(await call, { content: [{ type: 'text', text: 'pong' }] })
  assert.equal(pending.busy, false)
})

test('originalName recognizes prefixed and bare harness names', () => {
  const tools = [{ name: 'echo' }, { name: 'long_tool_name' }]
  assert.equal(originalName(`${'mcp__harness__'}${shortName('echo')}`, tools), 'echo')
  assert.equal(originalName('echo', tools), 'echo')
  assert.equal(originalName('not-offered', tools), undefined)
})
