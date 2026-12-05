import type { BlobStore, PutCondition, PutResult } from './store.js'

interface Entry {
  body: string
  etag: string
  lastAccess: number
  bytes: number
}

/**
 * What a text takes in memory, in bytes: one per character while every character is Latin-1, two
 * per character otherwise (how the JavaScript engine stores strings). Words in Arabic, Persian or
 * Chinese script make a file take twice its length.
 */
export const memoryOf = (text: string) => (/[^\u0000-\u00ff]/.test(text) ? 2 * text.length : text.length)

/**
 * A per-server memory cache in front of the store.
 *
 * - Reads always ask the store "changed since this version?" (a conditional GET). An
 *   unchanged object costs a tiny 304, and a server never serves data another server
 *   has since overwritten. This is what makes the cache safe with many servers.
 * - `peek` is the exception: what this server holds, without asking. Only for a write that names
 *   the version it replaces, which the store refuses if the file has changed.
 * - Writes go to the store first (write-through), so dropping an entry never loses data.
 * - Entries not used for `idleMs` are dropped by `sweep()`.
 * - It never holds more than `maxBytes` of file content: when a file does not fit, the files used
 *   longest ago are dropped until it does. However many people a server serves, its memory for
 *   their files is bounded; what it costs is reading a dropped file from the store again.
 */
export class DocCache {
  /** In order of last use, the one used longest ago first. */
  private entries = new Map<string, Entry>()
  private held = 0
  constructor(
    private store: BlobStore,
    private now = () => Date.now(),
    private maxBytes = Infinity,
  ) {}

  private drop(key: string) {
    const entry = this.entries.get(key)
    if (!entry) return
    this.held -= entry.bytes
    this.entries.delete(key)
  }

  /** Hold a file as the most recently used, dropping others to make room. One larger than the limit is not held. */
  private keep(key: string, body: string, etag: string) {
    this.drop(key)
    const bytes = memoryOf(body)
    if (bytes > this.maxBytes) return
    for (const oldest of this.entries.keys()) {
      if (this.held + bytes <= this.maxBytes) break
      this.drop(oldest)
    }
    this.entries.set(key, { body, etag, lastAccess: this.now(), bytes })
    this.held += bytes
  }

  async get(key: string): Promise<{ body: string; etag: string } | null> {
    const cached = this.entries.get(key)
    const res = await this.store.get(key, cached?.etag)
    if (res.status === 'missing') {
      this.drop(key)
      return null
    }
    if (res.status === 'not-modified') {
      // Still held as it was: now the most recently used. If it was dropped or replaced while the
      // store was asked (a delete, a refused write, a newer version, no room), it is left that way.
      if (this.entries.get(key)?.etag === cached!.etag) this.keep(key, cached!.body, cached!.etag)
      return { body: cached!.body, etag: cached!.etag }
    }
    this.keep(key, res.body, res.etag)
    return { body: res.body, etag: res.etag }
  }

  /** What this server holds of a file, without asking the store whether it is still current. */
  peek(key: string): { body: string; etag: string } | null {
    const cached = this.entries.get(key)
    return cached ? { body: cached.body, etag: cached.etag } : null
  }

  async put(key: string, body: string, condition?: PutCondition): Promise<PutResult> {
    const res = await this.store.put(key, body, condition)
    if (res.ok) this.keep(key, body, res.etag)
    else this.drop(key)
    return res
  }

  async delete(key: string) {
    await this.store.delete(key)
    this.drop(key)
  }

  /** Drop entries idle for longer than idleMs. Returns how many were dropped. */
  sweep(idleMs: number): number {
    const cutoff = this.now() - idleMs
    let dropped = 0
    for (const [key, e] of this.entries)
      if (e.lastAccess < cutoff) {
        this.drop(key)
        dropped++
      }
    return dropped
  }

  get size() {
    return this.entries.size
  }

  /** The memory the held files take (see `memoryOf`). */
  get bytes() {
    return this.held
  }
}
