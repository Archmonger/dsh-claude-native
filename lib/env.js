/**
 * The child environment and the connection settings opencode maps the same way.
 *
 * A Claude Native turn is made by the user's own `claude` program. Everything the
 * plugin decides about that program is a setting passed at launch, never a file
 * it edits and never a request it rewrites.
 *
 * @module dsh-claude-native/env
 */

import { accessSync, constants, statSync } from 'node:fs'
import { delimiter, join } from 'node:path'

/**
 * Claude Code features that duplicate the harness's own. The harness's version
 * wins, so these are turned off in every child (opencode ships the same table).
 */
export const ISOLATION_ENV = {
  // The harness owns instruction files.
  CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1',
  // Auto memory is Claude-only state the harness could neither show nor control.
  CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
  // The harness compacts; Claude Code must not compact underneath it.
  DISABLE_AUTO_COMPACT: '1',
  CLAUDE_CODE_ENABLE_AWAY_SUMMARY: '0',
  // Every harness tool arrives as an MCP tool, so tool search would hide all of them.
  ENABLE_TOOL_SEARCH: 'false',
  // Claude.ai connectors are account-level MCP servers; strictMcpConfig covers
  // project/user servers, and this covers the account-level set.
  ENABLE_CLAUDEAI_MCP_SERVERS: '0',
  // The advisor and the fallbacks make calls or models the harness cannot show.
  CLAUDE_CODE_DISABLE_ADVISOR_TOOL: '1',
  CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK: '1',
  CLAUDE_CODE_DISABLE_REFUSAL_FALLBACK: '1',
  // Raised so the harness's own truncation is the only truncation.
  MAX_MCP_OUTPUT_TOKENS: '200000',
}

/**
 * Shell variables that would override a choice the harness owns. Cleared rather
 * than forwarded: `CLAUDE_CODE_SIMPLE` would skip the login, `CLAUDE_CODE_EFFORT_LEVEL`
 * would override the effort picked in the harness, and `MCP_TOOL_TIMEOUT` would
 * cap every harness tool call, failing subagents and long permission prompts.
 */
export const CLEARED_ENV = ['CLAUDE_CODE_SIMPLE', 'CLAUDE_CODE_EFFORT_LEVEL', 'MCP_TOOL_TIMEOUT']

/**
 * Map the provider config onto the environment variables Claude Code documents.
 *
 * @param {Record<string, unknown>} settings - provider settings from `cordis.patch.yml`.
 * @param {Record<string, string>} [headers] - extra HTTP headers for provider requests.
 * @param {Record<string, unknown>} [body] - extra JSON merged into provider requests.
 * @returns {Record<string, string>} environment entries, empty when unset.
 */
export function connectionEnv(settings = {}, headers = {}, body = {}) {
  const env = {}
  if (typeof settings.baseURL === 'string' && settings.baseURL.length > 0) {
    env.ANTHROPIC_BASE_URL = settings.baseURL
  }
  if (typeof settings.apiKey === 'string' && settings.apiKey.length > 0) {
    env.ANTHROPIC_API_KEY = settings.apiKey
  }
  if (typeof settings.authToken === 'string' && settings.authToken.length > 0) {
    env.ANTHROPIC_AUTH_TOKEN = settings.authToken
  }
  if (typeof settings.headerTimeout === 'number' && Number.isFinite(settings.headerTimeout)) {
    env.API_TIMEOUT_MS = String(settings.headerTimeout)
  }
  if (typeof settings.chunkTimeout === 'number' && Number.isFinite(settings.chunkTimeout)) {
    env.CLAUDE_STREAM_IDLE_TIMEOUT_MS = String(settings.chunkTimeout)
  }
  const lines = []
  for (const [name, value] of Object.entries(headers ?? {})) {
    if (typeof value === 'string') lines.push(`${name}: ${value}`)
  }
  if (lines.length > 0) env.ANTHROPIC_CUSTOM_HEADERS = lines.join('\n')
  if (body !== undefined && Object.keys(body ?? {}).length > 0) {
    env.CLAUDE_CODE_EXTRA_BODY = JSON.stringify(body)
  }
  return env
}

/**
 * The complete child environment.
 *
 * The inherited environment is kept on purpose: a user may be signed in with a
 * subscription, an API key, Bedrock, Vertex, a cloud account or a gateway, and
 * opencode supports every one of those logins. Explicit config wins over the
 * shell because it is applied last.
 *
 * @param {Record<string, string>} connection - result of {@link connectionEnv}.
 * @returns {Record<string, string | undefined>} environment for the SDK child.
 */
export function childEnv(connection = {}) {
  const env = { ...process.env }
  for (const name of CLEARED_ENV) delete env[name]
  Object.assign(env, connection, ISOLATION_ENV)
  // A documented way for an SDK consumer to identify itself in the User-Agent.
  // It is not a Claude Code impersonation: the request is still made by `claude`.
  env.CLAUDE_AGENT_SDK_CLIENT_APP = 'dsh-claude-native/1.0.0'
  return env
}

/** True when `path` is an executable regular file. */
function executable(path) {
  try {
    if (!statSync(path).isFile()) return false
    accessSync(path, constants.X_OK)
    return true
  } catch {
    return false
  }
}

/**
 * Find `command` on PATH, or accept an absolute/relative path as given.
 *
 * @param {string | undefined} command - binary name or path.
 * @param {Record<string, string | undefined>} [env] - environment whose PATH is searched.
 * @returns {string | undefined} absolute path of an executable, when found.
 */
export function which(command, env = process.env) {
  if (!command) return undefined
  if (command.includes('/') || command.includes('\\')) {
    return executable(command) ? command : undefined
  }
  const path = env.PATH ?? env.Path ?? ''
  for (const directory of path.split(delimiter)) {
    if (!directory) continue
    const candidate = join(directory, command)
    if (executable(candidate)) return candidate
  }
  return undefined
}
