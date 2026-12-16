/**
 * The official Claude Agent SDK, loaded on first use.
 *
 * The SDK is the only supported programmatic entry point to Claude Code's
 * harness. This provider never talks to Anthropic on its own, never reads or
 * writes Claude Code's credentials, and never proxies a request.
 *
 * @module dsh-claude-native/sdk
 */

import { llmError } from './errors.js'

/** @type {Promise<any> | undefined} */
let loading

/** Load the SDK once; a failed load is retried on the next request. */
export function loadSdk() {
  loading ??= import('@anthropic-ai/claude-agent-sdk').catch((cause) => {
    loading = undefined
    throw llmError(
      'The Claude Agent SDK is not installed. Reinstall this plugin so its own dependency `@anthropic-ai/claude-agent-sdk` is present.',
      'SDK_MISSING',
      { cause },
    )
  })
  return loading
}
