import assert from 'node:assert/strict'
import test from 'node:test'

import { routes } from '../ui.js'

/** A response double that records what the handler wrote. */
function fakeResponse() {
  return {
    statusCode: undefined,
    body: undefined,
    writeHead(status) {
      this.statusCode = status
    },
    end(body) {
      this.body = JSON.parse(body)
    },
  }
}

const fakeRequest = (method = 'GET') => ({
  method,
  url: '/api/cloud-sync/state',
  headers: { host: '127.0.0.1:1' },
  socket: { remoteAddress: '127.0.0.1' },
  [Symbol.asyncIterator]: async function* empty() {},
})

test('a surviving route answers with the newest plugin instance', async () => {
  const table = routes(() => globalThis[Symbol.for('dsh-cloud-sync/test-api')])
  const stateRoute = table.find(route => route.path === '/api/cloud-sync/state')
  assert.equal(stateRoute.kind, 'exact')

  globalThis[Symbol.for('dsh-cloud-sync/test-api')] = { status: async () => ({ generation: 1 }) }
  const first = fakeResponse()
  await stateRoute.handler(fakeRequest(), first)
  assert.equal(first.statusCode, 200)
  assert.deepEqual(first.body, { generation: 1 })

  // A reload replaces the service; the route that is already registered must
  // not keep serving the old one.
  globalThis[Symbol.for('dsh-cloud-sync/test-api')] = { status: async () => ({ generation: 2 }) }
  const second = fakeResponse()
  await stateRoute.handler(fakeRequest(), second)
  assert.deepEqual(second.body, { generation: 2 })
})

test('a route without a live instance reports it instead of crashing', async () => {
  const table = routes(() => undefined)
  const stateRoute = table.find(route => route.path === '/api/cloud-sync/state')
  const response = fakeResponse()
  await stateRoute.handler(fakeRequest(), response)
  assert.equal(response.statusCode, 500)
  assert.match(response.body.error, /reloading/)
})

test('non-loopback callers and wrong methods are refused', async () => {
  const table = routes(() => ({ status: async () => ({ ok: true }) }))
  const stateRoute = table.find(route => route.path === '/api/cloud-sync/state')

  const remote = fakeResponse()
  await stateRoute.handler({ ...fakeRequest(), socket: { remoteAddress: '10.0.0.7' } }, remote)
  assert.equal(remote.statusCode, 403)

  const wrongMethod = fakeResponse()
  await stateRoute.handler(fakeRequest('POST'), wrongMethod)
  assert.equal(wrongMethod.statusCode, 405)
})

test('a cross-site write is refused before its body is read', async () => {
  const table = routes(() => ({ push: async () => ({ ok: true }) }))
  const pushRoute = table.find(route => route.path === '/api/cloud-sync/push')
  const response = fakeResponse()
  await pushRoute.handler({
    ...fakeRequest('POST'),
    headers: { host: '127.0.0.1:1', 'content-type': 'application/json', 'sec-fetch-site': 'cross-site' },
  }, response)
  assert.equal(response.statusCode, 403)
})
