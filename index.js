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

export { Config } from './lib/config.js'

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
    const llm = ctx.llm
    let stopDiscovery
    if (typeof llm.registerModelDiscovery === 'function') {
      try {
        stopDiscovery = llm.registerModelDiscovery(name, async () => {
          if (adapter.catalog.candidates().length === 0) await adapter.catalog.refresh()
          return adapter.catalog.candidates().map((model) => ({
            id: model.id,
            name: model.name,
            ...(model.contextWindow !== undefined ? { contextWindow: model.contextWindow } : {}),
          }))
        })
      } catch (error) {
        ctx.logger?.warn?.('claude-native: model discovery for "%s" not registered', name, error)
      }
    }
    let offer
    if (typeof llm.registerConfigurableProviders === 'function') {
      try {
        offer = llm.registerConfigurableProviders([
          { provider: PROVIDER, displayName: 'Claude Native', settingsNs: name, settingsPath: [] },
        ])
      } catch (error) {
        ctx.logger?.warn?.('claude-native: provider directory entry not registered', error)
      }
    }
    return () => {
      stopDiscovery?.()
      offer?.()
      registration()
      return adapter.dispose()
    }
  }, 'claude-native: provider')
}

export default apply
