import { randomBytes } from 'node:crypto'
import type { BlobStore } from './store.js'

/**
 * Everything here relies on the store refusing a write when the object changed since it was read
 * (`ifMatch`) or already exists (`ifNoneMatch: '*'`). A store that silently ignored these would let
 * writers overwrite each other, so check before serving anyone. Returns warnings for things that
 * work but less well. `folder` is where the check writes its one small object (removed afterwards).
 */
export async function checkStorage(store: BlobStore, folder = '_docstore/write-check/'): Promise<string[]> {
  const key = `${folder}${randomBytes(8).toString('hex')}.json`
  const warnings: string[] = []
  const fail = (what: string) =>
    new Error(
      `Your storage does not ${what}. Conditional writes (If-Match / If-None-Match on S3, generation preconditions on Google Cloud Storage) are needed ` +
        'so writers cannot overwrite each other; choose a storage that supports them (AWS S3, Cloudflare R2, MinIO and Google Cloud Storage do).',
    )
  try {
    const created = await store.put(key, '{"n":1}', { ifNoneMatch: '*' })
    if (!created.ok) throw fail('allow creating a new object with If-None-Match: *')
    if ((await store.put(key, '{"n":2}', { ifNoneMatch: '*' })).ok) throw fail('refuse to overwrite with If-None-Match: *')
    if ((await store.put(key, '{"n":3}', { ifMatch: '"0000000000000000"' })).ok) throw fail('refuse an upload with a stale If-Match')
    const updated = await store.put(key, '{"n":4}', { ifMatch: created.etag })
    if (!updated.ok) throw fail('accept an upload with the current If-Match')
    // The version just replaced: a real one, as a writer that read before the update would name.
    if ((await store.put(key, '{"n":5}', { ifMatch: created.etag })).ok) throw fail('refuse an upload naming the version that was just replaced')
    const read = await store.get(key, updated.etag)
    if (read.status === 'ok')
      warnings.push('The provider ignores If-None-Match on downloads, so every read transfers the whole document (slower, still correct).')
    const listed = await store.list(folder)
    if (!listed.some((o) => o.key === key))
      throw new Error('Listing did not return a just-written object; check the key prefix (S3_PREFIX for S3) and the permissions.')
  } catch (err) {
    const e = err as { name?: string; $metadata?: { httpStatusCode?: number }; message: string }
    if (e.$metadata?.httpStatusCode === 501 || e.name === 'NotImplemented')
      throw fail('support conditional uploads (it answered 501 Not Implemented)')
    throw err
  } finally {
    await store.delete(key).catch(() => {})
  }
  return warnings
}
