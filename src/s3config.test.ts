import { describe, expect, it } from 'vitest'
import { checkStorage } from './check.js'
import { s3FromEnv as storageFromEnv } from './s3config.js'
import { classifyS3Error } from './s3.js'
import { MemoryStore, type BlobStore } from './store.js'

describe('storage settings', () => {
  it('is off without a bucket', () => {
    expect(storageFromEnv({})).toBeNull()
  })

  it('AWS: no endpoint, EU region by default, SDK credential chain', () => {
    const s = storageFromEnv({ S3_BUCKET: 'b' })!
    expect(s.client).toMatchObject({ region: 'eu-north-1', forcePathStyle: false, requestChecksumCalculation: 'WHEN_SUPPORTED' })
    expect(s.client.endpoint).toBeUndefined()
    expect(s.client.credentials).toBeUndefined()
    expect(storageFromEnv({ S3_BUCKET: 'b', AWS_REGION: 'eu-central-1' })!.client.region).toBe('eu-central-1')
  })

  it('Sevalla / Cloudflare R2: region "auto", own keys, conservative checksums', () => {
    const s = storageFromEnv({
      S3_BUCKET: 'lingo',
      S3_ENDPOINT: 'https://abc123.r2.cloudflarestorage.com',
      S3_ACCESS_KEY_ID: 'id',
      S3_SECRET_ACCESS_KEY: 'secret',
    })!
    expect(s.client).toMatchObject({
      endpoint: 'https://abc123.r2.cloudflarestorage.com',
      region: 'auto',
      forcePathStyle: true,
      requestChecksumCalculation: 'WHEN_REQUIRED',
      credentials: { accessKeyId: 'id', secretAccessKey: 'secret' },
    })
    expect(s.describe).toBe('bucket "lingo" at abc123.r2.cloudflarestorage.com (region auto)')
    expect(s.describe).not.toContain('secret')
  })

  it('lets every provider-specific setting be overridden', () => {
    const s = storageFromEnv({
      S3_BUCKET: 'b',
      S3_ENDPOINT: 'https://s3.eu-central-003.backblazeb2.com',
      S3_REGION: 'eu-central-003',
      S3_FORCE_PATH_STYLE: 'false',
      S3_CHECKSUMS: 'when_supported',
      S3_PREFIX: 'staging/',
    })!
    expect(s.client).toMatchObject({ region: 'eu-central-003', forcePathStyle: false, requestChecksumCalculation: 'WHEN_SUPPORTED' })
    expect(s.prefix).toBe('staging/')
  })

  it('rejects half-set keys and unknown options', () => {
    expect(() => storageFromEnv({ S3_BUCKET: 'b', S3_ACCESS_KEY_ID: 'id' })).toThrow(/both/)
    expect(() => storageFromEnv({ S3_BUCKET: 'b', S3_CHECKSUMS: 'sometimes' })).toThrow()
  })
})

describe('provider errors', () => {
  it('understands different ways of saying the same thing', () => {
    expect(classifyS3Error({ $metadata: { httpStatusCode: 412 } })).toBe('conflict')
    expect(classifyS3Error({ name: 'PreconditionFailed', $metadata: { httpStatusCode: 400 } })).toBe('conflict')
    expect(classifyS3Error({ $metadata: { httpStatusCode: 409 } })).toBe('conflict')
    expect(classifyS3Error({ name: 'NoSuchKey' })).toBe('missing')
    expect(classifyS3Error({ $metadata: { httpStatusCode: 304 } })).toBe('not-modified')
    expect(classifyS3Error({ $metadata: { httpStatusCode: 500 } })).toBeNull()
  })
})

describe('startup check', () => {
  it('passes for a store that enforces conditional uploads, and cleans up', async () => {
    const store = new MemoryStore()
    expect(await checkStorage(store)).toEqual([])
    expect(store.objects.size).toBe(0)
  })

  it('refuses a provider that silently ignores the conditions', async () => {
    const ignoring: BlobStore = new MemoryStore()
    const put = ignoring.put.bind(ignoring)
    ignoring.put = (key, body) => put(key, body) // drops the condition, like a non-compliant provider
    await expect(checkStorage(ignoring)).rejects.toThrow(/does not refuse to overwrite/)
  })

  it('warns when downloads are never "not modified" (works, but slower)', async () => {
    const store = new MemoryStore()
    const get = store.get.bind(store)
    store.get = (key) => get(key)
    expect(await checkStorage(store)).toEqual([expect.stringMatching(/every read transfers the whole document/)])
  })
})
