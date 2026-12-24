/**
 * Tests for the provider's supporting modules: env, errors, store, sdk, catalog.
 *
 * The Claude Agent SDK is mocked with node:test's module mocking so the catalog
 * probe can run offline. Store and catalog tests each get a throwaway DSH_HOME.
 *
 * @module dsh-claude-native/test/support-modules
 */

import assert from 'node:assert/strict'
import { after, mock, test } from 'node:test'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'

// ---------------------------------------------------------------------------
// Mocked Claude Agent SDK (registered before any lib module that loads it).
// ---------------------------------------------------------------------------

const sdkState = {
  init: { claude_code_version: '2.1.346', models: [] },
  initError: undefined,
  usage: undefined,
  usageError: undefined,
  setModelError: undefined,
}
const sdkCalls = []
const closedSessions = []
const setModelCalls = []

function fakeQuery({ options }) {
  sdkCalls.push({ options })
  return {
    initializationResult: async () => {
      if (sdkState.initError !== undefined) throw sdkState.initError
      return sdkState.init
    },
    setModel: async (id) => {
      setModelCalls.push(id)
      if (sdkState.setModelError !== undefined) throw sdkState.setModelError
    },
    getContextUsage: async () => {
      if (sdkState.usageError !== undefined) throw sdkState.usageError
      return sdkState.usage
    },
    close: () => closedSessions.push(true),
  }
}

mock.module('@anthropic-ai/claude-agent-sdk', {
  exports: {
    query: fakeQuery,
    getSessionInfo: async () => undefined,
  },
})

function resetSdk(init = { claude_code_version: '2.1.346', models: [] }) {
  sdkCalls.length = 0
  closedSessions.length = 0
  setModelCalls.length = 0
  Object.assign(sdkState, {
    init,
    initError: undefined,
    usage: undefined,
    usageError: undefined,
    setModelError: undefined,
  })
}

const {
  CLEARED_ENV,
  ISOLATION_ENV,
  childEnv,
  connectionEnv,
  which,
} = await import('../lib/env.js')
const { ClaudeNativeError, isAuthCode, llmError, resultError } = await import('../lib/errors.js')
const { RecordStore, dshHome, loadCachedModels, saveCachedModels, stateDir } = await import('../lib/store.js')
const { loadSdk } = await import('../lib/sdk.js')
const { ModelCatalog } = await import('../lib/catalog.js')
const { Config } = await import('../lib/config.js')

// ---------------------------------------------------------------------------
// Temp-home helpers.
// ---------------------------------------------------------------------------

const tempHomes = []

after(() => {
  for (const dir of tempHomes) rmSync(dir, { recursive: true, force: true })
})

async function withHome(fn) {
  const home = mkdtempSync(join(tmpdir(), `dsh-claude-native-support-${process.pid}-`))
  tempHomes.push(home)
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    return await fn(home)
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
  }
}

function writeStateFile(home, name, value) {
  const dir = join(home, 'state', 'claude-native')
  mkdirSync(dir, { recursive: true })
  const path = join(dir, name)
  writeFileSync(path, typeof value === 'string' ? value : JSON.stringify(value))
  return path
}

function readStateFile(home, name) {
  return JSON.parse(readFileSync(join(home, 'state', 'claude-native', name), 'utf8'))
}

// ---------------------------------------------------------------------------
// env.js — connection settings mapping.
// ---------------------------------------------------------------------------

test('connectionEnv maps baseURL, apiKey and authToken onto the documented variables', () => {
  const env = connectionEnv({ baseURL: 'https://gateway.example', apiKey: 'sk-test', authToken: 'tok-1' })
  assert.deepEqual(env, {
    ANTHROPIC_BASE_URL: 'https://gateway.example',
    ANTHROPIC_API_KEY: 'sk-test',
    ANTHROPIC_AUTH_TOKEN: 'tok-1',
  })
})

test('connectionEnv skips empty or non-string baseURL/apiKey/authToken', () => {
  assert.deepEqual(connectionEnv({ baseURL: '', apiKey: 42, authToken: null }), {})
  assert.deepEqual(connectionEnv({}), {})
})

test('connectionEnv maps numeric headerTimeout/chunkTimeout to string milliseconds', () => {
  const env = connectionEnv({ headerTimeout: 60000, chunkTimeout: 30000.5 })
  assert.equal(env.API_TIMEOUT_MS, '60000')
  assert.equal(env.CLAUDE_STREAM_IDLE_TIMEOUT_MS, '30000.5')
})

test('connectionEnv skips non-number and non-finite timeouts', () => {
  assert.deepEqual(connectionEnv({ headerTimeout: '60', chunkTimeout: Number.NaN }), {})
  assert.deepEqual(connectionEnv({ headerTimeout: Number.POSITIVE_INFINITY, chunkTimeout: Number.NaN }), {})
})

test('connectionEnv joins string headers into ANTHROPIC_CUSTOM_HEADERS and ignores non-strings', () => {
  const env = connectionEnv({}, { 'X-One': 'first', Broken: 7, 'X-Two': 'second' })
  assert.equal(env.ANTHROPIC_CUSTOM_HEADERS, 'X-One: first\nX-Two: second')
})

test('connectionEnv omits ANTHROPIC_CUSTOM_HEADERS when no header value is a string', () => {
  const env = connectionEnv({}, { Broken: 7 })
  assert.equal('ANTHROPIC_CUSTOM_HEADERS' in env, false)
})

test('connectionEnv serializes a non-empty body and omits an empty one', () => {
  const env = connectionEnv({}, {}, { temperature: 0.5, nested: { a: 1 } })
  assert.equal(env.CLAUDE_CODE_EXTRA_BODY, JSON.stringify({ temperature: 0.5, nested: { a: 1 } }))
  const empty = connectionEnv({}, {}, {})
  assert.equal('CLAUDE_CODE_EXTRA_BODY' in empty, false)
})

test('connectionEnv with no arguments produces an empty environment', () => {
  assert.deepEqual(connectionEnv(), {})
})

// ---------------------------------------------------------------------------
// env.js — child environment isolation.
// ---------------------------------------------------------------------------

test('childEnv clears every CLEARED_ENV variable even when the shell sets it', () => {
  const saved = {}
  for (const name of CLEARED_ENV) {
    saved[name] = process.env[name]
    process.env[name] = 'should-be-cleared'
  }
  try {
    const env = childEnv({})
    for (const name of CLEARED_ENV) assert.equal(name in env, false, `${name} must be cleared`)
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  }
})

test('childEnv inherits the process environment and lets explicit connection settings win', () => {
  const saved = process.env.PATH
  try {
    const env = childEnv({ ANTHROPIC_BASE_URL: 'https://configured.example' })
    assert.equal(env.PATH, saved)
    assert.equal(env.ANTHROPIC_BASE_URL, 'https://configured.example')
  } finally {
    if (saved === undefined) delete process.env.PATH
    else process.env.PATH = saved
  }
})

test('childEnv applies ISOLATION_ENV last so isolation beats a conflicting connection setting', () => {
  const env = childEnv({ CLAUDE_CODE_DISABLE_AUTO_MEMORY: '0', MAX_MCP_OUTPUT_TOKENS: '10' })
  assert.equal(env.CLAUDE_CODE_DISABLE_AUTO_MEMORY, ISOLATION_ENV.CLAUDE_CODE_DISABLE_AUTO_MEMORY)
  assert.equal(env.MAX_MCP_OUTPUT_TOKENS, ISOLATION_ENV.MAX_MCP_OUTPUT_TOKENS)
  // Spot-check the isolation table itself.
  assert.equal(ISOLATION_ENV.CLAUDE_CODE_DISABLE_CLAUDE_MDS, '1')
  assert.equal(ISOLATION_ENV.DISABLE_AUTO_COMPACT, '1')
  assert.equal(ISOLATION_ENV.ENABLE_TOOL_SEARCH, 'false')
  assert.equal(ISOLATION_ENV.ENABLE_CLAUDEAI_MCP_SERVERS, '0')
})

test('childEnv stamps the SDK client app and never mutates process.env', () => {
  const previous = process.env.CLAUDE_AGENT_SDK_CLIENT_APP
  delete process.env.CLAUDE_AGENT_SDK_CLIENT_APP
  try {
    const env = childEnv({})
    assert.equal(env.CLAUDE_AGENT_SDK_CLIENT_APP, 'dsh-claude-native/1.0.0')
    assert.equal('CLAUDE_AGENT_SDK_CLIENT_APP' in process.env, false)
  } finally {
    if (previous !== undefined) process.env.CLAUDE_AGENT_SDK_CLIENT_APP = previous
  }
})

// ---------------------------------------------------------------------------
// env.js — which().
// ---------------------------------------------------------------------------

test('which returns undefined for an empty or missing command', () => {
  assert.equal(which(undefined), undefined)
  assert.equal(which(''), undefined)
})

test('which accepts an executable path as given', () => {
  assert.equal(which(process.execPath), process.execPath)
})

test('which rejects a path that is not an executable regular file', async () => {
  await withHome(async (home) => {
    const plain = join(home, 'plain.sh')
    writeFileSync(plain, '#!/bin/sh\n')
    chmodSync(plain, 0o644)
    const dir = join(home, 'adir')
    mkdirSync(dir)
    assert.equal(which(plain), undefined)
    assert.equal(which(dir), undefined)
    assert.equal(which(join(home, 'missing')), undefined)
  })
})

test('which searches PATH entries, supports the Path fallback and skips unusable entries', async () => {
  await withHome(async (home) => {
    const bin = join(home, 'bin')
    mkdirSync(bin)
    const claude = join(bin, 'myclaude')
    writeFileSync(claude, '#!/bin/sh\n')
    chmodSync(claude, 0o755)
    // A non-executable look-alike must not shadow the real one.
    writeFileSync(join(bin, 'shadow'), '#!/bin/sh\n')
    const missing = join(home, 'missing-dir')
    assert.equal(which('myclaude', { PATH: `${missing}${''}:${bin}` }), claude)
    assert.equal(which('myclaude', { Path: bin }), claude)
    assert.equal(which('shadow', { PATH: bin }), undefined)
    assert.equal(which('myclaude', {}), undefined)
    assert.equal(which('myclaude', { PATH: '' }), undefined)
  })
})

// ---------------------------------------------------------------------------
// errors.js — error construction and classification.
// ---------------------------------------------------------------------------

test('ClaudeNativeError publishes code and failure fields, adding status only when numeric', () => {
  const plain = new ClaudeNativeError('boom', 'PROVIDER_ERROR')
  assert.equal(plain.name, 'ClaudeNativeError')
  assert.ok(plain instanceof Error)
  assert.equal(plain.code, 'PROVIDER_ERROR')
  assert.equal(plain.failure.message, 'boom')
  assert.equal(plain.failure.code, 'PROVIDER_ERROR')
  assert.equal('status' in plain.failure, false)
  assert.equal('providerRetryAfterMs' in plain.failure, false)

  const rich = new ClaudeNativeError('slow', 'RATE_LIMIT', { status: 429, providerRetryAfterMs: 60_000, cause: 'x' })
  assert.equal(rich.failure.status, 429)
  assert.equal(rich.failure.providerRetryAfterMs, 60_000)
  assert.equal(rich.cause, 'x')
})

test('llmError builds an Error carrying the stable code', () => {
  // The host package @deepseek-ai/dsh-llm is not resolvable from this repo, so
  // the local stand-in is used; both publish `code`.
  const err = llmError('nope', 'SOME_CODE', { status: 503 })
  assert.ok(err instanceof Error)
  assert.equal(err.code, 'SOME_CODE')
  if (err instanceof ClaudeNativeError) {
    assert.equal(err.failure.status, 503)
  }
})

test('isAuthCode recognizes exactly the two sign-in codes', () => {
  assert.equal(isAuthCode('AUTH'), true)
  assert.equal(isAuthCode('AUTHENTICATION_FAILED'), true)
  assert.equal(isAuthCode('BILLING'), false)
  assert.equal(isAuthCode('rate_limit'), false)
  assert.equal(isAuthCode(undefined), false)
})

// ---------------------------------------------------------------------------
// errors.js — resultError translation.
// ---------------------------------------------------------------------------

test('resultError returns undefined for a clean successful turn', () => {
  const message = { subtype: 'success', is_error: false, result: 'all good' }
  assert.equal(resultError(message, {}), undefined)
})

test('resultError turns an error subtype into PROVIDER_ERROR with the joined detail', () => {
  const message = { subtype: 'error_during_execution', errors: ['first', 'second'] }
  const err = resultError(message, {})
  assert.equal(err.code, 'PROVIDER_ERROR')
  assert.match(err.message, /first\nsecond/)
})

test('resultError treats a 5xx api_error_status on a success message as an HTTP failure', () => {
  const message = { subtype: 'success', is_error: false, api_error_status: 502, result: '' }
  const err = resultError(message, {})
  assert.equal(err.code, 'PROVIDER_ERROR')
  assert.match(err.message, /HTTP 502/)
  assert.equal(err.failure.status, 502)
})

test('resultError maps authentication diagnostics to AUTH with a sign-in hint', () => {
  for (const code of ['authentication_failed', 'oauth_org_not_allowed', 'cloud_credential_error']) {
    const message = { subtype: 'error_during_execution', errors: ['Please run /login'], api_error_status: 401 }
    const err = resultError(message, { assistantError: code })
    assert.equal(err.code, 'AUTH', `assistantError ${code} must map to AUTH`)
    assert.match(err.message, /not signed in/)
    assert.match(err.message, /Run `claude auth login` in a terminal/)
    assert.equal(err.failure.status, 401)
  }
})

test('resultError maps billing_error to BILLING', () => {
  const message = { subtype: 'error_during_execution', errors: ['card declined'] }
  const err = resultError(message, { assistantError: 'billing_error' })
  assert.equal(err.code, 'BILLING')
  assert.match(err.message, /card declined/)
})

test('resultError maps rate_limit to RATE_LIMIT with a 60s default retry hint', () => {
  const message = { subtype: 'error_during_execution', errors: ['limited'], api_error_status: 429 }
  const err = resultError(message, { assistantError: 'rate_limit' })
  assert.equal(err.code, 'RATE_LIMIT')
  assert.equal(err.failure.providerRetryAfterMs, 60_000)
})

test('resultError maps a rejected rateLimit signal with status 429 to RATE_LIMIT', () => {
  const message = { subtype: 'error_during_execution', errors: ['limited'], api_error_status: 429 }
  const err = resultError(message, { rateLimit: { status: 'rejected' } })
  assert.equal(err.code, 'RATE_LIMIT')
})

test('resultError includes the rate-limit window and reset time when known', () => {
  const resetsAt = 1_700_000_000
  const message = { subtype: 'error_during_execution', errors: [], api_error_status: 429 }
  const err = resultError(message, {
    assistantError: 'rate_limit',
    rateLimit: { status: 'rejected', rateLimitType: 'WEEKLY_ALL', resetsAt },
  })
  assert.equal(err.code, 'RATE_LIMIT')
  assert.match(err.message, /\(WEEKLY ALL\)/)
  assert.match(err.message, new RegExp(`Resets at ${new Date(resetsAt * 1000).toISOString()}\\.`))
  assert.equal('providerRetryAfterMs' in err.failure, false)
})

test('resultError maps HTTP 529 to OVERLOADED', () => {
  const message = { subtype: 'error_during_execution', errors: ['overloaded'], api_error_status: 529 }
  const err = resultError(message, {})
  assert.equal(err.code, 'OVERLOADED')
  assert.equal(err.failure.status, 529)
})

test('resultError maps max_output_tokens to MAX_TOKENS', () => {
  const message = { subtype: 'success', is_error: true, result: 'truncated' }
  const err = resultError(message, { assistantError: 'max_output_tokens' })
  assert.equal(err.code, 'MAX_TOKENS')
  assert.match(err.message, /output-token limit/)
})

test('resultError rewrites the Claude login hint and falls back to a generic message', () => {
  const hint = resultError({ subtype: 'error_during_execution', errors: ['Please run /login'] }, {})
  assert.match(hint.message, /Run `claude auth login` in a terminal/)
  assert.equal(hint.code, 'PROVIDER_ERROR')

  const generic = resultError({ subtype: 'error_during_execution', errors: [] }, {})
  assert.equal(generic.code, 'PROVIDER_ERROR')
  assert.match(generic.message, /could not finish its reply/)
})

// ---------------------------------------------------------------------------
// store.js — home resolution.
// ---------------------------------------------------------------------------

test('dshHome prefers DSH_HOME and falls back to ~/.dsh', () => {
  const previous = process.env.DSH_HOME
  try {
    process.env.DSH_HOME = '/tmp/custom-home'
    assert.equal(dshHome(), '/tmp/custom-home')
    process.env.DSH_HOME = ''
    assert.equal(dshHome(), join(homedir(), '.dsh'))
    delete process.env.DSH_HOME
    assert.equal(dshHome(), join(homedir(), '.dsh'))
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
  }
  assert.equal(stateDir(), join(dshHome(), 'state', 'claude-native'))
})

// ---------------------------------------------------------------------------
// store.js — RecordStore.
// ---------------------------------------------------------------------------

test('RecordStore starts empty when no file exists', () => {
  return withHome(async () => {
    const store = new RecordStore()
    assert.equal(store.get('missing'), undefined)
    store.close()
  })
})

test('RecordStore set/flush survives a reload in a new instance', () => {
  return withHome(async (home) => {
    const store = new RecordStore()
    store.set('s1', { claudeSessionId: 'claude-1', seen: [{ hash: 'h1', role: 'user' }] })
    store.close()
    const onDisk = readStateFile(home, 'sessions.json')
    assert.equal(onDisk.version, 1)
    assert.equal(onDisk.sessions.s1.claudeSessionId, 'claude-1')
    assert.equal(typeof onDisk.sessions.s1.at, 'number')

    const reopened = new RecordStore()
    assert.equal(reopened.get('s1').claudeSessionId, 'claude-1')
    reopened.close()
  })
})

test('RecordStore flushes automatically after the debounce window', async () => {
  await withHome(async (home) => {
    const store = new RecordStore()
    store.set('s1', { claudeSessionId: 'claude-1', seen: [] })
    assert.equal(existsSync(join(home, 'state', 'claude-native', 'sessions.json')), false)
    await new Promise((resolve) => setTimeout(resolve, 500))
    assert.equal(existsSync(join(home, 'state', 'claude-native', 'sessions.json')), true)
    store.close()
  })
})

test('RecordStore ignores corrupt files and unknown schema versions', () => {
  return withHome(async (home) => {
    writeStateFile(home, 'sessions.json', '{ not json')
    const corrupt = new RecordStore()
    assert.equal(corrupt.get('s1'), undefined)
    corrupt.close()

    writeStateFile(home, 'sessions.json', { version: 2, sessions: { s1: { claudeSessionId: 'c', seen: [] } } })
    const future = new RecordStore()
    assert.equal(future.get('s1'), undefined)
    future.close()
  })
})

test('RecordStore drops malformed records and filters malformed seen entries', () => {
  return withHome(async (home) => {
    writeStateFile(home, 'sessions.json', {
      version: 1,
      sessions: {
        ok: { claudeSessionId: 'c1', seen: [{ hash: 'h', role: 'user' }, { role: 'user' }], at: Date.now() },
        noId: { seen: [] },
        badId: { claudeSessionId: 5, seen: [] },
        noSeen: { claudeSessionId: 'c2' },
      },
    })
    const store = new RecordStore()
    assert.deepEqual(store.get('ok').seen, [{ hash: 'h', role: 'user' }])
    assert.equal(store.get('noId'), undefined)
    assert.equal(store.get('badId'), undefined)
    assert.equal(store.get('noSeen'), undefined)
    store.close()
  })
})

test('RecordStore drops records older than 30 days and defaults a missing timestamp', () => {
  return withHome(async (home) => {
    const now = Date.now()
    writeStateFile(home, 'sessions.json', {
      version: 1,
      sessions: {
        stale: { claudeSessionId: 'old', seen: [], at: now - 31 * 24 * 60 * 60 * 1000 },
        fresh: { claudeSessionId: 'new', seen: [], at: now - 60_000 },
        timeless: { claudeSessionId: 'whenever', seen: [] },
      },
    })
    const store = new RecordStore()
    assert.equal(store.get('stale'), undefined)
    assert.ok(store.get('fresh'))
    const timeless = store.get('timeless')
    assert.ok(timeless)
    assert.ok(Math.abs(timeless.at - now) < 5_000)
    store.close()
  })
})

test('RecordStore coerces interrupted and keeps a string system field', () => {
  return withHome(async (home) => {
    writeStateFile(home, 'sessions.json', {
      version: 1,
      sessions: {
        a: { claudeSessionId: 'c', seen: [], interrupted: true, system: 'sys prompt' },
        b: { claudeSessionId: 'c', seen: [], interrupted: 'yes', system: 42 },
      },
    })
    const store = new RecordStore()
    assert.equal(store.get('a').interrupted, true)
    assert.equal(store.get('a').system, 'sys prompt')
    assert.equal(store.get('b').interrupted, false)
    assert.equal('system' in store.get('b'), false)
    store.close()
  })
})

test('RecordStore delete removes the record from the file and set-after-delete resurrects it', () => {
  return withHome(async (home) => {
    const store = new RecordStore()
    store.set('a', { claudeSessionId: 'ca', seen: [] })
    store.set('b', { claudeSessionId: 'cb', seen: [] })
    store.close()

    const reopened = new RecordStore()
    reopened.delete('a')
    reopened.flush()
    assert.deepEqual(Object.keys(readStateFile(home, 'sessions.json').sessions), ['b'])
    // A second flush must not resurrect the deleted id.
    reopened.flush()
    assert.deepEqual(Object.keys(readStateFile(home, 'sessions.json').sessions), ['b'])

    reopened.set('a', { claudeSessionId: 'ca2', seen: [] })
    reopened.close()
    assert.deepEqual(Object.keys(readStateFile(home, 'sessions.json').sessions).sort(), ['a', 'b'])
  })
})

test('RecordStore delete of an unknown id is a harmless no-op', () => {
  return withHome(async () => {
    const store = new RecordStore()
    store.delete('never-existed')
    assert.equal(store.get('never-existed'), undefined)
    store.close()
  })
})

test('RecordStore flush merges records written by other instances on disk', () => {
  return withHome(async (home) => {
    const store = new RecordStore()
    store.set('mine', { claudeSessionId: 'cm', seen: [] })
    store.flush()
    // Another process writes a record after this instance loaded.
    const file = readStateFile(home, 'sessions.json')
    file.sessions.theirs = { claudeSessionId: 'ct', seen: [], at: Date.now() }
    writeStateFile(home, 'sessions.json', file)
    store.set('also-mine', { claudeSessionId: 'cm2', seen: [] })
    store.close()
    const merged = readStateFile(home, 'sessions.json').sessions
    assert.deepEqual(Object.keys(merged).sort(), ['also-mine', 'mine', 'theirs'])
  })
})

test('RecordStore and saveCachedModels survive an unwritable home without throwing', () => {
  return withHome(async (home) => {
    const blocker = join(home, 'blocker')
    writeFileSync(blocker, 'I am a file, not a directory')
    process.env.DSH_HOME = blocker
    try {
      const store = new RecordStore()
      store.set('s', { claudeSessionId: 'c', seen: [] })
      assert.doesNotThrow(() => store.flush())
      assert.doesNotThrow(() => store.close())
      assert.doesNotThrow(() => saveCachedModels([{ id: 'opus', name: 'Opus' }]))
    } finally {
      process.env.DSH_HOME = home
    }
  })
})

// ---------------------------------------------------------------------------
// store.js — cached model catalog.
// ---------------------------------------------------------------------------

test('saveCachedModels/loadCachedModels round-trip a discovered catalog', () => {
  return withHome(async () => {
    assert.equal(loadCachedModels(), undefined)
    const models = [{ id: 'opus', name: 'Opus', contextWindow: 200_000, efforts: [] }]
    saveCachedModels(models)
    const loaded = loadCachedModels()
    assert.equal(loaded.length, 1)
    assert.equal(loaded[0].id, 'opus')
  })
})

test('loadCachedModels rejects corrupt files, wrong versions and empty catalogs', () => {
  return withHome(async (home) => {
    writeStateFile(home, 'models.json', '{ broken')
    assert.equal(loadCachedModels(), undefined)
    writeStateFile(home, 'models.json', { version: 2, models: [{ id: 'a', name: 'A' }], at: Date.now() })
    assert.equal(loadCachedModels(), undefined)
    writeStateFile(home, 'models.json', { version: 1, models: [], at: Date.now() })
    assert.equal(loadCachedModels(), undefined)
  })
})

test('loadCachedModels expires old catalogs and honors a custom max age', () => {
  return withHome(async (home) => {
    const day = 24 * 60 * 60 * 1000
    writeStateFile(home, 'models.json', { version: 1, at: Date.now() - 8 * day, models: [{ id: 'a', name: 'A' }] })
    assert.equal(loadCachedModels(), undefined)
    assert.ok(loadCachedModels(30 * day))
    writeStateFile(home, 'models.json', { version: 1, at: Date.now() - 2 * day, models: [{ id: 'a', name: 'A' }] })
    assert.equal(loadCachedModels(day), undefined)
    // A record without a timestamp never expires.
    writeStateFile(home, 'models.json', { version: 1, models: [{ id: 'a', name: 'A' }] })
    assert.ok(loadCachedModels(1))
  })
})

test('loadCachedModels filters entries missing a string id or name', () => {
  return withHome(async (home) => {
    writeStateFile(home, 'models.json', {
      version: 1,
      at: Date.now(),
      models: [
        { id: 'good', name: 'Good' },
        { id: 'nameless' },
        { name: 'idless' },
        null,
      ],
    })
    const loaded = loadCachedModels()
    assert.deepEqual(loaded, [{ id: 'good', name: 'Good' }])
  })
})

// ---------------------------------------------------------------------------
// sdk.js — loader cache.
// ---------------------------------------------------------------------------

test('loadSdk resolves to the SDK module exports', async () => {
  const sdk = await loadSdk()
  assert.equal(typeof sdk.query, 'function')
  assert.equal(sdk.query, fakeQuery)
})

test('loadSdk caches a single load across calls', () => {
  const first = loadSdk()
  const second = loadSdk()
  assert.equal(first, second, 'loadSdk must memoize the import promise')
  return first
})

// ---------------------------------------------------------------------------
// catalog.js — ModelCatalog.
// ---------------------------------------------------------------------------

test('a catalog with no cache advertises the fallback models', () => {
  return withHome(async () => {
    resetSdk()
    const catalog = new ModelCatalog({ baseOptions: async () => ({}) })
    const models = catalog.list()
    assert.deepEqual(
      models.map((model) => model.id).sort(),
      ['haiku', 'opus', 'sonnet'],
    )
    for (const model of models) {
      assert.equal(model.contextWindow, 200_000)
      assert.deepEqual(model.efforts, [])
    }
    await catalog.refresh().catch(() => {})
  })
})

test('a catalog with a cached file advertises the cached models immediately', () => {
  return withHome(async (home) => {
    resetSdk({ claude_code_version: '2.1.346', models: [{ value: 'fresh-model' }] })
    saveCachedModels([{ id: 'cached-model', name: 'Cached', contextWindow: 123, efforts: [] }])
    const catalog = new ModelCatalog({ baseOptions: async () => ({}) })
    // list() must return the cache synchronously, before any probe settles.
    assert.equal(catalog.list()[0].id, 'cached-model')
    await catalog.refresh()
    assert.equal(catalog.list()[0].id, 'fresh-model')
  })
})

test('Config keeps provider options and exposes models as a volatile form value', () => {
  const configured = Config({ executable: '/usr/local/bin/claude', models: ['sonnet', { id: 'opus', name: 'Opus Pro' }] })
  assert.equal(configured.executable, '/usr/local/bin/claude')
  assert.equal(typeof configured.models.get, 'function')
  assert.deepEqual(configured.models.get(), ['sonnet', { id: 'opus', name: 'Opus Pro' }])
  assert.equal(Config({ executable: 'claude' }).models.get(), undefined)
})

test('a non-empty models list is an exact allowlist; discovery still reports every candidate', () => {
  return withHome(async (home) => {
    resetSdk({
      claude_code_version: '2.1.346',
      models: [
        { value: 'opus', displayName: 'Opus' },
        { value: 'sonnet', displayName: 'Sonnet' },
        { value: 'haiku', displayName: 'Haiku' },
      ],
    })
    const catalog = new ModelCatalog({ baseOptions: async () => ({}), models: () => ['sonnet', 'opus'] })
    assert.deepEqual(
      catalog.list().map((model) => model.id),
      ['sonnet', 'opus'],
    )
    await catalog.refresh()
    assert.deepEqual(
      catalog.list().map((model) => model.id),
      ['sonnet', 'opus'],
      'discovered models stay out of the picker while an allowlist is set',
    )
    assert.deepEqual(
      catalog.candidates().map((model) => model.id),
      ['opus', 'sonnet', 'haiku'],
      'the settings card can still list every discovered model to re-enable it',
    )
    assert.deepEqual(
      readStateFile(home, 'models.json').models.map((model) => model.id),
      ['opus', 'sonnet', 'haiku'],
      'the cache keeps the full discovery, not just the allowlisted view',
    )
  })
})

test('object allowlist entries carry metadata and override discovered details', () => {
  return withHome(async () => {
    resetSdk({
      claude_code_version: '2.1.346',
      models: [
        { value: 'opus', displayName: 'Opus', description: 'discovered description', supportedEffortLevels: ['low'] },
        { value: 'sonnet', displayName: 'Sonnet' },
      ],
    })
    const catalog = new ModelCatalog({
      baseOptions: async () => ({}),
      models: () => [
        { id: 'opus', name: 'Opus Pro', description: 'configured description', contextWindow: 500_000, efforts: ['low', 'high'] },
        'custom-x',
        { id: 'sonnet', contextWindow: 123_456 },
      ],
    })
    await catalog.refresh()
    const models = catalog.list()
    assert.deepEqual(
      models.map((model) => model.id),
      ['opus', 'custom-x', 'sonnet'],
      'configured order is preserved and discovery adds nothing back',
    )
    assert.equal(models[0].name, 'Opus Pro')
    assert.equal(models[0].description, 'configured description')
    assert.equal(models[0].contextWindow, 500_000)
    assert.deepEqual(models[0].efforts, ['low', 'high'])
    assert.equal(models[1].name, 'custom-x')
    assert.equal(models[2].name, 'Sonnet', 'a configured id inherits the discovered display name')
    assert.equal(models[2].contextWindow, 123_456)
  })
})

test('empty or unset models offer every discovered model', () => {
  return withHome(async () => {
    resetSdk({
      claude_code_version: '2.1.346',
      models: [{ value: 'opus', displayName: 'Opus' }, { value: 'haiku' }],
    })
    for (const models of [undefined, [], () => []]) {
      const catalog = new ModelCatalog({ baseOptions: async () => ({}), models: typeof models === 'function' ? models : () => models })
      await catalog.refresh()
      assert.deepEqual(
        catalog.list().map((model) => model.id),
        ['opus', 'haiku'],
      )
    }
  })
})

test('hidden discovered models still resolve and unknown ids keep the fallback metadata', () => {
  return withHome(async () => {
    resetSdk({
      claude_code_version: '2.1.346',
      models: [{ value: 'opus', displayName: 'Opus', supportedEffortLevels: ['high'] }, { value: 'sonnet' }],
    })
    const catalog = new ModelCatalog({ baseOptions: async () => ({}), models: () => ['sonnet'] })
    await catalog.refresh()
    assert.deepEqual(catalog.list().map((model) => model.id), ['sonnet'])
    const hidden = await catalog.get('opus')
    assert.equal(hidden.name, 'Opus')
    assert.deepEqual(hidden.efforts, ['high'])
    const unknown = await catalog.get('mystery-model')
    assert.equal(unknown.id, 'mystery-model')
    assert.equal(unknown.name, 'mystery-model')
    assert.equal(unknown.contextWindow, 200_000)
  })
})

test('the probe passes baseOptions with persistSession and partial messages disabled', () => {
  return withHome(async () => {
    resetSdk({ claude_code_version: '2.1.346', models: [{ value: 'a' }] })
    const catalog = new ModelCatalog({ baseOptions: async () => ({ cwd: '/tmp/probe-cwd', env: { A: '1' } }) })
    await catalog.refresh()
    assert.equal(sdkCalls.length, 1)
    const options = sdkCalls[0].options
    assert.equal(options.cwd, '/tmp/probe-cwd')
    assert.equal(options.env.A, '1')
    assert.equal(options.persistSession, false)
    assert.equal(options.includePartialMessages, false)
  })
})

test('concurrent refresh calls share one probe', () => {
  return withHome(async () => {
    resetSdk({ claude_code_version: '2.1.346', models: [{ value: 'a' }] })
    const catalog = new ModelCatalog({ baseOptions: async () => ({}) })
    const first = catalog.refresh()
    const second = catalog.refresh()
    assert.equal(first, second)
    await first
    assert.equal(sdkCalls.length, 1)
  })
})

test('the probe maps init models: filters defaults, falls back names, copies efforts', () => {
  return withHome(async () => {
    resetSdk({
      claude_code_version: '2.1.346',
      models: [
        { value: 'default', displayName: 'Default' },
        { value: 42 },
        { value: 'sonnet' },
        {
          value: 'opus',
          displayName: 'Opus 4',
          description: 'The big one',
          resolvedModel: 'claude-opus-4-5',
          supportedEffortLevels: ['low', 'high'],
        },
      ],
    })
    const catalog = new ModelCatalog({ baseOptions: async () => ({}) })
    const models = await catalog.refresh()
    assert.deepEqual(
      models.map((model) => model.id),
      ['sonnet', 'opus'],
    )
    assert.equal(models[0].name, 'sonnet')
    assert.equal(models[1].name, 'Opus 4')
    assert.equal(models[1].description, 'The big one')
    assert.equal(models[1].resolvedModel, 'claude-opus-4-5')
    assert.deepEqual(models[1].efforts, ['low', 'high'])
    assert.notEqual(models[1].efforts, undefined)
  })
})

test('the probe fills context windows from Claude usage summaries', () => {
  return withHome(async () => {
    resetSdk({
      claude_code_version: '2.1.346',
      models: [{ value: 'a' }, { value: 'b' }],
    })
    sdkState.usage = { rawMaxTokens: 1_000_000 }
    const catalog = new ModelCatalog({ baseOptions: async () => ({}) })
    const models = await catalog.refresh()
    assert.deepEqual(setModelCalls, ['a', 'b'])
    assert.equal(models[0].contextWindow, 1_000_000)
    assert.equal(models[1].contextWindow, 1_000_000)
  })
})

test('an invalid rawMaxTokens leaves the context window undefined', () => {
  return withHome(async () => {
    resetSdk({ claude_code_version: '2.1.346', models: [{ value: 'a' }, { value: 'b' }, { value: 'c' }] })
    const catalog = new ModelCatalog({ baseOptions: async () => ({}) })
    sdkState.usage = { rawMaxTokens: 0 }
    let models = await catalog.refresh()
    assert.equal(models[0].contextWindow, undefined)

    // A second catalog: fractional and missing values are also rejected.
    resetSdk({ claude_code_version: '2.1.346', models: [{ value: 'a' }, { value: 'b' }] })
    sdkState.usage = { rawMaxTokens: 1.5 }
    const second = new ModelCatalog({ baseOptions: async () => ({}) })
    models = await second.refresh()
    assert.equal(models[0].contextWindow, undefined)

    resetSdk({ claude_code_version: '2.1.346', models: [{ value: 'a' }] })
    sdkState.usage = undefined
    const third = new ModelCatalog({ baseOptions: async () => ({}) })
    models = await third.refresh()
    assert.equal(models[0].contextWindow, undefined)
    void catalog
  })
})

test('a context-discovery failure does not fail the probe', () => {
  return withHome(async () => {
    resetSdk({ claude_code_version: '2.1.346', models: [{ value: 'a' }, { value: 'b' }] })
    sdkState.usageError = new Error('usage exploded')
    const logs = []
    const catalog = new ModelCatalog({
      baseOptions: async () => ({}),
      log: { debug: (...args) => logs.push(args) },
    })
    const models = await catalog.refresh()
    assert.equal(models.length, 2)
    assert.equal(models[0].contextWindow, undefined)
    assert.ok(logs.some((entry) => String(entry[2]).includes('usage exploded')))
  })
})

test('the probe rejects a Claude Code older than 2.1.248', () => {
  return withHome(async () => {
    resetSdk({ claude_code_version: '2.0.9', models: [{ value: 'a' }] })
    const catalog = new ModelCatalog({ baseOptions: async () => ({}) })
    await assert.rejects(catalog.refresh(), /too old; 2\.1\.248 or later is required/)
  })
})

test('the probe accepts the exact minimum version and anything newer', () => {
  return withHome(async () => {
    for (const version of ['2.1.248', '2.2.0', '3.0.0']) {
      resetSdk({ claude_code_version: version, models: [{ value: 'a' }] })
      const catalog = new ModelCatalog({ baseOptions: async () => ({}) })
      const models = await catalog.refresh()
      assert.equal(models.length, 1, `version ${version} must be accepted`)
    }
  })
})

test('the probe rejects a login that reports no models', () => {
  return withHome(async () => {
    resetSdk({ claude_code_version: '2.1.346', models: [{ value: 'default' }] })
    const catalog = new ModelCatalog({ baseOptions: async () => ({}) })
    await assert.rejects(catalog.refresh(), /reported no models for this login/)
  })
})

test('a failed probe keeps the previous models, records the error and closes the session', () => {
  return withHome(async () => {
    resetSdk({ claude_code_version: '2.1.346', models: [{ value: 'a' }] })
    const catalog = new ModelCatalog({ baseOptions: async () => ({}) })
    await catalog.refresh()
    const before = catalog.models

    resetSdk()
    sdkState.initError = new Error('spawn failed')
    await assert.rejects(catalog.refresh(), /spawn failed/)
    assert.equal(catalog.models, before, 'models must be untouched after a failed probe')
    // resetSdk cleared the log: the failed probe must still have closed its session.
    assert.equal(closedSessions.length, 1, 'the session must be closed even on failure')

    // warm() must swallow the failure into catalog.error instead of throwing.
    const pending = catalog.refresh()
    catalog.warm()
    await assert.rejects(pending, /spawn failed/)
    assert.match(catalog.error.message, /spawn failed/)
  })
})

test('a successful probe notifies onChange and persists the catalog', () => {
  return withHome(async (home) => {
    resetSdk({
      claude_code_version: '2.1.346',
      models: [{ value: 'a' }],
      account: { subscriptionType: 'max' },
    })
    let changes = 0
    const infos = []
    const catalog = new ModelCatalog({
      baseOptions: async () => ({}),
      onChange: () => changes++,
      log: { info: (...args) => infos.push(args) },
    })
    await catalog.refresh()
    assert.equal(changes, 1)
    assert.ok(infos.some((entry) => entry.join(' ').includes('max')))
    const saved = readStateFile(home, 'models.json')
    assert.equal(saved.version, 1)
    assert.equal(saved.models.length, 1)
    assert.equal(catalog.error, undefined)
  })
})

test('list() does not re-probe within 60 seconds of the last probe', () => {
  return withHome(async () => {
    resetSdk({ claude_code_version: '2.1.346', models: [{ value: 'a' }] })
    const catalog = new ModelCatalog({ baseOptions: async () => ({}) })
    await catalog.refresh()
    assert.equal(sdkCalls.length, 1)
    catalog.list()
    assert.equal(sdkCalls.length, 1, 'a recent probe must not be repeated')
    // Once the cooldown expires, list() warms again.
    catalog.lastProbe = 0
    catalog.list()
    await catalog.refresh()
    assert.equal(sdkCalls.length, 2)
  })
})

test('get() synthesizes an entry for an unknown model when no probe is running', async () => {
  await withHome(async () => {
    resetSdk()
    const catalog = new ModelCatalog({ baseOptions: async () => ({}) })
    const model = await catalog.get('ghost-model')
    assert.deepEqual(model, { id: 'ghost-model', name: 'ghost-model', contextWindow: 200_000, efforts: [] })
  })
})

test('get() waits for an in-flight probe and returns the discovered model', () => {
  return withHome(async () => {
    resetSdk({ claude_code_version: '2.1.346', models: [{ value: 'sonnet-4.5', displayName: 'Sonnet 4.5' }] })
    const catalog = new ModelCatalog({ baseOptions: async () => ({}) })
    const probe = catalog.refresh()
    const pending = catalog.get('sonnet-4.5')
    await probe
    const model = await pending
    assert.equal(model.id, 'sonnet-4.5')
    assert.equal(model.name, 'Sonnet 4.5')
  })
})
