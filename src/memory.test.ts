import { describe, expect, it } from 'vitest'
import { MemoryStore, collect } from './store.js'
import { StoreFailure, countingStore, failingStore, slowStore, storeConformance } from './testing/index.js'

storeConformance('MemoryStore', async () => ({ store: new MemoryStore() }))

const filled = async (count = 3) => {
  const inner = new MemoryStore()
  for (let i = 0; i < count; i++) await inner.put(`docs/${String(i).padStart(4, '0')}.json`, `{"n":${i}}`)
  return inner
}
const timed = async (work: () => Promise<unknown>) => {
  const start = performance.now()
  await work()
  return performance.now() - start
}

describe('slowStore', () => {
  it('waits as long as told before each kind of call, and passes the answer on', async () => {
    const inner = await filled()
    const store = slowStore(inner, { get: 80, put: 40 })
    // Timers may fire a touch early and a busy machine makes everything late: generous both ways.
    expect(await timed(async () => expect(await store.get('docs/0000.json')).toMatchObject({ status: 'ok', body: '{"n":0}' }))).toBeGreaterThan(70)
    const put = await timed(async () => expect((await store.put('docs/new.json', 'x', { ifNoneMatch: '*' })).ok).toBe(true))
    expect(put).toBeGreaterThan(30)
    expect(put).toBeLessThan(2000)
    // Nothing given for delete and list: no wait.
    expect(await timed(() => store.delete('docs/new.json'))).toBeLessThan(40)
    expect(await timed(async () => expect((await store.list('docs/')).length).toBe(3))).toBeLessThan(40)
    expect(inner.objects.has('docs/new.json')).toBe(false)
  })

  it('takes a function, and waits once for a whole listing', async () => {
    const inner = await filled(2100)
    const asked: string[] = []
    const store = slowStore(inner, (op, key) => {
      asked.push(`${op} ${key}`)
      return op === 'list' ? 60 : 0
    })
    let pages = 0
    const took = await timed(async () => {
      for await (const page of store.listPages('docs/')) pages += page.length ? 1 : 0
    })
    expect(pages).toBe(3)
    expect(took).toBeGreaterThan(50)
    expect(asked).toEqual(['list docs/'])
    await store.get('docs/0000.json')
    expect(asked).toEqual(['list docs/', 'get docs/0000.json'])
  })
})

describe('failingStore', () => {
  it('fails before: the inner store never sees the call', async () => {
    const inner = await filled()
    const store = failingStore(inner, () => 'before')
    inner.calls.get = inner.calls.put = 0
    await expect(store.put('docs/new.json', 'x')).rejects.toBeInstanceOf(StoreFailure)
    await expect(store.put('docs/0000.json', 'changed')).rejects.toMatchObject({ op: 'put', key: 'docs/0000.json', when: 'before' })
    await expect(store.get('docs/0000.json')).rejects.toBeInstanceOf(StoreFailure)
    await expect(store.delete('docs/0001.json')).rejects.toBeInstanceOf(StoreFailure)
    await expect(store.list('docs/')).rejects.toBeInstanceOf(StoreFailure)
    await expect(collect(store.listPages('docs/'))).rejects.toBeInstanceOf(StoreFailure)
    expect(inner.calls).toEqual({ get: 0, put: 0 })
    expect([...inner.objects.keys()]).toEqual(['docs/0000.json', 'docs/0001.json', 'docs/0002.json'])
    expect(inner.objects.get('docs/0000.json')!.body).toBe('{"n":0}')
  })

  it('fails after: the inner store did the work, and the caller is not told', async () => {
    const inner = await filled()
    const store = failingStore(inner, () => 'after')
    await expect(store.put('docs/new.json', 'x', { ifNoneMatch: '*' })).rejects.toMatchObject({ op: 'put', when: 'after' })
    expect(inner.objects.get('docs/new.json')!.body).toBe('x')
    await expect(store.delete('docs/0001.json')).rejects.toBeInstanceOf(StoreFailure)
    expect(inner.objects.has('docs/0001.json')).toBe(false)
    inner.calls.get = 0
    await expect(store.get('docs/0000.json')).rejects.toBeInstanceOf(StoreFailure)
    expect(inner.calls.get).toBe(1)
    await expect(store.list('docs/')).rejects.toBeInstanceOf(StoreFailure)
    // A listing that fails after hands on no page at all.
    const seen: unknown[] = []
    await expect(
      (async () => {
        for await (const page of store.listPages('docs/')) seen.push(page)
      })(),
    ).rejects.toBeInstanceOf(StoreFailure)
    expect(seen).toEqual([])
  })

  it('fails only the calls chosen, and lets the rest through', async () => {
    const inner = await filled()
    let puts = 0
    const store = failingStore(inner, (op, key) => (op === 'put' && key === 'docs/0000.json' && ++puts === 2 ? 'after' : false))
    expect((await store.put('docs/0000.json', 'first')).ok).toBe(true)
    await expect(store.put('docs/0000.json', 'second')).rejects.toBeInstanceOf(StoreFailure)
    expect((await store.put('docs/0001.json', 'other')).ok).toBe(true)
    expect(await store.get('docs/0000.json')).toMatchObject({ status: 'ok', body: 'second' })
    expect((await store.list('docs/')).length).toBe(3)
    expect((await collect(store.listPages('docs/'))).length).toBe(3)
    expect(new StoreFailure('get', 'k', 'before')).toBeInstanceOf(Error)
  })
})

describe('countingStore', () => {
  it('counts each kind of call and keeps them in order, a listing as one', async () => {
    const { store, calls } = countingStore(await filled(2100))
    await store.get('docs/0000.json')
    await store.get('docs/0000.json', '"x"')
    await store.put('docs/a.json', 'a')
    await store.put('docs/a.json', 'b', { ifNoneMatch: '*' })
    await store.delete('docs/a.json')
    expect((await store.list('docs/')).length).toBe(2100)
    let pages = 0
    for await (const page of store.listPages('docs/00')) pages += page.length ? 1 : 0
    expect(pages).toBe(1)
    for await (const page of store.listPages('docs/')) pages += page.length ? 1 : 0
    expect(pages).toBe(4)

    expect({ get: calls.get, put: calls.put, delete: calls.delete, list: calls.list }).toEqual({ get: 2, put: 2, delete: 1, list: 3 })
    expect(calls.all).toEqual([
      { op: 'get', key: 'docs/0000.json' },
      { op: 'get', key: 'docs/0000.json' },
      { op: 'put', key: 'docs/a.json' },
      { op: 'put', key: 'docs/a.json' },
      { op: 'delete', key: 'docs/a.json' },
      { op: 'list', key: 'docs/' },
      { op: 'list', key: 'docs/00' },
      { op: 'list', key: 'docs/' },
    ])

    calls.reset()
    expect({ get: calls.get, put: calls.put, delete: calls.delete, list: calls.list, all: calls.all }).toEqual({ get: 0, put: 0, delete: 0, list: 0, all: [] })
    await store.get('docs/0000.json')
    expect(calls.get).toBe(1)
    expect(calls.all).toEqual([{ op: 'get', key: 'docs/0000.json' }])
  })

  it('counts a call that fails too', async () => {
    const { store, calls } = countingStore(failingStore(new MemoryStore(), () => 'before'))
    await expect(store.put('a', 'b')).rejects.toBeInstanceOf(StoreFailure)
    expect(calls.put).toBe(1)
  })
})
