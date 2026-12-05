import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { DocCache } from './cache.js'
import { DiskStore } from './disk.js'
import { Documents } from './documents.js'
import { encodedStore } from './encoded.js'
import { storeConformance } from './testing/index.js'

const tempFolder = () => mkdtemp(join(tmpdir(), 'docstore-disk-'))
const remove = (folder: string) => rm(folder, { recursive: true, force: true })

/** Every file and folder under a folder, as paths from it (folders end with a slash). */
async function everything(folder: string, under = ''): Promise<string[]> {
  const out: string[] = []
  for (const entry of await readdir(folder, { withFileTypes: true })) {
    if (entry.isDirectory()) out.push(`${under}${entry.name}/`, ...(await everything(join(folder, entry.name), `${under}${entry.name}/`)))
    else out.push(under + entry.name)
  }
  return out.sort()
}

storeConformance('DiskStore', async () => {
  const folder = await tempFolder()
  return { store: new DiskStore(join(folder, 'data')), close: () => remove(folder) }
})

storeConformance('encodedStore on DiskStore (zstd, encrypted)', async () => {
  const folder = await tempFolder()
  const key = new Uint8Array(32).fill(3)
  return { store: encodedStore(new DiskStore(join(folder, 'data')), { compress: 'zstd', encrypt: { current: 'k', key: () => key } }), close: () => remove(folder) }
})

describe('DiskStore', () => {
  /** A temp folder holding the root (`data`), so that a write escaping the root would show up beside it. */
  let outer = ''
  let root = ''
  let store: DiskStore

  beforeEach(async () => {
    outer = await tempFolder()
    root = join(outer, 'data')
    store = new DiskStore(root)
  })
  afterEach(() => remove(outer))

  const refused = [
    ['empty', ''],
    ['absolute', '/etc/passwd'],
    ['absolute, two slashes', '//x'],
    ['.. first', '../x'],
    ['.. in the middle', 'a/../../x'],
    ['.. last', 'a/..'],
    ['only ..', '..'],
    ['. first', './x'],
    ['. in the middle', 'a/./x'],
    ['only .', '.'],
    ['an empty part', 'a//b'],
    ['a backslash', 'a\\b'],
    ['a backslash path', '..\\x'],
    ['a NUL', 'a\0b'],
    ['a slash at the end', 'a/'],
    ['the temp suffix', 'a/b.docstore-tmp'],
    ['only the temp suffix', '.docstore-tmp'],
  ]
  it.each(refused)('refuses a key that is %s', async (_what, key) => {
    await mkdir(root)
    await writeFile(join(outer, 'x'), 'outside')
    await expect(store.put(key, 'body')).rejects.toThrow(/refused/)
    await expect(store.put(key, 'body', { ifNoneMatch: '*' })).rejects.toThrow(/refused/)
    await expect(store.get(key)).rejects.toThrow(/refused/)
    await expect(store.delete(key)).rejects.toThrow(/refused/)
    // Nothing was made in the root or beside it, and the file beside it is as it was.
    expect(await everything(outer)).toEqual(['data/', 'x'])
    expect(await readFile(join(outer, 'x'), 'utf8')).toBe('outside')
  })

  it('stores and gives bytes exactly, also ones that are not text', async () => {
    const store = new DiskStore(join(outer, 'data'))
    const bytes = Buffer.from([0x00, 0x44, 0x53, 0xff, 0xfe, 0x80, 0x0a, 0xc3, 0x28])
    const put = await store.putBytes('a/b.bin', bytes)
    expect((await readFile(join(outer, 'data/a/b.bin'))).equals(bytes)).toBe(true)
    const got = await store.getBytes('a/b.bin')
    expect(got.status === 'ok' && Buffer.from(got.body).equals(bytes)).toBe(true)
    expect(await store.getBytes('a/b.bin', put.ok ? put.etag : '')).toEqual({ status: 'not-modified' })
    expect(await store.putBytes('a/b.bin', bytes, { ifNoneMatch: '*' })).toEqual({ ok: false, reason: 'conflict' })
    await store.put('a/t.json', '{"å":1}')
    const text = await store.getBytes('a/t.json')
    expect(text.status === 'ok' && Buffer.from(text.body).toString('utf8')).toBe('{"å":1}')
  })

  it('refuses a prefix that leads out of the folder, and lists nothing outside it', async () => {
    await writeFile(join(outer, 'x.json'), 'outside')
    await store.put('a/b.json', '{}')
    for (const prefix of ['../', '../x', 'a/../../', 'a/../', '/', '/tmp/', 'a//', './', 'a\\', 'a\0'])
      await expect(store.list(prefix)).rejects.toThrow(/refused/)
    // ".." with no slash after it is only the start of a name, and no name starts with it.
    expect(await store.list('..')).toEqual([])
    expect((await store.list('')).map((o) => o.key)).toEqual(['a/b.json'])
  })

  it('accepts dots and spaces that are part of a name', async () => {
    for (const key of ['.hidden', 'a/..b', 'a/b..', 'a/...', 'with space/and.dots.json', 'x.docstore-tmp.json', 'ünï/كلید.json']) {
      expect((await store.put(key, key)).ok).toBe(true)
      expect(await store.get(key)).toMatchObject({ status: 'ok', body: key })
    }
    expect((await store.list('')).length).toBe(7)
  })

  it('keeps a document as a file with exactly the body, and its documents for the next DiskStore on the folder', async () => {
    const body = JSON.stringify({ name: 'آنا', n: 1 })
    const put = await store.put('users/ana/profile.json', body)
    expect((await readFile(join(root, 'users', 'ana', 'profile.json'))).equals(Buffer.from(body, 'utf8'))).toBe(true)

    const again = new DiskStore(root)
    expect(await again.get('users/ana/profile.json')).toEqual({ status: 'ok', body, etag: put.ok && put.etag })
    expect(await again.get('users/ana/profile.json', put.ok ? put.etag : '')).toEqual({ status: 'not-modified' })
    expect((await again.list('users/')).map((o) => [o.key, o.etag])).toEqual([['users/ana/profile.json', put.ok && put.etag]])
    // The version read by one is the version the other accepts.
    expect((await again.put('users/ana/profile.json', '{}', { ifMatch: put.ok ? put.etag : '' })).ok).toBe(true)
  })

  it('gives the same content the same etag (as S3 does), and reads a file changed by hand', async () => {
    const a = await store.put('a.json', 'same')
    const b = await store.put('b.json', 'same')
    expect(a.ok && b.ok && a.etag === b.etag).toBe(true)
    expect(a.ok && a.etag).toMatch(/^"[0-9a-f]{32}"$/)
    await writeFile(join(root, 'a.json'), 'edited by hand')
    expect(await store.get('a.json', a.ok ? a.etag : '')).toMatchObject({ status: 'ok', body: 'edited by hand' })
    expect(await store.put('a.json', 'x', { ifMatch: a.ok ? a.etag : '' })).toEqual({ ok: false, reason: 'conflict' })
  })

  it('leaves no temporary files after writes, whether they succeed or are refused', async () => {
    const first = await store.put('a/b/c.json', 'one')
    await store.put('a/b/c.json', 'two', { ifMatch: first.ok ? first.etag : '' })
    await store.put('a/b/c.json', 'three', { ifMatch: '"stale"' })
    await store.put('a/b/c.json', 'four', { ifNoneMatch: '*' })
    await Promise.all(Array.from({ length: 30 }, (_, i) => store.put(`a/${i % 5}.json`, `body ${i}`)))
    await store.put('top.json', 'x')
    expect(await everything(root)).toEqual(['a/', 'a/0.json', 'a/1.json', 'a/2.json', 'a/3.json', 'a/4.json', 'a/b/', 'a/b/c.json', 'top.json'])
  })

  it('ignores temporary files left by a crash: not listed, not read, not in the way', async () => {
    await store.put('a/real.json', 'real')
    await writeFile(join(root, 'a', '.0123456789abcdef01.docstore-tmp'), 'half a docu')
    await writeFile(join(root, '.fedcba987654321001.docstore-tmp'), '')
    await mkdir(join(root, 'crashed'))
    await writeFile(join(root, 'crashed', '.aaaaaaaaaaaaaaaaaa.docstore-tmp'), 'half')

    expect((await store.list('')).map((o) => o.key)).toEqual(['a/real.json'])
    expect((await store.list('a/')).map((o) => o.key)).toEqual(['a/real.json'])
    expect((await store.list('a/.')).map((o) => o.key)).toEqual([])
    expect(await store.list('crashed/')).toEqual([])
    expect((await store.put('a/real.json', 'changed')).ok).toBe(true)
    expect((await store.put('crashed/new.json', 'new', { ifNoneMatch: '*' })).ok).toBe(true)
    expect(await store.get('a/real.json')).toMatchObject({ status: 'ok', body: 'changed' })
    expect((await store.list('')).map((o) => o.key)).toEqual(['a/real.json', 'crashed/new.json'])
  })

  it('lists in order of key, with the time the file was written', async () => {
    for (const key of ['b.json', 'a/z.json', 'a/b/c.json', 'a.json', 'a/a.json']) await store.put(key, key)
    const listed = await store.list('')
    expect(listed.map((o) => o.key)).toEqual(['a.json', 'a/a.json', 'a/b/c.json', 'a/z.json', 'b.json'])
    expect(listed[0].modified).toBe(Math.floor((await stat(join(root, 'a.json'))).mtimeMs))
    expect((await store.list('a')).map((o) => o.key)).toEqual(['a.json', 'a/a.json', 'a/b/c.json', 'a/z.json'])
    expect((await store.list('a/')).map((o) => o.key)).toEqual(['a/a.json', 'a/b/c.json', 'a/z.json'])
    expect((await store.list('a/b')).map((o) => o.key)).toEqual(['a/b/c.json'])
  })

  it('lists a root that does not exist yet as empty, and makes it on the first write', async () => {
    expect(await store.list('')).toEqual([])
    expect(await store.list('a/b/')).toEqual([])
    expect(await store.get('a.json')).toEqual({ status: 'missing' })
    await store.delete('a/b.json')
    expect(await everything(outer)).toEqual([])
    await store.put('a/b.json', '{}')
    expect(await everything(outer)).toEqual(['data/', 'data/a/', 'data/a/b.json'])
  })

  it('removes the folders a delete leaves empty, but not the root and not a folder still in use', async () => {
    await store.put('a/b/c/d.json', '{}')
    await store.put('a/keep.json', '{}')
    await store.delete('a/b/c/d.json')
    expect(await everything(root)).toEqual(['a/', 'a/keep.json'])
    await store.delete('a/keep.json')
    expect(await everything(outer)).toEqual(['data/'])
    await store.delete('a/keep.json')
    expect(await everything(outer)).toEqual(['data/'])
  })

  it('keeps every document when deletes empty a folder while other writes fill it', async () => {
    // Each round: one key is deleted (which removes the folder if it is empty) while others are written into the same folder.
    for (let round = 0; round < 25; round++) {
      await store.put('busy/deep/gone.json', 'x')
      const writes = Array.from({ length: 6 }, (_, i) => `busy/deep/${round}-${i}.json`)
      const results = await Promise.all([store.delete('busy/deep/gone.json'), ...writes.map((key) => store.put(key, key, { ifNoneMatch: '*' }))])
      expect(results.slice(1).every((res) => res && res.ok)).toBe(true)
      expect((await store.list('busy/')).map((o) => o.key)).toEqual(writes)
      await Promise.all(writes.map((key) => store.delete(key)))
      expect(await everything(root)).toEqual([])
    }
  })

  it('treats a folder as no document, and says so when a key would need a document to be a folder', async () => {
    await store.put('a/b.json', '{}')
    expect(await store.get('a')).toEqual({ status: 'missing' })
    expect(await store.get('a/b.json/c')).toEqual({ status: 'missing' })
    await store.delete('a')
    await store.delete('a/b.json/c')
    expect(await everything(root)).toEqual(['a/', 'a/b.json'])
    await expect(store.put('a', 'x')).rejects.toThrow()
    await expect(store.put('a/b.json/c', 'x')).rejects.toThrow()
    expect(await everything(root)).toEqual(['a/', 'a/b.json'])
    expect(await store.get('a/b.json')).toMatchObject({ status: 'ok', body: '{}' })
  })

  it('forgets a key once nothing is waiting to write it', async () => {
    await Promise.all(Array.from({ length: 50 }, (_, i) => store.put(`k/${i % 10}.json`, 'x')))
    await Promise.all(Array.from({ length: 10 }, (_, i) => store.delete(`k/${i}.json`)))
    await expect(store.put('../x', 'x')).rejects.toThrow()
    expect((store as unknown as { queues: Map<string, unknown> }).queues.size).toBe(0)
  })

  it('refuses an empty root, which would mean the working folder', () => {
    expect(() => new DiskStore('')).toThrow()
  })

  it('loses no change when 10 updates of one document run at once (Documents over a DocCache)', async () => {
    const docs = new Documents(new DocCache(store))
    const parse = (body: string) => JSON.parse(body) as number[]
    await Promise.all(Array.from({ length: 10 }, (_, i) => docs.update('users/ana/numbers.json', parse, (current) => [...(current ?? []), i])))
    const read = await docs.read('users/ana/numbers.json')
    expect(parse(read!.body).sort((a, b) => a - b)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9])
    expect(parse(await readFile(join(root, 'users', 'ana', 'numbers.json'), 'utf8')).length).toBe(10)
    // And through a second cache on the same store, as a second request path would have.
    const other = new Documents(new DocCache(store))
    await Promise.all([
      ...Array.from({ length: 5 }, (_, i) => docs.update('users/ana/numbers.json', parse, (current) => [...(current ?? []), 10 + i])),
      ...Array.from({ length: 5 }, (_, i) => other.update('users/ana/numbers.json', parse, (current) => [...(current ?? []), 15 + i])),
    ])
    expect(parse((await other.read('users/ana/numbers.json'))!.body).sort((a, b) => a - b)).toEqual(Array.from({ length: 20 }, (_, i) => i))
  })
})
