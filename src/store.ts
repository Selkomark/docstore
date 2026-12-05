import { createHash } from 'node:crypto'

export type GetResult = { status: 'ok'; body: string; etag: string } | { status: 'not-modified' } | { status: 'missing' }

/** ifMatch: only overwrite this version. ifNoneMatch '*': only create, never overwrite. */
export type PutCondition = { ifMatch?: string; ifNoneMatch?: '*' }
export type PutResult = { ok: true; etag: string } | { ok: false; reason: 'conflict' }

/**
 * Where everything is kept. All servers share one store; it is the only source of truth,
 * which is what lets any number of servers run side by side.
 */
export interface Listed {
  key: string
  etag: string
  /** When it last changed (ms). */
  modified: number
}

/** All pages of a listing, as one array. */
export async function collect(pages: AsyncIterable<Listed[]>) {
  const out: Listed[] = []
  for await (const page of pages) out.push(...page)
  return out
}

export interface BlobStore {
  /** With ifNoneMatch, returns not-modified when the object still has that version. */
  get(key: string, ifNoneMatch?: string): Promise<GetResult>
  put(key: string, body: string, condition?: PutCondition): Promise<PutResult>
  delete(key: string): Promise<void>
  /** Keys under a prefix, with when each last changed (ms). */
  list(prefix: string): Promise<Listed[]>
  /** The same, a page (at most 1,000) at a time, for lists too long to hold at once. */
  listPages(prefix: string): AsyncIterable<Listed[]>
}

export type GetBytesResult = { status: 'ok'; body: Uint8Array; etag: string } | { status: 'not-modified' } | { status: 'missing' }

/**
 * A store that also takes and gives content as bytes, exactly as stored. What compression and
 * encryption need (`encodedStore`): their output is not text. A text `put` stores the text as
 * UTF-8, so the two views are of the same objects.
 */
export interface ByteStore extends BlobStore {
  getBytes(key: string, ifNoneMatch?: string): Promise<GetBytesResult>
  putBytes(key: string, body: Uint8Array, condition?: PutCondition): Promise<PutResult>
}

/** Same behaviour as S3, kept in memory. For tests and trying the server without AWS. */
export class MemoryStore implements ByteStore {
  /** What is stored. `binary`: put as bytes, and `body` holds them one character per byte. */
  objects = new Map<string, { body: string; etag: string; modified?: number; binary?: true }>()
  calls = { get: 0, put: 0 }
  /** The clock for `modified`; tests may replace it. */
  now = () => Date.now()

  private etag(body: string) {
    return `"${createHash('md5').update(body).update(String(Math.random())).digest('hex')}"`
  }
  private found(key: string, ifNoneMatch?: string) {
    this.calls.get++
    const o = this.objects.get(key)
    if (!o) return { status: 'missing' } as const
    if (ifNoneMatch && ifNoneMatch === o.etag) return { status: 'not-modified' } as const
    return o
  }
  private store(key: string, body: string, binary: boolean, condition: PutCondition): PutResult {
    this.calls.put++
    const o = this.objects.get(key)
    if (condition.ifNoneMatch === '*' && o) return { ok: false, reason: 'conflict' }
    if (condition.ifMatch && o?.etag !== condition.ifMatch) return { ok: false, reason: 'conflict' }
    const etag = this.etag(body)
    this.objects.set(key, { body, etag, modified: this.now(), ...(binary ? { binary: true as const } : {}) })
    return { ok: true, etag }
  }
  async get(key: string, ifNoneMatch?: string): Promise<GetResult> {
    const o = this.found(key, ifNoneMatch)
    if ('status' in o) return o
    return { status: 'ok', body: o.binary ? Buffer.from(o.body, 'latin1').toString('utf8') : o.body, etag: o.etag }
  }
  async getBytes(key: string, ifNoneMatch?: string): Promise<GetBytesResult> {
    // Text goes through `get`, so a test that replaces `get` (to fail it, slow it, watch it) sees these reads too.
    if (!this.objects.get(key)?.binary) {
      const text = await this.get(key, ifNoneMatch)
      return text.status === 'ok' ? { ...text, body: Buffer.from(text.body, 'utf8') } : text
    }
    const o = this.found(key, ifNoneMatch)
    if ('status' in o) return o
    return { status: 'ok', body: Buffer.from(o.body, 'latin1'), etag: o.etag }
  }
  async put(key: string, body: string, condition: PutCondition = {}): Promise<PutResult> {
    return this.store(key, body, false, condition)
  }
  async putBytes(key: string, body: Uint8Array, condition: PutCondition = {}): Promise<PutResult> {
    return this.store(key, Buffer.from(body).toString('latin1'), true, condition)
  }
  async delete(key: string) {
    this.objects.delete(key)
  }
  list(prefix: string) {
    return collect(this.listPages(prefix))
  }

  async *listPages(prefix: string) {
    const all = [...this.objects].filter(([k]) => k.startsWith(prefix)).map(([key, o]) => ({ key, etag: o.etag, modified: o.modified ?? this.now() }))
    for (let i = 0; i < all.length; i += 1000) yield all.slice(i, i + 1000)
  }
}
