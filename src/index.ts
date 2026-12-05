/**
 * @selkomark/docstore: documents kept as JSON objects in a blob store (S3, R2, a folder on disk,
 * memory), written so that concurrent writers never lose each other's changes.
 *
 * The S3 adapter is in `@selkomark/docstore/s3`, so the core needs no AWS library; the test kit
 * (`storeConformance`, stores that are slow, fail or count) is in `@selkomark/docstore/testing`.
 */
export {
  MemoryStore,
  collect,
  type BlobStore,
  type ByteStore,
  type GetBytesResult,
  type GetResult,
  type Listed,
  type PutCondition,
  type PutResult,
} from './store.js'
export { CannotDecode, deriveKey, encodedStore, storeAgain, type Encoding } from './encoded.js'
export { DiskStore } from './disk.js'
export { DocCache, memoryOf } from './cache.js'
export { Documents, WritingStopped, guardWrites, type MayWrite, type Versioned, type Written, type Wrote } from './documents.js'
export { journalEngine, named, type Folded, type Journal, type JournalConfig, type JournalDoc, type JournalSession, type JournalType, type JournalView, type Target } from './journal.js'
export { checkStorage } from './check.js'
export { createDocstore, type Docstore, type DocstoreConfig } from './docstore.js'
export { measured, timedStore, type Kind, type StorageTiming } from './timed.js'
export { SAFE_ID, ownerKind, type Owner } from './owner.js'
