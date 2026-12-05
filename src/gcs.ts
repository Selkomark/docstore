import { collect, type ByteStore, type GetBytesResult, type GetResult, type Listed, type PutCondition, type PutResult } from './store.js'

export interface GcsOptions {
  bucket: string
  /** Put before every key, to share one bucket between environments (`staging/`). */
  prefix?: string
  /**
   * An access token for the bucket, asked for before every call: keep it until it runs out.
   * On Google Cloud (Cloud Run, Compute Engine, GKE) use `gcsMetadataToken()`; elsewhere, a token
   * from Google's auth library (`google-auth-library`: `(await auth.getAccessToken())`).
   * Leave out only for an emulator.
   */
  token?: () => string | Promise<string>
  /** Default `https://storage.googleapis.com`. For an emulator (fake-gcs-server), its address. */
  endpoint?: string
  /** Default: the global `fetch`. */
  fetch?: typeof fetch
  /** How long one call may take before it is given up, in ms. Default 30,000. */
  timeoutMs?: number
}

/** A call to Cloud Storage that it answered with an error. */
export class GcsError extends Error {
  constructor(
    readonly status: number,
    what: string,
    detail: string,
  ) {
    super(`Cloud Storage answered ${status} to ${what}${detail ? `: ${detail}` : ''}`)
    this.name = 'GcsError'
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
/** A version here is the object's generation: a number Cloud Storage gives each write. */
// Never 0 (that means "no object" in a precondition), and no longer than a 64-bit number.
const isGeneration = (version: string | undefined): version is string => version !== undefined && /^[1-9]\d{0,18}$/.test(version)

/**
 * Google Cloud Storage, through its JSON API and nothing but `fetch`. The conditional writes
 * everything relies on are its generation preconditions: `ifGenerationMatch=<generation>` replaces
 * only that version, `ifGenerationMatch=0` creates only what does not exist.
 *
 * Set the bucket up for this (docs/guide.md): not public, soft delete off, and if versioning is
 * on, a lifecycle rule for old versions. Run `checkStorage` on it once at start-up.
 */
export class GcsStore implements ByteStore {
  private bucket: string
  private prefix: string
  private endpoint: string
  private token?: () => string | Promise<string>
  private fetch: typeof fetch
  private timeoutMs: number

  constructor(options: GcsOptions) {
    if (!options.bucket) throw new Error('GcsStore needs a bucket')
    this.bucket = options.bucket
    this.prefix = options.prefix ?? ''
    this.endpoint = (options.endpoint ?? 'https://storage.googleapis.com').replace(/\/+$/, '')
    this.token = options.token
    this.fetch = options.fetch ?? fetch
    this.timeoutMs = options.timeoutMs ?? 30_000
  }

  private object(key: string) {
    // Without a name the address is the bucket's listing, not an object.
    if (!this.prefix && !key) throw new Error('GcsStore: a key cannot be empty')
    return `${this.endpoint}/storage/v1/b/${encodeURIComponent(this.bucket)}/o/${encodeURIComponent(this.prefix + key)}`
  }

  /**
   * One call. `again`: what is tried again, with growing waits.
   * - 'read' (reads, listings): whenever the service is busy or failing (408, 429, 5xx) or the
   *   connection fails: nothing was changed by the attempt.
   * - 'throttled' (writes, deletes): only when the service says it took too many requests (429)
   *   and did nothing. After any other failure, whether the write happened is not known: the
   *   caller is told, and nothing is sent twice.
   */
  private async call(url: string, init: RequestInit, again: 'read' | 'throttled'): Promise<Response> {
    for (let attempt = 0; ; attempt++) {
      const last = attempt >= 3
      const headers = new Headers(init.headers)
      if (this.token) headers.set('authorization', `Bearer ${await this.token()}`)
      let res: Response
      try {
        res = await this.fetch(url, { ...init, headers, signal: AbortSignal.timeout(this.timeoutMs) })
      } catch (err) {
        if (again !== 'read' || last) throw err
        await sleep(100 * 2 ** attempt + Math.random() * 100)
        continue
      }
      const busy = res.status === 429 || (again === 'read' && (res.status === 408 || res.status >= 500))
      if (!busy || last) return res
      await res.arrayBuffer().catch(() => {})
      await sleep(100 * 2 ** attempt + Math.random() * 100)
    }
  }

  private async failed(res: Response, what: string): Promise<never> {
    const text = await res.text().catch(() => '')
    let detail = text.slice(0, 200)
    try {
      detail = (JSON.parse(text) as { error?: { message?: string } }).error?.message ?? detail
    } catch {
      // Not JSON (a proxy's page, say): the text itself.
    }
    throw new GcsError(res.status, what, detail)
  }

  async getBytes(key: string, ifNoneMatch?: string): Promise<GetBytesResult> {
    const held = isGeneration(ifNoneMatch) ? `&ifGenerationNotMatch=${ifNoneMatch}` : ''
    for (let attempt = 0; attempt < 4; attempt++) {
      const res = await this.call(`${this.object(key)}?alt=media${held}`, {}, 'read')
      if (res.status === 304) return { status: 'not-modified' }
      if (res.status === 404) return { status: 'missing' }
      if (!res.ok) return this.failed(res, `get ${key}`)
      const generation = res.headers.get('x-goog-generation')
      if (generation) return { status: 'ok', body: new Uint8Array(await res.arrayBuffer()), etag: generation }
      // No generation with the content (an emulator, a proxy that drops headers): ask for the
      // generation, then for exactly that version's content.
      await res.arrayBuffer().catch(() => {})
      const about = await this.call(`${this.object(key)}?fields=generation`, {}, 'read')
      if (about.status === 404) return { status: 'missing' }
      if (!about.ok) return this.failed(about, `get ${key}`)
      const known = String(((await about.json()) as { generation?: string | number }).generation)
      if (!isGeneration(known)) throw new Error(`Cloud Storage gave no generation for ${key}`)
      const exact = await this.call(`${this.object(key)}?alt=media&ifGenerationMatch=${known}`, {}, 'read')
      if (exact.ok) return known === ifNoneMatch ? { status: 'not-modified' } : { status: 'ok', body: new Uint8Array(await exact.arrayBuffer()), etag: known }
      await exact.arrayBuffer().catch(() => {})
      // 412 or 404: it changed between the two calls. Again.
      if (exact.status !== 412 && exact.status !== 404) return this.failed(exact, `get ${key}`)
    }
    throw new Error(`Cloud Storage: ${key} kept changing while it was read`)
  }

  async get(key: string, ifNoneMatch?: string): Promise<GetResult> {
    const found = await this.getBytes(key, ifNoneMatch)
    return found.status === 'ok' ? { ...found, body: Buffer.from(found.body).toString('utf8') } : found
  }

  put(key: string, body: string, condition: PutCondition = {}): Promise<PutResult> {
    return this.send(key, Buffer.from(body, 'utf8'), 'application/json', condition)
  }

  putBytes(key: string, body: Uint8Array, condition: PutCondition = {}): Promise<PutResult> {
    return this.send(key, body, 'application/octet-stream', condition)
  }

  private async send(key: string, body: Uint8Array, type: string, condition: PutCondition): Promise<PutResult> {
    // A version that is no generation was never this object's: the write is refused, as for any other version that is not current.
    if (condition.ifMatch !== undefined && !isGeneration(condition.ifMatch)) return { ok: false, reason: 'conflict' }
    const only = condition.ifNoneMatch === '*' ? '&ifGenerationMatch=0' : condition.ifMatch ? `&ifGenerationMatch=${condition.ifMatch}` : ''
    const url = `${this.endpoint}/upload/storage/v1/b/${encodeURIComponent(this.bucket)}/o?uploadType=media&name=${encodeURIComponent(this.prefix + key)}${only}`
    const res = await this.call(url, { method: 'POST', headers: { 'content-type': type }, body: Buffer.from(body) }, 'throttled')
    // 412: the precondition failed. 404 with a version named: the object it names is gone.
    if (res.status === 412 || (res.status === 404 && condition.ifMatch)) {
      await res.arrayBuffer().catch(() => {})
      return { ok: false, reason: 'conflict' }
    }
    if (!res.ok) return this.failed(res, `put ${key}`)
    const { generation } = (await res.json()) as { generation?: string | number }
    if (generation === undefined) throw new Error(`Cloud Storage gave no generation for ${key}`)
    return { ok: true, etag: String(generation) }
  }

  async delete(key: string) {
    const res = await this.call(this.object(key), { method: 'DELETE' }, 'throttled')
    if (!res.ok && res.status !== 404) return this.failed(res, `delete ${key}`)
    await res.arrayBuffer().catch(() => {})
  }

  list(prefix: string) {
    return collect(this.listPages(prefix))
  }

  async *listPages(prefix: string): AsyncGenerator<Listed[]> {
    let page: string | undefined
    do {
      const query = new URLSearchParams({ prefix: this.prefix + prefix, fields: 'items(name,generation,updated),nextPageToken' })
      if (page) query.set('pageToken', page)
      const res = await this.call(`${this.endpoint}/storage/v1/b/${encodeURIComponent(this.bucket)}/o?${query}`, {}, 'read')
      if (!res.ok) return this.failed(res, `list ${prefix}`)
      const found = (await res.json()) as { items?: { name: string; generation: string | number; updated?: string }[]; nextPageToken?: string }
      yield (found.items ?? []).map((o) => ({ key: o.name.slice(this.prefix.length), etag: String(o.generation), modified: o.updated ? Date.parse(o.updated) : Date.now() }))
      page = found.nextPageToken
    } while (page)
  }
}

/**
 * Access tokens from Google Cloud's metadata server: for code running on Cloud Run, Compute Engine
 * or GKE, as the service account it runs as (which needs the Storage Object User role on the
 * bucket). Each token is kept until a minute before it runs out.
 */
export function gcsMetadataToken(options: { fetch?: typeof fetch; now?: () => number } = {}): () => Promise<string> {
  const ask = options.fetch ?? fetch
  const now = options.now ?? Date.now
  let held: { token: string; until: number } | undefined
  let asking: Promise<string> | undefined
  return async () => {
    if (held && now() < held.until) return held.token
    asking ??= (async () => {
      try {
        const res = await ask('http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token', {
          headers: { 'metadata-flavor': 'Google' },
          signal: AbortSignal.timeout(10_000),
        }).catch((err: Error) => {
          throw new Error(`the metadata server cannot be reached (${err.message}): is this running on Google Cloud?`)
        })
        if (!res.ok) throw new Error(`the metadata server answered ${res.status}: is this running on Google Cloud, with a service account?`)
        const got = (await res.json()) as { access_token: string; expires_in: number }
        held = { token: got.access_token, until: now() + (got.expires_in - 60) * 1000 }
        return got.access_token
      } finally {
        asking = undefined
      }
    })()
    return asking
  }
}
