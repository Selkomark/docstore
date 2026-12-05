# Adding another storage

docstore talks to storage through one small interface, `BlobStore`. To use a storage it does not
ship with (Azure Blob Storage, Google Cloud Storage, a database table, anything with a
compare-and-swap), implement that interface and run the conformance tests against it.

## What your storage must be able to do

It needs an **atomic conditional write**: "replace only if the current version is X" and "create
only if absent", where of two writers naming the same version exactly one succeeds. Without that
nothing above it is safe, and there is no way to add it from outside.

| Storage | Conditional write |
|---|---|
| Azure Blob Storage | `If-Match` / `If-None-Match: *` with ETags |
| Google Cloud Storage | `ifGenerationMatch` (0 means "must not exist") |
| A SQL table | `UPDATE … WHERE key = ? AND version = ?`, `INSERT` with a unique key |
| Redis | a Lua script, or `WATCH`/`MULTI` |

## The interface

```ts
import { collect, type BlobStore, type GetResult, type Listed, type PutCondition, type PutResult } from '@selkomark/docstore'

export class MyStore implements BlobStore {
  async get(key: string, ifNoneMatch?: string): Promise<GetResult> {
    // { status: 'missing' }
    // { status: 'not-modified' }            only if ifNoneMatch is the current version
    // { status: 'ok', body, etag }
  }

  async put(key: string, body: string, condition: PutCondition = {}): Promise<PutResult> {
    // condition.ifMatch: replace only that version (a missing object is a conflict)
    // condition.ifNoneMatch === '*': create only
    // neither: overwrite
    // { ok: true, etag }  or  { ok: false, reason: 'conflict' }
  }

  async delete(key: string): Promise<void> {
    // no error when it is not there
  }

  list(prefix: string): Promise<Listed[]> {
    return collect(this.listPages(prefix))
  }

  async *listPages(prefix: string): AsyncGenerator<Listed[]> {
    // pages of at most 1,000 of { key, etag, modified } for every key starting with prefix
  }
}
```

Rules that are easy to get wrong:

- **The version (`etag`) is any string** that changes whenever the content changes: the
  storage's own ETag, a generation number, a counter, a hash. The version `put` returns must be
  the one a following `get` and `list` return.
- **Report a conflict as a result, not an exception.** Translate the storage's "precondition
  failed" into `{ ok: false, reason: 'conflict' }`. Throw for everything else (network,
  permissions): `Documents` passes those on.
- **Never answer `not-modified` for something that changed or was deleted.** When unsure, answer
  `ok` with the content. That is slower and always correct.
- **`prefix` is a string prefix**, not a folder: `users/an` matches `users/ana/x.json`.
- **A listing must show an object that was just written.** A storage with listings that lag
  cannot be used for anything that lists.
- **Bodies are UTF-8 text.** Keys are case-sensitive paths with `/`.

## Prove it

```ts
// my-store.test.ts
import { storeConformance } from '@selkomark/docstore/testing'
import { MyStore } from './my-store'

storeConformance('MyStore', async () => {
  const store = new MyStore(/* a test bucket or database */)
  return { store, close: async () => { /* remove what the test made, close connections */ } }
})
```

That registers 22 Vitest tests: every row of the contract, races of twenty writers on one key,
large and non-Latin bodies, paging, and `checkStorage`. Each test works in its own random folder
(`conformance/…/`) and removes what it wrote, so it can run against a shared test bucket.

For a storage where a thousand writes take long, pass `{ objects: 50 }` as the third argument;
paging beyond one page is then not tested.

At start-up of the app, also run `checkStorage(store)`: it is the same proof in miniature, against
the real storage with the real credentials.

## Bytes, for compression and encryption

`encodedStore` needs a store that takes and gives bytes. Add two methods and say `implements ByteStore`:

```ts
getBytes(key: string, ifNoneMatch?: string): Promise<GetBytesResult>   // as `get`, with the body as stored
putBytes(key: string, body: Uint8Array, condition?: PutCondition): Promise<PutResult>
```

They are views of the same objects: `put(key, text)` stores the text as UTF-8, and `getBytes`
gives those bytes. The simplest adapter implements the byte pair and writes `get` and `put` on
top of them, as `DiskStore` does.

## Wrapping instead of implementing

For behaviour around an existing store (logging, a key prefix), wrap it:
return an object with the same five methods that calls the inner one. `timedStore` (`src/timed.ts`)
and the stores in `src/testing/stores.ts` are examples; note how each handles `listPages`.
