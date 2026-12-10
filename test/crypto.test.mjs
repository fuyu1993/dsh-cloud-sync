import assert from 'node:assert/strict'
import test from 'node:test'

import { FORMAT, decryptSnapshot, digestOf, encryptSnapshot } from '../lib/crypto.js'

const PASSPHRASE = 'correct horse battery staple'

test('a snapshot survives an encrypt/decrypt round trip', async () => {
  const payload = { kind: 'dsh-cloud-sync', schemaVersion: 1, configs: [{ id: 'a', config: { token: 'sk-live-123' } }] }
  const envelope = await encryptSnapshot(payload, PASSPHRASE, { counts: { bundles: 0 } })

  assert.equal(envelope.format, FORMAT)
  assert.equal(envelope.alg, 'scrypt+aes-256-gcm')
  assert.equal(envelope.kdf.N, 16384)
  assert.ok(envelope.plaintextBytes > 0)
  assert.deepEqual(await decryptSnapshot(envelope, PASSPHRASE), payload)
})

test('the ciphertext carries no plaintext secret', async () => {
  const envelope = await encryptSnapshot({ config: { apiKey: 'sk-very-secret-value' } }, PASSPHRASE)
  const body = JSON.stringify(envelope)
  assert.equal(body.includes('sk-very-secret-value'), false)
  assert.equal(Buffer.from(envelope.data, 'base64').toString('utf8').includes('sk-very-secret-value'), false)
})

test('a wrong passphrase fails instead of returning garbage', async () => {
  const envelope = await encryptSnapshot({ kind: 'x' }, PASSPHRASE)
  await assert.rejects(() => decryptSnapshot(envelope, 'another passphrase'), /wrong passphrase/)
})

test('a modified ciphertext fails authentication', async () => {
  const envelope = await encryptSnapshot({ kind: 'x', value: 1 }, PASSPHRASE)
  const bytes = Buffer.from(envelope.data, 'base64')
  bytes[0] ^= 0xff
  await assert.rejects(() => decryptSnapshot({ ...envelope, data: bytes.toString('base64') }, PASSPHRASE), /wrong passphrase|modified/)
})

test('two encryptions of the same payload differ', async () => {
  const first = await encryptSnapshot({ kind: 'x' }, PASSPHRASE)
  const second = await encryptSnapshot({ kind: 'x' }, PASSPHRASE)
  assert.notEqual(first.data, second.data)
  assert.notEqual(first.kdf.salt, second.kdf.salt)
})

test('short passphrases and foreign formats are refused', async () => {
  await assert.rejects(() => encryptSnapshot({}, 'short'), /at least 8 characters/)
  await assert.rejects(() => decryptSnapshot({ format: 'other/1' }, PASSPHRASE), /unsupported cloud file format/)
  await assert.rejects(() => decryptSnapshot('not an envelope', PASSPHRASE), /not a snapshot envelope/)
})

test('absurd key-derivation parameters are refused before scrypt runs', async () => {
  const envelope = await encryptSnapshot({ kind: 'x' }, PASSPHRASE)
  await assert.rejects(
    () => decryptSnapshot({ ...envelope, kdf: { ...envelope.kdf, N: 1 << 30 } }, PASSPHRASE),
    /out of range/,
  )
})

test('the digest ignores key order but notices content', () => {
  assert.equal(digestOf({ a: 1, b: [2, 3] }), digestOf({ b: [2, 3], a: 1 }))
  assert.notEqual(digestOf({ a: 1 }), digestOf({ a: 2 }))
})
