/**
 * Claude Native provider for DeepSeek Harness.
 *
 * Registers one LLM route, `claude-native`, served by the user's own `claude`
 * installation through Anthropic's official Claude Agent SDK. The design is the
 * one opencode ships: authentication and the model request stay inside Claude
 * Code, while the harness keeps its own tools, history, compaction and UI.
 *
 * @module dsh-claude-native
 */

import { ClaudeNativeAdapter, PROVIDER } from './lib/adapter.js'

export const name = 'claude-native'
export const inject = ['llm']

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx - owning plugin context.
 * @param {object} [config] - the `claude-native` row's config.
 */
export function apply(ctx, config = {}) {
  const adapter = new ClaudeNativeAdapter({ config, ctx, log: ctx.logger, wire: true })

  ctx.effect(() => {
    const registration = ctx.llm.registerAdapter([PROVIDER], adapter)
    // Discover models in the background so the picker is accurate without
    // delaying plugin activation or sending a prompt.
    adapter.catalog.warm()
    return () => {
      registration()
      return adapter.dispose()
    }
  }, 'claude-native: provider')
}

export default apply
