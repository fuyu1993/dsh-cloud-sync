import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import test from 'node:test'

const here = dirname(fileURLToPath(import.meta.url))
const source = readFileSync(join(here, '..', 'client.js'), 'utf8')

/** A React stub: enough for the factory's module body and one component call. */
function stubReact() {
  const state = []
  return {
    createElement: (type, props, ...children) => ({ type, props, children }),
    Fragment: 'Fragment',
    useState: initial => [initial, () => {}],
    useReducer: (reducer, initial) => [initial, () => {}],
    useEffect: () => {},
    useLayoutEffect: () => {},
    useMemo: factory => factory(),
    useCallback: fn => fn,
    useRef: value => ({ current: value }),
    useSyncExternalStore: (_subscribe, snapshot) => snapshot(),
    state,
  }
}

/** Load the browser half in a sandbox that captures its module registration. */
function loadModule() {
  let registration
  const window = {
    __ModuleLoader__: {
      load: value => {
        registration = value
      },
    },
  }
  const sandbox = { window, navigator: { language: 'zh-CN' }, fetch: async () => ({ ok: true, json: async () => ({}) }) }
  // The module is a plain script that registers itself through `window`.
  const run = new Function('window', 'navigator', 'fetch', source)
  run(sandbox.window, sandbox.navigator, sandbox.fetch)
  return { registration, React: stubReact() }
}

test('the client half registers on the bundle configuration page', () => {
  const { registration } = loadModule()
  assert.equal(registration.id, '@fuyu1993/dsh-cloud-sync')
  const module = registration.factory(name => {
    if (name === 'react') return stubReact()
    throw new Error(`unexpected module ${name}`)
  })
  assert.deepEqual(module.inject, ['slots'])

  const registered = []
  const ctx = {
    slots: {
      inject: (name, install) => {
        assert.equal(name, 'plugins.bundle.config')
        install()
      },
      register: (options, component) => {
        registered.push({ options, component })
      },
    },
    effect: () => {},
    get: () => undefined,
  }
  module.apply(ctx)
  assert.equal(registered.length, 1)
  assert.equal(registered[0].options.name, 'plugins.bundle.config')
  assert.equal(registered[0].options.key, '@fuyu1993/dsh-cloud-sync')
  assert.equal(typeof registered[0].component, 'function')
})

test('the component renders its first paint without throwing', () => {
  const { registration, React } = loadModule()
  const module = registration.factory(() => React)
  let component
  module.apply({
    slots: { inject: (_name, install) => install(), register: (_options, value) => { component = value } },
    effect: () => {},
    get: () => undefined,
  })
  const tree = component({ view: 'page' })
  const texts = []
  const types = []
  const walk = node => {
    if (node === undefined || node === null || node === false) return
    if (Array.isArray(node)) {
      for (const child of node) walk(child)
      return
    }
    if (typeof node === 'object' && node.type !== undefined) {
      types.push(node.type)
      if (typeof node.type === 'function') {
        walk(node.type(node.props ?? {}))
        return
      }
      walk(node.children)
      return
    }
    if (typeof node === 'string') texts.push(node)
  }
  walk(tree)
  assert.ok(types.includes('div'), 'the panel renders a container element')
  assert.ok(texts.some(item => item.length > 0))
  // No rendered text may be the string form of an undefined field.
  assert.equal(texts.some(item => item === 'undefined' || item.includes('undefined')), false)
})

test('every copy key the component uses exists in both languages', () => {
  const used = new Set()
  for (const match of source.matchAll(/copy\.([A-Za-z0-9_]+)/g)) used.add(match[1])
  assert.ok(used.size > 20)
  // Every key the component reads must be declared once per language.
  for (const key of used) {
    const occurrences = [...source.matchAll(new RegExp(`\\b${key}:`, 'g'))].length
    assert.ok(occurrences >= 2, `copy.${key} is missing from one language dictionary`)
  }
})
