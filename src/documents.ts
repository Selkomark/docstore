import { AsyncLocalStorage } from 'node:async_hooks'
import type { DocCache } from './cache.js'

/** Left in place of a file while it is being deleted (see `update`). Reads treat it as missing. */
const DELETED = JSON.stringify({ deleted: true })

export interface Versioned<T> {
  doc: T
  version: string
}

/**
 * Told about a write: the version the change was made on (null: there was no file) and the version
 * it left (null: the file was deleted).
 */
export type Wrote = (before: string | null, after: string | null) => void

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** A file one piece of work wrote, and the version it left. */
export interface Written {
  key: string
  etag: string
}

/**
 * Asked before every write: may this work still write? `fresh` is true for a retry after a
 * collision, which must not rely on an earlier answer (see `guardWrites`).
 */
export type MayWrite = (fresh: boolean) => Promise<boolean>

/** Thrown by a write inside `guardWrites` when `mayWrite` says no: nothing more is written. */
export class WritingStopped extends Error {
  constructor() {
    super('stopped writing: this work may no longer write')
  }
}

const guarded = new AsyncLocalStorage<{ mayWrite: MayWrite; written: Written[] }>()

/**
 * Run `work` with every write of a document inside it checked first with `mayWrite`, and recorded.
 * The record (`written`) lets the caller undo exactly what this work wrote, version by version, and
 * nothing anyone wrote since. It follows the work through every await (AsyncLocalStorage), so
 * repositories and services between the caller and the writes need not pass it along.
 */
export function guardWrites<T>(mayWrite: MayWrite, work: () => Promise<T>): { written: readonly Written[]; result: Promise<T> } {
  const context = { mayWrite, written: [] as Written[] }
  return { written: context.written, result: guarded.run(context, work) }
}

async function checkMayWrite(fresh: boolean) {
  const context = guarded.getStore()
  if (context && !(await context.mayWrite(fresh))) throw new WritingStopped()
}

/**
 * One kind of JSON file in the bucket. Every write is conditional (create only if absent, or replace
 * only the version that was read) and retried after reading again, so two writers (requests, servers) changing
 * the same file at once never lose either change.
 *
 * A file this server holds in memory is changed without asking the store for it first: the write
 * names the version held, and the store refuses it if another server has written since. Then the
 * file is read afresh and the change made again, as after any collision. So a write costs one call,
 * not two; a change that turns out to change nothing, or that fails, is still checked against the
 * store's file.
 */
export class Documents {
  constructor(private cache: DocCache) {}

  async read(key: string): Promise<{ body: string; etag: string } | null> {
    const found = await this.cache.get(key)
    return found && found.body !== DELETED ? found : null
  }

  /**
   * Read, change and write one file. `change` gets the current content (null if absent) and returns
   * the new content, undefined to leave it as it is, or null to delete it. Resolves to what was
   * written, or to the current content when nothing changed. `wrote` is told when the file was
   * written or deleted, with the version the change was made on and the one it left.
   */
  async update<T>(
    key: string,
    parse: (body: string) => T,
    change: (current: T | null) => T | null | undefined,
    wrote?: Wrote,
  ): Promise<T | null> {
    for (let attempt = 0; attempt < 12; attempt++) {
      // After a collision, wait a short random time so writers that collided spread out.
      if (attempt > 0) await sleep(Math.random() * Math.min(250, 5 * 2 ** attempt))
      // First try: start from what this server holds, if it holds the file (see the class comment).
      const held = attempt === 0 ? this.cache.peek(key) : null
      const trusted = held !== null && held.body !== DELETED
      let found = trusted ? held : await this.cache.get(key)
      const changed = () => {
        const live = found && found.body !== DELETED ? found : null
        const current = live ? parse(live.body) : null
        return { live, current, next: change(current) }
      }
      let made: ReturnType<typeof changed> | undefined
      try {
        made = changed()
      } catch (err) {
        // What the held copy led to (an older format to upgrade, say) may no longer be true: ask first.
        if (!trusted) throw err
      }
      if (trusted && (!made || made.next === undefined)) {
        // Nothing to write, so no write will tell whether the file held is still the file: ask.
        found = await this.cache.get(key)
        if (!made || found?.etag !== held.etag) made = changed()
      }
      const { live, current, next } = made!
      if (next === undefined) return current
      if (next === null && !live) return null
      // A retry follows a collision: someone else wrote the file, so ask afresh whether this work may
      // still write, rather than apply its change on top of what may now be someone else's.
      await checkMayWrite(attempt > 0)
      if (next === null) {
        // Not every S3 provider supports conditional deletes: first replace the version we read
        // with a marker (refused if someone changed it since), then remove the file.
        const marked = await this.cache.put(key, DELETED, { ifMatch: live!.etag })
        if (!marked.ok) continue
        await this.cache.delete(key)
        wrote?.(live!.etag, null)
        return null
      }
      const condition = found ? { ifMatch: found.etag } : { ifNoneMatch: '*' as const }
      const body = JSON.stringify(next)
      const res = await this.cache.put(key, body, condition)
      if (res.ok) {
        guarded.getStore()?.written.push({ key, etag: res.etag })
        wrote?.(live?.etag ?? null, res.etag)
        return next
      }
    }
    throw new Error('the data kept changing while saving; try again')
  }

  async remove(key: string) {
    await checkMayWrite(false)
    return this.cache.delete(key)
  }

  /**
   * Delete a file only if it is still the version given (from a listing), the same two steps as in
   * `update`. False, and the file is kept, if someone wrote it since.
   */
  async removeIfUnchanged(key: string, etag: string): Promise<boolean> {
    if (!(await this.cache.put(key, DELETED, { ifMatch: etag })).ok) return false
    await this.cache.delete(key)
    return true
  }
}
