import { AsyncLocalStorage } from 'node:async_hooks'
import type { BlobStore, GetResult, Listed, PutCondition, PutResult } from './store.js'

/** What one request has asked of the store so far. Numbers only: no key or user is ever kept. */
interface Tally {
  calls: number
  /** Calls running right now. */
  inFlight: number
  /** When the number in flight last rose from zero. */
  since: number
  /** Time during which at least one call was running, up to the last moment none was. */
  busyMs: number
  /** Per kind of call: how many ended, and their durations added up (overlapping calls each count in full). */
  kinds: Record<Kind, { calls: number; ms: number }>
}

/** Reads (get), writes (put, delete) and listings. */
export type Kind = 'read' | 'write' | 'list'
const noKinds = (): Tally['kinds'] => ({ read: { calls: 0, ms: 0 }, write: { calls: 0, ms: 0 }, list: { calls: 0, ms: 0 } })

const current = new AsyncLocalStorage<Tally>()

function begin(t: Tally) {
  if (t.inFlight++ === 0) t.since = performance.now()
}
function end(t: Tally) {
  if (--t.inFlight === 0) t.busyMs += performance.now() - t.since
}

async function track<T>(t: Tally, kind: Kind, call: () => Promise<T>): Promise<T> {
  t.calls++
  begin(t)
  const began = performance.now()
  try {
    return await call()
  } finally {
    end(t)
    t.kinds[kind].calls++
    t.kinds[kind].ms += performance.now() - began
  }
}

export interface StorageTiming {
  /** Storage calls made: one per get, put, delete and list, one per page of a listing read in pages. */
  calls: number
  /** Time during which at least one of them was running; overlapping calls count once. */
  storeMs: number
  /** The whole run. */
  totalMs: number
  /** Per kind, the calls that ended and their durations added up: `ms / calls` is the average for one call. */
  kinds: Record<Kind, { calls: number; ms: number }>
}

/** Run one request's work, and say what it asked of the store (through `timedStore`) and how long that took. */
export async function measured(work: () => Promise<unknown>): Promise<StorageTiming> {
  const t: Tally = { calls: 0, inFlight: 0, since: 0, busyMs: 0, kinds: noKinds() }
  const start = performance.now()
  await current.run(t, work)
  const now = performance.now()
  // A call the request did not wait for is counted up to now.
  return { calls: t.calls, storeMs: t.busyMs + (t.inFlight > 0 ? now - t.since : 0), totalMs: now - start, kinds: t.kinds }
}

/**
 * The same store, with each call added to the tally of the request that made it. Calls made
 * outside a request (the daily clean-up, start-up) go straight through. Nothing is logged or stored.
 */
export function timedStore(inner: BlobStore): BlobStore {
  async function* listPages(prefix: string): AsyncGenerator<Listed[]> {
    const pages = inner.listPages(prefix)[Symbol.asyncIterator]()
    try {
      for (;;) {
        const t = current.getStore()
        if (t) begin(t)
        const began = performance.now()
        let step: IteratorResult<Listed[]>
        try {
          step = await pages.next()
        } finally {
          if (t) end(t)
        }
        if (step.done) return
        // Counted only when a page arrived: finding out there are no more costs no request.
        if (t) {
          t.calls++
          t.kinds.list.calls++
          t.kinds.list.ms += performance.now() - began
        }
        yield step.value
      }
    } finally {
      await pages.return?.()
    }
  }
  return {
    get(key: string, ifNoneMatch?: string): Promise<GetResult> {
      const t = current.getStore()
      return t ? track(t, 'read', () => inner.get(key, ifNoneMatch)) : inner.get(key, ifNoneMatch)
    },
    put(key: string, body: string, condition?: PutCondition): Promise<PutResult> {
      const t = current.getStore()
      return t ? track(t, 'write', () => inner.put(key, body, condition)) : inner.put(key, body, condition)
    },
    delete(key: string): Promise<void> {
      const t = current.getStore()
      return t ? track(t, 'write', () => inner.delete(key)) : inner.delete(key)
    },
    // The inner store's own list, so a store that does it differently keeps doing so: one call, however many pages.
    list(prefix: string): Promise<Listed[]> {
      const t = current.getStore()
      return t ? track(t, 'list', () => inner.list(prefix)) : inner.list(prefix)
    },
    listPages,
  }
}
