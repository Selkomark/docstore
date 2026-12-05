# The change journal

For documents that are large and changed often in small ways: a list of thousands of cards where
one answer changes one card. Rewriting the whole document for each change is slow (the upload
grows with the document). With a journal, a change is one small conditional write.

Code: [`src/journal.ts`](../src/journal.ts). A worked example: [`src/journal.test.ts`](../src/journal.test.ts).

## How it works

```mermaid
flowchart LR
  change["a change"] -->|add: one small write| journal["journal.json<br/>(one per owner)"]
  journal -->|fold, now and then| docs["the documents"]
  docs --> read["read = document + the journal's changes for it"]
  journal --> read
```

- **Add.** The change is appended to the owner's journal with a conditional write. Two servers
  never overwrite each other's changes.
- **Read.** Whoever reads a document applies the journal's changes for it on top, with your
  `apply`. A change shows on every server as soon as it is in the journal. The journal is read
  first, then the document: a folding in between is then harmless (rule 1).
- **Fold.** When the journal holds enough (`due()`), its changes are written into the documents
  and taken out of the journal. A change leaves the journal only after every document has it.

## Set-up

```ts
import { journalEngine } from '@selkomark/docstore'

const journal = journalEngine<string, Change>({
  documents: docs,                                  // a Documents
  key: (team) => `teams/${team}/journal.json`,
  id: (change) => change.id,
  targets: (change) => [
    { type: 'list', id: change.list },
    { type: 'totals', id: '', needs: { type: 'list', id: change.list } },
  ],
  types: {
    list: {
      primary: true,
      apply: (doc, change) => (doc.applied.includes(change.id) ? doc : { ...doc, words: [...doc.words, change.word], applied: [...doc.applied, change.id] }),
      update: (team, id, change, wrote) => docs.update(`teams/${team}/lists/${id}.json`, JSON.parse, change, wrote),
      read: async (team, id) => { const f = await docs.read(`teams/${team}/lists/${id}.json`); return f && { doc: JSON.parse(f.body), version: f.etag } },
    },
    totals: { empty: () => ({ words: 0, applied: [] }), apply: …, update: …, read: … },
  },
})

const work = journal.open('t_42')        // one per request
await work.add([change])                 // one small write
const list = await work.read('list', 'a') // { doc, version, changed }
if (work.due()) await work.fold()
```

## The three rules

Nothing is lost or applied twice, whatever stops halfway and however many servers take part, as
long as:

1. **`apply` is pure and safe to repeat.** Each document remembers the ids of the changes it
   holds (an `applied` list) and returns itself unchanged when given one again. A folding that
   stopped halfway leaves documents that already hold changes still in the journal.
2. **A document remembers at least `full` + `chunk` ids** (defaults 250 and 200): a journal that
   would pass `full` is folded first, and then takes up to a `chunk` more.
3. **`targets` depends on nothing but the change.**

## Kinds of document

| Option | |
|---|---|
| `primary` | A change for a document of this kind that does not exist counts for nothing. Other documents can depend on one (`needs`). Folded first. |
| `empty` | What a document that is not there yet starts as. |
| `versions: false` | Nobody reads these by version (a log): no names are kept for them. |
| `needs` (on a target) | The change counts for this document only while that other document exists. It must be of a primary kind, and that kind needs `read` if you use the journal's `read`. |

## Versions

A reader gets a `version` that names the document and its pending changes together:
`etag+lastId/mark`. Folding does not change it: the journal remembers the name for the new etag.
So "do you still have this version?" keeps working across foldings, and `addedTo` tells a request
the name before and after its own changes, for sending a caller only what changed.

## One life of an owner

`open(owner, generation)`: a journal left by an owner that was deleted holds nothing for the one
created after it, and is written over. Use generations for every owner or for none: opened without
one, a journal that has one counts as another life. Work of the earlier one that meets the later one's journal
stops with `WritingStopped`.

## Changes that do not fit

Large changes, or ones that need everything before them in the documents (create, delete, import):
call `fold(true)`, then change the documents yourself.

## The stored journal

```json
{ "version": 1, "generation": 1796480000000, "entries": [ … ], "done": ["…"], "replaced": ["…"], "names": { "…": "…" } }
```

`entries`: the changes as given. `done`: ids folded lately (a change given again is not added
again). `replaced`: versions the last foldings replaced (a reader holding one reads again).
`names`: see *Versions*.
