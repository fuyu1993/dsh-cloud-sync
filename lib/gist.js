/*
 * Minimal GitHub Gist transport for dsh-cloud-sync.
 *
 * Only three operations are needed: read one file of one gist, create a gist,
 * and replace that file. The REST API is reached with the user's own token
 * (a fine-grained token with `gist` scope), so no GitHub App and no extra
 * package is involved.
 *
 * @module dsh-cloud-sync/gist
 */

/** The public REST endpoint; a GitHub Enterprise host is accepted through `apiBaseUrl`. */
export const DEFAULT_API_BASE = 'https://api.github.com'

/** A failed GitHub call, carrying the HTTP status and GitHub's own message. */
export class GistError extends Error {
  constructor(message, { status, detail, gistId } = {}) {
    super(message)
    this.name = 'GistError'
    this.status = status
    this.detail = detail
    this.gistId = gistId
  }
}

function trimBase(base) {
  const value = typeof base === 'string' && base.trim().length > 0 ? base.trim() : DEFAULT_API_BASE
  return value.replace(/\/+$/, '')
}

/** Pick a human explanation for a GitHub status, keeping GitHub's own text when it has one. */
function explain(status, detail) {
  if (status === 401) return 'GitHub rejected the token (401). Create a fine-grained token with the "Gists" permission, or check that it has not expired.'
  if (status === 403) {
    return `GitHub denied the request (403)${detail === undefined ? '' : `: ${detail}`}. A token without the "gist" scope is the usual cause.`
  }
  if (status === 404) return 'No such gist (404). Check the gist id, and that the token belongs to the account that owns this private gist.'
  if (status === 422) return `GitHub rejected the request body (422)${detail === undefined ? '' : `: ${detail}`}.`
  return `GitHub request failed (${status})${detail === undefined ? '' : `: ${detail}`}`
}

/**
 * Create a Gist client bound to one token.
 * @param {object} options client options.
 * @param {string} options.token GitHub token; required.
 * @param {string} [options.apiBaseUrl] REST base, for GitHub Enterprise.
 * @param {string} [options.fileName] file inside the gist; defaults to `dsh-cloud-sync.json`.
 * @param {typeof fetch} [options.fetchImpl] fetch override, for tests.
 * @param {number} [options.timeoutMs] per-request timeout.
 * @returns {object} `read`, `write` and `describe`.
 */
export function createGistClient(options = {}) {
  const token = typeof options.token === 'string' ? options.token.trim() : ''
  if (token.length === 0) throw new Error('cloud-sync: a GitHub token is required')
  const apiBase = trimBase(options.apiBaseUrl)
  const fileName = typeof options.fileName === 'string' && options.fileName.trim().length > 0
    ? options.fileName.trim()
    : 'dsh-cloud-sync.json'
  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : 25_000

  if (typeof fetchImpl !== 'function') throw new Error('cloud-sync: this runtime has no fetch')

  async function request(method, path, body) {
    const url = `${apiBase}${path}`
    let response
    try {
      response = await fetchImpl(url, {
        method,
        cache: 'no-store',
        headers: {
          accept: 'application/vnd.github+json',
          authorization: `Bearer ${token}`,
          'x-github-api-version': '2022-11-28',
          'user-agent': 'dsh-cloud-sync',
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(timeoutMs),
      })
    } catch (error) {
      const reason = error instanceof Error && error.name === 'TimeoutError'
        ? `no answer within ${Math.round(timeoutMs / 1000)}s`
        : error instanceof Error ? error.message : String(error)
      throw new GistError(`cloud-sync: cannot reach ${apiBase} (${reason})`, { status: 0 })
    }

    const text = await response.text()
    let parsed
    try {
      parsed = text.length === 0 ? undefined : JSON.parse(text)
    } catch {
      parsed = undefined
    }
    if (!response.ok) {
      const detail = typeof parsed?.message === 'string' ? parsed.message : undefined
      throw new GistError(explain(response.status, detail), { status: response.status, detail })
    }
    return parsed
  }

  /** Read the file body, following the raw URL when GitHub truncates the inline copy. */
  async function fileContent(file) {
    if (file === undefined || file === null) return undefined
    if (typeof file.content === 'string' && file.content.length > 0 && file.truncated !== true) return file.content
    if (typeof file.raw_url !== 'string' || file.raw_url.length === 0) return file.content
    let response
    try {
      response = await fetchImpl(file.raw_url, {
        cache: 'no-store',
        headers: { authorization: `Bearer ${token}`, 'user-agent': 'dsh-cloud-sync' },
        signal: AbortSignal.timeout(timeoutMs),
      })
    } catch (error) {
      throw new GistError(`cloud-sync: cannot download the truncated gist file (${error instanceof Error ? error.message : String(error)})`, { status: 0 })
    }
    if (!response.ok) throw new GistError(`cloud-sync: cannot download the truncated gist file (${response.status})`, { status: response.status })
    return response.text()
  }

  return {
    apiBase,
    fileName,

    /**
     * Read this plugin's file from a gist.
     * @param {string} gistId the gist to read.
     * @returns {Promise<{gistId: string, content: string|undefined, updatedAt: string|undefined, description: string|undefined, htmlUrl: string|undefined}>} the file, if the gist still has it.
     */
    async read(gistId) {
      const id = String(gistId ?? '').trim()
      if (id.length === 0) throw new Error('cloud-sync: no gist id is configured')
      const gist = await request('GET', `/gists/${encodeURIComponent(id)}`)
      const file = gist?.files?.[fileName]
      return {
        gistId: typeof gist?.id === 'string' ? gist.id : id,
        content: await fileContent(file),
        updatedAt: typeof gist?.updated_at === 'string' ? gist.updated_at : undefined,
        description: typeof gist?.description === 'string' ? gist.description : undefined,
        htmlUrl: typeof gist?.html_url === 'string' ? gist.html_url : undefined,
        revision: typeof gist?.history?.[0]?.version === 'string' ? gist.history[0].version : undefined,
      }
    },

    /**
     * Create the gist, or replace this plugin's file inside an existing one.
     * @param {string|undefined} gistId existing gist; absent creates a new private gist.
     * @param {string} content file body to store.
     * @param {object} [meta] description for a newly created gist.
     * @returns {Promise<{gistId: string, htmlUrl: string|undefined, created: boolean}>} where it landed.
     */
    async write(gistId, content, meta = {}) {
      const id = String(gistId ?? '').trim()
      const files = { [fileName]: { content } }
      if (id.length > 0) {
        const gist = await request('PATCH', `/gists/${encodeURIComponent(id)}`, { files })
        return {
          gistId: typeof gist?.id === 'string' ? gist.id : id,
          htmlUrl: typeof gist?.html_url === 'string' ? gist.html_url : undefined,
          created: false,
        }
      }
      const gist = await request('POST', '/gists', {
        description: typeof meta.description === 'string' && meta.description.length > 0
          ? meta.description
          : 'DSH cloud sync snapshot (encrypted)',
        public: false,
        files,
      })
      const createdId = typeof gist?.id === 'string' ? gist.id : ''
      if (createdId.length === 0) throw new GistError('cloud-sync: GitHub created no gist id', { status: 0 })
      return { gistId: createdId, htmlUrl: typeof gist?.html_url === 'string' ? gist.html_url : undefined, created: true }
    },
  }
}
