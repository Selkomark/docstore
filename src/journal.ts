import { WritingStopped, type Documents, type Wrote } from './documents.js'

/**
 * A change journal. Large documents are slow to rewrite for every small change, so a small change
 * is added to one small file per owner, the journal, with one conditional write. Whoever reads a
 * document applies the journal's changes for it on top, so every server sees a change as soon as
 * it is in the journal. Later the changes are written into the documents themselves ("folded")
 * and taken out of the journal.
 *
 * Nothing is lost or applied twice, whatever stops halfway and however many servers take part,
 * as long as the app keeps three rules:
 *
 * 1. `apply` is pure, and safe to repeat: a document remembers the ids of the changes it holds
 *    and leaves itself as it is when given one again. (A folding that stopped halfway leaves
 *    documents that already hold changes still in the journal.)
 * 2. A document remembers at least `full` + `chunk` ids (defaults 250 and 200): a journal that
 *    would pass `full` is folded first, and then takes up to a `chunk` more.
 * 3. `targets` depends on nothing but the change.
 *
 * The stored journal is `JournalDoc`. docs/journal.md has the whole story.
 */
export interface JournalDoc<E> {
  version: 1
  /**
   * Which life of its owner these changes were made in (an account's creation time, say). A
   * journal left behind by an owner that was deleted holds nothing for the one made after it.
   */
  generation?: number
  /** The changes as they were given, oldest first. */
  entries: E[]
  /** Ids of the changes most recently folded, oldest first: one given again is not added again. */
  done?: string[]
  /**
   * Versions of the documents the last foldings replaced. A reader that got one of them together
   * with this journal read the document before the folding and the journal after it, and reads
   * the document again.
   */
  replaced?: string[]
  /**
   * For a document a folding wrote: the name its content already had, by its new version. Folding
   * moves changes from the journal into a document without changing what the two hold together,
   * so the name of the two together stays the same (see `named`).
   */
  names?: Record<string, string>
}

/** A document a change is for. `needs`: the change counts for it only while that other document exists. */
export interface Target {
  type: string
  id: string
  needs?: { type: string; id: string }
}

/** One kind of document the journal's changes are written into. */
export interface JournalType<O, D, E> {
  /**
   * A change for a document of this kind that does not exist counts for nothing, and other
   * documents may need one of this kind (`Target.needs`). Folded first, one after another.
   */
  primary?: boolean
  /** False for documents nobody reads by version (an append-only log, say): the journal keeps no names for them. */
  versions?: boolean
  /** What a document that is not there yet starts as. Without it, `apply` is given null. */
  empty?: () => D
  /** The document with the change applied; the same object, null or undefined when it changes nothing. */
  apply(doc: D | null, entry: E, id: string): D | null | undefined
  /** Read, change and write the document: `Documents.update` on its key, usually. */
  update(owner: O, id: string, change: (current: D | null) => D | null | undefined, wrote?: Wrote): Promise<D | null>
  /** The document and its version, for `read` of an opened journal; a kind others need (`Target.needs`) must have it too. */
  read?(owner: O, id: string): Promise<{ doc: D; version: string } | null>
}

export interface JournalConfig<O, E> {
  documents: Documents
  /** The key of an owner's journal. */
  key(owner: O): string
  /** A change's id: unique, and the same when the change is given again. */
  id(entry: E): string
  /** The documents a change is for, in the order they are folded. */
  targets(entry: E): Target[]
  // Heterogeneous by nature: each kind has its own document type.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  types: Record<string, JournalType<O, any, E>>
  /** Fold when the journal holds this many changes (default 50) or bytes (default 100,000): see `due`. */
  foldAt?: number
  foldBytes?: number
  /** Changes folded, or added, in one go (default 200). Fewer than the ids a document remembers. */
  chunk?: number
  /** The journal is folded before it would hold more than this (default 250). */
  full?: number
  /** Folded ids remembered (default 500), replaced versions (default 50) and names (default 100) kept. */
  doneKept?: number
  replacedKept?: number
  namesKept?: number
}

/** What a folding did to one document: the name its content had before, and the changes that changed it. */
export interface Folded {
  base: string
  changed: string[]
}

/** A short mark of a text (FNV-1a, 32 bits): for telling lists of ids apart, not for secrecy. */
function marked(text: string) {
  let h = 0x811c9dc5
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193)
  return (h >>> 0).toString(36)
}

/**
 * The version of a document together with the journal's changes for it: a name for what the two
 * hold. With no changes it is the document's own version, as without a journal. With changes it is
 * `root+last/mark`: the version the changes started from, the id of the last change, and a mark
 * made from the ids of all of them in order, so two different lists never share a name.
 */
export function named(base: string, ids: string[]) {
  if (!ids.length) return base
  const plus = base.indexOf('+')
  const root = plus < 0 ? base : base.slice(0, plus)
  let mark = plus < 0 ? '' : base.slice(base.lastIndexOf('/') + 1)
  for (const id of ids) mark = marked(`${mark}\n${id}`)
  return `${root}+${ids.at(-1)!}/${mark}`
}

const keyOf = (t: { type: string; id: string }) => `${t.type}\n${t.id}`

/** Both results, once both have ended: nothing is left running when one of them fails. */
async function all(work: Promise<void>[]) {
  const ended = await Promise.allSettled(work)
  for (const one of ended) if (one.status === 'rejected') throw one.reason
}

/** What the journal holds, as one reader got it. */
export interface JournalView<E> {
  /** The journal itself; null when there is none for this generation. */
  journal: JournalDoc<E> | null
  /** True for a document version that a folding replaced: read that document again. */
  replaced(version: string): boolean
  /** The name of a document's content by itself: the one a folding gave it, or its version. No document: the empty name. */
  base(version: string | undefined): string
  /** The journal's changes that count for a document, oldest first. `exists` answers for `Target.needs` (default: it exists). */
  pending(type: string, id: string, exists?: (needed: { type: string; id: string }) => boolean): E[]
  /** The name of a document's content with those changes (`named`). */
  version(base: string, pending: E[]): string
}

export function journalEngine<O, E>(config: JournalConfig<O, E>) {
  const { documents, types } = config
  const CHUNK = config.chunk ?? 200
  const FULL = config.full ?? 250
  const DONE_KEPT = config.doneKept ?? 500
  const REPLACED_KEPT = config.replacedKept ?? 50
  const NAMES_KEPT = config.namesKept ?? 100
  const idOf = config.id
  const ids = (entries: E[]) => entries.map(idOf)

  /** Fields this version does not know are kept. */
  const parse = (body: string): JournalDoc<E> => {
    const raw = JSON.parse(body)
    return { ...raw, version: 1, entries: raw.entries ?? [] }
  }
  const stored = async (owner: O) => {
    const found = await documents.read(config.key(owner))
    return found ? parse(found.body) : null
  }
  const update = (owner: O, change: (current: JournalDoc<E> | null) => JournalDoc<E> | undefined, wrote?: Wrote) =>
    documents.update(config.key(owner), parse, change, wrote)

  /** The journal of this generation: one of another was left by an owner deleted since. */
  const ofGeneration = (journal: JournalDoc<E> | null, generation: number | null | undefined) =>
    journal && journal.generation === generation ? journal : null
  /** The same, for changing it: a journal of a later generation means this work's owner is gone, so it writes nothing more. */
  function toChange(journal: JournalDoc<E> | null, generation: number | undefined) {
    if (journal?.generation !== undefined && generation !== undefined && journal.generation > generation) throw new WritingStopped()
    return ofGeneration(journal, generation)
  }

  const counted = (entries: E[], type: string, id: string, exists: (needed: { type: string; id: string }) => boolean = () => true) =>
    entries.filter((e) => config.targets(e).some((t) => t.type === type && t.id === id && (!t.needs || exists(t.needs))))
  const baseOf = (journal: JournalDoc<E> | null | undefined, version: string | undefined) =>
    version === undefined ? '' : (journal?.names?.[version] ?? version)

  function viewOf(journal: JournalDoc<E> | null): JournalView<E> {
    const replaced = new Set(journal?.replaced ?? [])
    return {
      journal,
      replaced: (version) => replaced.has(version),
      base: (version) => baseOf(journal, version),
      pending: (type, id, exists) => counted(journal?.entries ?? [], type, id, exists),
      version: (base, pending) => named(base, ids(pending)),
    }
  }

  /** A document with changes applied in order, and the ids of those that changed it. */
  function applied<D>(type: string, id: string, doc: D | null, entries: E[]): { doc: D | null; changed: string[] } {
    const kind = types[type]
    const changed: string[] = []
    let next = doc
    for (const e of entries) {
      const after = kind.apply(next, e, id) as D | null | undefined
      if (!after || after === next) continue
      changed.push(idOf(e))
      next = after
    }
    return { doc: next, changed }
  }

  /**
   * Write the journal's changes into the documents, then take them out of the journal. Resolves
   * to the journal as it is left, and what was done to each document (by `type\nid`).
   *
   * Safe to stop anywhere and to run twice, also on two servers at once: every document remembers
   * the changes it has, and a change leaves the journal only after every document has it.
   */
  async function fold(owner: O, generation: number | undefined, journal: JournalDoc<E>) {
    const folded = new Map<string, Folded>()
    const did = (key: string, base: string, changed: string[]) => {
      const was = folded.get(key)
      folded.set(key, was ? { base: was.base, changed: [...was.changed, ...changed] } : { base, changed })
    }
    let now = journal
    // Each round takes the oldest changes; more than a few rounds means others keep adding: leave those.
    for (let round = 0; round < 10 && now.entries.length; round++) {
      const held = now
      const chunk = held.entries.slice(0, CHUNK)
      const replaced: string[] = []
      const names: Record<string, string> = {}

      // The documents to write, in the order the changes name them; those of a primary kind first.
      const primaries = new Map<string, { type: string; id: string }>()
      const others = new Map<string, Map<string, Target>>()
      for (const e of chunk)
        for (const t of config.targets(e)) {
          if (types[t.type].primary) primaries.set(keyOf(t), t)
          else {
            if (t.needs) {
              if (!types[t.needs.type].primary) throw new Error(`a change needs a "${t.needs.type}", which is not a primary kind`)
              // Brought in also when no change is for it: whether it exists decides what counts.
              primaries.set(keyOf(t.needs), t.needs)
            }
            others.set(t.type, (others.get(t.type) ?? new Map()).set(t.id, t))
          }
        }

      const write = async (type: string, id: string, mine: E[]) => {
        const kind = types[type]
        let changed: string[] = []
        return kind.update(
          owner,
          id,
          (cur) => {
            changed = []
            if (!cur && kind.primary) return undefined
            const start = cur ?? kind.empty?.() ?? null
            const made = applied(type, id, start, mine)
            changed = made.changed
            return made.doc === start || made.doc === null ? undefined : made.doc
          },
          (before, after) => {
            if (!after || kind.versions === false) return
            const base = baseOf(held, before ?? undefined)
            if (before) replaced.push(before)
            names[after] = named(base, ids(mine))
            did(keyOf({ type, id }), base, changed)
          },
        )
      }

      // A change for a primary document that is gone counts for nothing, here as when it is read.
      const exists = new Set<string>()
      for (const [key, t] of primaries) if (await write(t.type, t.id, counted(chunk, t.type, t.id))) exists.add(key)
      const there = (needed: { type: string; id: string }) => exists.has(keyOf(needed))
      // The other kinds each remember what they hold: written at the same time, one kind beside another.
      await all(
        [...others].map(async ([type, docs]) => {
          for (const id of docs.keys()) {
            const mine = counted(chunk, type, id, there)
            if (mine.length) await write(type, id, mine)
          }
        }),
      )

      const done = new Set(ids(chunk))
      now = (await update(owner, (found) => {
        const cur = toChange(found, generation)
        if (!cur) return undefined
        const left = cur.entries.filter((e) => !done.has(idOf(e)))
        // Another server may already have taken them out; the documents this one wrote are noted all the same.
        if (left.length === cur.entries.length && !replaced.length && !Object.keys(names).length) return undefined
        // A name is kept for the version it names; the versions just replaced need theirs no more.
        const kept = Object.entries(cur.names ?? {}).filter(([version]) => !replaced.includes(version))
        const gone = ids(cur.entries.filter((e) => done.has(idOf(e))))
        return {
          ...cur,
          entries: left,
          done: [...(cur.done ?? []), ...gone].slice(-DONE_KEPT),
          replaced: [...replaced, ...(cur.replaced ?? [])].slice(0, REPLACED_KEPT),
          names: Object.fromEntries([...Object.entries(names), ...kept].slice(0, NAMES_KEPT)),
        }
      })) ?? { version: 1, generation, entries: [] }
    }
    return { journal: now, folded }
  }

  /**
   * The journal of one owner, for one piece of work (a request): it follows what the work reads
   * and writes, so the journal is read once, and so the work can tell exactly what it added.
   * `generation`: which life of the owner the work belongs to (see `JournalDoc.generation`).
   */
  function open(owner: O, generation?: number) {
    /** The journal as this work last read or left it; undefined: not looked at yet. */
    let known: JournalDoc<E> | null | undefined
    /** The changes in it before this work added its first; undefined: it added none yet. */
    let before: E[] | undefined
    const added: E[] = []
    /** For documents folded after that: the name each had before, and which changes changed it. */
    const folded = new Map<string, Folded>()
    const read = async () => (known = ofGeneration(await stored(owner), generation))

    const session = {
      /** The journal as far as this work knows it: undefined when it never looked. */
      get known() {
        return known
      },
      /**
       * Add changes: one write for up to `chunk` of them. One already in the journal, or folded
       * lately, is not added again. A full journal is folded first, so it never holds more changes
       * than a document remembers.
       */
      async add(entries: E[]) {
        for (let at = 0; at < entries.length; at += CHUNK) {
          const some = entries.slice(at, at + CHUNK)
          for (let attempt = 0; ; attempt++) {
            let was: E[] = []
            let fresh: E[] = []
            let written = false
            let full = false
            known = await update(
              owner,
              (found) => {
                const cur = toChange(found, generation)
                was = cur?.entries ?? []
                const have = new Set([...ids(was), ...(cur?.done ?? [])])
                fresh = some.filter((e) => !have.has(idOf(e)) && have.add(idOf(e)))
                full = attempt === 0 && fresh.length > 0 && was.length + fresh.length > FULL
                return fresh.length && !full ? { ...(cur ?? { version: 1, generation }), entries: [...was, ...fresh] } : undefined
              },
              () => (written = true),
            )
            known = ofGeneration(known, generation)
            if (full) {
              await session.fold()
              continue
            }
            if (written) {
              before ??= was
              added.push(...fresh)
            }
            break
          }
        }
      },
      /**
       * Fold the journal, if it holds anything. `again`: read it first, for work that needs
       * everything in the documents, also what another server added since this work last looked.
       */
      async fold(again = false) {
        const journal = again || known === undefined ? await read() : known
        if (!journal?.entries.length) return
        known = undefined // if folding stops halfway, what the journal holds is not known: read it again
        const done = await fold(owner, generation, journal)
        known = done.journal
        if (before === undefined) return // what is folded before the work's first change is what its caller already holds
        for (const [key, one] of done.folded)
          folded.set(key, { base: folded.get(key)?.base ?? one.base, changed: [...(folded.get(key)?.changed ?? []), ...one.changed] })
      },
      /** Whether the journal, as this work knows it, holds enough to fold (`foldAt`, `foldBytes`). */
      due(foldAt = config.foldAt ?? 50) {
        return !!known && (known.entries.length >= foldAt || JSON.stringify(known.entries).length >= (config.foldBytes ?? 100_000))
      },
      /** What the journal holds: as this work knows it, or read now. */
      async view(): Promise<JournalView<E>> {
        return viewOf(known === undefined ? await read() : known)
      },
      /**
       * For a document, what this work added to the journal: the name the document had just before
       * its first change (`before`), the name it has with them and nothing else (`after`), the
       * changes, and those that a folding of this work found to change it. Null when it added
       * nothing. `base`: the name of the document's content by itself, as read now (`JournalView.base`).
       * A caller that holds `before` and reads `after` can be sent only what the changes changed.
       */
      addedTo(type: string, id: string, base: string, exists?: (needed: { type: string; id: string }) => boolean) {
        if (before === undefined) return null
        const done = folded.get(keyOf({ type, id }))
        const from = done?.base ?? base
        const was = counted(before, type, id, exists)
        const mine = counted(added, type, id, exists)
        return { before: named(from, ids(was)), after: named(from, ids([...was, ...mine])), added: mine, changedByFolding: done?.changed ?? [] }
      },
      /**
       * A document with the journal's changes applied: what every reader must see. Null when it
       * does not exist (and the changes for it make none). Needs the kind's `read`.
       *
       * The journal is read before the document, never after: a folding in between then leaves a
       * document that already holds some of the changes applied here, which changes nothing
       * (rule 1). The other way round, changes that moved from the journal into the document
       * would be missed. (An app that reads both at once, to save the wait, must read again a
       * document whose version the journal lists as `replaced`: see `JournalView`.)
       */
      async read<D>(type: string, id: string): Promise<{ doc: D; version: string; changed: string[] } | null> {
        const kind = types[type] as JournalType<O, D, E>
        if (!kind.read) throw new Error(`the kind "${type}" has no read`)
        const view = await session.view()
        const found = await kind.read(owner, id)
        if (!found && kind.primary) return null
        // Whether the documents its changes need exist: asked once each.
        const needed = new Map<string, Promise<boolean>>()
        for (const e of view.journal?.entries ?? [])
          for (const t of config.targets(e))
            if (t.type === type && t.id === id && t.needs && !needed.has(keyOf(t.needs))) {
              const need = t.needs
              const reads = types[need.type].read
              if (!reads) throw new Error(`the kind "${need.type}" has no read`)
              needed.set(keyOf(need), reads(owner, need.id).then((doc) => doc != null))
            }
        const exists = new Map(await Promise.all([...needed].map(async ([key, there]) => [key, await there] as const)))
        const pending = view.pending(type, id, (need) => exists.get(keyOf(need)) ?? false)
        const start = found?.doc ?? kind.empty?.() ?? null
        const made = applied<D>(type, id, start, pending)
        if (!found && (made.doc === start || made.doc === null)) return null
        return { doc: made.doc!, version: view.version(view.base(found?.version), pending), changed: made.changed }
      },
    }
    return session
  }

  return { open, applied, viewOf, named: (base: string, entries: E[]) => named(base, ids(entries)) }
}

export type Journal<O, E> = ReturnType<typeof journalEngine<O, E>>
export type JournalSession<O, E> = ReturnType<Journal<O, E>['open']>
