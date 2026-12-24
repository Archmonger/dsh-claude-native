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

/** Parse one configured or discovered model entry. */
function parseModel(item) {
  if (typeof item === 'string') {
    if (item.length === 0 || item === 'default') return undefined
    return { id: item, name: item, efforts: [] }
  }
  if (item === null || typeof item !== 'object') return undefined
  const id = item.id ?? item.value ?? item.model ?? item.name
  if (typeof id !== 'string' || id.length === 0 || id === 'default') return undefined
  const display = item.displayName ?? item.label ?? item.name
  const model = {
    id,
    name: typeof display === 'string' && display.length > 0 ? display : id,
    efforts: Array.isArray(item.efforts)
      ? [...item.efforts]
      : Array.isArray(item.supportedEffortLevels)
        ? [...item.supportedEffortLevels]
        : [],
  }
  if (typeof item.description === 'string') model.description = item.description
  if (typeof item.resolvedModel === 'string') model.resolvedModel = item.resolvedModel
  if (Number.isSafeInteger(item.contextWindow) && item.contextWindow > 0) {
    model.contextWindow = item.contextWindow
  }
  return model
}

/** Parse one configured entry and record which fields it explicitly set. */
function parseConfiguredModel(item) {
  const model = parseModel(item)
  if (model === undefined) return undefined
  if (item === null || typeof item !== 'object') return { model, explicit: {} }
  const explicit = {}
  const display = item.displayName ?? item.label ?? item.name
  if (typeof display === 'string' && display.length > 0) explicit.name = model.name
  if (typeof item.description === 'string') explicit.description = item.description
  if (typeof item.resolvedModel === 'string') explicit.resolvedModel = item.resolvedModel
  if (Number.isSafeInteger(item.contextWindow) && item.contextWindow > 0) {
    explicit.contextWindow = item.contextWindow
  }
  if (Array.isArray(item.efforts)) explicit.efforts = [...item.efforts]
  else if (Array.isArray(item.supportedEffortLevels)) explicit.efforts = [...item.supportedEffortLevels]
  return { model, explicit }
}

export class ModelCatalog {
  /**
   * @param {{baseOptions: () => Promise<object>, models?: () => any, log?: any, onChange?: () => void}} input
   */
  constructor({ baseOptions, models, log, onChange }) {
    this.baseOptions = baseOptions
    this.modelsConfig = models
    this.log = log
    this.onChange = onChange
    this.discovered = loadCachedModels() ?? FALLBACK
    this.models = this.#compose()
    this.probing = undefined
    this.error = undefined
    this.lastProbe = 0
  }

  #configuredEntries() {
    const raw = this.modelsConfig?.()
    if (!Array.isArray(raw) || raw.length === 0) return []
    return raw.map(parseConfiguredModel).filter((entry) => entry !== undefined)
  }

  /**
   * Compose the picker list. A non-empty `models` config is an exact allowlist:
   * only those ids appear, in config order, and discovery adds nothing back.
   * Unset or empty, every discovered model appears. Configured entries fill
   * their own details over discovery.
   */
  #compose(discovered = this.discovered ?? []) {
    const configured = this.#configuredEntries()
    const discoveredById = new Map()
    for (const model of discovered) if (typeof model?.id === 'string') discoveredById.set(model.id, model)
    const result = []
    const seen = new Set()
    for (const { model, explicit } of configured) {
      if (seen.has(model.id)) continue
      const base = discoveredById.get(model.id)
      result.push({
        ...(base ?? {}),
        ...model,
        ...explicit,
        id: model.id,
        name: explicit.name ?? base?.name ?? model.name,
        efforts: explicit.efforts ?? base?.efforts ?? model.efforts,
      })
      seen.add(model.id)
    }
    const allowlist = configured.length > 0
    if (!allowlist) {
      for (const model of discovered) {
        if (typeof model?.id !== 'string' || seen.has(model.id)) continue
        result.push({ ...model })
        seen.add(model.id)
      }
    }
    return result
  }

  /** The catalog to advertise. Starts a background probe on first use. */
  list() {
    this.models = this.#compose()
    if (this.probing === undefined && Date.now() - this.lastProbe > 60_000) this.warm()
    return this.models
  }

  /** Every model a user can enable: discovered and configured, ignoring the allowlist. */
  candidates() {
    const discovered = (this.discovered ?? []).filter((model) => typeof model?.id === 'string')
    const known = new Set(discovered.map((model) => model.id))
    const configured = this.#configuredEntries()
      .map(({ model }) => model)
      .filter((model) => !known.has(model.id))
    return [...discovered, ...configured]
  }

  /** Metadata for one model, probing when it is not known yet. */
  async get(id) {
    const find = () => {
      const advertised = this.models.find((model) => model.id === id)
      if (advertised !== undefined) return advertised
      const discovered = this.discovered?.find((model) => model?.id === id)
      if (discovered !== undefined) return discovered
      const configured = this.#configuredEntries().find(({ model }) => model.id === id)
      if (configured === undefined) return undefined
      return { ...configured.model, ...configured.explicit }
    }
    let known = find()
    if (known === undefined && this.probing !== undefined) {
      await withTimeout(this.probing, 8_000)
      known = find()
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
      this.discovered = models
      this.models = this.#compose()
      this.error = undefined
      saveCachedModels(models)
      this.onChange?.()
      this.log?.info?.(
        'claude-native: Claude Code %s, %s, %d models',
        version ?? 'unknown',
        init?.account?.subscriptionType ?? init?.account?.apiProvider ?? 'unknown login',
        models.length,
      )
      return this.models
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
