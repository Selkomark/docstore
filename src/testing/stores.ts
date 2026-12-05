import type { BlobStore, ByteStore } from '../store.js'

/** A call to the store. Both `list` and `listPages` are 'list', with the prefix as the key. */
export type Op = 'get' | 'put' | 'delete' | 'list'

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/**
 * `inner` with `enter` run before each call; what `enter` returns, if anything, is run after the
 * inner store has done the work.
 *
 * A listing is one call however many pages it has: `enter` runs once, when the first page is asked
 * for, not once per page. With something to run afterwards, `listPages` reads every page of the
 * inner store, runs it and only then hands the pages on (so a failure "after" gives the caller
 * nothing, as for `list`); without, pages are passed on as they come.
 */
/** A wrapped store takes bytes if the store inside does, so it can sit under `encodedStore`. */
export type Wrapped<S extends BlobStore> = S extends ByteStore ? ByteStore : BlobStore

function around<S extends BlobStore>(inner: S, enter: (op: Op, key: string) => Promise<(() => void) | void>): Wrapped<S> {
  const call = async <T>(op: Op, key: string, work: () => Promise<T>) => {
    const after = await enter(op, key)
    const result = await work()
    after?.()
    return result
  }
  const bytes = inner as Partial<ByteStore>
  const store: BlobStore & Partial<ByteStore> = {
    get: (key, ifNoneMatch) => call('get', key, () => inner.get(key, ifNoneMatch)),
    put: (key, body, condition) => call('put', key, () => inner.put(key, body, condition)),
    delete: (key) => call('delete', key, () => inner.delete(key)),
    list: (prefix) => call('list', prefix, () => inner.list(prefix)),
    async *listPages(prefix) {
      const after = await enter('list', prefix)
      if (!after) return yield* inner.listPages(prefix)
      const pages = []
      for await (const page of inner.listPages(prefix)) pages.push(page)
      after()
      yield* pages
    },
  }
  // Reading and writing bytes count, wait and fail as `get` and `put` do.
  if (bytes.getBytes && bytes.putBytes) {
    store.getBytes = (key, ifNoneMatch) => call('get', key, () => bytes.getBytes!(key, ifNoneMatch))
    store.putBytes = (key, body, condition) => call('put', key, () => bytes.putBytes!(key, body, condition))
  }
  return store as Wrapped<S>
}

/**
 * The same store, with each call waiting first: `delays` is the wait in ms per kind of call, or a
 * function giving it for a call. For tests of what happens while the store is slow (two requests
 * overlapping, a timeout). A listing waits once, before its first page.
 */
export function slowStore<S extends BlobStore>(
  inner: S,
  delays: { get?: number; put?: number; delete?: number; list?: number } | ((op: Op, key: string) => number),
): Wrapped<S> {
  return around(inner, async (op, key) => {
    const ms = typeof delays === 'function' ? delays(op, key) : (delays[op] ?? 0)
    if (ms > 0) await sleep(ms)
  })
}

/** What a `failingStore` throws, so a test can tell its failures from real ones. */
export class StoreFailure extends Error {
  constructor(
    readonly op: Op,
    readonly key: string,
    /** 'before': the store never saw the call. 'after': it did the work, and the answer was lost. */
    readonly when: 'before' | 'after',
  ) {
    super(`the store failed ${when} ${op} ${key} (a failure made by the test)`)
    this.name = 'StoreFailure'
  }
}

/**
 * The same store, failing the calls `fail` picks. 'before': the call throws without reaching the
 * inner store (the store is down). 'after': the inner store does the work and the caller still gets
 * an error (the reply was lost), which is the case code that retries has to get right. `fail` is
 * asked once per call, and once per listing: a failed `listPages` throws when its first page is
 * asked for, having yielded nothing.
 */
export function failingStore<S extends BlobStore>(inner: S, fail: (op: Op, key: string) => false | 'before' | 'after'): Wrapped<S> {
  return around(inner, async (op, key) => {
    const when = fail(op, key)
    if (when === 'before') throw new StoreFailure(op, key, when)
    if (when === 'after')
      return () => {
        throw new StoreFailure(op, key, when)
      }
  })
}

export interface StoreCalls {
  get: number
  put: number
  delete: number
  list: number
  /** Every call, in the order they were made. */
  all: { op: Op; key: string }[]
  /** Back to nothing counted. */
  reset(): void
}

/**
 * The same store, counting the calls made to it: to check that code asks the store as often as it
 * should and no more. A call is counted when it is made, whether or not it succeeds; a listing
 * counts as one `list`, however many pages it has, when its first page is asked for.
 */
export function countingStore<S extends BlobStore>(inner: S): { store: Wrapped<S>; calls: StoreCalls } {
  const calls: StoreCalls = {
    get: 0,
    put: 0,
    delete: 0,
    list: 0,
    all: [],
    reset() {
      calls.get = calls.put = calls.delete = calls.list = 0
      calls.all = []
    },
  }
  const store = around(inner, async (op, key) => {
    calls[op]++
    calls.all.push({ op, key })
  })
  return { store, calls }
}
