/*
 * Snapshot encryption for dsh-cloud-sync.
 *
 * A private gist is private, not secret: it is readable by anyone holding the
 * token, by every GitHub incident that leaks gist bodies, and by the token's
 * own scope. Plugin configuration routinely contains API keys, so the payload
 * leaves this machine only as an authenticated ciphertext, and the passphrase
 * that opens it is never part of the payload.
 *
 * scrypt (N=16384, r=8, p=1) stretches the passphrase, AES-256-GCM encrypts and
 * authenticates it, and a wrong passphrase fails the tag check instead of
 * yielding garbage JSON.
 *
 * @module dsh-cloud-sync/crypto
 */

import { createCipheriv, createDecipheriv, randomBytes, scrypt, timingSafeEqual, createHash } from 'node:crypto'
import { promisify } from 'node:util'

const scryptAsync = promisify(scrypt)

/** Envelope format tag written into every snapshot. */
export const FORMAT = 'dsh-cloud-sync/1'

/** The one algorithm this version writes and reads. */
export const ALGORITHM = 'scrypt+aes-256-gcm'

/** Key-derivation parameters; `maxmem` stays out of the envelope because it is a local guard. */
const KDF = Object.freeze({ N: 16384, r: 8, p: 1, keylen: 32, maxmem: 64 * 1024 * 1024 })

/** Bounds accepted from a stored envelope, so a hostile file cannot ask for an hour of scrypt. */
const KDF_LIMITS = Object.freeze({ N: [4096, 262144], r: [1, 32], p: [1, 16] })

const SALT_BYTES = 16
const IV_BYTES = 12
const TAG_BYTES = 16

function base64(value) {
  return (Buffer.isBuffer(value) ? value : Buffer.from(value)).toString('base64')
}

/**
 * Decode a base64 field whose length is not fixed.
 * @param {unknown} value stored field.
 * @param {string} field field name for the error message.
 * @returns {Buffer} decoded bytes.
 */
function decodeBytes(value, field) {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`cloud-sync: snapshot envelope has no "${field}"`)
  }
  return Buffer.from(value, 'base64')
}

/**
 * Decode a base64 field of an envelope.
 * @param {unknown} value stored field.
 * @param {string} field field name for the error message.
 * @param {number} expected exact byte length this field must have.
 * @returns {Buffer} decoded bytes.
 */
function decodeField(value, field, expected) {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`cloud-sync: snapshot envelope has no "${field}"`)
  }
  const bytes = Buffer.from(value, 'base64')
  if (bytes.length !== expected) {
    throw new Error(`cloud-sync: snapshot envelope "${field}" has the wrong length`)
  }
  return bytes
}

function assertPassphrase(passphrase) {
  if (typeof passphrase !== 'string' || passphrase.length < 8) {
    throw new Error('cloud-sync: the encryption passphrase must be at least 8 characters')
  }
  return passphrase.normalize('NFC')
}

function inRange(value, range, name) {
  if (!Number.isInteger(value) || value < range[0] || value > range[1]) {
    throw new Error(`cloud-sync: snapshot envelope "${name}" is out of range`)
  }
  return value
}

async function deriveKey(passphrase, salt, params) {
  return scryptAsync(passphrase, salt, params.keylen, {
    N: params.N,
    r: params.r,
    p: params.p,
    maxmem: KDF.maxmem,
  })
}

/** Constant-time comparison of two Buffers of equal length. */
function equalBytes(left, right) {
  return left.length === right.length && timingSafeEqual(left, right)
}

/**
 * Encrypt one JSON-serializable snapshot.
 * @param {unknown} payload the snapshot; must survive `JSON.stringify`.
 * @param {string} passphrase user-chosen passphrase, at least 8 characters.
 * @param {object} [meta] non-secret facts about the payload, stored in the clear.
 * @returns {Promise<object>} the envelope to upload.
 */
export async function encryptSnapshot(payload, passphrase, meta = {}) {
  const secret = assertPassphrase(passphrase)
  const salt = randomBytes(SALT_BYTES)
  const iv = randomBytes(IV_BYTES)

  let plaintext
  try {
    plaintext = Buffer.from(JSON.stringify(payload), 'utf8')
  } catch (error) {
    throw new Error(`cloud-sync: snapshot cannot be serialized (${error instanceof Error ? error.message : String(error)})`)
  }

  const key = await deriveKey(secret, salt, KDF)
  try {
    const cipher = createCipheriv('aes-256-gcm', key, iv)
    const data = Buffer.concat([cipher.update(plaintext), cipher.final()])
    return {
      format: FORMAT,
      alg: ALGORITHM,
      kdf: { salt: base64(salt), N: KDF.N, r: KDF.r, p: KDF.p, keylen: KDF.keylen },
      iv: base64(iv),
      tag: base64(cipher.getAuthTag()),
      data: base64(data),
      plaintextBytes: plaintext.length,
      createdAt: new Date().toISOString(),
      meta,
    }
  } finally {
    key.fill(0)
  }
}

/**
 * Decrypt and parse one snapshot envelope.
 * @param {unknown} envelope the parsed cloud file.
 * @param {string} passphrase the passphrase used when pushing.
 * @returns {Promise<unknown>} the payload the envelope carried.
 */
export async function decryptSnapshot(envelope, passphrase) {
  if (typeof envelope !== 'object' || envelope === null || Array.isArray(envelope)) {
    throw new Error('cloud-sync: the cloud file is not a snapshot envelope')
  }
  if (envelope.format !== FORMAT) {
    throw new Error(`cloud-sync: unsupported cloud file format "${String(envelope.format)}" (expected ${FORMAT})`)
  }
  if (envelope.alg !== ALGORITHM) {
    throw new Error(`cloud-sync: unsupported encryption "${String(envelope.alg)}" (expected ${ALGORITHM})`)
  }
  const secret = assertPassphrase(passphrase)

  const kdf = typeof envelope.kdf === 'object' && envelope.kdf !== null ? envelope.kdf : {}
  const params = {
    N: inRange(Number(kdf.N), KDF_LIMITS.N, 'N'),
    r: inRange(Number(kdf.r), KDF_LIMITS.r, 'r'),
    p: inRange(Number(kdf.p), KDF_LIMITS.p, 'p'),
    keylen: inRange(Number(kdf.keylen ?? KDF.keylen), [32, 32], 'keylen'),
  }
  const salt = decodeField(kdf.salt, 'kdf.salt', SALT_BYTES)
  const iv = decodeField(envelope.iv, 'iv', IV_BYTES)
  const tag = decodeField(envelope.tag, 'tag', TAG_BYTES)
  const data = decodeBytes(envelope.data, 'data')

  const key = await deriveKey(secret, salt, params)
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, iv)
    decipher.setAuthTag(tag)
    let plaintext
    try {
      plaintext = Buffer.concat([decipher.update(data), decipher.final()])
    } catch {
      throw new Error('cloud-sync: cannot decrypt the snapshot — wrong passphrase, or the cloud file was modified')
    }
    try {
      return JSON.parse(plaintext.toString('utf8'))
    } catch {
      throw new Error('cloud-sync: the decrypted snapshot is not valid JSON')
    }
  } finally {
    key.fill(0)
  }
}

/**
 * Stable digest of a snapshot, used to skip a re-apply of the same content.
 * @param {unknown} value any JSON-serializable value.
 * @returns {string} hex SHA-256 of its canonical JSON.
 */
export function digestOf(value) {
  return createHash('sha256').update(canonicalJson(value)).digest('hex')
}

/** JSON with sorted object keys, so the digest ignores key order. */
function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  if (value !== null && typeof value === 'object') {
    const keys = Object.keys(value).sort()
    return `{${keys.map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`
  }
  return JSON.stringify(value ?? null)
}

/** Exposed for tests: whether two envelopes differ in ciphertext. */
export function sameCiphertext(left, right) {
  if (typeof left?.data !== 'string' || typeof right?.data !== 'string') return false
  return equalBytes(Buffer.from(left.data, 'base64'), Buffer.from(right.data, 'base64'))
}
