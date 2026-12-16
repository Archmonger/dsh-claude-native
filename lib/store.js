/**
 * Small durable stores owned by the provider.
 *
 * They hold only what the plugin itself derived: the Claude session id for a
 * harness session (so a restart resumes instead of re-sending the conversation)
 * and the last model catalog (so the GUI lists models before `claude` starts).
 * Nothing here is a credential, and nothing here is read from Claude Code.
 *
 * @module dsh-claude-native/store
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

/** The harness home directory. */
export function dshHome() {
  return process.env.DSH_HOME && process.env.DSH_HOME.length > 0
    ? process.env.DSH_HOME
    : join(homedir(), '.dsh')
}

/** Where this provider keeps its own state. */
export function stateDir() {
  return join(dshHome(), 'state', 'claude-native')
}

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return undefined
  }
}

function writeJson(path, value) {
  mkdirSync(dirname(path), { recursive: true })
  const temporary = `${path}.${process.pid}.tmp`
  writeFileSync(temporary, JSON.stringify(value, null, 2))
  renameSync(temporary, path)
}

const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000

/**
 * Claude session records, keyed by harness session id.
 *
 * A record says which Claude transcript continues this harness session and how
 * much of the harness history that transcript already covers.
 */
export class RecordStore {
  constructor() {
    this.path = join(stateDir(), 'sessions.json')
    this.records = new Map()
    this.timer = undefined
    /** Ids this instance deleted, which must disappear from the merged file. */
    this.deleted = new Set()
    const saved = readJson(this.path)
    if (saved?.version === 1 && saved.sessions !== null && typeof saved.sessions === 'object') {
      const now = Date.now()
      for (const [id, record] of Object.entries(saved.sessions)) {
        if (typeof record?.claudeSessionId !== 'string') continue
        if (typeof record.at === 'number' && now - record.at > MAX_AGE_MS) continue
        if (!Array.isArray(record.seen)) continue
        this.records.set(id, {
          claudeSessionId: record.claudeSessionId,
          seen: record.seen.filter((item) => typeof item?.hash === 'string' && typeof item?.role === 'string'),
          interrupted: record.interrupted === true,
          ...(typeof record.system === 'string' ? { system: record.system } : {}),
          at: record.at ?? now,
        })
      }
    }
  }

  get(id) {
    return this.records.get(id)
  }

  set(id, record) {
    this.records.set(id, { ...record, at: Date.now() })
    this.deleted.delete(id)
    this.#schedule()
  }

  delete(id) {
    if (!this.records.delete(id)) return
    this.deleted.add(id)
    this.#schedule()
  }

  #schedule() {
    if (this.timer !== undefined) return
    this.timer = setTimeout(() => {
      this.timer = undefined
      this.flush()
    }, 400)
    this.timer.unref?.()
  }

  flush() {
    try {
      // Several DSH processes (desktop plus a headless profile, say) can share
      // one home. Merge with what is on disk so one instance's empty store
      // never erases another's records.
      const saved = readJson(this.path)
      const sessions =
        saved?.version === 1 && saved.sessions !== null && typeof saved.sessions === 'object'
          ? { ...saved.sessions }
          : {}
      for (const [id, record] of this.records) sessions[id] = record
      for (const id of this.deleted) delete sessions[id]
      writeJson(this.path, { version: 1, sessions })
      this.deleted.clear()
    } catch {
      // State is an optimisation; a read-only home must not break a conversation.
    }
  }

  close() {
    if (this.timer !== undefined) clearTimeout(this.timer)
    this.timer = undefined
    this.flush()
  }
}

/** The last catalog this provider discovered, if it is still fresh. */
export function loadCachedModels(maxAgeMs = 7 * 24 * 60 * 60 * 1000) {
  const saved = readJson(join(stateDir(), 'models.json'))
  if (saved?.version !== 1 || !Array.isArray(saved.models) || saved.models.length === 0) return undefined
  if (typeof saved.at === 'number' && Date.now() - saved.at > maxAgeMs) return undefined
  return saved.models.filter((model) => typeof model?.id === 'string' && typeof model?.name === 'string')
}

/** Persist a discovered catalog; failures are ignored. */
export function saveCachedModels(models) {
  try {
    writeJson(join(stateDir(), 'models.json'), { version: 1, at: Date.now(), models })
  } catch {
    // See RecordStore#flush.
  }
}
