/**
 * GcsStore against a small server that answers as Cloud Storage's JSON API is documented to
 * (objects get, insert, delete, list; generation preconditions). Not the real service: run
 * `checkStorage` on a real bucket before trusting it with data.
 */
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { checkStorage } from './check.js'
import { createDocstore } from './docstore.js'
import { GcsError, GcsStore, gcsMetadataToken } from './gcs.js'
import { storeConformance } from './testing/index.js'

const objects = new Map<string, { body: Buffer; generation: number; updated: string; type: string }>()
const seen: { method: string; url: string; auth?: string }[] = []
let generation = 1_700_000_000_000_000
let server: Server
let endpoint = ''
/** Changed by tests: leave the generation header out, fail some calls. */
const quirks = { header: true, fail: 0, throttle: 0, page: 1000, goneIs404: false, noGeneration: false, between: null as null | (() => void) }
const generationLike = (v: string | null) => v === null || /^\d{1,19}$/.test(v)

beforeAll(async () => {
  server = createServer((req, res) => {
    const parts: Buffer[] = []
    req.on('data', (c: Buffer) => parts.push(c))
    req.on('end', () => {
      const url = new URL(req.url!, 'http://x')
      seen.push({ method: req.method!, url: req.url!, auth: req.headers.authorization })
      const json = (status: number, body: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' })
        res.end(JSON.stringify(body))
      }
      const error = (status: number, message: string) => json(status, { error: { code: status, message } })
      if (quirks.fail > 0) {
        quirks.fail--
        return error(503, 'Backend Error')
      }
      if (quirks.throttle > 0) {
        quirks.throttle--
        return error(429, 'rateLimitExceeded')
      }
      const q = url.searchParams
      // As the service: a precondition that is no number is a bad request.
      for (const name of ['ifGenerationMatch', 'ifGenerationNotMatch']) if (!generationLike(q.get(name))) return error(400, `Invalid long value: '${q.get(name)}'.`)
      const upload = /^\/upload\/storage\/v1\/b\/([^/]+)\/o$/.exec(url.pathname)
      const list = /^\/storage\/v1\/b\/([^/]+)\/o$/.exec(url.pathname)
      const one = /^\/storage\/v1\/b\/([^/]+)\/o\/([^/]+)$/.exec(url.pathname)
      if (upload && req.method === 'POST' && q.get('uploadType') === 'media') {
        const name = q.get('name')!
        const o = objects.get(name)
        const want = q.get('ifGenerationMatch')
        if (want !== null && want !== '0' && !o && quirks.goneIs404) return error(404, 'No such object')
        if (want !== null && (want === '0' ? !!o : String(o?.generation) !== want)) return error(412, 'At least one of the pre-conditions you specified did not hold.')
        const made = { body: Buffer.concat(parts), generation: ++generation, updated: new Date().toISOString(), type: req.headers['content-type'] ?? '' }
        objects.set(name, made)
        return json(200, { kind: 'storage#object', name, generation: String(made.generation), updated: made.updated })
      }
      if (list && req.method === 'GET') {
        const names = [...objects.keys()].filter((k) => k.startsWith(q.get('prefix') ?? '')).sort()
        const from = Number(q.get('pageToken') ?? 0)
        const items = names.slice(from, from + quirks.page).map((name) => ({ name, generation: String(objects.get(name)!.generation), updated: objects.get(name)!.updated }))
        return json(200, { kind: 'storage#objects', ...(items.length ? { items } : {}), ...(from + quirks.page < names.length ? { nextPageToken: String(from + quirks.page) } : {}) })
      }
      if (one) {
        const name = decodeURIComponent(one[2])
        const o = objects.get(name)
        if (req.method === 'DELETE') {
          if (!o) return error(404, 'No such object')
          objects.delete(name)
          res.writeHead(204)
          return res.end()
        }
        if (req.method === 'GET') {
          if (!o) return error(404, `No such object: ${name}`)
          if (q.get('ifGenerationNotMatch') === String(o.generation)) {
            res.writeHead(304)
            return res.end()
          }
          if (q.has('ifGenerationMatch') && q.get('ifGenerationMatch') !== String(o.generation)) return error(412, 'conditionNotMet')
          if (q.get('alt') !== 'media') {
            const answer = quirks.noGeneration ? {} : { generation: String(o.generation) }
            quirks.between?.()
            return json(200, answer)
          }
          res.writeHead(200, { 'content-type': o.type, ...(quirks.header ? { 'x-goog-generation': String(o.generation) } : {}) })
          return res.end(o.body)
        }
      }
      error(400, 'unsupported')
    })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})
afterAll(() => new Promise<void>((r) => server.close(() => r())))

const store = (more: Partial<ConstructorParameters<typeof GcsStore>[0]> = {}) => new GcsStore({ bucket: 'my-bucket', endpoint, token: () => 'test-token', ...more })

storeConformance('GcsStore', async () => ({ store: store({ prefix: `run-${Math.random().toString(36).slice(2)}/` }) }), { objects: 60 })
storeConformance('GcsStore without the generation header', async () => {
  quirks.header = false
  return { store: store({ prefix: `run-${Math.random().toString(36).slice(2)}/` }), close: async () => void (quirks.header = true) }
}, { objects: 30 })

describe('GcsStore', () => {
  it('passes the start-up check, and carries compressed and encrypted documents', async () => {
    const s = store({ prefix: 'check/' })
    expect(await checkStorage(s)).toEqual([])
    const { documents } = createDocstore({ storage: s, compress: { with: 'zstd', from: 1 }, encrypt: { current: 'k', key: () => new Uint8Array(32).fill(1) } })
    const words = { words: Array.from({ length: 200 }, (_, i) => `ord ${i} æøå`) }
    await documents.update('teams/t 1/ord.json', JSON.parse, () => words)
    expect(JSON.parse((await createDocstore({ storage: s, encrypt: { current: 'k', key: () => new Uint8Array(32).fill(1) } }).documents.read('teams/t 1/ord.json'))!.body)).toEqual(words)
    const raw = objects.get('check/teams/t 1/ord.json')!
    expect(raw.type).toBe('application/octet-stream')
    expect(raw.body.toString('latin1')).not.toContain('ord 1')
  })

  it('sends what the API asks for: the token, encoded names, generation preconditions', async () => {
    const s = store({ prefix: 'p/' })
    seen.length = 0
    const made = await s.put('a/b c.json', '{"n":1}', { ifNoneMatch: '*' })
    expect(made.ok && /^\d+$/.test(made.etag)).toBe(true)
    expect(seen.at(-1)).toMatchObject({ method: 'POST', auth: 'Bearer test-token' })
    expect(seen.at(-1)!.url).toBe('/upload/storage/v1/b/my-bucket/o?uploadType=media&name=p%2Fa%2Fb%20c.json&ifGenerationMatch=0')
    const etag = made.ok ? made.etag : ''
    expect(await s.get('a/b c.json', etag)).toEqual({ status: 'not-modified' })
    expect(seen.at(-1)!.url).toBe(`/storage/v1/b/my-bucket/o/p%2Fa%2Fb%20c.json?alt=media&ifGenerationNotMatch=${etag}`)
    await s.put('a/b c.json', '{"n":2}', { ifMatch: etag })
    expect(seen.at(-1)!.url).toContain(`&ifGenerationMatch=${etag}`)
    // A version that is no generation (from another kind of store, say) is never current.
    expect(await s.put('a/b c.json', '{}', { ifMatch: '"abc"' })).toEqual({ ok: false, reason: 'conflict' })
    expect(await s.get('a/b c.json', '"abc"')).toMatchObject({ status: 'ok', body: '{"n":2}' })
    expect((await s.list('a/')).map((o) => o.key)).toEqual(['a/b c.json'])
  })

  it('tries a read again when the service is busy, never a write, and says what failed', async () => {
    const s = store({ prefix: 'busy/' })
    await s.put('a.json', '{}')
    quirks.fail = 2
    expect(await s.get('a.json')).toMatchObject({ status: 'ok' })
    quirks.fail = 1
    const before = objects.get('busy/a.json')!.generation
    const err = await s.put('a.json', '{"again":true}').catch((e) => e)
    expect(err).toBeInstanceOf(GcsError)
    expect(err).toMatchObject({ status: 503 })
    expect(err.message).toContain('Backend Error')
    expect(objects.get('busy/a.json')!.generation).toBe(before)
    expect(quirks.fail).toBe(0)
  })

  it('lists every page', async () => {
    const s = store({ prefix: 'pages/' })
    for (let i = 0; i < 7; i++) await s.put(`k${i}.json`, '{}')
    quirks.page = 3
    try {
      const pages = []
      for await (const page of s.listPages('')) pages.push(page.length)
      expect(pages).toEqual([3, 3, 1])
      expect((await s.list('')).every((o) => o.modified > 0 && /^\d+$/.test(o.etag))).toBe(true)
    } finally {
      quirks.page = 1000
    }
  })
})

describe('GcsStore, where the service is stricter than a stand-in', () => {
  it('waits and sends again when it is throttled, also a write: the service did nothing', async () => {
    const s = store({ prefix: 'throttle/' })
    quirks.throttle = 2
    const made = await s.put('a.json', '{"n":1}', { ifNoneMatch: '*' })
    expect(made.ok).toBe(true)
    quirks.throttle = 1
    await s.delete('a.json')
    expect(objects.has('throttle/a.json')).toBe(false)
  })

  it('does not send a delete again after a failure that may have deleted', async () => {
    const s = store({ prefix: 'del/' })
    await s.put('a.json', '{}')
    seen.length = 0
    quirks.fail = 1
    await expect(s.delete('a.json')).rejects.toBeInstanceOf(GcsError)
    expect(seen.filter((r) => r.method === 'DELETE')).toHaveLength(1)
  })

  it('never takes a version that is no generation for one: 0, text, or a number too long', async () => {
    const s = store({ prefix: 'odd/' })
    for (const version of ['0', '"abc"', '12345678901234567890123', '-1', '1.5']) {
      seen.length = 0
      expect(await s.put('new.json', '{}', { ifMatch: version })).toEqual({ ok: false, reason: 'conflict' })
      expect(seen).toEqual([]) // refused here: the service is not asked
    }
    expect(objects.has('odd/new.json')).toBe(false)
    await s.put('a.json', '{"n":1}')
    for (const version of ['0', '"abc"', '12345678901234567890123']) expect(await s.get('a.json', version)).toMatchObject({ status: 'ok', body: '{"n":1}' })
  })

  it('takes "gone" for a conflict when a version was named, whichever way the service says it', async () => {
    const s = store({ prefix: 'gone/' })
    const made = await s.put('a.json', '{}')
    await s.delete('a.json')
    const etag = made.ok ? made.etag : ''
    expect(await s.put('a.json', '{"n":2}', { ifMatch: etag })).toEqual({ ok: false, reason: 'conflict' })
    quirks.goneIs404 = true
    try {
      expect(await s.put('a.json', '{"n":2}', { ifMatch: etag })).toEqual({ ok: false, reason: 'conflict' })
    } finally {
      quirks.goneIs404 = false
    }
    expect(objects.has('gone/a.json')).toBe(false)
  })

  it('without the generation header: gives content and version that belong together, also when the object changes between its calls', async () => {
    const s = store({ prefix: 'race/' })
    await s.put('a.json', '{"n":1}')
    quirks.header = false
    let changes = 2
    quirks.between = () => {
      if (changes-- > 0) objects.set('race/a.json', { ...objects.get('race/a.json')!, body: Buffer.from(`{"n":${10 - changes}}`), generation: ++generation })
    }
    try {
      const found = await s.get('a.json')
      const now = objects.get('race/a.json')!
      expect(found).toEqual({ status: 'ok', body: now.body.toString(), etag: String(now.generation) })
      quirks.between = null
      expect(await s.get('a.json', String(now.generation))).toEqual({ status: 'not-modified' })
      quirks.noGeneration = true
      await expect(s.get('a.json')).rejects.toThrow(/gave no generation/)
    } finally {
      quirks.header = true
      quirks.between = null
      quirks.noGeneration = false
    }
  })

  it('tries a read again when the connection fails, not a write; gives up on a call that hangs; refuses an empty key', async () => {
    let calls = 0
    const flaky = (async (url: string | URL | Request, init?: RequestInit) => {
      if (++calls <= 2) throw new TypeError('fetch failed')
      return fetch(url, init)
    }) as typeof fetch
    await store({ prefix: 'net/' }).put('a.json', '{}')
    expect(await store({ prefix: 'net/', fetch: flaky }).get('a.json')).toMatchObject({ status: 'ok' })
    calls = 0
    await expect(store({ prefix: 'net/', fetch: flaky }).put('b.json', '{}')).rejects.toThrow('fetch failed')
    expect(calls).toBe(1)
    const hangs = ((_url: string | URL | Request, init?: RequestInit) => new Promise((_, reject) => init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason)))) as typeof fetch
    await expect(store({ fetch: hangs, timeoutMs: 20 }).put('c.json', '{}')).rejects.toThrow(/timeout|aborted/i)
    await expect(store().get('')).rejects.toThrow(/cannot be empty/)
  })

  it('is asked, by the start-up check, to refuse a real version that was just replaced', async () => {
    const s = store({ prefix: 'stale/' })
    seen.length = 0
    expect(await checkStorage(s)).toEqual([])
    const named = seen.filter((r) => r.method === 'POST').map((r) => new URL(r.url, 'http://x').searchParams.get('ifGenerationMatch'))
    // Create, create again, update on the current version, then the replaced version once more.
    expect(named.slice(0, 2)).toEqual(['0', '0'])
    expect(named).toHaveLength(4)
    expect(named[3]).toBe(named[2])
    expect(named[2]).toMatch(/^[1-9]\d+$/)
  })
})

describe('gcsMetadataToken', () => {
  it('says so when the metadata server cannot be reached', async () => {
    const token = gcsMetadataToken({ fetch: (async () => { throw new TypeError('fetch failed') }) as typeof fetch })
    await expect(token()).rejects.toThrow(/cannot be reached.*Google Cloud/)
  })

  it('asks the metadata server once, and again a minute before the token runs out', async () => {
    let asked = 0
    let now = 0
    const fake = (async (url: string | URL | Request, init?: RequestInit) => {
      asked++
      expect(String(url)).toBe('http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token')
      expect(new Headers(init?.headers).get('metadata-flavor')).toBe('Google')
      return new Response(JSON.stringify({ access_token: `token-${asked}`, expires_in: 3599, token_type: 'Bearer' }))
    }) as typeof fetch
    const token = gcsMetadataToken({ fetch: fake, now: () => now })
    expect(await Promise.all([token(), token(), token()])).toEqual(['token-1', 'token-1', 'token-1'])
    now = 3500_000
    expect(await token()).toBe('token-1')
    now = 3540_000
    expect(await token()).toBe('token-2')
    expect(asked).toBe(2)
  })

  it('says so when it is not on Google Cloud', async () => {
    const token = gcsMetadataToken({ fetch: (async () => new Response('', { status: 404 })) as typeof fetch })
    await expect(token()).rejects.toThrow(/metadata server answered 404/)
  })
})
