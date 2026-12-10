/*
 * dsh-cloud-sync — Host half.
 *
 * Backs up this profile's installed plugin bundles, their configuration and
 * their disabled rows into one encrypted file in the user's private GitHub
 * Gist, and applies that file on another machine: missing bundles are
 * installed, configuration rows are written through the Loader, and rows whose
 * plugin only exists after a restart wait in a pending queue.
 *
 * Surface: five agent tools, a loopback API for the plugin panel, and one
 * automatic pass shortly after start-up.
 *
 * @module dsh-cloud-sync
 */

import { createCloudSync } from './lib/service.js'
import { routes as buildRoutes } from './ui.js'

export const name = 'cloud-sync'

/** Tools are the only hard dependency; the loopback API is added when a web host exists. */
export const inject = ['tools']

const text = value => [{ type: 'text', text: value }]

const objectSchema = (properties = {}, required = []) => ({
  type: 'object',
  additionalProperties: false,
  properties,
  ...(required.length === 0 ? {} : { required }),
})

/** Delay before the automatic pass, so start-up finishes first. */
const AUTO_APPLY_DELAY_MS = 2500

/**
 * A plugin row that reloads runs `apply` again in a new module generation, but
 * a route the previous generation registered may still be answering while that
 * happens. The live service therefore lives on the realm rather than in module
 * scope, so any surviving route answers with the newest instance instead of a
 * stale one.
 */
const LIVE_API = Symbol.for('dsh-cloud-sync/live-api')

function shortDigest(digest) {
  return typeof digest === 'string' ? digest.slice(0, 12) : '—'
}

function countLine(counts) {
  if (counts === undefined) return 'unknown'
  return `${counts.bundles} bundle(s), ${counts.configs} config row(s), ${counts.disabledRows} disabled row(s)`
}

export function apply(ctx, config = {}) {
  const api = createCloudSync(ctx, { defaultConfig: config })
  globalThis[LIVE_API] = api

  ctx.tools.register({
    name: 'cloud_sync_status',
    description: 'Report the DSH cloud-sync state: whether the GitHub token and passphrase are stored, which gist and file are configured, what this profile currently holds, the pending configuration queue, and the last push, pull and automatic apply.',
    parameters: objectSchema({}),
    output: {
      schema: objectSchema({
        ready: { type: 'boolean' },
        config: objectSchema({
          gistId: { type: 'string' },
          fileName: { type: 'string' },
          apiBaseUrl: { type: 'string' },
          autoApply: { type: 'boolean' },
          autoInstall: { type: 'boolean' },
          applyConfigs: { type: 'boolean' },
        }),
        credentials: objectSchema({ token: { type: 'boolean' }, passphrase: { type: 'boolean' } }),
        local: objectSchema({ bundles: { type: 'number' }, configs: { type: 'number' }, disabledRows: { type: 'number' } }),
        state: objectSchema({
          lastPushAt: { type: 'string' },
          lastPullAt: { type: 'string' },
          appliedAt: { type: 'string' },
          autoPaused: { type: 'boolean' },
          lastError: { type: 'string' },
        }),
      }),
      render: (_args, value) => {
        const lines = [
          `DSH cloud sync — ${value.ready ? 'ready' : 'not ready yet'}`,
          `gist: ${value.config.gistId.length === 0 ? '(not set yet)' : 'configured'} · file: ${value.config.fileName}`,
          `credentials: token ${value.credentials.token ? 'stored' : 'missing'} · passphrase ${value.credentials.passphrase ? 'stored' : 'missing'}`,
          `this profile: ${value.local === undefined ? 'unreadable' : countLine(value.local)}`,
          `automatic apply: ${value.config.autoApply ? 'on' : 'off'} · install missing bundles: ${value.config.autoInstall ? 'on' : 'off'}`,
        ]
        if (value.state.lastPushAt !== undefined) lines.push(`last upload: ${value.state.lastPushAt}`)
        if (value.state.lastPullAt !== undefined) lines.push(`last download: ${value.state.lastPullAt} (applied snapshot ${shortDigest(value.state.appliedAt)})`)
        if (value.state.pending !== undefined) lines.push(`pending configuration rows: ${value.state.pending.length}`)
        if (value.state.autoPaused === true) lines.push('automatic apply is PAUSED after repeated failures; call cloud_sync_configure with resume: true once fixed')
        if (value.state.lastError !== undefined) lines.push(`last error: ${value.state.lastError}`)
        return text(lines.join('\n'))
      },
    },
    async execute() {
      return api.status()
    },
  })

  ctx.tools.register({
    name: 'cloud_sync_push',
    description: 'Encrypt this profile\'s installed plugin bundles, their configuration rows and their disabled rows with the stored passphrase and upload the snapshot to the configured private GitHub Gist. The gist file is ciphertext; the token and passphrase are read from the credential store and are never part of the payload.',
    parameters: objectSchema({
      note: { type: 'string', description: 'Optional note stored in the envelope metadata, such as why this snapshot was taken.' },
    }),
    output: {
      schema: objectSchema({
        gistId: { type: 'string' },
        htmlUrl: { type: 'string' },
        created: { type: 'boolean' },
        pushedAt: { type: 'string' },
        bytes: { type: 'number' },
        counts: objectSchema({ bundles: { type: 'number' }, configs: { type: 'number' }, disabledRows: { type: 'number' } }),
      }),
      render: (_args, value) => text([
        `Uploaded ${value.created ? 'a new private gist' : 'the snapshot'} — ${value.bytes} bytes (${countLine(value.counts)}).`,
        `gist: ${value.gistId}${value.htmlUrl === undefined ? '' : ` — ${value.htmlUrl}`}`,
        `pushed at ${value.pushedAt}`,
      ].join('\n')),
    },
    timeoutMs: 180 * 1000,
    async execute(args) {
      return api.push({ note: args?.note })
    },
  })

  ctx.tools.register({
    name: 'cloud_sync_pull',
    description: 'Download and decrypt the cloud snapshot, then diff it against this machine: which bundles are missing or at another version, which configuration rows differ, which rows the other machine disabled, and which rows have no live plugin yet. With apply: true the plan is executed — bundles are installed, configuration is written through the Loader, and rows whose plugin needs a restart wait in the pending queue.',
    parameters: objectSchema({
      apply: { type: 'boolean', description: 'Execute the plan instead of only reporting it. Defaults to false.' },
    }),
    output: {
      schema: objectSchema({
        digest: { type: 'string' },
        summary: { type: 'string' },
        remote: objectSchema({
          createdAt: { type: 'string' },
          counts: objectSchema({ bundles: { type: 'number' }, configs: { type: 'number' }, disabledRows: { type: 'number' } }),
        }),
        plan: objectSchema({}),
        applied: { type: 'boolean' },
        report: objectSchema({}),
      }),
      render: (_args, value) => {
        const lines = [
          `Cloud snapshot from ${value.remote.createdAt ?? 'an unknown time'} — ${countLine(value.remote.counts)}`,
          `diff against this machine (${value.digest.slice(0, 12)}):`,
          value.summary,
        ]
        if (value.applied !== true) {
          if (value.summary !== 'nothing to change') lines.push('Nothing was changed. Call cloud_sync_pull with apply: true to execute this plan.')
          return text(lines.join('\n'))
        }
        const report = value.report ?? {}
        lines.push('', 'Applied:')
        lines.push(`  installed ${report.installed?.length ?? 0}, updated ${report.updated?.length ?? 0}, config rows written ${report.configs?.length ?? 0}, rows disabled ${report.rows?.length ?? 0}`)
        if ((report.pending?.length ?? 0) > 0) lines.push(`  ${report.pending.length} config row(s) wait for a restart: ${report.pending.map(item => item.id).join(', ')}`)
        if (report.restartRequired === true) lines.push('  restart DSH to load the bundles installed in this pass')
        for (const skipped of report.skipped ?? []) lines.push(`  skipped ${skipped.name}: ${skipped.reason}`)
        for (const error of report.errors ?? []) lines.push(`  failed ${error.step} ${error.name}: ${error.error}`)
        return text(lines.join('\n'))
      },
    },
    timeoutMs: 10 * 60 * 1000,
    async execute(args) {
      return api.pull({ apply: args?.apply === true })
    },
  })

  ctx.tools.register({
    name: 'cloud_sync_configure',
    description: 'Change the non-secret cloud-sync settings: the gist id, the file name inside it, the GitHub API base URL (for GitHub Enterprise), and whether start-up applies the cloud snapshot, installs missing bundles and writes configuration. The GitHub token and the passphrase are secrets and are entered only in the plugin panel, never through this tool. Pass resume: true to clear an automatic-apply pause and also apply configuration rows still waiting for a restart.',
    parameters: objectSchema({
      gistId: { type: 'string', description: 'Gist id from the gist URL; an empty string clears it.' },
      fileName: { type: 'string', description: 'File inside the gist, such as dsh-cloud-sync.json.' },
      apiBaseUrl: { type: 'string', description: 'GitHub REST base URL; defaults to https://api.github.com.' },
      autoApply: { type: 'boolean', description: 'Apply the cloud snapshot shortly after every start-up.' },
      autoInstall: { type: 'boolean', description: 'Allow the automatic pass to install and upgrade bundles.' },
      applyConfigs: { type: 'boolean', description: 'Allow the automatic pass to write configuration rows.' },
      resume: { type: 'boolean', description: 'Clear a pause caused by repeated failures and retry pending rows now.' },
    }),
    output: {
      schema: objectSchema({
        config: objectSchema({
          gistId: { type: 'string' },
          fileName: { type: 'string' },
          apiBaseUrl: { type: 'string' },
          autoApply: { type: 'boolean' },
          autoInstall: { type: 'boolean' },
          applyConfigs: { type: 'boolean' },
        }),
        pendingApplied: { type: 'array', items: { type: 'string' } },
      }),
      render: (_args, value) => {
        const lines = [
          `Settings now: gist ${value.config.gistId.length === 0 ? '(not set)' : value.config.gistId} · file ${value.config.fileName} · API ${value.config.apiBaseUrl}`,
          `automatic apply ${value.config.autoApply ? 'on' : 'off'} · install ${value.config.autoInstall ? 'on' : 'off'} · write configuration ${value.config.applyConfigs ? 'on' : 'off'}`,
        ]
        if ((value.pendingApplied?.length ?? 0) > 0) lines.push(`applied waiting configuration rows: ${value.pendingApplied.join(', ')}`)
        lines.push('The GitHub token and passphrase are set in the plugin panel (Plugins → DSH cloud sync), not through this tool.')
        return text(lines.join('\n'))
      },
    },
    async execute(args) {
      const patch = {}
      for (const key of ['gistId', 'fileName', 'apiBaseUrl', 'autoApply', 'autoInstall', 'applyConfigs']) {
        if (args?.[key] !== undefined) patch[key] = args[key]
      }
      const configNext = Object.keys(patch).length === 0 ? api.readConfig() : await api.patchConfig(patch)
      let pendingApplied = []
      if (args?.resume === true) {
        await api.resumeAutomation()
        const applied = await api.applyPending()
        pendingApplied = applied.applied
      }
      return { config: configNext, pendingApplied }
    },
  })

  ctx.tools.register({
    name: 'cloud_sync_apply_pending',
    description: 'Apply configuration rows that were waiting because their plugin was not installed at the time. New Loader rows appear only after DSH restarts, so call this after a restart when the automatic pass is off.',
    parameters: objectSchema({}),
    output: {
      schema: objectSchema({
        applied: { type: 'array', items: { type: 'string' } },
        still: { type: 'array', items: objectSchema({ id: { type: 'string' }, moduleName: { type: 'string' } }) },
      }),
      render: (_args, value) => text([
        value.applied.length === 0 ? 'No waiting configuration row was applied.' : `Applied ${value.applied.length} waiting configuration row(s): ${value.applied.join(', ')}`,
        ...(value.still.length === 0 ? [] : [`Still waiting for their plugin: ${value.still.map(item => item.id).join(', ')}`]),
      ].join('\n')),
    },
    async execute() {
      return api.applyPending()
    },
  })

  // The panel's API exists only where a browser host does.
  ctx.inject(['webServer'], scope => {
    scope.effect(() => {
      return registerRoutes(scope)
    })
  })

  // One automatic pass per start, after start-up has settled.
  ctx.inject(['pluginManager', 'configEditor', 'credentials'], scope => {
    scope.effect(() => {
      const timer = setTimeout(() => {
        api.autoApply().catch(error => {
          scope.logger?.('cloud-sync')?.warn?.(`automatic apply failed: ${error instanceof Error ? error.message : String(error)}`)
        })
      }, AUTO_APPLY_DELAY_MS)
      timer.unref?.()
      return () => clearTimeout(timer)
    })
  })
}

/**
 * Register the loopback routes the plugin panel calls.
 * @param {object} scope a context exposing `webServer`.
 * @param {object} api the sync service.
 * @returns {() => void} a disposer for every route.
 */
function registerRoutes(scope) {
  const webServer = scope.get('webServer')
  if (webServer === undefined || typeof webServer.register !== 'function') return () => {}
  const getApi = () => globalThis[LIVE_API]
  const disposers = []
  for (const route of buildRoutes(getApi)) {
    // One rejected route must not take the rest of the panel's API with it.
    try {
      disposers.push(webServer.register(route))
    } catch (error) {
      scope.logger?.('cloud-sync')?.warn?.(`cannot register ${route.path}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  return () => {
    for (const dispose of disposers.splice(0)) {
      try {
        dispose?.()
      } catch {
        // A route already gone is not a problem.
      }
    }
  }
}
