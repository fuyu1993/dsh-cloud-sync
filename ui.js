/*
 * dsh-cloud-sync — the loopback API the plugin panel calls.
 *
 * Every route answers on 127.0.0.1 only and every write requires a same-origin
 * JSON request, so a web page the user happens to have open cannot push their
 * profile or read back a token. The token and passphrase travel one way: this
 * API accepts them, stores them as a credential record, and never returns them
 * — only whether they exist.
 *
 * @module dsh-cloud-sync/ui
 */

const MAX_BODY = 32 * 1024

/** Only the local machine may reach these endpoints. */
function isLoopback(req) {
  const address = req.socket?.remoteAddress ?? ''
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1'
}

/** Same-origin writes only: reject a cross-site POST before reading its body. */
function sameOrigin(req) {
  if (String(req.headers['sec-fetch-site'] ?? '').toLowerCase() === 'cross-site') return false
  const origin = req.headers.origin
  if (typeof origin !== 'string' || origin.length === 0 || origin === 'null') return true
  let scheme
  let host
  try {
    const parsed = new URL(origin)
    scheme = parsed.protocol
    host = parsed.hostname.replace(/^\[|\]$/g, '')
  } catch {
    return false
  }
  if (scheme !== 'http:' && scheme !== 'https:') {
    const requestHost = String(req.headers.host ?? '').replace(/:\d+$/, '').replace(/^\[|\]$/g, '')
    return requestHost === '127.0.0.1' || requestHost === 'localhost' || requestHost === '::1'
  }
  return host === '127.0.0.1' || host === 'localhost' || host === '::1'
}

function json(res, status, value) {
  const body = JSON.stringify(value)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  })
  res.end(body)
}

async function readJson(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > MAX_BODY) throw new Error('request body is too large')
    chunks.push(chunk)
  }
  if (size === 0) return {}
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw new Error('invalid JSON body')
  }
}

function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Build one route that guards transport rules, reads a JSON body and reports
 * its outcome without ever echoing a secret.
 * @param {string} path exact path.
 * @param {'GET'|'POST'|'DELETE'} method accepted method.
 * @param {(body: object) => Promise<unknown>} handler work to perform.
 * @returns {object} a `webServer.register()` route.
 */
function route(path, method, handler) {
  return {
    kind: 'exact',
    path,
    handler: async (req, res) => {
      if (!isLoopback(req)) return json(res, 403, { error: 'forbidden: loopback only' })
      if (req.method !== method) return json(res, 405, { error: 'method not allowed' })
      let body = {}
      if (method !== 'GET') {
        if (!sameOrigin(req)) return json(res, 403, { error: 'forbidden: same-origin JSON writes only' })
        if (!String(req.headers['content-type'] ?? '').toLowerCase().startsWith('application/json')) {
          return json(res, 415, { error: 'content-type must be application/json' })
        }
        try {
          body = await readJson(req)
        } catch (error) {
          return json(res, 400, { error: messageOf(error) })
        }
        if (typeof body !== 'object' || body === null || Array.isArray(body)) {
          return json(res, 400, { error: 'a JSON object body is required' })
        }
      }
      try {
        return json(res, 200, await handler(body))
      } catch (error) {
        return json(res, 500, { error: messageOf(error) })
      }
    },
  }
}

/**
 * The plugin's route table.
 * @param {() => object} getApi resolves the live sync service at request time, so
 * a reloaded plugin generation keeps the routes that are already registered.
 * @returns {Array<object>} routes for `webServer.register()`.
 */
export function routes(getApi) {
  const api = () => {
    const live = getApi()
    if (live === undefined || live === null) throw new Error('cloud-sync: the plugin is reloading — try again in a moment')
    return live
  }
  return [
    route('/api/cloud-sync/state', 'GET', async () => api().status()),

    // Which build is serving this page: useful in a bug report, and the one
    // path whose presence proves the running plugin registered its routes.
    route('/api/cloud-sync/version', 'GET', async () => api().version()),

    route('/api/cloud-sync/config', 'POST', async body => ({
      config: await api().patchConfig(body),
      status: await api().status(),
    })),

    route('/api/cloud-sync/credentials', 'POST', async body => {
      const stored = await api().saveCredentials({ token: body.token, passphrase: body.passphrase })
      return { credentials: stored, status: await api().status() }
    }),

    // A distinct path: the web server keys routes by path, so one path cannot
    // hold two methods.
    route('/api/cloud-sync/credentials/clear', 'POST', async () => {
      const stored = await api().clearCredentials()
      return { credentials: stored, status: await api().status() }
    }),

    route('/api/cloud-sync/push', 'POST', async body => {
      const result = await api().push({ note: typeof body.note === 'string' ? body.note : undefined })
      return { result, status: await api().status() }
    }),

    route('/api/cloud-sync/pull', 'POST', async body => {
      const result = await api().pull({ apply: body.apply === true })
      return { result, status: await api().status() }
    }),

    route('/api/cloud-sync/pending', 'POST', async () => {
      const result = await api().applyPending()
      return { result, status: await api().status() }
    }),

    route('/api/cloud-sync/resume', 'POST', async () => {
      await api().resumeAutomation()
      const result = await api().applyPending()
      return { result, status: await api().status() }
    }),
  ]
}
