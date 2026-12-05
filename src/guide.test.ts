import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  CannotDecode,
  DiskStore,
  DocCache,
  Documents,
  MemoryStore,
  WritingStopped,
  checkStorage,
  createDocstore,
  deriveKey,
  encodedStore,
  guardWrites,
  measured,
  ownerKind,
  timedStore,
  type Owner,
} from './index.js'
import { countingStore, failingStore, slowStore, StoreFailure } from './testing/index.js'

/**
 * The examples of docs/guide.md and the README, run: if one of them stops working, the
 * documentation is wrong and this says so.
 */

interface Settings {
  name: string
  seats: number
  applied: string[]
}
const parse = (body: string) => JSON.parse(body) as Settings
const fresh: Settings = { name: 'New team', seats: 0, applied: [] }

describe('the guide', () => {
  it('sets up in three lines on a folder, and keeps the data for the next process', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'docstore-guide-'))
    try {
      const docs = new Documents(new DocCache(new DiskStore(folder)))
      const teams = ownerKind('teams')
      const key = `${teams.folder(teams.of('t_42'))}settings.json`
      expect(key).toBe('teams/t_42/settings.json')
      await docs.update(key, JSON.parse, (now: { seats: number } | null) => ({ seats: (now?.seats ?? 0) + 1 }))
      await docs.update(key, JSON.parse, (now: { seats: number } | null) => ({ seats: (now?.seats ?? 0) + 1 }))
      const later = new Documents(new DocCache(new DiskStore(folder)))
      expect(JSON.parse((await later.read(key))!.body)).toEqual({ seats: 2 })
    } finally {
      await rm(folder, { recursive: true, force: true })
    }
  })

  it('sets up from one configuration, with features as switches', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'docstore-guide-'))
    try {
      const { documents: docs, check } = createDocstore({ storage: { disk: folder } })
      expect(await check()).toEqual([])
      await docs.update('teams/t_42/settings.json', JSON.parse, (now: { seats: number } | null) => ({ seats: (now?.seats ?? 0) + 1 }))
      const all = createDocstore({ storage: { disk: folder }, cache: { maxBytes: 150e6 }, compress: 'zstd', timing: true })
      expect(JSON.parse((await all.documents.read('teams/t_42/settings.json'))!.body)).toEqual({ seats: 1 })
    } finally {
      await rm(folder, { recursive: true, force: true })
    }
  })

  it('uses Google Cloud Storage from its own entry point', async () => {
    const { GcsStore, gcsMetadataToken } = await import('./gcs-entry.js')
    const asked: string[] = []
    const store = new GcsStore({
      bucket: 'my-bucket',
      prefix: 'staging/',
      token: gcsMetadataToken({ fetch: (async () => new Response(JSON.stringify({ access_token: 't', expires_in: 3600 }))) as typeof fetch }),
      fetch: (async (url: string | URL | Request) => (asked.push(String(url)), new Response('', { status: 404 }))) as typeof fetch,
    })
    expect(await store.get('teams/t_42/settings.json')).toEqual({ status: 'missing' })
    expect(asked).toEqual(['https://storage.googleapis.com/storage/v1/b/my-bucket/o/staging%2Fteams%2Ft_42%2Fsettings.json?alt=media'])
  })

  it('makes owners from checked ids only, of one kind', () => {
    const teams = ownerKind('teams')
    const accounts = ownerKind('accounts', /^acc_[a-z0-9]{12}$/)
    const settingsKey = (team: Owner<'teams'>) => `${teams.folder(team)}settings.json`
    expect(settingsKey(teams.of('t_42'))).toBe('teams/t_42/settings.json')
    expect(accounts.folder(accounts.of('acc_0123456789ab'))).toBe('accounts/acc_0123456789ab/')
    expect(() => teams.of('../other')).toThrow('not an id of teams')
    expect(() => accounts.of('t_42')).toThrow('not an id of accounts')
    // @ts-expect-error an owner of another kind is not accepted
    settingsKey(accounts.of('acc_0123456789ab'))
  })

  it('reads, changes, creates only, repeats safely and deletes', async () => {
    const docs = new Documents(new DocCache(new MemoryStore()))
    const key = 'teams/t_42/settings.json'
    expect(await docs.read(key)).toBeNull()

    // Create only: the first call makes it, the second gets the one that is there.
    expect(await docs.update(key, parse, (now) => (now ? undefined : fresh))).toBe(fresh)
    expect(await docs.update(key, parse, (now) => (now ? undefined : { ...fresh, name: 'Other' }))).toEqual(fresh)

    // A change with an id, sent twice, counts once.
    const addSeat = (changeId: string) =>
      docs.update(key, parse, (now) => {
        if (now?.applied.includes(changeId)) return undefined
        return { ...now!, seats: now!.seats + 1, applied: [...now!.applied, changeId].slice(-500) }
      })
    await addSeat('c1')
    await addSeat('c1')
    expect((await addSeat('c2'))?.seats).toBe(2)

    expect(await docs.update(key, parse, () => null)).toBeNull()
    expect(await docs.read(key)).toBeNull()
  })

  it('loses neither change when two servers write one document at once', async () => {
    const memory = new MemoryStore()
    const servers = [new Documents(new DocCache(memory)), new Documents(new DocCache(memory))]
    const key = 'app/counter.json'
    const add = (docs: Documents) => docs.update(key, JSON.parse, (now: { n: number } | null) => ({ n: (now?.n ?? 0) + 1 }))
    await Promise.all(Array.from({ length: 10 }, (_, i) => add(servers[i % 2])))
    expect(JSON.parse(memory.objects.get(key)!.body)).toEqual({ n: 10 })
  })

  it('bounds the cache, sweeps it, and runs without one at a limit of zero', async () => {
    const memory = new MemoryStore()
    await memory.put('a', 'x'.repeat(100))
    await memory.put('b', 'y'.repeat(100))
    let now = 0
    const cache = new DocCache(memory, () => now, 150)
    await cache.get('a')
    await cache.get('b')
    expect(cache.size).toBe(1)
    expect(cache.bytes).toBe(100)
    now = 61 * 60_000
    expect(cache.sweep(60 * 60_000)).toBe(1)
    const none = new DocCache(memory, Date.now, 0)
    expect((await none.get('a'))?.body).toHaveLength(100)
    expect(none.bytes).toBe(0)
  })

  it('stops writing when told to, and undoes exactly what the work wrote', async () => {
    const memory = new MemoryStore()
    const docs = new Documents(new DocCache(memory))
    let exists = true
    const { written, result } = guardWrites(
      async () => exists,
      async () => {
        await docs.update('acc/a/one.json', JSON.parse, () => ({ n: 1 }))
        exists = false // the account goes while the work is still saving
        await docs.update('acc/a/two.json', JSON.parse, () => ({ n: 2 }))
      },
    )
    await expect(result).rejects.toBeInstanceOf(WritingStopped)
    expect(written.map((w) => w.key)).toEqual(['acc/a/one.json'])
    for (const { key, etag } of written) expect(await docs.removeIfUnchanged(key, etag)).toBe(true)
    expect(memory.objects.size).toBe(0)
  })

  it('reads an older version of a document in today\'s shape, and writes it back that way', async () => {
    const memory = new MemoryStore()
    await memory.put('teams/t/settings.json', JSON.stringify({ title: 'Old', seats: 3 }))
    const docs = new Documents(new DocCache(memory))
    const read = (body: string) => {
      const raw = JSON.parse(body)
      return raw.version === 2 ? raw : { version: 2, name: raw.title ?? 'Team', seats: raw.seats ?? 0 }
    }
    await docs.update('teams/t/settings.json', read, (now) => ({ ...now, seats: now.seats + 1 }))
    expect(JSON.parse(memory.objects.get('teams/t/settings.json')!.body)).toEqual({ version: 2, name: 'Old', seats: 4 })
  })

  it('compresses and encrypts a folder on disk when asked, and still reads what was there before', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'docstore-guide-'))
    try {
      const before = new Documents(new DocCache(new DiskStore(folder)))
      const list = { words: Array.from({ length: 300 }, (_, i) => `word ${i}`) }
      await before.update('teams/t_42/words.json', JSON.parse, () => list)

      const keys: Record<string, Uint8Array> = { '2026': new Uint8Array(32).fill(7) }
      const store = encodedStore(new DiskStore(folder), {
        compress: 'zstd',
        encrypt: { current: '2026', key: (id, storageKey) => deriveKey(keys[id], storageKey.split('/').slice(0, 2).join('/')) },
      })
      const docs = new Documents(new DocCache(store))
      expect(JSON.parse((await docs.read('teams/t_42/words.json'))!.body)).toEqual(list)
      await docs.update('teams/t_42/words.json', JSON.parse, (now: typeof list | null) => ({ words: [...now!.words, 'one more'] }))

      const onDisk = await readFile(join(folder, 'teams/t_42/words.json'))
      expect(onDisk.length).toBeLessThan(JSON.stringify(list).length / 2)
      expect(onDisk.toString('latin1')).not.toContain('word 1')
      expect(JSON.parse((await docs.read('teams/t_42/words.json'))!.body).words).toHaveLength(301)
      // Without the key it is not readable, and says so.
      await expect(encodedStore(new DiskStore(folder), {}).get('teams/t_42/words.json')).rejects.toBeInstanceOf(CannotDecode)
    } finally {
      await rm(folder, { recursive: true, force: true })
    }
  })

  it('checks the storage at start-up in the app\'s own folder, and measures a request', async () => {
    const memory = new MemoryStore()
    expect(await checkStorage(memory, '_myapp/write-check/')).toEqual([])
    expect(memory.objects.size).toBe(0)
    const docs = new Documents(new DocCache(timedStore(memory)))
    const timing = await measured(() => docs.update('app/x.json', JSON.parse, () => ({ n: 1 })))
    expect(timing.calls).toBe(2)
    expect(timing.kinds.read.calls).toBe(1)
    expect(timing.kinds.write.calls).toBe(1)
  })

  it('has stores for tests that are slow, fail on purpose, and count', async () => {
    const memory = new MemoryStore()
    const flaky = failingStore(memory, (op, key) => (op === 'put' && key.endsWith('settings.json') ? 'after' : false))
    await expect(flaky.put('t/settings.json', '{}')).rejects.toBeInstanceOf(StoreFailure)
    expect(memory.objects.has('t/settings.json')).toBe(true) // the store did the work; the answer was lost
    const { store, calls } = countingStore(slowStore(memory, { put: 1 }))
    await store.put('t/other.json', '{}')
    await store.get('t/other.json')
    expect([calls.put, calls.get]).toEqual([1, 1])
  })
})
