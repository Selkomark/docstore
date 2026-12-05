import { describe, expect, it } from 'vitest'
import { DocCache } from './cache.js'
import { Documents, WritingStopped } from './documents.js'
import { journalEngine, named } from './journal.js'
import { MemoryStore } from './store.js'
import { failingStore, StoreFailure } from './testing/index.js'

/**
 * A small app on the journal: teams keep lists of words. A change adds a word to a list, counts it
 * in the team's totals (only while the list exists) and notes it in a log.
 */
interface Change {
  id: string
  list: string
  word: string
}
interface List {
  words: string[]
  applied: string[]
}
interface Totals {
  words: number
  applied: string[]
}
interface Log {
  lines: string[]
}
const once = <D extends { applied: string[] }>(doc: D, id: string, change: (doc: D) => Omit<D, 'applied'>): D =>
  doc.applied.includes(id) ? doc : ({ ...change(doc), applied: [...doc.applied, id].slice(-500) } as D)

function app(store: MemoryStore | ReturnType<typeof failingStore<MemoryStore>>, more: { full?: number; chunk?: number } = {}) {
  const docs = new Documents(new DocCache(store))
  const key = { list: (team: string, id: string) => `teams/${team}/lists/${id}.json`, totals: (team: string) => `teams/${team}/totals.json`, log: (team: string) => `teams/${team}/log.json` }
  const read = async <D>(k: string) => {
    const found = await docs.read(k)
    return found ? { doc: JSON.parse(found.body) as D, version: found.etag } : null
  }
  const journal = journalEngine<string, Change>({
    documents: docs,
    key: (team) => `teams/${team}/journal.json`,
    id: (c) => c.id,
    targets: (c) => [
      { type: 'list', id: c.list },
      { type: 'totals', id: '', needs: { type: 'list', id: c.list } },
      { type: 'log', id: '', needs: { type: 'list', id: c.list } },
    ],
    types: {
      list: {
        primary: true,
        apply: (doc: List | null, c) => once(doc!, c.id, (d) => ({ words: [...d.words, c.word] })),
        update: (team, id, change, wrote) => docs.update(key.list(team, id), JSON.parse, change, wrote),
        read: (team, id) => read<List>(key.list(team, id)),
      },
      totals: {
        empty: (): Totals => ({ words: 0, applied: [] }),
        apply: (doc: Totals | null, c) => once(doc!, c.id, (d) => ({ words: d.words + 1 })),
        update: (team, _id, change, wrote) => docs.update(key.totals(team), JSON.parse, change, wrote),
        read: (team) => read<Totals>(key.totals(team)),
      },
      log: {
        versions: false,
        apply: (doc: Log | null, c) => ((doc?.lines ?? []).includes(c.id) ? doc : { lines: [...(doc?.lines ?? []), c.id] }),
        update: (team, _id, change) => docs.update(key.log(team), JSON.parse, change),
      },
    },
    ...more,
  })
  const makeList = (team: string, id: string) => docs.update<List>(key.list(team, id), JSON.parse, (cur) => cur ?? { words: [], applied: [] })
  return { docs, journal, makeList, key }
}
let n = 0
const add = (word: string, list = 'a'): Change => ({ id: `c${++n}`, list, word })
const file = (store: MemoryStore, k: string) => (store.objects.has(k) ? JSON.parse(store.objects.get(k)!.body) : null)

describe('the journal', () => {
  it('saves a change with one small write, and every server reads it at once', async () => {
    const store = new MemoryStore()
    const a = app(store)
    const b = app(store)
    await a.makeList('t', 'a')
    const puts = store.calls.put
    const change = add('hund')
    await a.journal.open('t').add([change])
    expect(store.calls.put).toBe(puts + 1)
    expect(file(store, 'teams/t/lists/a.json').words).toEqual([]) // the list itself is not written
    expect(file(store, 'teams/t/journal.json')).toEqual({ version: 1, entries: [change] })

    const list = await b.journal.open('t').read<List>('list', 'a')
    expect(list!.doc.words).toEqual(['hund'])
    expect(list!.changed).toEqual([change.id])
    expect((await b.journal.open('t').read<Totals>('totals', ''))!.doc.words).toBe(1)
  })

  it('folds the changes into the documents and out of the journal, and what is read stays the same, by content and by name', async () => {
    const store = new MemoryStore()
    const { journal, makeList } = app(store)
    await makeList('t', 'a')
    const changes = [add('hund'), add('kat'), add('fugl')]
    const work = journal.open('t')
    await work.add(changes)
    const before = { list: await work.read<List>('list', 'a'), totals: await work.read<Totals>('totals', '') }
    const etag = store.objects.get('teams/t/lists/a.json')!.etag
    expect(before.list!.version).toBe(named(etag, changes.map((c) => c.id)))

    await work.fold()
    expect(file(store, 'teams/t/lists/a.json').words).toEqual(['hund', 'kat', 'fugl'])
    expect(file(store, 'teams/t/totals.json').words).toBe(3)
    expect(file(store, 'teams/t/log.json').lines).toEqual(changes.map((c) => c.id))
    const left = file(store, 'teams/t/journal.json')
    expect(left.entries).toEqual([])
    expect(left.done).toEqual(changes.map((c) => c.id))
    expect(left.replaced).toEqual([etag])
    // Names for the list and the totals, none for the log.
    expect(Object.keys(left.names)).toHaveLength(2)

    const after = { list: await journal.open('t').read<List>('list', 'a'), totals: await journal.open('t').read<Totals>('totals', '') }
    expect(after.list!.doc).toEqual(before.list!.doc)
    expect(after.list!.version).toBe(before.list!.version)
    expect(after.totals!.version).toBe(before.totals!.version)
    // A change after the folding goes on from that name.
    const next = add('ko')
    await journal.open('t').add([next])
    expect((await journal.open('t').read<List>('list', 'a'))!.version).toBe(named(before.list!.version, [next.id]))
  })

  it('does not add a change that is given again, in the journal or folded lately', async () => {
    const store = new MemoryStore()
    const { journal, makeList } = app(store)
    await makeList('t', 'a')
    const change = add('hund')
    await journal.open('t').add([change])
    await journal.open('t').add([change, change])
    expect(file(store, 'teams/t/journal.json').entries).toHaveLength(1)
    await journal.open('t').fold()
    await journal.open('t').add([change])
    expect(file(store, 'teams/t/journal.json').entries).toEqual([])
    expect((await journal.open('t').read<List>('list', 'a'))!.doc.words).toEqual(['hund'])
  })

  it('counts a change for a document that is gone for nothing, when read and when folded', async () => {
    const store = new MemoryStore()
    const { journal, makeList } = app(store)
    await makeList('t', 'a')
    await journal.open('t').add([add('hund'), add('spøgelse', 'gone')])
    expect(await journal.open('t').read<List>('list', 'gone')).toBeNull()
    expect((await journal.open('t').read<Totals>('totals', ''))!.doc.words).toBe(1)
    await journal.open('t').fold()
    expect(file(store, 'teams/t/totals.json').words).toBe(1)
    expect(file(store, 'teams/t/log.json').lines).toHaveLength(1)
    expect(store.objects.has('teams/t/lists/gone.json')).toBe(false)
    expect(file(store, 'teams/t/journal.json').entries).toEqual([])
  })

  it('folds a full journal before adding more, and says when it is due', async () => {
    const store = new MemoryStore()
    const { journal, makeList } = app(store, { full: 5, chunk: 3 })
    await makeList('t', 'a')
    const work = journal.open('t')
    await work.add(Array.from({ length: 4 }, (_, i) => add(`w${i}`)))
    expect(work.due(4)).toBe(true)
    expect(work.due(5)).toBe(false)
    await work.add([add('x'), add('y')])
    expect(file(store, 'teams/t/journal.json').entries).toHaveLength(2)
    expect(file(store, 'teams/t/lists/a.json').words).toHaveLength(4)
    expect((await journal.open('t').read<List>('list', 'a'))!.doc.words).toEqual(['w0', 'w1', 'w2', 'w3', 'x', 'y'])
  })

  it('tells a piece of work exactly what it added: the name before and the name after', async () => {
    const store = new MemoryStore()
    const { journal, makeList } = app(store)
    await makeList('t', 'a')
    const earlier = add('hund')
    await journal.open('t').add([earlier])
    const work = journal.open('t')
    expect(work.addedTo('list', 'a', 'x')).toBeNull()
    const mine = [add('kat'), add('ko', 'b')]
    await work.add(mine)
    const view = await work.view()
    const etag = store.objects.get('teams/t/lists/a.json')!.etag
    const told = work.addedTo('list', 'a', view.base(etag))!
    expect(told.before).toBe(named(etag, [earlier.id]))
    expect(told.after).toBe(named(etag, [earlier.id, mine[0].id]))
    expect(told.added).toEqual([mine[0]])
    // After this work folds, the names are still those, and it knows which changes changed the document.
    await work.fold()
    const now = store.objects.get('teams/t/lists/a.json')!.etag
    const again = work.addedTo('list', 'a', (await work.view()).base(now))!
    expect([again.before, again.after]).toEqual([told.before, told.after])
    expect(again.changedByFolding).toEqual([earlier.id, mine[0].id])
  })

  it('belongs to one life of its owner: an older one is written over, a newer one stops the work', async () => {
    const store = new MemoryStore()
    const { journal, makeList } = app(store)
    await makeList('t', 'a')
    await journal.open('t', 1).add([add('old')])
    expect((await journal.open('t', 2).read<List>('list', 'a'))!.doc.words).toEqual([])
    await journal.open('t', 2).add([add('new')])
    expect(file(store, 'teams/t/journal.json')).toMatchObject({ generation: 2, entries: [{ word: 'new' }] })
    await expect(journal.open('t', 1).add([add('late')])).rejects.toBeInstanceOf(WritingStopped)
    await expect(journal.open('t', 1).fold(true)).resolves.toBeUndefined()
    expect(file(store, 'teams/t/journal.json').entries).toHaveLength(1)
  })

  it('misses nothing when another server folds between its two reads, also for documents a folding creates', async () => {
    const store = new MemoryStore()
    const a = app(store)
    const b = app(store)
    await a.makeList('t', 'a')
    await a.journal.open('t').add([add('hund'), add('kat')])
    // Server b has read the journal; a folds; then b reads the documents.
    const work = b.journal.open('t')
    await work.view()
    await a.journal.open('t').fold()
    expect((await work.read<List>('list', 'a'))!.doc.words).toEqual(['hund', 'kat'])
    expect((await work.read<Totals>('totals', ''))!.doc.words).toBe(2) // the folding made this file
    // And the other way round is how an app must not read: the journal after the document.
  })

  it('folds what is only for a document that needs another: the other is looked at, and decides', async () => {
    const store = new MemoryStore()
    const docs = new Documents(new DocCache(store))
    const journal = journalEngine<string, Change>({
      documents: docs,
      key: (team) => `teams/${team}/journal.json`,
      id: (c) => c.id,
      // Nothing for the list itself: only a note in the log, while the list exists.
      targets: (c) => [{ type: 'log', id: '', needs: { type: 'list', id: c.list } }],
      types: {
        list: { primary: true, apply: (doc: List | null) => doc, update: (team, id, change, wrote) => docs.update(`teams/${team}/lists/${id}.json`, JSON.parse, change, wrote) },
        log: {
          versions: false,
          apply: (doc: Log | null, c) => ({ lines: [...(doc?.lines ?? []), c.id] }),
          update: (team, _id, change) => docs.update(`teams/${team}/log.json`, JSON.parse, change),
        },
      },
    })
    await docs.update<List>('teams/t/lists/a.json', JSON.parse, () => ({ words: [], applied: [] }))
    const noted = add('hund')
    await journal.open('t').add([noted, add('spøgelse', 'gone')])
    await journal.open('t').fold()
    expect(file(store, 'teams/t/log.json').lines).toEqual([noted.id])
    expect(file(store, 'teams/t/journal.json').entries).toEqual([])
    // Needing a kind that is not primary, or reading through one without `read`, is a mistake in the set-up: said, not guessed.
    await expect(journal.open('t').read('list', 'a')).rejects.toThrow(/no read/)
  })

  it('goes on in the same piece of work after a folding that stopped halfway', async () => {
    const memory = new MemoryStore()
    let fail = false
    const { journal, makeList } = app(failingStore(memory, (op, key) => (fail && op === 'put' && key.endsWith('totals.json') ? 'before' : false)))
    await makeList('t', 'a')
    const work = journal.open('t')
    await work.add([add('hund'), add('kat')])
    fail = true
    await expect(work.fold()).rejects.toBeInstanceOf(StoreFailure)
    fail = false
    // Another server folds meanwhile; this work must not go by what it knew before.
    await app(memory).journal.open('t').fold()
    await work.add([add('ko')])
    await work.fold()
    expect(file(memory, 'teams/t/lists/a.json').words).toEqual(['hund', 'kat', 'ko'])
    expect(file(memory, 'teams/t/totals.json').words).toBe(3)
    expect(file(memory, 'teams/t/journal.json').entries).toEqual([])
  })

  it('loses nothing and applies nothing twice when a folding stops anywhere and is done again', async () => {
    for (let failAt = 1; failAt <= 8; failAt++) {
      const memory = new MemoryStore()
      let puts = 0
      let on = false
      const store = failingStore(memory, (op) => (on && op === 'put' && ++puts === failAt ? (failAt % 2 ? 'before' : 'after') : false))
      const { journal, makeList } = app(store)
      await makeList('t', 'a')
      await makeList('t', 'b')
      await journal.open('t').add([add('hund'), add('kat', 'b'), add('ko'), add('gris', 'b')])
      on = true
      const stopped = await journal.open('t').fold().then(() => false, (err) => err instanceof StoreFailure)
      // Whatever was written, every reader still sees everything once.
      on = false
      const other = app(memory)
      expect((await other.journal.open('t').read<List>('list', 'a'))!.doc.words).toEqual(['hund', 'ko'])
      expect((await other.journal.open('t').read<Totals>('totals', ''))!.doc.words).toBe(4)
      await other.journal.open('t').fold()
      expect(file(memory, 'teams/t/lists/a.json').words).toEqual(['hund', 'ko'])
      expect(file(memory, 'teams/t/lists/b.json').words).toEqual(['kat', 'gris'])
      expect(file(memory, 'teams/t/totals.json').words).toBe(4)
      expect(file(memory, 'teams/t/log.json').lines).toHaveLength(4)
      expect(file(memory, 'teams/t/journal.json').entries).toEqual([])
      if (failAt <= 5) expect(stopped).toBe(true)
    }
  })

  it('at random, with two servers and a failing store: every confirmed change is there once', async () => {
    for (const seed of [1, 2, 3]) {
      let s = seed
      const rnd = () => ((s = (s * 1664525 + 1013904223) >>> 0), s / 2 ** 32)
      const memory = new MemoryStore()
      let faults = true
      const store = failingStore(memory, (op, key) => (faults && key.startsWith('teams/') && rnd() < 0.05 ? (op === 'put' && rnd() < 0.5 ? 'after' : 'before') : false))
      const servers = [app(store, { full: 12, chunk: 5 }), app(store, { full: 12, chunk: 5 })]
      faults = false
      await servers[0].makeList('t', 'a')
      await servers[0].makeList('t', 'b')
      faults = true
      const confirmed: Change[] = []
      const maybe: Change[] = []
      await Promise.all(
        [0, 1].map(async (at) => {
          for (let round = 0; round < 60; round++) {
            const work = servers[at].journal.open('t')
            const changes = Array.from({ length: 1 + Math.floor(rnd() * 3) }, () => add(`w${n}`, rnd() < 0.5 ? 'a' : 'b'))
            try {
              await work.add(changes)
              confirmed.push(...changes)
              if (work.due(6)) await work.fold()
            } catch (err) {
              if (!(err instanceof StoreFailure) && !/kept changing/.test((err as Error).message)) throw err
              // Not confirmed: it may or may not be saved; the caller sends it again later.
              if (!confirmed.includes(changes[0])) maybe.push(...changes)
            }
            await new Promise((r) => setTimeout(r, rnd() * 2))
          }
        }),
      )
      faults = false
      const check = async (what: string) => {
        for (const list of ['a', 'b']) {
          const words = (await servers[0].journal.open('t').read<List>('list', list))!.doc.words
          expect(new Set(words).size, `${what}: a word twice (seed ${seed})`).toBe(words.length)
          for (const c of confirmed.filter((c) => c.list === list)) expect(words, `${what}: ${c.word} lost (seed ${seed})`).toContain(c.word)
          for (const w of words) expect([...confirmed, ...maybe].some((c) => c.word === w)).toBe(true)
        }
        const all = [...(await servers[0].journal.open('t').read<List>('list', 'a'))!.doc.words, ...(await servers[0].journal.open('t').read<List>('list', 'b'))!.doc.words]
        expect((await servers[1].journal.open('t').read<Totals>('totals', ''))?.doc.words ?? 0, `${what}: totals (seed ${seed})`).toBe(all.length)
      }
      await check('before the last folding')
      await servers[1].journal.open('t').fold(true)
      await check('after it')
      expect(file(memory, 'teams/t/journal.json')?.entries ?? []).toEqual([])
      expect(file(memory, 'teams/t/log.json').lines).toHaveLength(file(memory, 'teams/t/totals.json').words)
    }
  }, 60_000)
})
