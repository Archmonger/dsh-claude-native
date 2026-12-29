/**
 * Provider failures with the harness's error vocabulary.
 *
 * `@deepseek-ai/dsh-llm` is a host package, not one this bundle ships. It is
 * imported dynamically: when the host resolver offers it, its `LlmError` carries
 * the taxonomy the UI understands; when it does not, a local error with the same
 * `code`/`failure` fields keeps the provider working.
 *
 * @module dsh-claude-native/errors
 */

/** Local stand-in with the fields DSH's `LlmError` publishes. */
export class ClaudeNativeError extends Error {
  constructor(message, code, options = {}) {
    super(message, options)
    this.name = 'ClaudeNativeError'
    this.code = code
    this.failure = {
      message,
      code,
      ...(typeof options.status === 'number' ? { status: options.status } : {}),
      ...(typeof options.providerRetryAfterMs === 'number'
        ? { providerRetryAfterMs: options.providerRetryAfterMs }
        : {}),
      ...(Number.isSafeInteger(options.offloadImages) && options.offloadImages > 0
        ? { offloadImages: options.offloadImages }
        : {}),
    }
  }
}

/** @type {typeof ClaudeNativeError | undefined} */
let HostError

try {
  const host = await import('@deepseek-ai/dsh-llm')
  if (typeof host.LlmError === 'function') HostError = host.LlmError
} catch {
  // The host does not expose the package to plugins in this installation.
}

/**
 * Build the best available LLM error.
 *
 * @param {string} message - user-facing explanation.
 * @param {string} code - stable machine code.
 * @param {{status?: number, providerRetryAfterMs?: number, offloadImages?: number, cause?: unknown}} [options]
 * @returns {Error} an error the harness can classify.
 */
export function llmError(message, code, options = {}) {
  const ErrorClass = HostError ?? ClaudeNativeError
  return new ErrorClass(message, code, options)
}

/** Whether an error means the user should sign in to Claude Code. */
export function isAuthCode(code) {
  return code === 'AUTH' || code === 'AUTHENTICATION_FAILED'
}

/**
 * Turn the diagnostics of one Claude turn into a terminal error, or undefined
 * when the turn succeeded.
 *
 * Claude Code retries failed requests itself, so the plugin does not retry;
 * this only translates the final result.
 *
 * @param {any} message - `SDKResultMessage`.
 * @param {{assistantError?: string, rateLimit?: any}} state - request-local diagnostics.
 * @returns {Error | undefined} terminal failure.
 */
export function resultError(message, state) {
  const status = message.subtype === 'success' ? message.api_error_status : message.api_error_status
  const httpError = typeof status === 'number' && status >= 400
  if (message.subtype === 'success' && message.is_error !== true && !httpError) {
    if (state.assistantError === undefined) return undefined
  }

  const detail = message.subtype === 'success' ? (message.result ?? '') : (message.errors ?? []).join('\n')
  const result = String(detail).replaceAll('Please run /login', 'Run `claude auth login` in a terminal')
  const code = state.assistantError

  if (code === 'authentication_failed' || code === 'oauth_org_not_allowed' || code === 'cloud_credential_error') {
    return llmError(
      `Claude Code is not signed in for this account. ${result || 'Run `claude auth login` in a terminal.'}`,
      'AUTH',
      { status },
    )
  }
  if (code === 'billing_error') {
    return llmError(`Claude Code could not bill this request. ${result}`, 'BILLING', { status })
  }
  if (code === 'rate_limit' || (state.rateLimit?.status === 'rejected' && status === 429)) {
    const window = state.rateLimit?.rateLimitType?.replaceAll('_', ' ')
    const reset = state.rateLimit?.resetsAt
      ? ` Resets at ${new Date(state.rateLimit.resetsAt * 1000).toISOString()}.`
      : ''
    return llmError(
      `Claude Code reached this plan's limit${window ? ` (${window})` : ''}.${reset || (result ? ` ${result}` : '')}`,
      'RATE_LIMIT',
      { status, providerRetryAfterMs: reset ? undefined : 60_000 },
    )
  }
  if (status === 529) {
    return llmError('Anthropic is overloaded (529). Claude Code exhausted its retries; try again shortly.', 'OVERLOADED', {
      status,
    })
  }
  if (typeof status === 'number' && status >= 500) {
    return llmError(`Anthropic returned HTTP ${status}. Claude Code exhausted its retries.`, 'PROVIDER_ERROR', { status })
  }
  if (code === 'max_output_tokens') {
    return llmError('Claude Code stopped at the output-token limit.', 'MAX_TOKENS')
  }
  if (result) return llmError(result, 'PROVIDER_ERROR', { status })
  return llmError('Claude Code could not finish its reply.', 'PROVIDER_ERROR', { status })
}
