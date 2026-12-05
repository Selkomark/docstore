import { DocCache } from './cache.js'
import { checkStorage } from './check.js'
import { DiskStore } from './disk.js'
import { Documents } from './documents.js'
import { encodedStore, type Encoding } from './encoded.js'
import { journalEngine, type JournalConfig } from './journal.js'
import { MemoryStore, type BlobStore, type ByteStore } from './store.js'
import { timedStore } from './timed.js'

/**
 * Everything in one place: where the data lives, and which features are on. Each feature is off
 * unless asked for, and turning one on or off needs no change to the app's code or its data.
 */
export interface DocstoreConfig {
  /**
   * Where the data lives: `'memory'` (tests, trying things out), `{ disk: folder }` (one server
   * process), or a store: `new S3Store(...)` from `@selkomark/docstore/s3`, or your own.
   */
  storage: 'memory' | { disk: string } | BlobStore
  /**
   * This server's memory of the documents. Default: on, without a limit. `maxBytes`: the most it
   * may take (the least recently used are dropped). `false`: keep nothing; every read is a download.
   */
  cache?: false | { maxBytes?: number }
  /** Compress what is stored: `'zstd'`, `'gzip'` or `{ with, from }` (see `Encoding.compress`). */
  compress?: false | Encoding['compress']
  /** Encrypt what is stored (see `Encoding.encrypt`). */
  encrypt?: false | Encoding['encrypt']
  /** With `encrypt`: what to do with an object that is not encrypted (see `Encoding.unencrypted`). */
  unencrypted?: Encoding['unencrypted']
  /** The most an object may unpack to (see `Encoding.maxBytes`). */
  maxBytes?: number
  /** Count and time the storage calls of a request (`measured`). Default: off. */
  timing?: boolean
  /** The folder the start-up check writes in. Default `_docstore/write-check/`. */
  checkFolder?: string
}

const takesBytes = (store: BlobStore): store is ByteStore => typeof (store as Partial<ByteStore>).getBytes === 'function' && typeof (store as Partial<ByteStore>).putBytes === 'function'

/**
 * The library set up from one configuration:
 *
 *   const { documents } = createDocstore({ storage: { disk: './data' } })
 *
 * Gives `documents` (reading and writing), the `store` and `cache` under it, `check()` to run once
 * at start-up, `sweep(idleMs)` to drop documents not used for a while, and `journal(...)` for a
 * change journal on the same documents.
 */
export function createDocstore(config: DocstoreConfig) {
  const raw: BlobStore = config.storage === 'memory' ? new MemoryStore() : 'disk' in config.storage ? new DiskStore(config.storage.disk) : config.storage
  const compress = config.compress || undefined
  const encrypt = config.encrypt || undefined
  let store = raw
  // Through the encoding whenever the storage takes bytes, also with nothing turned on: what was
  // stored compressed stays readable after compression is turned off.
  if (takesBytes(raw)) store = encodedStore(raw, { compress, encrypt, unencrypted: config.unencrypted, maxBytes: config.maxBytes })
  else if (compress || encrypt) throw new Error('compress and encrypt need a storage that takes bytes (getBytes, putBytes): see docs/adapters.md')
  if (config.timing) store = timedStore(store)
  const cache = new DocCache(store, undefined, config.cache === false ? 0 : (config.cache?.maxBytes ?? Infinity))
  const documents = new Documents(cache)
  return {
    /** Reading and writing documents. */
    documents,
    cache,
    /** The store everything goes through, with the features that are on. */
    store,
    /** The storage itself, as it was given or made. */
    raw,
    /** Run once at start-up: throws if the storage does not refuse conflicting writes; resolves to warnings. */
    check: () => checkStorage(raw, config.checkFolder),
    /** Drop the documents nobody has used for this long from this server's memory. */
    sweep: (idleMs: number) => cache.sweep(idleMs),
    /** A change journal on these documents (docs/journal.md). */
    journal: <O, E>(journal: Omit<JournalConfig<O, E>, 'documents'>) => journalEngine<O, E>({ ...journal, documents }),
  }
}

export type Docstore = ReturnType<typeof createDocstore>
