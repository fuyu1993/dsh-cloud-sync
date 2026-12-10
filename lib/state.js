/*
 * Plugin-owned bookkeeping: which cloud snapshot was already applied, which
 * configuration rows still wait for a plugin that is not installed yet, and
 * how the last automatic run ended.
 *
 * This is a derived cache, never the source of truth: the profile is the
 * truth, and losing this file only costs one repeated comparison. It lives
 * under `$DSH_HOME/cloud-sync/` so it survives a plugin reinstall and stays
 * out of the profile manifest.
 *
 * @module dsh-cloud-sync/state
 */

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** Bumped when the stored shape changes incompatibly. */
const STATE_VERSION = 1

/**
 * The DSH home this process uses.
 * @param {NodeJS.ProcessEnv} [env] environment override, for tests.
 * @returns {string} absolute home directory.
 */
export function dshHomeDir(env = process.env) {
  const fromEnv = typeof env.DSH_HOME === 'string' && env.DSH_HOME.trim().length > 0
    ? env.DSH_HOME.trim()
    : undefined
  return fromEnv ?? join(homedir(), '.dsh')
}

/** A blank state, also the shape every reader can rely on. */
export function emptyState() {
  return {
    version: STATE_VERSION,
    appliedDigest: undefined,
    appliedAt: undefined,
    lastPushAt: undefined,
    lastPullAt: undefined,
    lastApply: undefined,
    lastError: undefined,
    consecutiveFailures: 0,
    autoPaused: false,
    pending: [],
  }
}

function normalizeState(value) {
  const base = emptyState()
  if (typeof value !== 'object' || value === null) return base
  return {
    ...base,
    ...(typeof value.appliedDigest === 'string' ? { appliedDigest: value.appliedDigest } : {}),
    ...(typeof value.appliedAt === 'string' ? { appliedAt: value.appliedAt } : {}),
    ...(typeof value.lastPushAt === 'string' ? { lastPushAt: value.lastPushAt } : {}),
    ...(typeof value.lastPullAt === 'string' ? { lastPullAt: value.lastPullAt } : {}),
    ...(typeof value.lastApply === 'object' && value.lastApply !== null ? { lastApply: value.lastApply } : {}),
    ...(typeof value.lastError === 'string' ? { lastError: value.lastError } : {}),
    consecutiveFailures: Number.isInteger(value.consecutiveFailures) ? value.consecutiveFailures : 0,
    autoPaused: value.autoPaused === true,
    pending: Array.isArray(value.pending)
      ? value.pending
        .filter(item => typeof item?.id === 'string' && typeof item?.moduleName === 'string'
          && typeof item?.config === 'object' && item.config !== null)
        .map(item => ({ id: item.id, moduleName: item.moduleName, config: item.config, addedAt: typeof item.addedAt === 'string' ? item.addedAt : undefined }))
      : [],
  }
}

/**
 * Create the on-disk state store.
 * @param {object} [options] store options.
 * @param {string} [options.dir] directory override, for tests.
 * @returns {object} `path`, `read` and `write`.
 */
export function createStateStore(options = {}) {
  const dir = typeof options.dir === 'string' && options.dir.length > 0
    ? options.dir
    : join(dshHomeDir(options.env), 'cloud-sync')
  const path = join(dir, 'state.json')
  let cache

  return {
    dir,
    path,

    /**
     * Read the state, falling back to a blank one when the file is absent or unreadable.
     * @param {boolean} [fresh] bypass the in-process cache.
     * @returns {Promise<object>} the state.
     */
    async read(fresh = false) {
      if (cache !== undefined && !fresh) return cache
      try {
        const parsed = JSON.parse(await readFile(path, 'utf8'))
        cache = normalizeState(parsed)
      } catch {
        cache = emptyState()
      }
      return cache
    },

    /**
     * Merge a patch into the state and persist it atomically.
     * @param {object|((current: object) => object)} patch fields to merge, or a merge function.
     * @returns {Promise<object>} the new state.
     */
    async write(patch) {
      const current = await this.read(true)
      const next = normalizeState(typeof patch === 'function' ? patch(current) : { ...current, ...patch })
      await mkdir(dir, { recursive: true, mode: 0o700 })
      const temporary = `${path}.${process.pid}.tmp`
      await writeFile(temporary, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 })
      await rename(temporary, path)
      cache = next
      return next
    },
  }
}
