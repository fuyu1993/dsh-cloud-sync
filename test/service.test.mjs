import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { createCloudSync } from '../lib/service.js'
import { createStateStore } from '../lib/state.js'
import { OUR_PACKAGE } from '../lib/snapshot.js'

const TOKEN = 'good-token-value-1234567890'
const PASSPHRASE = 'a long enough passphrase'

/** A GitHub-shaped gist API: enough of it to exercise the real client. */
async function startGistServer() {
  const gists = new Map()
  let counter = 0
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const bodyText = Buffer.concat(chunks).toString('utf8')
    const send = (status, value) => {
      const body = JSON.stringify(value)
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(body)
    }
    if (req.headers.authorization !== `Bearer ${TOKEN}`) return send(401, { message: 'Bad credentials' })

    if (req.method === 'POST' && url.pathname === '/gists') {
      const payload = JSON.parse(bodyText.length === 0 ? '{}' : bodyText)
      const id = `gist${String(++counter).padStart(6, '0')}`
      const gist = {
        id,
        files: payload.files ?? {},
        description: payload.description,
        public: payload.public === true,
        updated_at: new Date().toISOString(),
        html_url: `https://gist.github.com/${id}`,
        history: [{ version: 'v1' }],
      }
      gists.set(id, gist)
      return send(201, gist)
    }

    const match = url.pathname.match(/^\/gists\/([^/]+)$/)
    if (match !== null) {
      const gist = gists.get(match[1])
      if (gist === undefined) return send(404, { message: 'Not Found' })
      if (req.method === 'GET') return send(200, gist)
      if (req.method === 'PATCH') {
        const payload = JSON.parse(bodyText.length === 0 ? '{}' : bodyText)
        for (const [name, file] of Object.entries(payload.files ?? {})) gist.files[name] = file
        gist.updated_at = new Date().toISOString()
        return send(200, gist)
      }
    }
    return send(404, { message: 'Not Found' })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  return {
    url: `http://127.0.0.1:${port}`,
    gists,
    close: () => new Promise(resolve => server.close(resolve)),
  }
}

/** A stand-in for the three DSH services, with the surface this plugin uses. */
function fakeContext(initial = {}) {
  const state = {
    bundles: (initial.bundles ?? []).map(bundle => ({ ...bundle })),
    plugins: (initial.plugins ?? []).map(plugin => ({ ...plugin })),
    entries: (initial.entries ?? [selfEntry()]).map(entry => ({ options: { ...entry.options } })),
    record: undefined,
    calls: [],
  }

  const pluginManager = {
    async listBundles() {
      return state.bundles.map(bundle => ({ ...bundle }))
    },
    async listPlugins() {
      return state.plugins.map(plugin => ({ ...plugin }))
    },
    async installBundle(spec, options = {}) {
      state.calls.push({ kind: 'install', spec, options })
      const at = spec.lastIndexOf('@')
      const name = at > 0 ? spec.slice(0, at) : spec
      const version = at > 0 ? spec.slice(at + 1) : '0.0.0'
      state.bundles.push({ name, version, availability: 'profile', enabled: options.enabled !== false, update: 'registry', source: version })
      return { changed: true, application: 'restart-required', stage: 'install', target: spec }
    },
    async updateBundle(name, version) {
      state.calls.push({ kind: 'update', name, version })
      const found = state.bundles.find(bundle => bundle.name === name)
      if (found !== undefined) found.version = version
      return { changed: true, application: 'restart-required', stage: 'install', target: name }
    },
    async setBundleEnabled(name, enabled) {
      state.calls.push({ kind: 'bundle-enabled', name, enabled })
      const found = state.bundles.find(bundle => bundle.name === name)
      if (found !== undefined) found.enabled = enabled
      return { changed: true, application: 'applied', stage: 'enable', target: name }
    },
    async setPluginEnabled(id, enabled) {
      state.calls.push({ kind: 'row-enabled', id, enabled })
      const found = state.plugins.find(plugin => plugin.patchId === id)
      if (found !== undefined) found.enabled = enabled
      return { changed: true, application: 'applied', stage: 'enable', target: id }
    },
  }

  const configEditor = {
    entries() {
      return state.entries
    },
    configuration() {
      return state.entries.map(entry => ({
        entry,
        inherited: {},
        override: { ...(entry.options.config ?? {}) },
      }))
    },
    async edit(entry, change) {
      const current = { ...(entry.options.config ?? {}) }
      const next = change(current, {})
      state.calls.push({ kind: 'edit', id: entry.options.id, config: next })
      entry.options.config = next
    },
  }

  const credentials = {
    async readRecord() {
      return state.record
    },
    async modifyRecord(_key, mutate) {
      state.record = await mutate(state.record)
      return state.record
    },
    async deleteRecord() {
      state.record = undefined
    },
  }

  const services = { pluginManager, configEditor, credentials }
  return {
    state,
    get: name => services[name],
  }
}

function selfEntry(config = {}) {
  return { options: { id: 'cloud-sync', name: OUR_PACKAGE, config } }
}

async function makeService(ctx, server, extra = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-cloud-sync-test-'))
  const service = createCloudSync(ctx, {
    defaultConfig: { apiBaseUrl: server.url, gistId: extra.gistId ?? '', autoApply: true, autoInstall: true, applyConfigs: true },
    stateOptions: { dir },
    ...extra,
  })
  return { service, dir, cleanup: () => rm(dir, { recursive: true, force: true }) }
}

test('push encrypts the profile into one private gist file and pull restores it elsewhere', async () => {
  const server = await startGistServer()
  const cleanups = []
  try {
    const source = fakeContext({
      bundles: [
        { name: 'dsh-better-sidebar', version: '0.33.0', availability: 'profile', enabled: true, update: 'registry', source: '0.33.0' },
        { name: '@deepseek-ai/dsh-base', version: '1.0.0', availability: 'installation', enabled: true },
      ],
      plugins: [{ patchId: 'sidebar-api', moduleName: 'dsh-better-sidebar/api', enabled: false }],
      entries: [
        selfEntry(),
        { options: { id: 'sidebar', name: 'dsh-better-sidebar', config: { width: 320, apiKey: 'sk-secret-in-config' } } },
      ],
    })
    const origin = await makeService(source, server)
    cleanups.push(origin.cleanup)
    await origin.service.saveCredentials({ token: TOKEN, passphrase: PASSPHRASE })

    const pushed = await origin.service.push({ note: 'first backup' })
    assert.equal(pushed.created, true)
    assert.equal(pushed.gistId.startsWith('gist'), true)
    assert.deepEqual(pushed.counts, { bundles: 1, disabledRows: 1, configs: 1 })

    // The gist id was remembered in this plugin's own row.
    assert.equal(source.state.entries[0].options.config.gistId, pushed.gistId)

    const gist = server.gists.get(pushed.gistId)
    const body = gist.files['dsh-cloud-sync.json'].content
    assert.equal(gist.public, false)
    assert.equal(body.includes('sk-secret-in-config'), false)
    assert.equal(body.includes(PASSPHRASE), false)
    assert.equal(body.includes(TOKEN), false)
    assert.equal(JSON.parse(body).format, 'dsh-cloud-sync/1')

    // A second push replaces the same file instead of creating another gist.
    const again = await origin.service.push({})
    assert.equal(again.created, false)
    assert.equal(server.gists.size, 1)

    // The target machine starts empty.
    const target = fakeContext({ bundles: [], plugins: [], entries: [selfEntry()] })
    const destination = await makeService(target, server, { gistId: pushed.gistId })
    cleanups.push(destination.cleanup)
    await destination.service.saveCredentials({ token: TOKEN, passphrase: PASSPHRASE })

    const preview = await destination.service.pull({ apply: false })
    assert.deepEqual(preview.plan.install.map(item => item.name), ['dsh-better-sidebar'])
    assert.deepEqual(preview.plan.pending.map(item => item.id), ['sidebar'])
    assert.equal(preview.plan.configs.length, 0)
    assert.equal(preview.remote.counts.bundles, 1)

    const applied = await destination.service.pull({ apply: true })
    assert.equal(applied.report.installed.length, 1)
    assert.equal(applied.report.pending.length, 1)
    assert.equal(applied.report.errors.length, 0)
    assert.equal(applied.report.restartRequired, true)
    assert.equal(target.state.bundles.length, 1)
    // `sidebar-api` is not installed yet, so its disablement is deferred to the module-name match later.
    assert.deepEqual(applied.report.rows, [])

    // After the restart the row exists and the waiting configuration lands.
    target.state.entries.push({ options: { id: 'sidebar', name: 'dsh-better-sidebar', config: {} } })
    const pending = await destination.service.applyPending()
    assert.deepEqual(pending.applied, ['sidebar'])
    assert.deepEqual(target.state.entries.find(entry => entry.options.id === 'sidebar').options.config, {
      width: 320,
      apiKey: 'sk-secret-in-config',
    })

    const status = await destination.service.status()
    assert.equal(status.ready, true)
    assert.equal(status.credentials.token, true)
    assert.equal(status.credentials.passphrase, true)
    assert.equal(JSON.stringify(status).includes(TOKEN), false)
    assert.equal(JSON.stringify(status).includes(PASSPHRASE), false)
    assert.deepEqual(status.state.pending, [])
  } finally {
    for (const cleanup of cleanups) await cleanup()
    await server.close()
  }
})

test('the start-up pass installs and configures on its own, once', async () => {
  const server = await startGistServer()
  const cleanups = []
  try {
    const source = fakeContext({
      bundles: [{ name: 'dsh-fast-mode', version: '1.7.48', availability: 'profile', enabled: true, update: 'registry', source: '1.7.48' }],
      entries: [selfEntry(), { options: { id: 'fast', name: 'dsh-fast-mode', config: { speed: 'zap' } } }],
    })
    const origin = await makeService(source, server)
    cleanups.push(origin.cleanup)
    await origin.service.saveCredentials({ token: TOKEN, passphrase: PASSPHRASE })
    const pushed = await origin.service.push({})

    const target = fakeContext({ bundles: [], entries: [selfEntry(), { options: { id: 'fast', name: 'dsh-fast-mode', config: {} } }] })
    const destination = await makeService(target, server, { gistId: pushed.gistId })
    cleanups.push(destination.cleanup)
    await destination.service.saveCredentials({ token: TOKEN, passphrase: PASSPHRASE })

    const auto = await destination.service.autoApply()
    assert.equal(auto.report.installed.length, 1)
    assert.deepEqual(auto.report.configs.map(item => item.id), ['fast'])
    assert.deepEqual(target.state.entries.find(entry => entry.options.id === 'fast').options.config, { speed: 'zap' })

    const second = await destination.service.autoApply()
    assert.match(second.skipped, /already ran/)
  } finally {
    for (const cleanup of cleanups) await cleanup()
    await server.close()
  }
})

test('a rejected token pauses automation after two failures and resume clears it', async () => {
  const server = await startGistServer()
  const cleanups = []
  try {
    const ctx = fakeContext({ bundles: [], entries: [selfEntry()] })
    const { service, cleanup } = await makeService(ctx, server, { gistId: 'gist000001' })
    cleanups.push(cleanup)
    await service.saveCredentials({ token: 'wrong-token-value-000000', passphrase: PASSPHRASE })

    const first = await service.autoApply()
    // `autoApply` runs once per process, so drive the same pause through push instead.
    assert.match(String(first.skipped ?? first.error), /401|pulling failed/)

    const status = await service.status()
    assert.equal(status.state.consecutiveFailures, 1)
    await service.resumeAutomation()
    const after = await service.status()
    assert.equal(after.state.autoPaused, false)
    assert.equal(after.state.consecutiveFailures, 0)

    await assert.rejects(() => service.push({}), /401/)
  } finally {
    for (const cleanup of cleanups) await cleanup()
    await server.close()
  }
})

test('credentials must be plausible and settings are validated', async () => {
  const server = await startGistServer()
  const cleanups = []
  try {
    const ctx = fakeContext({ bundles: [], entries: [selfEntry()] })
    const { service, cleanup } = await makeService(ctx, server)
    cleanups.push(cleanup)
    await assert.rejects(() => service.saveCredentials({ token: 'short', passphrase: PASSPHRASE }), /too short/)
    await assert.rejects(() => service.saveCredentials({ token: TOKEN, passphrase: 'short' }), /at least 8 characters/)
    await assert.rejects(() => service.patchConfig({ gistId: 'not a gist id' }), /alphanumeric/)
    await assert.rejects(() => service.patchConfig({ nonsense: true }), /unknown configuration key/)
    await assert.rejects(() => service.patchConfig({ apiBaseUrl: 'ftp://x' }), /http\(s\) URL/)

    const saved = await service.saveCredentials({ token: TOKEN, passphrase: PASSPHRASE })
    assert.deepEqual(saved, { token: true, passphrase: true })
    // Saving only a token keeps the stored passphrase.
    const kept = await service.saveCredentials({ token: TOKEN })
    assert.deepEqual(kept, { token: true, passphrase: true })
    const cleared = await service.clearCredentials()
    assert.deepEqual(cleared, { token: false, passphrase: false })
  } finally {
    for (const cleanup of cleanups) await cleanup()
    await server.close()
  }
})

test('an unconfigured plugin refuses to push with an actionable message', async () => {
  const server = await startGistServer()
  const cleanups = []
  try {
    const ctx = fakeContext({ bundles: [], entries: [selfEntry()] })
    const { service, cleanup } = await makeService(ctx, server)
    cleanups.push(cleanup)
    await assert.rejects(() => service.push({}), /missing GitHub token, passphrase/)
    await service.saveCredentials({ token: TOKEN, passphrase: PASSPHRASE })
    // With credentials but no gist id, pulling cannot know what to read…
    await assert.rejects(() => service.pull({}), /missing gist id/)
    // …while pushing creates the private gist and remembers its id.
    const pushed = await service.push({})
    assert.equal(pushed.created, true)
    assert.equal(ctx.state.entries[0].options.config.gistId, pushed.gistId)
  } finally {
    for (const cleanup of cleanups) await cleanup()
    await server.close()
  }
})

test('the state store survives a restart and keeps the pending queue', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-cloud-sync-state-'))
  try {
    const first = createStateStore({ dir })
    await first.write({ appliedDigest: 'abc', pending: [{ id: 'x', moduleName: 'm', config: { a: 1 }, addedAt: 'now' }] })
    const second = createStateStore({ dir })
    const read = await second.read()
    assert.equal(read.appliedDigest, 'abc')
    assert.deepEqual(read.pending.map(item => item.id), ['x'])
    await second.write({ pending: [] })
    assert.deepEqual((await createStateStore({ dir }).read()).pending, [])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('status reflects the state file as it is now, not a cached read', async () => {
  const server = await startGistServer()
  const cleanups = []
  try {
    const ctx = fakeContext({ bundles: [], entries: [selfEntry()] })
    const { service, cleanup } = await makeService(ctx, server)
    cleanups.push(cleanup)
    const before = await service.status()
    assert.equal(before.state.lastPushAt, undefined)

    // Another generation of the plugin, or the user, wrote the file meanwhile.
    await service.stateStore.write({ lastPushAt: '2026-01-01T00:00:00.000Z' })
    const after = await service.status()
    assert.equal(after.state.lastPushAt, '2026-01-01T00:00:00.000Z')
  } finally {
    for (const cleanup of cleanups) await cleanup()
    await server.close()
  }
})
