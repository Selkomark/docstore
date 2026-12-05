import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { createDocstore, deriveKey, measured, MemoryStore, type BlobStore } from './index.js'
import { storeConformance } from './testing/index.js'

const big = JSON.stringify({ words: Array.from({ length: 300 }, (_, i) => `word ${i}`) })
const key = new Uint8Array(32).fill(9)

// Whatever is switched on, the store that comes out behaves as every store must.
storeConformance('createDocstore: everything on', async () => ({ store: createDocstore({ storage: 'memory', compress: 'zstd', encrypt: { current: 'k', key: () => key }, timing: true }).store }), { objects: 60 })

describe('createDocstore', () => {
  it('needs only where the data lives', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'docstore-config-'))
    try {
      const { documents, check } = createDocstore({ storage: { disk: folder } })
      expect(await check()).toEqual([])
      await documents.update('teams/t/settings.json', JSON.parse, () => ({ seats: 3 }))
      expect(JSON.parse(await readFile(join(folder, 'teams/t/settings.json'), 'utf8'))).toEqual({ seats: 3 })
      // Another process on the same folder.
      expect(JSON.parse((await createDocstore({ storage: { disk: folder } }).documents.read('teams/t/settings.json'))!.body)).toEqual({ seats: 3 })
    } finally {
      await rm(folder, { recursive: true, force: true })
    }
  })

  it('turns each feature on and off without touching the data or the code that uses it', async () => {
    const storage = new MemoryStore()
    const plain = createDocstore({ storage })
    await plain.documents.update('a.json', JSON.parse, () => JSON.parse(big))
    expect(storage.objects.get('a.json')!.binary).toBeUndefined()

    const packed = createDocstore({ storage, compress: 'zstd' })
    expect((await packed.documents.read('a.json'))!.body).toBe(big)
    await packed.documents.update('a.json', JSON.parse, (now: { words: string[] } | null) => ({ words: [...now!.words, 'more'] }))
    expect(storage.objects.get('a.json')!.binary).toBe(true)

    const secret = createDocstore({ storage, compress: 'zstd', encrypt: { current: 'k1', key: (_id, k) => deriveKey(key, k) } })
    await secret.documents.update('a.json', JSON.parse, (now: { words: string[] } | null) => ({ words: [...now!.words, 'secret'] }))
    expect(storage.objects.get('a.json')!.body).not.toContain('word')

    // Off again (`false` or left out): what is there stays readable where it can be, and new writes are plain.
    const off = createDocstore({ storage, compress: false, encrypt: false })
    await expect(off.documents.read('a.json')).rejects.toThrow(/no keys are configured/)
    await createDocstore({ storage, encrypt: { current: 'k1', key: (_id, k) => deriveKey(key, k) }, compress: 'zstd' }).documents.update('b.json', JSON.parse, () => JSON.parse(big))
    await createDocstore({ storage, compress: 'gzip' }).documents.update('c.json', JSON.parse, () => JSON.parse(big))
    expect((await off.documents.read('c.json'))!.body).toBe(big)
    await off.documents.update('c.json', JSON.parse, (now: { words: string[] } | null) => ({ words: now!.words }))
    expect(storage.objects.get('c.json')!.binary).toBeUndefined()
  })

  it('keeps documents in memory unless told not to, within a limit, and sweeps', async () => {
    const storage = new MemoryStore()
    const kept = createDocstore({ storage })
    await kept.documents.update('a.json', JSON.parse, () => ({ n: 1 }))
    expect(kept.cache.size).toBe(1)
    await new Promise((r) => setTimeout(r, 5))
    kept.sweep(1)
    expect(kept.cache.size).toBe(0)

    const none = createDocstore({ storage, cache: false })
    await none.documents.read('a.json')
    expect(none.cache.size).toBe(0)

    const small = createDocstore({ storage, cache: { maxBytes: 1 } })
    await small.documents.read('a.json')
    expect(small.cache.bytes).toBeLessThanOrEqual(1)
  })

  it('measures storage calls only when timing is on', async () => {
    const on = createDocstore({ storage: 'memory', timing: true })
    const off = createDocstore({ storage: 'memory' })
    expect((await measured(() => on.documents.update('a.json', JSON.parse, () => ({ n: 1 })))).calls).toBeGreaterThan(0)
    expect((await measured(() => off.documents.update('a.json', JSON.parse, () => ({ n: 1 })))).calls).toBe(0)
  })

  it('checks in the folder it is given, and says so when a storage cannot take what was asked', async () => {
    const storage = new MemoryStore()
    const seen: string[] = []
    const put = storage.put.bind(storage)
    storage.put = (k, b, c) => (seen.push(k), put(k, b, c))
    await createDocstore({ storage, checkFolder: '_myapp/check/' }).check()
    expect(seen.length).toBeGreaterThan(0)
    expect(seen.every((k) => k.startsWith('_myapp/check/'))).toBe(true)

    const textOnly: BlobStore = { get: storage.get.bind(storage), put, delete: storage.delete.bind(storage), list: storage.list.bind(storage), listPages: storage.listPages.bind(storage) }
    expect(() => createDocstore({ storage: textOnly, compress: 'gzip' })).toThrow(/takes bytes/)
    await createDocstore({ storage: textOnly }).documents.update('t.json', JSON.parse, () => ({ ok: true }))
    expect(storage.objects.get('t.json')!.body).toBe('{"ok":true}')
  })

  it('passes on what to do with unencrypted objects and how much one may unpack to', async () => {
    const storage = new MemoryStore()
    await createDocstore({ storage, compress: 'zstd' }).documents.update('a.json', JSON.parse, () => JSON.parse(big))
    const encrypt = { current: 'k', key: () => key }
    await expect(createDocstore({ storage, encrypt, unencrypted: 'refuse' }).documents.read('a.json')).rejects.toThrow(/not encrypted/)
    expect((await createDocstore({ storage, encrypt }).documents.read('a.json'))!.body).toBe(big)
    await expect(createDocstore({ storage, maxBytes: 100 }).documents.read('a.json')).rejects.toThrow(/does not decompress/)
  })

  it('makes a change journal on the same documents', async () => {
    const { documents, journal } = createDocstore({ storage: 'memory' })
    interface Note { id: string; text: string }
    interface Pad { notes: string[]; applied: string[] }
    const pads = journal<string, Note>({
      key: (owner) => `${owner}/journal.json`,
      id: (n) => n.id,
      targets: () => [{ type: 'pad', id: 'main' }],
      types: {
        pad: {
          empty: (): Pad => ({ notes: [], applied: [] }),
          apply: (doc: Pad | null, n) => (doc!.applied.includes(n.id) ? doc : { notes: [...doc!.notes, n.text], applied: [...doc!.applied, n.id] }),
          update: (owner, id, change, wrote) => documents.update(`${owner}/${id}.json`, JSON.parse, change, wrote),
          read: async (owner, id) => {
            const found = await documents.read(`${owner}/${id}.json`)
            return found && { doc: JSON.parse(found.body), version: found.etag }
          },
        },
      },
    })
    const work = pads.open('ana')
    await work.add([{ id: '1', text: 'hej' }])
    expect((await work.read<Pad>('pad', 'main'))!.doc.notes).toEqual(['hej'])
    await work.fold()
    expect(JSON.parse((await documents.read('ana/main.json'))!.body).notes).toEqual(['hej'])
  })
})
