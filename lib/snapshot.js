/*
 * The snapshot model: what leaves this machine, what a cloud file must look
 * like to be accepted, and how a remote snapshot differs from the live
 * profile.
 *
 * Everything here is pure data in, plain objects out — no Cordis service and
 * no filesystem — so the comparison rules can be tested without a Harness.
 *
 * @module dsh-cloud-sync/snapshot
 */

/** This plugin's own package name; a snapshot never asks the other machine to install or configure itself. */
export const OUR_PACKAGE = '@fuyu1993/dsh-cloud-sync'

/** Bumped when the payload changes shape in a way older readers must refuse. */
export const SCHEMA_VERSION = 1

/** Snapshot kind tag, so an unrelated gist file is rejected instead of parsed. */
export const KIND = 'dsh-cloud-sync'

/** Refuse an implausible cloud file before doing any work with it. */
const LIMITS = Object.freeze({
  bundles: 2000,
  configs: 5000,
  rows: 5000,
  configJsonBytes: 512 * 1024,
})

/**
 * Whether an install spec names a location only the pushing machine has.
 * Such a spec is reported, never installed on the other machine.
 * @param {unknown} spec the pnpm spec.
 * @returns {boolean} true for `file:`, absolute, home-relative and bare relative paths.
 */
export function isLocalInstallSpec(spec) {
  if (typeof spec !== 'string') return false
  const value = spec.trim()
  if (value.length === 0) return false
  if (/^file:/i.test(value)) return true
  if (/^(?:\.{1,2}\/|\/|~\/)/.test(value)) return true
  // A Windows absolute path, e.g. C:\work\plugin.
  return /^[A-Za-z]:[\\/]/.test(value)
}

/**
 * The spec `installBundle` needs on another machine, when the profile's own
 * spec is not already one.
 * @param {{name: string, version?: string, source?: string, update?: string}} bundle a `BundleInfo` row.
 * @returns {string|undefined} the spec, or undefined when none can be derived.
 */
export function specForBundle(bundle) {
  const name = typeof bundle?.name === 'string' ? bundle.name : ''
  if (name.length === 0) return undefined
  // A registry dependency reinstalls exactly as `name@version`.
  if (bundle.update === 'registry' && typeof bundle.version === 'string' && bundle.version.length > 0) {
    return `${name}@${bundle.version}`
  }
  const source = typeof bundle.source === 'string' ? bundle.source.trim() : ''
  if (source.length > 0) return source
  if (typeof bundle.version === 'string' && bundle.version.length > 0) return `${name}@${bundle.version}`
  return undefined
}

/** Whether a module specifier belongs to a package (exactly, or through a subpath). */
function moduleBelongsTo(moduleName, packageName) {
  return moduleName === packageName || moduleName.startsWith(`${packageName}/`)
}

/** Structural equality for two JSON values, independent of key order. */
function sameJson(left, right) {
  return canonical(left) === canonical(right)
}

function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  if (value !== null && typeof value === 'object') {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`
  }
  return JSON.stringify(value ?? null)
}

/**
 * Assemble the payload that gets encrypted and uploaded.
 * @param {object} input collected profile facts.
 * @param {Array<object>} input.bundles `BundleInfo` rows from `pluginManager.listBundles()`.
 * @param {Array<object>} input.rows `PluginInfo` rows from `pluginManager.listPlugins()`.
 * @param {Array<object>} input.configurations `configEditor.configuration()` rows.
 * @param {object} [input.origin] facts about the pushing machine.
 * @param {Date} [input.now] clock override.
 * @returns {object} the snapshot payload.
 */
export function buildSnapshot({ bundles = [], rows = [], configurations = [], origin = {}, now = new Date() } = {}) {
  const exportedBundles = []
  const names = new Set()
  for (const bundle of bundles) {
    if (typeof bundle?.name !== 'string' || bundle.name.length === 0) continue
    if (bundle.name === OUR_PACKAGE) continue
    // Only dependencies this profile installed need installing elsewhere;
    // shipped bundles arrive with DSH itself.
    if (bundle.availability !== 'profile') continue
    const spec = specForBundle(bundle)
    if (spec === undefined) continue
    names.add(bundle.name)
    exportedBundles.push({
      name: bundle.name,
      ...(typeof bundle.version === 'string' ? { version: bundle.version } : {}),
      spec,
      enabled: bundle.enabled === true,
    })
  }

  // A disabled row is a user choice only inside a plugin the snapshot already
  // carries; a shipped bundle's row is disabled by the installation itself.
  const disabledRows = []
  const exportedNames = [...names]
  for (const row of rows) {
    if (row?.enabled !== false) continue
    const moduleName = typeof row.moduleName === 'string' ? row.moduleName : ''
    const id = row.patchId ?? row.entryId
    if (moduleName.length === 0 || typeof id !== 'string' || id.length === 0) continue
    if (!exportedNames.some(name => moduleBelongsTo(moduleName, name))) continue
    disabledRows.push({ id, moduleName })
  }

  const configs = []
  for (const row of configurations) {
    const entry = row?.entry
    const options = entry?.options ?? {}
    const id = typeof options.id === 'string' ? options.id : ''
    if (id.length === 0 || options.name === OUR_PACKAGE) continue
    const override = row?.override
    if (override === undefined || override === null || typeof override !== 'object') continue
    if (Array.isArray(override) || Object.keys(override).length === 0) continue
    configs.push({
      id,
      moduleName: typeof options.name === 'string' ? options.name : '',
      config: override,
    })
  }

  return {
    kind: KIND,
    schemaVersion: SCHEMA_VERSION,
    createdAt: now.toISOString(),
    origin: {
      host: typeof origin.host === 'string' ? origin.host : undefined,
      platform: typeof origin.platform === 'string' ? origin.platform : undefined,
      dshVersion: typeof origin.dshVersion === 'string' ? origin.dshVersion : undefined,
      profile: typeof origin.profile === 'string' ? origin.profile : undefined,
    },
    bundles: exportedBundles,
    disabledRows,
    configs,
    counts: { bundles: exportedBundles.length, disabledRows: disabledRows.length, configs: configs.length },
  }
}

function asArray(value, field) {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) throw new Error(`cloud-sync: snapshot field "${field}" is not an array`)
  return value
}

function asCount(value, limit, field) {
  if (value.length > limit) throw new Error(`cloud-sync: snapshot field "${field}" has ${value.length} entries (limit ${limit})`)
  return value
}

function asString(value, field) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`cloud-sync: snapshot field "${field}" must be a non-empty string`)
  }
  return value.trim()
}

/**
 * Validate a decrypted payload and keep only the fields this version understands.
 * @param {unknown} value payload read from the cloud file.
 * @returns {object} a normalized snapshot.
 */
export function normalizeSnapshot(value) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('cloud-sync: the decrypted snapshot is not an object')
  }
  if (value.kind !== KIND) {
    throw new Error(`cloud-sync: the decrypted payload is not a ${KIND} snapshot`)
  }
  if (value.schemaVersion !== SCHEMA_VERSION) {
    throw new Error(`cloud-sync: snapshot schema ${String(value.schemaVersion)} is not supported (this version reads ${SCHEMA_VERSION})`)
  }

  const bundles = asCount(asArray(value.bundles, 'bundles'), LIMITS.bundles, 'bundles').map((bundle, index) => {
    const name = asString(bundle?.name, `bundles[${index}].name`)
    const spec = asString(bundle?.spec, `bundles[${index}].spec`)
    return {
      name,
      spec,
      ...(typeof bundle?.version === 'string' && bundle.version.length > 0 ? { version: bundle.version } : {}),
      enabled: bundle?.enabled !== false,
    }
  })

  const disabledRows = asCount(asArray(value.disabledRows, 'disabledRows'), LIMITS.rows, 'disabledRows').map((row, index) => ({
    id: asString(row?.id, `disabledRows[${index}].id`),
    moduleName: asString(row?.moduleName, `disabledRows[${index}].moduleName`),
  }))

  const configs = asCount(asArray(value.configs, 'configs'), LIMITS.configs, 'configs').map((config, index) => {
    const id = asString(config?.id, `configs[${index}].id`)
    const raw = config?.config
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      throw new Error(`cloud-sync: snapshot field "configs[${index}].config" is not an object`)
    }
    if (JSON.stringify(raw).length > LIMITS.configJsonBytes) {
      throw new Error(`cloud-sync: snapshot config "${id}" exceeds ${LIMITS.configJsonBytes} bytes`)
    }
    const moduleName = typeof config?.moduleName === 'string' ? config.moduleName : ''
    return { id, moduleName, config: structuredClone(raw) }
  })

  return {
    kind: KIND,
    schemaVersion: SCHEMA_VERSION,
    createdAt: typeof value.createdAt === 'string' ? value.createdAt : undefined,
    origin: typeof value.origin === 'object' && value.origin !== null ? value.origin : {},
    bundles,
    disabledRows,
    configs,
    counts: {
      bundles: bundles.length,
      disabledRows: disabledRows.length,
      configs: configs.length,
    },
  }
}

/**
 * Resolve the live entry a remote config row addresses.
 * A row id is the primary key; a module name is the fallback when exactly one
 * live entry names that module, which is how a row that gained a different id
 * between DSH releases still finds its plugin.
 * @param {Array<{id: string, name: string}>} entries live `configEditor.entries()` rows.
 * @param {{id: string, moduleName: string}} wanted the remote row.
 * @returns {{entry: {id: string, name: string}, viaName: boolean}|undefined} the match.
 */
export function resolveEntry(entries, wanted) {
  const byId = entries.find(entry => entry.id === wanted.id)
  if (byId !== undefined) return { entry: byId, viaName: false }
  if (typeof wanted.moduleName !== 'string' || wanted.moduleName.length === 0) return undefined
  const candidates = entries.filter(entry => entry.name === wanted.moduleName)
  if (candidates.length !== 1) return undefined
  return { entry: candidates[0], viaName: candidates[0].id !== wanted.id }
}

/**
 * Diff a remote snapshot against live profile facts.
 * @param {object} remote a normalized snapshot.
 * @param {object} local live facts.
 * @param {Array<object>} local.bundles `listBundles()` rows.
 * @param {Array<{id: string, name: string, enabled: boolean}>} local.entries live entries.
 * @param {Array<{id: string, moduleName: string, enabled: boolean}>} local.rows live rows.
 * @returns {object} the plan, with every step in a separate bucket.
 */
export function compareSnapshots(remote, local) {
  const plan = {
    install: [],
    update: [],
    bundles: { enable: [], disable: [] },
    configs: [],
    unchanged: [],
    pending: [],
    rows: [],
    skipped: [],
  }

  const localBundles = new Map(local.bundles.map(bundle => [bundle.name, bundle]))

  for (const wanted of remote.bundles) {
    if (wanted.name === OUR_PACKAGE) continue
    const current = localBundles.get(wanted.name)
    if (current === undefined) {
      if (isLocalInstallSpec(wanted.spec)) {
        plan.skipped.push({ name: wanted.name, reason: 'the snapshot records a local path, which exists only on the pushing machine' })
        continue
      }
      plan.install.push({ name: wanted.name, spec: wanted.spec, version: wanted.version })
      continue
    }
    // A version difference is an upgrade on this machine; a local path here
    // cannot be compared, so the row is left alone.
    if (typeof wanted.version === 'string' && wanted.version.length > 0
      && typeof current.version === 'string' && current.version.length > 0
      && wanted.version !== current.version) {
      plan.update.push({
        name: wanted.name,
        from: current.version,
        to: wanted.version,
        spec: wanted.spec,
        method: current.update === 'registry' ? 'registry' : 'install',
      })
      continue
    }
    if (typeof current.enabled === 'boolean' && current.enabled !== wanted.enabled) {
      if (wanted.enabled) plan.bundles.enable.push(wanted.name)
      else plan.bundles.disable.push(wanted.name)
    }
  }

  for (const wanted of remote.configs) {
    const match = resolveEntry(local.entries, wanted)
    if (match === undefined) {
      plan.pending.push({
        id: wanted.id,
        moduleName: wanted.moduleName,
        config: wanted.config,
        reason: 'no live row has this id or module yet',
      })
      continue
    }
    // A row that already holds these exact values needs no write: rewriting it
    // would restart its plugin for nothing.
    if (sameJson(match.entry.config ?? {}, wanted.config)) {
      plan.unchanged.push({ id: match.entry.id, moduleName: match.entry.name })
      continue
    }
    plan.configs.push({
      id: match.entry.id,
      moduleName: match.entry.name,
      config: wanted.config,
      viaName: match.viaName,
    })
  }

  // Disablement travels one way: the snapshot lists rows the pushing machine
  // turned off, and this machine turns off only the ones it still runs.
  for (const wanted of remote.disabledRows) {
    const current = local.rows.find(row => row.id === wanted.id || (wanted.moduleName.length > 0 && row.moduleName === wanted.moduleName))
    if (current === undefined || current.enabled === false) continue
    plan.rows.push({ id: current.id, moduleName: current.moduleName, enabled: false })
  }

  return plan
}

/**
 * Whether a plan would change anything.
 * @param {object} plan a `compareSnapshots()` result.
 * @returns {boolean} true when at least one bucket has work.
 */
export function planHasWork(plan) {
  return plan.install.length > 0
    || plan.update.length > 0
    || plan.bundles.enable.length > 0
    || plan.bundles.disable.length > 0
    || plan.configs.length > 0
    || plan.rows.length > 0
}

/**
 * A short, log-safe description of a plan.
 * @param {object} plan a `compareSnapshots()` result.
 * @returns {string} one line per bucket.
 */
export function describePlan(plan) {
  const lines = []
  const brief = names => (names.length <= 6
    ? names.join(', ')
    : `${names.slice(0, 6).join(', ')} +${names.length - 6} more`)
  if (plan.install.length > 0) lines.push(`install ${plan.install.length}: ${plan.install.map(item => item.spec).join(', ')}`)
  if (plan.update.length > 0) lines.push(`update ${plan.update.length}: ${plan.update.map(item => `${item.name} ${item.from}→${item.to}`).join(', ')}`)
  if (plan.bundles.enable.length > 0) lines.push(`enable ${plan.bundles.enable.length}: ${plan.bundles.enable.join(', ')}`)
  if (plan.bundles.disable.length > 0) lines.push(`disable ${plan.bundles.disable.length}: ${plan.bundles.disable.join(', ')}`)
  if (plan.configs.length > 0) lines.push(`write ${plan.configs.length} config(s): ${brief(plan.configs.map(item => item.id))}`)
  if (plan.unchanged.length > 0) lines.push(`already current ${plan.unchanged.length}: ${brief(plan.unchanged.map(item => item.id))}`)
  if (plan.rows.length > 0) lines.push(`disable ${plan.rows.length} row(s): ${brief(plan.rows.map(item => item.id))}`)
  if (plan.pending.length > 0) lines.push(`pending ${plan.pending.length}: ${brief(plan.pending.map(item => item.id))}`)
  if (plan.skipped.length > 0) lines.push(`skipped ${plan.skipped.length}: ${brief(plan.skipped.map(item => item.name))}`)
  return lines.length === 0 ? 'nothing to change' : lines.join('\n')
}
