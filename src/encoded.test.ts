import { randomBytes } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { DocCache } from './cache.js'
import { Documents } from './documents.js'
import { constants, zstdCompressSync } from 'node:zlib'
import { CannotDecode, deriveKey, encodedStore, storeAgain, zstdFrameEnd, type Encoding } from './encoded.js'
import { MemoryStore } from './store.js'
import { failingStore, StoreFailure, storeConformance } from './testing/index.js'

const FIXED_ZSTD = '28b52ffd24176500003068656c6c6f200100994b11175eae0d'
const master = randomBytes(32)
/** Every owner's folder has its own key, made from one secret. */
const keys = (current = 'k1', secrets: Record<string, Uint8Array> = { k1: master }): NonNullable<Encoding['encrypt']> => ({
  current,
  key: (id, storageKey) => {
    if (!secrets[id]) throw new Error(`no key ${id}`)
    return deriveKey(secrets[id], storageKey.split('/').slice(0, 2).join('/'))
  },
})
const big = JSON.stringify({ cards: Array.from({ length: 400 }, (_, i) => ({ id: `c${i}`, term: `palabra ${i}`, meaning: `word ${i}`, streak: 0 })) })
const stored = (memory: MemoryStore, key: string) => Buffer.from(memory.objects.get(key)!.body, memory.objects.get(key)!.binary ? 'latin1' : 'utf8')

// Whatever is turned on, the store on top behaves as every store must.
storeConformance('encodedStore (zstd)', async () => ({ store: encodedStore(new MemoryStore(), { compress: 'zstd' }) }), { objects: 60 })
storeConformance('encodedStore (gzip, encrypted)', async () => ({ store: encodedStore(new MemoryStore(), { compress: 'gzip', encrypt: keys() }) }), {
  objects: 60,
})
storeConformance('encodedStore (nothing on)', async () => ({ store: encodedStore(new MemoryStore(), {}) }), { objects: 60 })

describe('compression', () => {
  it.each(['zstd', 'gzip'] as const)('stores large content smaller with %s and gives it back the same', async (how) => {
    const memory = new MemoryStore()
    const store = encodedStore(memory, { compress: how })
    await store.put('a.json', big)
    expect(stored(memory, 'a.json').length).toBeLessThan(big.length / 3)
    expect(await store.get('a.json')).toMatchObject({ status: 'ok', body: big })
  })

  it('leaves small content, and content it cannot make smaller, as plain text', async () => {
    const memory = new MemoryStore()
    const store = encodedStore(memory, { compress: { with: 'zstd', from: 100 } })
    await store.put('small.json', '{"n":1}')
    expect(memory.objects.get('small.json')).toMatchObject({ body: '{"n":1}' })
    expect(memory.objects.get('small.json')!.binary).toBeUndefined()
    // Too short to gain anything: the compressed form would be longer.
    const eager = encodedStore(memory, { compress: { with: 'gzip', from: 1 } })
    await eager.put('tiny.txt', 'ab')
    expect(memory.objects.get('tiny.txt')).toMatchObject({ body: 'ab' })
    expect(await eager.get('tiny.txt')).toMatchObject({ body: 'ab' })
  })

  it('reads what was stored before compression was turned on, and compresses it at the next write', async () => {
    const memory = new MemoryStore()
    await memory.put('old.json', big)
    const store = encodedStore(memory, { compress: 'zstd' })
    const found = await store.get('old.json')
    expect(found).toMatchObject({ status: 'ok', body: big })
    const docs = new Documents(new DocCache(store))
    await docs.update('old.json', JSON.parse, (now: { cards: unknown[] } | null) => ({ cards: now!.cards.slice(1) }))
    expect(memory.objects.get('old.json')!.binary).toBe(true)
    expect(JSON.parse((await docs.read('old.json'))!.body).cards).toHaveLength(399)
  })

  it('reads either kind whichever is configured now, and plain again when turned off', async () => {
    const memory = new MemoryStore()
    await encodedStore(memory, { compress: 'gzip' }).put('a.json', big)
    expect(await encodedStore(memory, { compress: 'zstd' }).get('a.json')).toMatchObject({ body: big })
    expect(await encodedStore(memory, {}).get('a.json')).toMatchObject({ body: big })
  })

  it('keeps plain text that looks like an encoded object apart from one', async () => {
    const memory = new MemoryStore()
    const store = encodedStore(memory, {})
    const tricky = '\u0000DS\u0001\u0001 not really encoded'
    await store.put('t.txt', tricky)
    expect(await store.get('t.txt')).toMatchObject({ status: 'ok', body: tricky })
  })
})

describe('the layout of an encoded object', () => {
  // Objects written today must stay readable by every later version: these bytes are that promise.
  it('is: NUL "DS", layout 1, flags, then the content', async () => {
    const memory = new MemoryStore()
    await encodedStore(memory, { compress: { with: 'gzip', from: 1 } }).put('a.txt', 'a'.repeat(100))
    const bytes = stored(memory, 'a.txt')
    expect([...bytes.subarray(0, 5)]).toEqual([0x00, 0x44, 0x53, 0x01, 0x02])
    expect([...bytes.subarray(5, 7)]).toEqual([0x1f, 0x8b]) // gzip's own first bytes
    await encodedStore(memory, { compress: { with: 'zstd', from: 1 } }).put('z.txt', 'a'.repeat(100))
    expect([...stored(memory, 'z.txt').subarray(0, 9)]).toEqual([0x00, 0x44, 0x53, 0x01, 0x01, 0x28, 0xb5, 0x2f, 0xfd])
    expect(stored(memory, 'z.txt')[9] & 0b100).toBe(0b100) // zstd's own checksum of the content is on
    await encodedStore(memory, { encrypt: keys('key-1', { 'key-1': master }) }).put('teams/t/e.txt', 'hello')
    const e = stored(memory, 'teams/t/e.txt')
    expect([...e.subarray(0, 6)]).toEqual([0x00, 0x44, 0x53, 0x01, 0x04, 5])
    expect(e.subarray(6, 11).toString()).toBe('key-1')
    expect(e.length).toBe(11 + 12 + 5 + 16) // header and key id, nonce, content, tag
  })

  it('reads an object written by this version of the layout, byte for byte', async () => {
    const memory = new MemoryStore()
    // "hello hello hello hello" gzipped, as stored by layout 1.
    const fixed = Buffer.from('0044530102' + '1f8b0800000000000013cb48cdc9c957c8402701e3513d8d17000000', 'hex')
    await memory.putBytes('fixed.txt', fixed)
    expect(await encodedStore(memory, {}).get('fixed.txt')).toMatchObject({ status: 'ok', body: 'hello hello hello hello' })
  })

  it('reads a zstd object written by this version of the layout, byte for byte', async () => {
    const memory = new MemoryStore()
    // "hello hello hello hello" with zstd and its checksum, as stored by layout 1.
    const fixed = Buffer.from('0044530101' + FIXED_ZSTD, 'hex')
    await memory.putBytes('fixed.txt', fixed)
    expect(await encodedStore(memory, {}).get('fixed.txt')).toMatchObject({ status: 'ok', body: 'hello hello hello hello' })
  })

  it('notices damage to a compressed object that is not encrypted', async () => {
    const memory = new MemoryStore()
    for (const how of ['zstd', 'gzip'] as const) {
      await encodedStore(memory, { compress: how }).put('a.json', big)
      const o = memory.objects.get('a.json')!
      const unnoticed: string[] = []
      for (let at = 5; at < o.body.length; at++) {
        const changed = Buffer.from(o.body, 'latin1')
        changed[at] ^= 4
        memory.objects.set('a.json', { ...o, body: changed.toString('latin1') })
        const read = await encodedStore(memory, {}).get('a.json').catch((err) => err)
        if (!(read instanceof CannotDecode) && read.body !== big)
          unnoticed.push(`${how} byte ${at} of ${o.body.length}: ${read instanceof Error ? read.message : `${read.body.length} characters, not ${big.length}`}`)
      }
      expect(unnoticed).toEqual([])
      // Cut short, at any length.
      for (const length of [5, 6, 20, o.body.length - 1]) {
        memory.objects.set('a.json', { ...o, body: o.body.slice(0, length) })
        await expect(encodedStore(memory, {}).get('a.json')).rejects.toBeInstanceOf(CannotDecode)
      }
    }
  })

  it('finds where a zstd frame ends, and that a frame cut short is not whole', async () => {
    const samples = [Buffer.from('x'), Buffer.alloc(300_000, 7), randomBytes(200_000), Buffer.from(big)]
    for (const sample of samples)
      for (const checksum of [0, 1]) {
        const frame = zstdCompressSync(sample, { params: { [constants.ZSTD_c_checksumFlag]: checksum } })
        expect(zstdFrameEnd(frame)).toBe(frame.length)
        for (let length = 0; length < frame.length; length += Math.max(1, Math.floor(frame.length / 300)))
          expect(zstdFrameEnd(frame.subarray(0, length))).toBeNull()
        expect(zstdFrameEnd(frame.subarray(0, frame.length - 1))).toBeNull()
        expect(zstdFrameEnd(Buffer.concat([frame, Buffer.from([0])]))).toBe(frame.length)
      }
    expect(zstdFrameEnd(Buffer.from('not zstd at all'))).toBeNull()
  })

  it('refuses to unpack an object into more than the limit', async () => {
    const memory = new MemoryStore()
    const bomb = Buffer.concat([Buffer.from([0x00, 0x44, 0x53, 0x01, 0x01]), zstdCompressSync(Buffer.alloc(8_000_000))])
    expect(bomb.length).toBeLessThan(2000)
    await memory.putBytes('bomb.json', bomb)
    await expect(encodedStore(memory, { maxBytes: 1_000_000 }).get('bomb.json')).rejects.toBeInstanceOf(CannotDecode)
    expect(await encodedStore(memory, {}).get('bomb.json')).toMatchObject({ status: 'ok' })
  })

  it('says so for settings it does not know: a compression, or a flag', async () => {
    const memory = new MemoryStore()
    await memory.putBytes('three.txt', Buffer.from([0x00, 0x44, 0x53, 0x01, 0x03, 0x41]))
    await expect(encodedStore(memory, {}).get('three.txt')).rejects.toThrow(/compressed in a way/)
    await memory.putBytes('bit.txt', Buffer.from([0x00, 0x44, 0x53, 0x01, 0x08, 0x41]))
    await expect(encodedStore(memory, {}).get('bit.txt')).rejects.toThrow(/settings this version does not know/)
  })

  it('says so when the layout is one it does not know', async () => {
    const memory = new MemoryStore()
    await memory.putBytes('future.txt', Buffer.from([0x00, 0x44, 0x53, 0x09, 0x00, 0x41]))
    await expect(encodedStore(memory, {}).get('future.txt')).rejects.toThrow(/layout 9/)
  })
})

describe('encryption', () => {
  it('stores nothing readable, and gives the content back', async () => {
    const memory = new MemoryStore()
    const store = encodedStore(memory, { encrypt: keys() })
    const secret = JSON.stringify({ diagnosis: 'something private', note: 'x'.repeat(50) })
    await store.put('teams/t1/record.json', secret)
    const bytes = stored(memory, 'teams/t1/record.json')
    expect(bytes.toString('latin1')).not.toContain('private')
    expect(bytes.toString('latin1')).not.toContain('diagnosis')
    expect(await store.get('teams/t1/record.json')).toMatchObject({ status: 'ok', body: secret })
  })

  it('encrypts small content too, and the same content differently each time', async () => {
    const memory = new MemoryStore()
    const store = encodedStore(memory, { encrypt: keys(), compress: 'zstd' })
    await store.put('teams/t1/a.json', '{"n":1}')
    const first = stored(memory, 'teams/t1/a.json')
    await store.put('teams/t1/a.json', '{"n":1}')
    expect(stored(memory, 'teams/t1/a.json').equals(first)).toBe(false)
    expect(first.toString('latin1')).not.toContain('"n"')
  })

  it('notices any change to what is stored', async () => {
    const memory = new MemoryStore()
    const store = encodedStore(memory, { encrypt: keys() })
    await store.put('teams/t1/a.json', big)
    const o = memory.objects.get('teams/t1/a.json')!
    for (const at of [8, 30, o.body.length - 1]) {
      const changed = Buffer.from(o.body, 'latin1')
      changed[at] ^= 1
      memory.objects.set('teams/t1/a.json', { ...o, body: changed.toString('latin1') })
      await expect(store.get('teams/t1/a.json')).rejects.toBeInstanceOf(CannotDecode)
    }
    memory.objects.set('teams/t1/a.json', { ...o, body: o.body.slice(0, 12) })
    await expect(store.get('teams/t1/a.json')).rejects.toThrow(/cut short/)
  })

  it('does not read an object moved to another name, or to another owner', async () => {
    const memory = new MemoryStore()
    const store = encodedStore(memory, { encrypt: keys() })
    await store.put('teams/t1/a.json', big)
    memory.objects.set('teams/t1/b.json', memory.objects.get('teams/t1/a.json')!)
    memory.objects.set('teams/t2/a.json', memory.objects.get('teams/t1/a.json')!)
    await expect(store.get('teams/t1/b.json')).rejects.toBeInstanceOf(CannotDecode)
    await expect(store.get('teams/t2/a.json')).rejects.toBeInstanceOf(CannotDecode)
  })

  it('cannot be read without the key, or with another', async () => {
    const memory = new MemoryStore()
    await encodedStore(memory, { encrypt: keys() }).put('teams/t1/a.json', big)
    await expect(encodedStore(memory, {}).get('teams/t1/a.json')).rejects.toThrow(/no keys are configured/)
    await expect(encodedStore(memory, { encrypt: keys('k1', { k1: randomBytes(32) }) }).get('teams/t1/a.json')).rejects.toBeInstanceOf(CannotDecode)
  })

  it('keeps old objects readable when the key is replaced, and writes with the new one', async () => {
    const memory = new MemoryStore()
    await encodedStore(memory, { encrypt: keys('k1') }).put('teams/t1/a.json', 'written with k1')
    const next = randomBytes(32)
    const store = encodedStore(memory, { encrypt: keys('k2', { k1: master, k2: next }) })
    expect(await store.get('teams/t1/a.json')).toMatchObject({ body: 'written with k1' })
    await store.put('teams/t1/a.json', 'written with k2')
    // The old key alone no longer reads it.
    await expect(encodedStore(memory, { encrypt: keys('k1') }).get('teams/t1/a.json')).rejects.toThrow('no key k2')
    expect(await store.get('teams/t1/a.json')).toMatchObject({ body: 'written with k2' })
  })

  it('reads what was stored before encryption was turned on, unless told to refuse it', async () => {
    const memory = new MemoryStore()
    await memory.put('teams/t1/old.json', '{"old":true}')
    await encodedStore(memory, { compress: { with: 'gzip', from: 1 } }).put('teams/t1/packed.json', big)
    const lenient = encodedStore(memory, { encrypt: keys() })
    expect(await lenient.get('teams/t1/old.json')).toMatchObject({ body: '{"old":true}' })
    expect(await lenient.get('teams/t1/packed.json')).toMatchObject({ body: big })
    const strict = encodedStore(memory, { encrypt: keys(), unencrypted: 'refuse' })
    await expect(strict.get('teams/t1/old.json')).rejects.toThrow(/not encrypted/)
    await expect(strict.get('teams/t1/packed.json')).rejects.toThrow(/not encrypted/)
  })

  it('does not call a key that could not be fetched a damaged object', async () => {
    const memory = new MemoryStore()
    await encodedStore(memory, { encrypt: keys() }).put('teams/t1/a.json', 'x')
    const down = encodedStore(memory, { encrypt: { current: 'k1', key: () => Promise.reject(new Error('key service is down')) } })
    const err = await down.get('teams/t1/a.json').catch((e) => e)
    expect(err).not.toBeInstanceOf(CannotDecode)
    expect(err.message).toBe('key service is down')
  })

  it('refuses keys of the wrong size and a missing current id', async () => {
    expect(() => encodedStore(new MemoryStore(), { encrypt: { current: '', key: () => master } })).toThrow(/current key/)
    const short = encodedStore(new MemoryStore(), { encrypt: { current: 'k', key: () => new Uint8Array(16) } })
    await expect(short.put('a', 'x')).rejects.toThrow(/32 bytes/)
    expect(() => deriveKey(new Uint8Array(8), 'x')).toThrow(/at least 32/)
  })

  it('derives the same key from the same inputs, and unrelated keys from different ones', () => {
    expect(deriveKey(master, 'teams/t1')).toEqual(deriveKey(master, 'teams/t1'))
    expect(deriveKey(master, 'teams/t1')).not.toEqual(deriveKey(master, 'teams/t2'))
    expect(deriveKey(master, 'teams/t1')).toHaveLength(32)
  })
})

describe('storing everything again', () => {
  it('compresses what was plain, makes it plain again, and moves objects to a new key', async () => {
    const memory = new MemoryStore()
    await memory.put('teams/t1/a.json', big)
    await memory.put('teams/t1/small.json', '{"n":1}')
    await memory.put('other/b.json', big)
    expect(await storeAgain(encodedStore(memory, { compress: 'zstd' }), 'teams/')).toEqual({ written: 2, changedMeanwhile: 0 })
    expect(memory.objects.get('teams/t1/a.json')!.binary).toBe(true)
    expect(memory.objects.get('other/b.json')!.binary).toBeUndefined()

    await storeAgain(encodedStore(memory, {}))
    for (const o of memory.objects.values()) expect(o.binary).toBeUndefined()
    expect(memory.objects.get('teams/t1/a.json')!.body).toBe(big)

    await storeAgain(encodedStore(memory, { encrypt: keys('k1') }), 'teams/')
    const next = { k1: master, k2: randomBytes(32) }
    await storeAgain(encodedStore(memory, { encrypt: keys('k2', next) }), 'teams/')
    // Nothing needs the old key any more.
    expect(await encodedStore(memory, { encrypt: keys('k2', { k2: next.k2 }) }).get('teams/t1/a.json')).toMatchObject({ body: big })
  })

  it('leaves an object that someone changed meanwhile as they stored it', async () => {
    const memory = new MemoryStore()
    await memory.put('a.json', big)
    const racing = encodedStore(memory, { compress: 'zstd' })
    const store = { ...racing, get: async (key: string) => { const found = await racing.get(key); await memory.put(key, '{"newer":true}'); return found } }
    expect(await storeAgain(store)).toEqual({ written: 0, changedMeanwhile: 1 })
    expect(memory.objects.get('a.json')!.body).toBe('{"newer":true}')
  })
})

describe('under the cache and Documents', () => {
  it('keeps a document whole when the store fails while it is written compressed, before or after the write', async () => {
    const memory = new MemoryStore()
    let fail: false | 'before' | 'after' = false
    const docs = new Documents(new DocCache(encodedStore(failingStore(memory, (op) => (op === 'put' ? fail : false)), { compress: { with: 'zstd', from: 1 } })))
    const add = (n: number) => docs.update('list.json', JSON.parse, (now: { all: number[] } | null) => (now?.all.includes(n) ? undefined : { all: [...(now?.all ?? []), n], pad: 'x'.repeat(300) }))
    await add(1)
    fail = 'before'
    await expect(add(2)).rejects.toBeInstanceOf(StoreFailure)
    fail = 'after'
    await expect(add(3)).rejects.toBeInstanceOf(StoreFailure)
    fail = false
    await add(3) // sent again, as a caller does
    await add(4)
    expect(JSON.parse((await docs.read('list.json'))!.body)).toMatchObject({ all: [1, 3, 4] })
    expect(memory.objects.get('list.json')!.binary).toBe(true)
  })

  it('loses no change when two servers write one encrypted, compressed document at once', async () => {
    const memory = new MemoryStore()
    const encoding: Encoding = { compress: { with: 'zstd', from: 1 }, encrypt: keys() }
    const servers = [new Documents(new DocCache(encodedStore(memory, encoding))), new Documents(new DocCache(encodedStore(memory, encoding)))]
    const key = 'teams/t1/list.json'
    const add = (docs: Documents, n: number) => docs.update(key, JSON.parse, (now: { all: number[] } | null) => ({ all: [...(now?.all ?? []), n] }))
    await Promise.all(Array.from({ length: 12 }, (_, i) => add(servers[i % 2], i)))
    const all = JSON.parse((await servers[0].read(key))!.body).all as number[]
    expect([...all].sort((a, b) => a - b)).toEqual(Array.from({ length: 12 }, (_, i) => i))
    expect(memory.objects.get(key)!.binary).toBe(true)
  })

  it('does not decode an unchanged document again: the store answers not-modified', async () => {
    const memory = new MemoryStore()
    let decrypted = 0
    const encrypt = keys()
    const store = encodedStore(memory, { encrypt: { ...encrypt, key: (id, k) => (decrypted++, encrypt.key(id, k)) } })
    const cache = new DocCache(store)
    await cache.put('teams/t1/a.json', big)
    const after = decrypted
    await cache.get('teams/t1/a.json')
    await cache.get('teams/t1/a.json')
    expect(decrypted).toBe(after)
  })
})
