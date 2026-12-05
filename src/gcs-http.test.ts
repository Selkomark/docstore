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
const quirks = { header: true, fail: 0, page: 1000 }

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
      const q = url.searchParams
      const upload = /^\/upload\/storage\/v1\/b\/([^/]+)\/o$/.exec(url.pathname)
      const list = /^\/storage\/v1\/b\/([^/]+)\/o$/.exec(url.pathname)
      const one = /^\/storage\/v1\/b\/([^/]+)\/o\/([^/]+)$/.exec(url.pathname)
      if (upload && req.method === 'POST' && q.get('uploadType') === 'media') {
        const name = q.get('name')!
        const o = objects.get(name)
        const want = q.get('ifGenerationMatch')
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
          if (q.get('alt') !== 'media') return json(200, { generation: String(o.generation) })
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

describe('gcsMetadataToken', () => {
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
