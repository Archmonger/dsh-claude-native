/**
 * The model catalog Claude reports about itself.
 *
 * Models come from the SDK's initialization answer, never from a hardcoded
 * list: aliases such as `opus` can move to a new model, and Claude Code is the
 * authority on what the current login may use. The list is cached so a restart
 * can show models before spawning a process.
 *
 * @module dsh-claude-native/catalog
 */

import { loadCachedModels, saveCachedModels } from './store.js'
import { loadSdk } from './sdk.js'
import { atLeast, withTimeout } from './session.js'
import { withResolvers } from './util.js'

/** Used only until the first probe answers, so the provider is never unselectable. */
const FALLBACK = [
  { id: 'opus', name: 'Opus (Claude Native)', contextWindow: 200_000, efforts: [] },
  { id: 'sonnet', name: 'Sonnet (Claude Native)', contextWindow: 200_000, efforts: [] },
  { id: 'haiku', name: 'Haiku (Claude Native)', contextWindow: 200_000, efforts: [] },
]

const PROBE_TIMEOUT_MS = 30_000
const CONTEXT_BUDGET_MS = 20_000

export class ModelCatalog {
  /**
   * @param {{baseOptions: () => Promise<object>, log?: any, onChange?: () => void}} input
   */
  constructor({ baseOptions, log, onChange }) {
    this.baseOptions = baseOptions
    this.log = log
    this.onChange = onChange
    this.models = loadCachedModels() ?? FALLBACK
    this.probing = undefined
    this.error = undefined
    this.lastProbe = 0
  }

  /** The catalog to advertise. Starts a background probe on first use. */
  list() {
    if (this.probing === undefined && Date.now() - this.lastProbe > 60_000) this.warm()
    return this.models
  }

  /** Metadata for one model, probing when it is not known yet. */
  async get(id) {
    let known = this.models.find((model) => model.id === id)
    if (known === undefined && this.probing !== undefined) {
      await withTimeout(this.probing, 8_000)
      known = this.models.find((model) => model.id === id)
    }
    return known ?? { id, name: id, contextWindow: 200_000, efforts: [] }
  }

  /** Start a probe unless one is running. */
  warm() {
    this.refresh().catch((error) => {
      this.error = error
      this.log?.debug?.('claude-native: model probe failed: %s', error?.message ?? error)
    })
  }

  /** Probe once; concurrent callers share the attempt. */
  refresh() {
    if (this.probing !== undefined) return this.probing
    this.probing = this.#probe()
      .finally(() => {
        this.probing = undefined
        this.lastProbe = Date.now()
      })
    return this.probing
  }

  async #probe() {
    const { query } = await loadSdk()
    const stop = withResolvers()
    const options = {
      ...(await this.baseOptions()),
      persistSession: false,
      includePartialMessages: false,
    }
    const session = query({
      prompt: (async function* () {
        await stop.promise
      })(),
      options,
    })
    try {
      const init = await Promise.race([
        session.initializationResult(),
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error('claude did not start within 30 seconds')), PROBE_TIMEOUT_MS).unref?.(),
        ),
      ])
      const version = init?.claude_code_version
      if (version !== undefined && !atLeast(version, '2.1.248')) {
        throw new Error(`Claude Code ${version} is too old; 2.1.248 or later is required. Run \`claude update\`.`)
      }
      const models = (init?.models ?? [])
        .filter((model) => typeof model?.value === 'string' && model.value !== 'default')
        .map((model) => ({
          id: model.value,
          name: model.displayName ?? model.value,
          description: model.description,
          resolvedModel: model.resolvedModel,
          contextWindow: undefined,
          efforts: Array.isArray(model.supportedEffortLevels) ? [...model.supportedEffortLevels] : [],
        }))
      if (models.length === 0) throw new Error('Claude Code reported no models for this login')
      await this.#discoverContext(session, models)
      this.models = models
      this.error = undefined
      saveCachedModels(models)
      this.onChange?.()
      this.log?.info?.(
        'claude-native: Claude Code %s, %s, %d models',
        version ?? 'unknown',
        init?.account?.subscriptionType ?? init?.account?.apiProvider ?? 'unknown login',
        models.length,
      )
      return models
    } finally {
      stop.resolve()
      try {
        session.close()
      } catch {
        // The process may have exited already.
      }
    }
  }

  /**
   * Fill each model's context window using Claude's own summary.
   *
   * `rawMaxTokens` is capacity; `maxTokens` can reflect Claude's own compaction
   * window. Failures leave the conservative 200k default in place.
   */
  async #discoverContext(session, models) {
    const deadline = Date.now() + CONTEXT_BUDGET_MS
    for (const model of models) {
      if (Date.now() >= deadline) return
      try {
        await session.setModel(model.id)
        const usage = await Promise.race([
          session.getContextUsage({ detail: 'summary' }),
          new Promise((_, reject) => setTimeout(() => reject(new Error('context discovery timed out')), 5_000).unref?.()),
        ])
        if (Number.isSafeInteger(usage?.rawMaxTokens) && usage.rawMaxTokens > 0) {
          model.contextWindow = usage.rawMaxTokens
        }
      } catch (error) {
        this.log?.debug?.('claude-native: context discovery failed for %s: %s', model.id, error?.message ?? error)
        return
      }
    }
  }
}
