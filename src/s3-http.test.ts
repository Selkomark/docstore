/**
 * The real S3Store and AWS SDK against a minimal local S3-style HTTP server, to check how
 * the SDK reports 304/404/412 and what it sends to a custom endpoint (like Sevalla / R2).
 */
import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { checkStorage } from './check.js'
import { encodedStore } from './encoded.js'
import { s3FromEnv as storageFromEnv } from './s3config.js'
import { S3Store } from './s3.js'

const objects = new Map<string, { body: Buffer; etag: string }>()
const seen: { method: string; url: string; headers: IncomingMessage['headers'] }[] = []
let n = 0
let server: Server
let endpoint = ''

const xmlError = (code: string) => `<?xml version="1.0" encoding="UTF-8"?><Error><Code>${code}</Code><Message>${code}</Message></Error>`

beforeAll(async () => {
  server = createServer((req, res) => {
    const parts: Buffer[] = []
    req.on('data', (c: Buffer) => parts.push(c))
    req.on('end', () => {
      const body = Buffer.concat(parts)
      seen.push({ method: req.method!, url: req.url!, headers: req.headers })
      const url = new URL(req.url!, 'http://x')
      const key = decodeURIComponent(url.pathname.replace(/^\/lingo\//, ''))
      const o = objects.get(key)
      const send = (status: number, text: string | Buffer = '', headers: Record<string, string> = {}) => {
        res.writeHead(status, { 'content-type': 'application/xml', ...headers })
        res.end(text)
      }
      if (req.method === 'GET' && url.searchParams.get('list-type') === '2') {
        const prefix = url.searchParams.get('prefix') ?? ''
        const items = [...objects]
          .filter(([k]) => k.startsWith(prefix))
          .map(([k, v]) => `<Contents><Key>${k}</Key><LastModified>2026-01-02T03:04:05.000Z</LastModified><ETag>${v.etag}</ETag><Size>${v.body.length}</Size></Contents>`)
        return send(200, `<?xml version="1.0"?><ListBucketResult><IsTruncated>false</IsTruncated>${items.join('')}</ListBucketResult>`)
      }
      if (req.method === 'GET') {
        if (!o) return send(404, xmlError('NoSuchKey'))
        if (req.headers['if-none-match'] === o.etag) return send(304)
        return send(200, o.body, { etag: o.etag, 'content-type': 'application/json' })
      }
      if (req.method === 'PUT') {
        if (req.headers['if-none-match'] === '*' && o) return send(412, xmlError('PreconditionFailed'))
        // Like AWS: If-Match on an object that isn't there is a 404, not a 412.
        if (req.headers['if-match'] && !o) return send(404, xmlError('NoSuchKey'))
        if (req.headers['if-match'] && req.headers['if-match'] !== o?.etag) return send(412, xmlError('PreconditionFailed'))
        const etag = `"e${++n}"`
        objects.set(key, { body, etag })
        return send(200, '', { etag })
      }
      if (req.method === 'DELETE') {
        objects.delete(key)
        return send(204)
      }
      send(400, xmlError('Unsupported'))
    })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})
afterAll(() => new Promise<void>((r) => server.close(() => r())))

function store() {
  const s = storageFromEnv({ S3_BUCKET: 'lingo', S3_ENDPOINT: endpoint, S3_ACCESS_KEY_ID: 'k', S3_SECRET_ACCESS_KEY: 's' })!
  return new S3Store(s.bucket, s.client, s.prefix)
}

describe('S3Store over HTTP with a custom endpoint', () => {
  it('maps 404, 304 and 412 the way the app expects', async () => {
    const s = store()
    expect(await s.get('nothing.json')).toEqual({ status: 'missing' })
    const a = await s.put('doc.json', '{"v":1}', { ifNoneMatch: '*' })
    expect(a).toEqual({ ok: true, etag: '"e1"' })
    // A listing says when each object last changed, so old ones can be found without reading them.
    expect(await s.list('doc')).toEqual([{ key: 'doc.json', etag: '"e1"', modified: Date.parse('2026-01-02T03:04:05.000Z') }])
    expect(await s.put('doc.json', '{"v":2}', { ifNoneMatch: '*' })).toEqual({ ok: false, reason: 'conflict' })
    expect(await s.put('doc.json', '{"v":2}', { ifMatch: '"stale"' })).toEqual({ ok: false, reason: 'conflict' })
    // Deleted since it was read: a conflict too, so the caller reads again instead of failing.
    expect(await s.put('gone.json', '{"v":1}', { ifMatch: '"e1"' })).toEqual({ ok: false, reason: 'conflict' })
    expect(await s.get('doc.json', a.ok ? a.etag : '')).toEqual({ status: 'not-modified' })
    expect(await s.get('doc.json')).toEqual({ status: 'ok', body: '{"v":1}', etag: '"e1"' })
  })

  it('sends path-style requests, region "auto" signing, and no extra checksums', async () => {
    seen.length = 0
    await store().put('x.json', '{}')
    const put = seen.find((r) => r.method === 'PUT')!
    expect(new URL(put.url, 'http://x').pathname).toBe('/lingo/x.json')
    expect(put.headers.authorization).toMatch(/\/auto\/s3\/aws4_request/)
    expect(Object.keys(put.headers).some((h) => h.startsWith('x-amz-checksum-'))).toBe(false)
  })

  it('stores and gives bytes exactly, also ones that are not text, and compressed documents through them', async () => {
    const s = store()
    const bytes = Buffer.from([0x00, 0x44, 0x53, 0xff, 0xfe, 0x80, 0x0a, 0xc3, 0x28])
    const put = await s.putBytes('bytes/a.bin', bytes)
    expect(put.ok).toBe(true)
    expect(seen.at(-1)!.headers['content-type']).toBe('application/octet-stream')
    const got = await s.getBytes('bytes/a.bin')
    expect(got.status === 'ok' && Buffer.from(got.body).equals(bytes)).toBe(true)
    expect(await s.getBytes('bytes/a.bin', put.ok ? put.etag : '')).toEqual({ status: 'not-modified' })
    expect(await s.getBytes('bytes/none.bin')).toEqual({ status: 'missing' })
    expect(await s.putBytes('bytes/a.bin', bytes, { ifNoneMatch: '*' })).toEqual({ ok: false, reason: 'conflict' })
    // Text and bytes are two views of one object.
    await s.put('bytes/t.json', '{"å":1}')
    const text = await s.getBytes('bytes/t.json')
    expect(text.status === 'ok' && Buffer.from(text.body).toString('utf8')).toBe('{"å":1}')

    const packed = encodedStore(s, { compress: { with: 'zstd', from: 1 } })
    const body = JSON.stringify({ words: Array.from({ length: 200 }, (_, i) => `ord ${i} æøå`) })
    await packed.put('bytes/doc.json', body)
    expect(objects.get('bytes/doc.json')!.body.length).toBeLessThan(body.length / 2)
    expect(await packed.get('bytes/doc.json')).toMatchObject({ status: 'ok', body })
  })

  it('passes the startup check', async () => {
    expect(await checkStorage(store())).toEqual([])
  })
})
