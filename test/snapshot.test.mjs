import assert from 'node:assert/strict'
import test from 'node:test'

import {
  OUR_PACKAGE,
  buildSnapshot,
  compareSnapshots,
  describePlan,
  isLocalInstallSpec,
  normalizeSnapshot,
  planHasWork,
  resolveEntry,
  specForBundle,
} from '../lib/snapshot.js'

const bundle = (name, extra = {}) => ({
  name,
  version: '1.0.0',
  availability: 'profile',
  enabled: true,
  update: 'registry',
  source: '1.0.0',
  rows: [],
  ...extra,
})

test('only profile-installed bundles travel, and never this plugin', () => {
  const snapshot = buildSnapshot({
    bundles: [
      bundle('dsh-better-sidebar'),
      bundle('@deepseek-ai/dsh-base', { availability: 'installation', update: undefined, source: undefined }),
      bundle(OUR_PACKAGE),
    ],
    rows: [],
    configurations: [],
  })
  assert.deepEqual(snapshot.bundles.map(item => item.name), ['dsh-better-sidebar'])
  assert.equal(snapshot.bundles[0].spec, 'dsh-better-sidebar@1.0.0')
  assert.equal(snapshot.counts.bundles, 1)
})

test('a git dependency keeps its own spec', () => {
  const spec = specForBundle({
    name: 'dsh-agy-mode',
    version: '0.7.1',
    availability: 'profile',
    update: 'git',
    source: 'git+https://github.com/fuyu1993/dsh-agy-mode.git#0123456789abcdef0123456789abcdef01234567',
  })
  assert.match(spec, /^git\+https:/)
  assert.equal(specForBundle({ name: 'x', availability: 'profile' }), undefined)
})

test('configuration overrides travel; an empty override does not', () => {
  const snapshot = buildSnapshot({
    bundles: [bundle('dsh-better-sidebar')],
    rows: [],
    configurations: [
      { entry: { options: { id: 'sidebar', name: 'dsh-better-sidebar' } }, inherited: {}, override: { width: 320 } },
      { entry: { options: { id: 'empty', name: 'dsh-other' } }, inherited: {}, override: {} },
      { entry: { options: { id: 'self', name: OUR_PACKAGE } }, inherited: {}, override: { gistId: 'abc' } },
    ],
  })
  assert.deepEqual(snapshot.configs.map(item => item.id), ['sidebar'])
  assert.deepEqual(snapshot.configs[0].config, { width: 320 })
})

test('a disabled row travels only inside an exported bundle', () => {
  const snapshot = buildSnapshot({
    bundles: [bundle('dsh-better-sidebar')],
    rows: [
      { patchId: 'sidebar-api', moduleName: 'dsh-better-sidebar/api', enabled: false },
      { patchId: 'shipped-row', moduleName: '@deepseek-ai/dsh-tool-web', enabled: false },
      { patchId: 'on', moduleName: 'dsh-better-sidebar/on', enabled: true },
    ],
    configurations: [],
  })
  assert.deepEqual(snapshot.disabledRows, [{ id: 'sidebar-api', moduleName: 'dsh-better-sidebar/api' }])
})

test('a remote snapshot installs what is missing, updates what differs and queues the rest', () => {
  const remote = normalizeSnapshot({
    kind: 'dsh-cloud-sync',
    schemaVersion: 1,
    bundles: [
      { name: 'dsh-better-sidebar', spec: 'dsh-better-sidebar@0.34.0', version: '0.34.0', enabled: true },
      { name: 'dsh-new', spec: 'dsh-new@2.0.0', version: '2.0.0', enabled: true },
      { name: 'dsh-here', spec: 'dsh-here@1.0.0', version: '1.0.0', enabled: false },
      { name: 'dsh-local', spec: 'file:/Users/me/plugin', version: '0.1.0', enabled: true },
    ],
    disabledRows: [{ id: 'row-a', moduleName: 'dsh-here/a' }],
    configs: [
      { id: 'entry-a', moduleName: 'pkg-a', config: { a: 1 } },
      { id: 'entry-b', moduleName: 'pkg-b', config: { b: 2 } },
    ],
  })
  const plan = compareSnapshots(remote, {
    bundles: [
      { name: 'dsh-better-sidebar', version: '0.33.0', enabled: true, update: 'registry' },
      { name: 'dsh-here', version: '1.0.0', enabled: true },
    ],
    entries: [{ id: 'entry-a', name: 'pkg-a' }],
    rows: [{ id: 'row-a', moduleName: 'dsh-here/a', enabled: true }],
  })

  assert.deepEqual(plan.install.map(item => item.name), ['dsh-new'])
  assert.deepEqual(plan.update.map(item => `${item.name}:${item.from}->${item.to}`), ['dsh-better-sidebar:0.33.0->0.34.0'])
  assert.deepEqual(plan.bundles.disable, ['dsh-here'])
  assert.deepEqual(plan.configs.map(item => item.id), ['entry-a'])
  assert.deepEqual(plan.pending.map(item => item.id), ['entry-b'])
  assert.deepEqual(plan.rows.map(item => item.id), ['row-a'])
  assert.deepEqual(plan.skipped.map(item => item.name), ['dsh-local'])
  assert.equal(planHasWork(plan), true)
  assert.match(describePlan(plan), /install 1/)
})

test('an empty plan says so', () => {
  const plan = compareSnapshots({ bundles: [], disabledRows: [], configs: [] }, { bundles: [], entries: [], rows: [] })
  assert.equal(planHasWork(plan), false)
  assert.equal(describePlan(plan), 'nothing to change')
})

test('a row that already holds the remote values is not rewritten', () => {
  const remote = normalizeSnapshot({
    kind: 'dsh-cloud-sync',
    schemaVersion: 1,
    bundles: [{ name: 'dsh-x', spec: 'dsh-x@1.0.0', version: '1.0.0' }],
    configs: [{ id: 'x', moduleName: 'dsh-x', config: { b: 2, a: 1 } }],
  })
  const plan = compareSnapshots(remote, {
    // Same values, different key order: no write, so no plugin restart.
    bundles: [{ name: 'dsh-x', version: '1.0.0', enabled: true }],
    entries: [{ id: 'x', name: 'dsh-x', config: { a: 1, b: 2 } }],
    rows: [],
  })
  assert.deepEqual(plan.configs, [])
  assert.deepEqual(plan.unchanged.map(item => item.id), ['x'])
  assert.equal(planHasWork(plan), false)
})

test('a row renamed between releases still finds its plugin by module', () => {
  const entries = [{ id: 'new-id', name: 'dsh-better-sidebar' }]
  assert.deepEqual(resolveEntry(entries, { id: 'old-id', moduleName: 'dsh-better-sidebar' }), {
    entry: entries[0],
    viaName: true,
  })
  assert.equal(resolveEntry(entries, { id: 'old-id', moduleName: 'other' }), undefined)
  // Ambiguity is not resolved by guessing.
  assert.equal(resolveEntry([{ id: 'a', name: 'same' }, { id: 'b', name: 'same' }], { id: 'x', moduleName: 'same' }), undefined)
})

test('local install specs are recognized', () => {
  for (const spec of ['file:/tmp/x', './x', '../x', '/Users/me/x', '~/x', 'C:\\work\\x']) {
    assert.equal(isLocalInstallSpec(spec), true, spec)
  }
  for (const spec of ['x@1.0.0', '@scope/x@1.0.0', 'github:user/repo', 'git+https://host/r.git#abc', 'https://host/x.tgz']) {
    assert.equal(isLocalInstallSpec(spec), false, spec)
  }
})

test('a cloud file for another schema is refused', () => {
  assert.throws(() => normalizeSnapshot({ kind: 'other', schemaVersion: 1 }), /not a dsh-cloud-sync snapshot/)
  assert.throws(() => normalizeSnapshot({ kind: 'dsh-cloud-sync', schemaVersion: 99 }), /is not supported/)
  assert.throws(() => normalizeSnapshot({ kind: 'dsh-cloud-sync', schemaVersion: 1, bundles: {} }), /not an array/)
})

test('a snapshot with no version keeps its content', () => {
  const snapshot = normalizeSnapshot({
    kind: 'dsh-cloud-sync',
    schemaVersion: 1,
    bundles: [{ name: 'dsh-x', spec: 'dsh-x@1.0.0' }],
    configs: [{ id: 'a', moduleName: 'm', config: { deep: { nested: [1, 2] } } }],
  })
  assert.equal(snapshot.bundles[0].enabled, true)
  assert.equal(snapshot.bundles[0].version, undefined)
  assert.deepEqual(snapshot.configs[0].config, { deep: { nested: [1, 2] } })
})
