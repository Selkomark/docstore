import { randomBytes } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { checkStorage } from '../check.js'
import type { BlobStore } from '../store.js'

export interface ConformanceOptions {
  /**
   * How many objects the paging test writes. More than 1,000 (the default, 1,050) shows a second
   * page; lower it for a store where a thousand writes take too long, and paging is then only
   * checked for "everything, once".
   */
  objects?: number
}

/**
 * What every `BlobStore` must do, as tests: run it against an adapter for another storage to know
 * that documents kept in it are safe. In a test file:
 *
 *   storeConformance('MyStore', async () => ({ store: new MyStore(...), close: async () => {...} }))
 *
 * `make` is called before each test and `close` after it. The store may be a fresh one each time
 * or the same shared bucket: every test keeps to its own random folder and removes what it wrote.
 *
 * Deliberately not asked for, because stores differ: the same etag for the same content, and any
 * order of a listing.
 */
export function storeConformance(
  name: string,
  make: () => Promise<{ store: BlobStore; close?: () => Promise<void> }>,
  options: ConformanceOptions = {},
) {
  describe(`${name} keeps the BlobStore contract`, () => {
    let store: BlobStore
    let close: (() => Promise<void>) | undefined
    /** This test's own folder. */
    let dir = ''

    beforeEach(async () => {
      dir = `conformance/${randomBytes(6).toString('hex')}/`
      ;({ store, close } = await make())
    })
    afterEach(async () => {
      try {
        for await (const page of store.listPages(dir)) await Promise.all(page.map((o) => store.delete(o.key)))
      } catch {
        // A store that cannot list or delete has failed its tests already; still close it.
      }
      await close?.()
    })

    const bodyOf = async (key: string) => {
      const got = await store.get(key)
      return got.status === 'ok' ? got.body : got.status
    }
    const mustPut = async (key: string, body: string) => {
      const res = await store.put(key, body)
      if (!res.ok) throw new Error(`an unconditional put of ${key} was refused`)
      return res.etag
    }

    it('says missing for a key that was never written', async () => {
      expect(await store.get(`${dir}nothing.json`)).toEqual({ status: 'missing' })
      expect(await store.get(`${dir}nothing.json`, '"abc"')).toEqual({ status: 'missing' })
    })

    it('gives back what was put, with the etag the put returned', async () => {
      const etag = await mustPut(`${dir}a.json`, '{"n":1}')
      expect(etag).toEqual(expect.any(String))
      expect(etag.length).toBeGreaterThan(0)
      expect(await store.get(`${dir}a.json`)).toEqual({ status: 'ok', body: '{"n":1}', etag })
    })

    it('gives a new etag when the content changes', async () => {
      const first = await mustPut(`${dir}a.json`, '{"n":1}')
      const second = await mustPut(`${dir}a.json`, '{"n":2}')
      expect(second).not.toBe(first)
      expect(await store.get(`${dir}a.json`)).toEqual({ status: 'ok', body: '{"n":2}', etag: second })
    })

    // A storage that cannot answer not-modified may send the content again: slower, and still right
    // (`checkStorage` warns about it). What it must never do is answer not-modified wrongly.
    const unchanged = (body: string, etag: string) => expect([{ status: 'not-modified' }, { status: 'ok', body, etag }])

    it('answers a get naming the current etag with not-modified (or the same content), and the content after a change', async () => {
      const first = await mustPut(`${dir}a.json`, 'one')
      unchanged('one', first).toContainEqual(await store.get(`${dir}a.json`, first))
      const second = await mustPut(`${dir}a.json`, 'two')
      expect(await store.get(`${dir}a.json`, first)).toEqual({ status: 'ok', body: 'two', etag: second })
      unchanged('two', second).toContainEqual(await store.get(`${dir}a.json`, second))
    })

    it('says missing for a deleted object, also to a get naming the etag it had', async () => {
      const etag = await mustPut(`${dir}a.json`, 'one')
      await store.delete(`${dir}a.json`)
      expect(await store.get(`${dir}a.json`, etag)).toEqual({ status: 'missing' })
      expect(await store.get(`${dir}a.json`)).toEqual({ status: 'missing' })
    })

    it('creates only once with ifNoneMatch *: the second is a conflict and changes nothing', async () => {
      const created = await store.put(`${dir}a.json`, 'first', { ifNoneMatch: '*' })
      expect(created.ok).toBe(true)
      expect(await store.put(`${dir}a.json`, 'second', { ifNoneMatch: '*' })).toEqual({ ok: false, reason: 'conflict' })
      expect(await store.get(`${dir}a.json`)).toEqual({ status: 'ok', body: 'first', etag: created.ok && created.etag })
    })

    it('replaces with ifMatch naming the current etag', async () => {
      const first = await mustPut(`${dir}a.json`, 'one')
      const res = await store.put(`${dir}a.json`, 'two', { ifMatch: first })
      expect(res.ok).toBe(true)
      expect(await store.get(`${dir}a.json`)).toEqual({ status: 'ok', body: 'two', etag: res.ok && res.etag })
    })

    it('refuses ifMatch naming an older etag, and changes nothing', async () => {
      const first = await mustPut(`${dir}a.json`, 'one')
      const second = await mustPut(`${dir}a.json`, 'two')
      expect(await store.put(`${dir}a.json`, 'three', { ifMatch: first })).toEqual({ ok: false, reason: 'conflict' })
      expect(await store.put(`${dir}a.json`, 'three', { ifMatch: '"0000000000000000"' })).toEqual({ ok: false, reason: 'conflict' })
      expect(await store.get(`${dir}a.json`)).toEqual({ status: 'ok', body: 'two', etag: second })
    })

    it('refuses ifMatch on a key that is not there, and does not create it', async () => {
      expect(await store.put(`${dir}a.json`, 'one', { ifMatch: '"0000000000000000"' })).toEqual({ ok: false, reason: 'conflict' })
      expect(await store.get(`${dir}a.json`)).toEqual({ status: 'missing' })
      // Also the version of a document deleted since it was read.
      const etag = await mustPut(`${dir}b.json`, 'one')
      await store.delete(`${dir}b.json`)
      expect(await store.put(`${dir}b.json`, 'two', { ifMatch: etag })).toEqual({ ok: false, reason: 'conflict' })
      expect(await store.get(`${dir}b.json`)).toEqual({ status: 'missing' })
    })

    it('overwrites with a put that has no condition', async () => {
      await mustPut(`${dir}a.json`, 'one')
      await mustPut(`${dir}a.json`, 'two')
      expect(await bodyOf(`${dir}a.json`)).toBe('two')
    })

    it('has nothing left after a delete, and the key can be created again', async () => {
      await mustPut(`${dir}a.json`, 'one')
      await store.delete(`${dir}a.json`)
      expect(await store.get(`${dir}a.json`)).toEqual({ status: 'missing' })
      expect(await store.list(dir)).toEqual([])
      expect((await store.put(`${dir}a.json`, 'again', { ifNoneMatch: '*' })).ok).toBe(true)
      expect(await bodyOf(`${dir}a.json`)).toBe('again')
    })

    it('does not mind deleting a key that is not there', async () => {
      await expect(store.delete(`${dir}nothing.json`)).resolves.toBeUndefined()
      await expect(store.delete(`${dir}no/such/folder/nothing.json`)).resolves.toBeUndefined()
    })

    it('lists the keys that start with a prefix, as text, and nothing else', async () => {
      const before = Date.now()
      const etags = new Map<string, string>()
      for (const key of ['users/ana/profile.json', 'users/ana/langs/de.json', 'users/anton/profile.json', 'users/bo/profile.json', 'top.json'])
        etags.set(dir + key, await mustPut(dir + key, `{"key":"${key}"}`))
      const after = Date.now()
      const keys = async (prefix: string) => (await store.list(dir + prefix)).map((o) => o.key.slice(dir.length)).sort()

      expect(await keys('')).toEqual(['top.json', 'users/ana/langs/de.json', 'users/ana/profile.json', 'users/anton/profile.json', 'users/bo/profile.json'])
      expect(await keys('users/ana/')).toEqual(['users/ana/langs/de.json', 'users/ana/profile.json'])
      // A prefix is the start of the key, not a folder: "users/an" is the start of both ana's and anton's.
      expect(await keys('users/an')).toEqual(['users/ana/langs/de.json', 'users/ana/profile.json', 'users/anton/profile.json'])
      expect(await keys('users/ana/profile.json')).toEqual(['users/ana/profile.json'])
      expect(await keys('to')).toEqual(['top.json'])
      expect(await keys('users/c')).toEqual([])
      expect(await keys('nothing/here/')).toEqual([])

      for (const o of await store.list(dir)) {
        expect(o.etag).toBe(etags.get(o.key))
        expect(Number.isFinite(o.modified)).toBe(true)
        // Written just now, give or take the store's clock and how finely it keeps time.
        expect(o.modified).toBeGreaterThan(before - 5 * 60_000)
        expect(o.modified).toBeLessThan(after + 5 * 60_000)
      }
    })

    it('lists the new etag after a change, and not a deleted key', async () => {
      await mustPut(`${dir}a.json`, 'one')
      await mustPut(`${dir}b.json`, 'one')
      const changed = await mustPut(`${dir}a.json`, 'two')
      await store.delete(`${dir}b.json`)
      expect((await store.list(dir)).map((o) => [o.key, o.etag])).toEqual([[`${dir}a.json`, changed]])
    })

    const objects = options.objects ?? 1050
    it(`lists ${objects} objects a page at a time: all of them, once, at most 1,000 a page`, async () => {
      const wanted = Array.from({ length: objects }, (_, i) => `${dir}many/${String(i).padStart(5, '0')}.json`)
      // A few at a time: enough to be quick, not so many that the store is flooded.
      for (let i = 0; i < wanted.length; i += 25) await Promise.all(wanted.slice(i, i + 25).map((key) => mustPut(key, '{}')))
      await mustPut(`${dir}other.json`, '{}')

      const seen: string[] = []
      let pages = 0
      for await (const page of store.listPages(`${dir}many/`)) {
        expect(page.length).toBeLessThanOrEqual(1000)
        pages++
        for (const o of page) seen.push(o.key)
      }
      expect(seen.length).toBe(objects)
      expect(new Set(seen).size).toBe(objects)
      expect([...seen].sort()).toEqual(wanted)
      if (objects > 1000) expect(pages).toBeGreaterThan(1)
      expect((await store.list(`${dir}many/`)).map((o) => o.key).sort()).toEqual(wanted)
    }, 60_000)

    it('yields no objects when listing a prefix with nothing under it', async () => {
      const seen = []
      for await (const page of store.listPages(`${dir}nothing/`)) seen.push(...page)
      expect(seen).toEqual([])
    })

    it('keeps text in any script, and an empty body, as they were', async () => {
      const text = JSON.stringify({ fa: 'سلام دنیا', zh: '你好，世界', emoji: '👩🏽‍💻🇫🇮', de: 'Größe', lines: 'a\nb\r\n\tc', quote: '"\\' })
      await mustPut(`${dir}unicode.json`, text)
      expect(await bodyOf(`${dir}unicode.json`)).toBe(text)
      await mustPut(`${dir}empty.json`, '')
      expect(await store.get(`${dir}empty.json`)).toMatchObject({ status: 'ok', body: '' })
    })

    it('keeps a body of 1 MB as it was', async () => {
      const big = 'abcdefghijklmnopqrstuvwxyz012345'.repeat(32 * 1024)
      expect(big.length).toBe(1024 * 1024)
      const etag = await mustPut(`${dir}big.json`, big)
      const got = await store.get(`${dir}big.json`)
      expect(got.status === 'ok' && got.body === big && got.etag === etag).toBe(true)
    }, 30_000)

    it('lets exactly one of 20 writers naming the same version win', async () => {
      const key = `${dir}race.json`
      const start = await mustPut(key, 'start')
      const results = await Promise.all(Array.from({ length: 20 }, (_, i) => store.put(key, `writer ${i}`, { ifMatch: start })))
      const winners = results.flatMap((res, i) => (res.ok ? [{ i, etag: res.etag }] : []))
      expect(winners.length).toBe(1)
      expect(results.filter((res) => !res.ok)).toEqual(Array.from({ length: 19 }, () => ({ ok: false, reason: 'conflict' })))
      expect(await store.get(key)).toEqual({ status: 'ok', body: `writer ${winners[0].i}`, etag: winners[0].etag })
    })

    it('lets exactly one of 20 writers creating the same key win', async () => {
      const key = `${dir}create-race.json`
      const results = await Promise.all(Array.from({ length: 20 }, (_, i) => store.put(key, `writer ${i}`, { ifNoneMatch: '*' })))
      const winners = results.flatMap((res, i) => (res.ok ? [{ i, etag: res.etag }] : []))
      expect(winners.length).toBe(1)
      expect(await store.get(key)).toEqual({ status: 'ok', body: `writer ${winners[0].i}`, etag: winners[0].etag })
    })

    it('keeps writes to different keys apart when they happen at once', async () => {
      const keys = Array.from({ length: 20 }, (_, i) => `${dir}apart/${i}.json`)
      await Promise.all(keys.map((key, i) => store.put(key, `body ${i}`, { ifNoneMatch: '*' })))
      expect(await Promise.all(keys.map(bodyOf))).toEqual(keys.map((_, i) => `body ${i}`))
    })

    it('passes checkStorage, and leaves nothing behind', async () => {
      await expect(checkStorage(store, `${dir}write-check/`)).resolves.toEqual(expect.any(Array))
      expect(await store.list(`${dir}write-check/`)).toEqual([])
    })
  })
}
