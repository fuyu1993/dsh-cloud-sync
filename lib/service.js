/*
 * Orchestration for dsh-cloud-sync.
 *
 * Three DSH services do the profile work — `pluginManager` (what is installed,
 * what is enabled, install and upgrade), `configEditor` (the raw configuration
 * of every profile row, read and written through the Loader instead of by
 * rewriting the profile patch) and `credentials` (the GitHub token and the
 * passphrase, which are secrets and therefore never configuration).
 *
 * The service takes `ctx` so the tools, the loopback API and the automatic
 * start-up pass all call the same code.
 *
 * @module dsh-cloud-sync/service
 */

import { readFileSync } from 'node:fs'
import { hostname, platform } from 'node:os'
import { join } from 'node:path'

import { digestOf, decryptSnapshot, encryptSnapshot } from './crypto.js'
import { GistError, createGistClient } from './gist.js'
import { OUR_PACKAGE, buildSnapshot, compareSnapshots, describePlan, normalizeSnapshot, planHasWork } from './snapshot.js'
import { createStateStore } from './state.js'

/** Credential record this plugin owns; `<scope>/<id>` per the credential seam. */
export const CREDENTIAL_KEY = 'cloud-sync/default'

/** Configuration keys this plugin accepts, from its row or from the panel. */
const CONFIG_KEYS = new Set(['fileName', 'apiBaseUrl', 'gistId', 'autoApply', 'autoInstall', 'applyConfigs', 'autoPush'])

/** The defaults a fresh row starts from. */
export const DEFAULT_CONFIG = Object.freeze({
  fileName: 'dsh-cloud-sync.json',
  apiBaseUrl: 'https://api.github.com',
  gistId: '',
  autoApply: true,
  autoInstall: true,
  applyConfigs: true,
  autoPush: false,
})

/** After this many automatic failures in a row the automatic pass stays off until a manual success. */
const FAILURE_LIMIT = 2

function text(value) {
  return typeof value === 'string' ? value.trim() : ''
}

function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

/** Coerce a stored or patched config object into the accepted shape. */
export function normalizeConfig(input) {
  const source = typeof input === 'object' && input !== null ? input : {}
  const fileName = text(source.fileName)
  const apiBaseUrl = text(source.apiBaseUrl)
  return {
    fileName: fileName.length > 0 ? fileName : DEFAULT_CONFIG.fileName,
    apiBaseUrl: /^https?:\/\//i.test(apiBaseUrl) ? apiBaseUrl.replace(/\/+$/, '') : DEFAULT_CONFIG.apiBaseUrl,
    gistId: text(source.gistId),
    autoApply: source.autoApply !== false,
    autoInstall: source.autoInstall !== false,
    applyConfigs: source.applyConfigs !== false,
    autoPush: source.autoPush === true,
  }
}

/** Validate the non-secret settings a caller may write back to the plugin row. */
export function validateConfigPatch(patch) {
  if (typeof patch !== 'object' || patch === null || Array.isArray(patch)) {
    throw new Error('cloud-sync: a configuration patch must be an object')
  }
  const clean = {}
  for (const [key, value] of Object.entries(patch)) {
    if (!CONFIG_KEYS.has(key)) throw new Error(`cloud-sync: unknown configuration key "${key}"`)
    if (value === undefined) continue
    switch (key) {
      case 'fileName': {
        const fileName = text(value)
        if (fileName.length === 0 || /[\\/]/.test(fileName)) throw new Error('cloud-sync: fileName must be a plain file name')
        clean.fileName = fileName
        break
      }
      case 'apiBaseUrl': {
        const url = text(value)
        if (url.length === 0) { clean.apiBaseUrl = DEFAULT_CONFIG.apiBaseUrl; break }
        if (!/^https?:\/\/[^\s]+$/i.test(url)) throw new Error('cloud-sync: apiBaseUrl must be an http(s) URL')
        clean.apiBaseUrl = url.replace(/\/+$/, '')
        break
      }
      case 'gistId': {
        const gistId = text(value)
        if (gistId.length === 0) { clean.gistId = ''; break }
        if (!/^[A-Za-z0-9]{8,64}$/.test(gistId)) throw new Error('cloud-sync: gistId must be the alphanumeric id from the gist URL')
        clean.gistId = gistId
        break
      }
      default:
        clean[key] = value === true
    }
  }
  return clean
}

/**
 * Build the sync service.
 * @param {object} ctx a Cordis context (or a stand-in exposing `get`).
 * @param {object} [options] overrides, used by tests.
 * @param {object} [options.defaultConfig] row config supplied by the bundle patch.
 * @param {object} [options.stateStore] state store override.
 * @param {typeof fetch} [options.fetchImpl] fetch override for the Gist client.
 * @returns {object} the service surface used by tools, routes and start-up.
 */
export function createCloudSync(ctx, options = {}) {
  const stateStore = options.stateStore ?? createStateStore(options.stateOptions)
  const fetchImpl = options.fetchImpl
  let autoRunStarted = false

  function requireService(name) {
    const service = ctx.get(name)
    if (service === undefined || service === null) {
      throw new Error(`cloud-sync: the "${name}" service is not available in this profile`)
    }
    return service
  }

  function ourEntry() {
    const editor = ctx.get('configEditor')
    if (editor === undefined) return undefined
    return editor.entries().find(entry => entry?.options?.name === OUR_PACKAGE)
  }

  /** Effective settings: the plugin row wins over the defaults from this module. */
  function readConfig() {
    const rowConfig = ourEntry()?.options?.config
    const base = options.defaultConfig
    return normalizeConfig({ ...DEFAULT_CONFIG, ...(typeof base === 'object' && base !== null ? base : {}), ...(typeof rowConfig === 'object' && rowConfig !== null ? rowConfig : {}) })
  }

  async function readCredentials() {
    const credentials = ctx.get('credentials')
    if (credentials === undefined) return undefined
    const record = await credentials.readRecord(CREDENTIAL_KEY)
    if (record === undefined || record === null || record.kind !== 'grant') return undefined
    const payload = typeof record.payload === 'object' && record.payload !== null ? record.payload : {}
    const token = text(payload.token)
    const passphrase = typeof payload.passphrase === 'string' ? payload.passphrase : ''
    if (token.length === 0 && passphrase.length === 0) return undefined
    return { token, passphrase }
  }

  /**
   * Store the token and/or passphrase. An omitted field keeps its stored value,
   * so the panel can save a new token without asking for the passphrase again.
   * @param {{token?: string, passphrase?: string}} input secrets to store.
   * @returns {Promise<{token: boolean, passphrase: boolean}>} what is configured now, never the values.
   */
  async function saveCredentials(input) {
    const credentials = requireService('credentials')
    const current = await readCredentials()
    const token = input?.token === undefined ? current?.token : text(input.token)
    const passphrase = input?.passphrase === undefined ? current?.passphrase : (typeof input.passphrase === 'string' ? input.passphrase : '')

    if (token !== undefined && token.length > 0) {
      if (/\s/.test(token)) throw new Error('cloud-sync: the token contains whitespace — paste it without line breaks')
      if (token.length < 20) throw new Error('cloud-sync: that is too short to be a GitHub token')
    }
    if (passphrase !== undefined && passphrase.length > 0 && passphrase.length < 8) {
      throw new Error('cloud-sync: the passphrase must be at least 8 characters')
    }

    const payload = {
      ...(token === undefined || token.length === 0 ? {} : { token }),
      ...(passphrase === undefined || passphrase.length === 0 ? {} : { passphrase }),
      savedAt: new Date().toISOString(),
      savedBy: 'dsh-cloud-sync',
    }
    if (payload.token === undefined && payload.passphrase === undefined) {
      await credentials.deleteRecord(CREDENTIAL_KEY)
      return { token: false, passphrase: false }
    }
    await credentials.modifyRecord(CREDENTIAL_KEY, async () => ({ kind: 'grant', payload }))
    return { token: payload.token !== undefined, passphrase: payload.passphrase !== undefined }
  }

  /** Remove both secrets from this machine. */
  async function clearCredentials() {
    const credentials = requireService('credentials')
    await credentials.deleteRecord(CREDENTIAL_KEY)
    return { token: false, passphrase: false }
  }

  /** Facts about this machine, stored in the clear inside the snapshot. */
  function originFacts() {
    let dshVersion
    try {
      const installDir = process.env.DSH_INSTALL_DIR
      if (typeof installDir === 'string' && installDir.length > 0) {
        const manifest = JSON.parse(readFileSync(join(installDir, 'package.json'), 'utf8'))
        if (typeof manifest?.version === 'string') dshVersion = manifest.version
      }
    } catch {
      // The version is informational only.
    }
    return {
      host: hostname(),
      platform: platform(),
      profile: process.env.DSH_PROFILE,
      dshVersion,
    }
  }

  /** Live profile facts, both as raw service rows and as the snapshot payload. */
  async function collectLocal() {
    const manager = requireService('pluginManager')
    const editor = requireService('configEditor')
    const bundles = await manager.listBundles()
    const plugins = await manager.listPlugins()
    const configurations = editor.configuration()
    const entries = editor.entries().map(entry => ({
      id: entry.options.id,
      name: typeof entry.options.name === 'string' ? entry.options.name : '',
    }))
    const overrideById = new Map(configurations.map(row => [
      row.entry?.options?.id,
      typeof row.override === 'object' && row.override !== null ? row.override : {},
    ]))
    const enabledById = new Map(plugins.map(plugin => [plugin.patchId ?? plugin.entryId, plugin.enabled]))
    const rows = plugins.map(plugin => ({
      id: plugin.patchId ?? plugin.entryId,
      moduleName: typeof plugin.moduleName === 'string' ? plugin.moduleName : '',
      enabled: plugin.enabled === true,
    }))
    const snapshot = buildSnapshot({ bundles, rows: plugins, configurations, origin: originFacts() })
    return {
      bundles,
      plugins,
      rows,
      entries: entries.map(entry => ({
        ...entry,
        enabled: enabledById.get(entry.id) !== false,
        config: overrideById.get(entry.id) ?? {},
      })),
      configurations,
      snapshot,
      counts: snapshot.counts,
    }
  }

  function makeClient(config, credentials) {
    return createGistClient({
      token: credentials.token,
      apiBaseUrl: config.apiBaseUrl,
      fileName: config.fileName,
      ...(fetchImpl === undefined ? {} : { fetchImpl }),
    })
  }

  function assertReady(config, credentials, needs) {
    const missing = []
    if (needs.includes('token') && (credentials === undefined || credentials.token.length === 0)) missing.push('GitHub token')
    if (needs.includes('passphrase') && (credentials === undefined || credentials.passphrase.length === 0)) missing.push('passphrase')
    if (needs.includes('gistId') && config.gistId.length === 0) missing.push('gist id')
    if (missing.length > 0) {
      throw new Error(`cloud-sync: not configured yet — missing ${missing.join(', ')}. Open Plugins → DSH cloud sync, or call cloud_sync_configure first.`)
    }
  }

  /** A compact, secret-free description of the plugin's state. */
  async function status() {
    const config = readConfig()
    const credentials = await readCredentials()
    // A status read must show the file as it is now: another generation of this
    // plugin, or a restart, may have written it since this instance cached it.
    const state = await stateStore.read(true)
    let local
    let localError
    try {
      const collected = await collectLocal()
      local = collected.counts
    } catch (error) {
      localError = messageOf(error)
    }
    return {
      package: OUR_PACKAGE,
      config,
      credentials: {
        token: (credentials?.token?.length ?? 0) > 0,
        passphrase: (credentials?.passphrase?.length ?? 0) > 0,
      },
      ready: (credentials?.token?.length ?? 0) > 0 && (credentials?.passphrase?.length ?? 0) > 0 && config.gistId.length > 0,
      local,
      localError,
      state: {
        lastPushAt: state.lastPushAt,
        lastPullAt: state.lastPullAt,
        appliedAt: state.appliedAt,
        appliedDigest: state.appliedDigest === undefined ? undefined : state.appliedDigest.slice(0, 12),
        lastApply: state.lastApply,
        lastError: state.lastError,
        consecutiveFailures: state.consecutiveFailures,
        autoPaused: state.autoPaused,
        pending: state.pending.map(item => ({ id: item.id, moduleName: item.moduleName, addedAt: item.addedAt })),
      },
      statePath: stateStore.path,
    }
  }

  /** Encrypt the local profile and write it to the configured gist. */
  async function push(input = {}) {
    const config = readConfig()
    const credentials = await readCredentials()
    assertReady(config, credentials, ['token', 'passphrase'])
    const collected = await collectLocal()
    const envelope = await encryptSnapshot(collected.snapshot, credentials.passphrase, {
      file: config.fileName,
      counts: collected.counts,
      host: originFacts().host,
      note: typeof input.note === 'string' ? input.note : undefined,
    })
    const body = `${JSON.stringify(envelope, null, 2)}\n`
    const client = makeClient(config, credentials)
    const written = await client.write(config.gistId, body, {
      description: `DSH cloud sync snapshot — ${originFacts().host} — ${envelope.createdAt}`,
    })

    if (written.gistId !== config.gistId) {
      try {
        await patchConfig({ gistId: written.gistId })
      } catch (error) {
        throw new Error(`cloud-sync: the snapshot was uploaded to ${written.gistId}, but saving that id in the plugin configuration failed (${messageOf(error)}) — set the gist id by hand or push again`)
      }
    }

    const digest = digestOf(collected.snapshot)
    const pushedAt = new Date().toISOString()
    await stateStore.write({ lastPushAt: pushedAt, lastError: undefined, consecutiveFailures: 0 })
    return {
      gistId: written.gistId,
      htmlUrl: written.htmlUrl,
      created: written.created,
      pushedAt,
      digest,
      counts: collected.counts,
      bytes: Buffer.byteLength(body, 'utf8'),
      note: 'the snapshot is AES-256-GCM encrypted; the gist holds no readable configuration',
    }
  }

  /** Read the cloud snapshot, diff it against this profile, optionally apply it. */
  async function pull(input = {}) {
    const config = readConfig()
    const credentials = await readCredentials()
    assertReady(config, credentials, ['token', 'passphrase', 'gistId'])
    const client = makeClient(config, credentials)
    const file = await client.read(config.gistId)
    if (typeof file.content !== 'string' || file.content.trim().length === 0) {
      throw new Error(`cloud-sync: the gist has no "${config.fileName}" file yet — push a snapshot from the other machine first`)
    }
    let envelope
    try {
      envelope = JSON.parse(file.content)
    } catch {
      throw new Error(`cloud-sync: "${config.fileName}" in that gist is not valid JSON`)
    }
    const payload = await decryptSnapshot(envelope, credentials.passphrase)
    const remote = normalizeSnapshot(payload)
    const local = await collectLocal()
    const plan = compareSnapshots(remote, { bundles: local.bundles, entries: local.entries, rows: local.rows })
    const digest = digestOf(remote)
    const pulledAt = new Date().toISOString()
    await stateStore.write({ lastPullAt: pulledAt, lastError: undefined })

    const result = {
      pulledAt,
      digest,
      remote: {
        createdAt: remote.createdAt,
        origin: remote.origin,
        counts: remote.counts,
      },
      envelope: {
        createdAt: envelope.createdAt,
        updatedAt: file.updatedAt,
        bytes: Buffer.byteLength(file.content, 'utf8'),
      },
      plan,
      summary: describePlan(plan),
    }
    if (input.apply === true) {
      result.report = await applyPlan(plan, { source: 'pull' })
      result.applied = true
    }
    return result
  }

  /**
   * Execute a plan.
   * @param {object} plan a `compareSnapshots()` result.
   * @param {{source: 'auto'|'pull'|'pending', allowInstall?: boolean}} options who asked.
   * @returns {Promise<object>} what happened, per bucket.
   */
  async function applyPlan(plan, options = {}) {
    const manager = requireService('pluginManager')
    const editor = requireService('configEditor')
    const config = readConfig()
    const allowInstall = options.allowInstall !== false && config.autoInstall !== false
    const report = {
      source: options.source ?? 'pull',
      installed: [],
      updated: [],
      bundles: { enabled: [], disabled: [] },
      configs: [],
      pending: [],
      rows: [],
      skipped: [...plan.skipped],
      errors: [],
      restartRequired: false,
    }

    if (allowInstall) {
      for (const item of plan.install) {
        try {
          const result = await manager.installBundle(item.spec, { enabled: true })
          report.installed.push({ name: item.name, spec: item.spec, application: result?.application })
          if (result?.application === 'restart-required') report.restartRequired = true
          if (result?.application === 'failed') report.errors.push({ step: 'install', name: item.name, error: result?.error?.diagnostic ?? 'installation failed' })
        } catch (error) {
          report.errors.push({ step: 'install', name: item.name, error: messageOf(error) })
        }
      }
      for (const item of plan.update) {
        try {
          if (item.method === 'registry') {
            const result = await manager.updateBundle(item.name, item.to)
            if (result?.application === 'restart-required') report.restartRequired = true
            report.updated.push({ name: item.name, from: item.from, to: item.to, application: result?.application })
          } else {
            const result = await manager.installBundle(item.spec, { enabled: true })
            if (result?.application === 'restart-required') report.restartRequired = true
            report.updated.push({ name: item.name, from: item.from, to: item.to, application: result?.application })
          }
        } catch (error) {
          report.errors.push({ step: 'update', name: item.name, error: messageOf(error) })
        }
      }
    } else if (plan.install.length > 0 || plan.update.length > 0) {
      for (const item of [...plan.install, ...plan.update]) {
        report.skipped.push({ name: item.name, reason: 'installation is disabled by the plugin configuration (autoInstall: false)' })
      }
    }

    for (const name of plan.bundles.enable) {
      try {
        await manager.setBundleEnabled(name, true)
        report.bundles.enabled.push(name)
      } catch (error) {
        report.errors.push({ step: 'enable', name, error: messageOf(error) })
      }
    }
    for (const name of plan.bundles.disable) {
      try {
        await manager.setBundleEnabled(name, false)
        report.bundles.disabled.push(name)
      } catch (error) {
        report.errors.push({ step: 'disable', name, error: messageOf(error) })
      }
    }
    for (const row of plan.rows) {
      try {
        await manager.setPluginEnabled(row.id, row.enabled)
        report.rows.push({ id: row.id, enabled: row.enabled })
      } catch (error) {
        report.errors.push({ step: 'row', name: row.id, error: messageOf(error) })
      }
    }

    const pendingNow = []
    if (config.applyConfigs) {
      for (const item of plan.configs) {
        const entry = editor.entries().find(candidate => candidate.options.id === item.id)
        if (entry === undefined) {
          pendingNow.push({ id: item.id, moduleName: item.moduleName, config: item.config, addedAt: new Date().toISOString() })
          continue
        }
        try {
          await editor.edit(entry, () => item.config)
          report.configs.push({ id: item.id, viaName: item.viaName === true })
        } catch (error) {
          report.errors.push({ step: 'config', name: item.id, error: messageOf(error) })
        }
      }
      for (const item of plan.pending) {
        pendingNow.push({ id: item.id, moduleName: item.moduleName, config: item.config, addedAt: new Date().toISOString() })
      }
    } else {
      for (const item of [...plan.configs, ...plan.pending]) {
        report.skipped.push({ name: item.id, reason: 'configuration write is disabled (applyConfigs: false)' })
      }
    }
    report.pending = pendingNow.map(item => ({ id: item.id, moduleName: item.moduleName }))

    if (pendingNow.length > 0) {
      await stateStore.write(state => {
        const byId = new Map(state.pending.map(item => [item.id, item]))
        for (const item of pendingNow) byId.set(item.id, item)
        return { ...state, pending: [...byId.values()] }
      })
    }

    const appliedAt = new Date().toISOString()
    const applyState = {
      lastApply: {
        at: appliedAt,
        source: report.source,
        installed: report.installed.length,
        updated: report.updated.length,
        configs: report.configs.length,
        pending: report.pending.length,
        errors: report.errors.length,
      },
    }
    if (report.errors.length === 0) {
      applyState.consecutiveFailures = 0
      applyState.lastError = undefined
    }
    await stateStore.write(applyState)
    return report
  }

  /** Apply configuration rows whose plugin was missing when they arrived. */
  async function applyPending() {
    const editor = requireService('configEditor')
    const state = await stateStore.read(true)
    if (state.pending.length === 0) return { applied: [], still: [] }
    const entries = editor.entries().map(entry => ({ id: entry.options.id, name: typeof entry.options.name === 'string' ? entry.options.name : '', entry }))
    const applied = []
    const still = []
    for (const item of state.pending) {
      const match = entries.find(candidate => candidate.id === item.id)
        ?? (item.moduleName.length > 0 && entries.filter(candidate => candidate.name === item.moduleName).length === 1
          ? entries.find(candidate => candidate.name === item.moduleName)
          : undefined)
      if (match === undefined) {
        still.push(item)
        continue
      }
      try {
        const current = editor.configuration().find(row => row.entry?.options?.id === match.id)?.override ?? {}
        if (JSON.stringify(current) === JSON.stringify(item.config)) {
          applied.push(item.id)
          continue
        }
        await editor.edit(match.entry, () => item.config)
        applied.push(item.id)
      } catch (error) {
        still.push({ ...item, error: messageOf(error) })
      }
    }
    await stateStore.write({ pending: still })
    return { applied, still: still.map(item => ({ id: item.id, moduleName: item.moduleName })) }
  }

  /** Write non-secret settings back into this plugin's own row. */
  async function patchConfig(patch) {
    const editor = requireService('configEditor')
    const clean = validateConfigPatch(patch)
    const entry = editor.entries().find(candidate => candidate.options.name === OUR_PACKAGE)
    if (entry === undefined) throw new Error('cloud-sync: this plugin\'s own configuration row is missing from the profile')
    await editor.edit(entry, current => ({ ...(typeof current === 'object' && current !== null ? current : {}), ...clean }))
    return readConfig()
  }

  /** Clear the automatic-failure stop so the next start tries again. */
  async function resumeAutomation() {
    return stateStore.write({ autoPaused: false, consecutiveFailures: 0, lastError: undefined })
  }

  function noteFailure(error) {
    return stateStore.write(state => {
      const failures = state.consecutiveFailures + 1
      return {
        ...state,
        consecutiveFailures: failures,
        lastError: messageOf(error),
        autoPaused: state.autoPaused === true || failures >= FAILURE_LIMIT,
      }
    })
  }

  /**
   * The start-up pass: apply rows left pending, then diff the cloud snapshot
   * and apply it. Runs at most once per Host start.
   * @returns {Promise<object>} a description of what the pass did.
   */
  async function autoApply() {
    if (autoRunStarted) return { skipped: 'this process already ran the automatic pass' }
    autoRunStarted = true
    const config = readConfig()
    if (!config.autoApply) return { skipped: 'autoApply is off' }
    const credentials = await readCredentials()
    if ((credentials?.token?.length ?? 0) === 0 || (credentials?.passphrase?.length ?? 0) === 0) {
      return { skipped: 'the GitHub token or the passphrase is not stored on this machine yet' }
    }
    if (config.gistId.length === 0) return { skipped: 'no gist id is configured' }
    const state = await stateStore.read(true)
    if (state.autoPaused) return { skipped: 'paused after repeated failures — call cloud_sync_resume after fixing the cause' }

    const pendingResult = await applyPending()
    let pulled
    try {
      pulled = await pull({ apply: false })
    } catch (error) {
      const after = await noteFailure(error)
      return { skipped: 'pulling failed', error: messageOf(error), autoPaused: after.autoPaused }
    }
    if (pulled.digest === state.appliedDigest && !planHasWork(pulled.plan)) {
      await stateStore.write({ consecutiveFailures: 0, lastError: undefined })
      return { skipped: 'the cloud snapshot is already applied', digest: pulled.digest, pendingApplied: pendingResult.applied }
    }
    if (!planHasWork(pulled.plan)) {
      await stateStore.write({ appliedDigest: pulled.digest, appliedAt: new Date().toISOString(), consecutiveFailures: 0, lastError: undefined })
      return { skipped: 'nothing to change', digest: pulled.digest, pendingApplied: pendingResult.applied }
    }

    const report = await applyPlan(pulled.plan, { source: 'auto' })
    if (report.errors.length === 0) {
      await stateStore.write({ appliedDigest: pulled.digest, appliedAt: new Date().toISOString() })
    } else {
      await noteFailure(new Error(report.errors[0].error))
    }
    return { digest: pulled.digest, pendingApplied: pendingResult.applied, report }
  }

  return {
    package: OUR_PACKAGE,
    version: () => readPackageVersion(),
    stateStore,
    status,
    collectLocal,
    readConfig,
    readCredentials,
    saveCredentials,
    clearCredentials,
    patchConfig,
    push,
    pull,
    applyPlan,
    applyPending,
    autoApply,
    resumeAutomation,
  }
}

/** This package's own version, read once from its manifest. */
let packageVersion
function readPackageVersion() {
  if (packageVersion !== undefined) return packageVersion
  try {
    const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
    packageVersion = typeof manifest.version === 'string' ? manifest.version : 'unknown'
  } catch {
    packageVersion = 'unknown'
  }
  return packageVersion
}
