# Reference

Every export, by entry point. Usage is in [guide.md](guide.md); how it works is in
[architecture.md](architecture.md).

## `@selkomark/docstore`

### `createDocstore`

`createDocstore(config: DocstoreConfig): Docstore`

| Config | Default | |
|---|---|---|
| `storage` | required | `'memory'`, `{ disk: folder }` or a `BlobStore`. |
| `cache` | on, no limit | `{ maxBytes }` or `false`. |
| `compress` | off | As `encodedStore`. Needs a `ByteStore`. |
| `encrypt`, `unencrypted`, `maxBytes` | off | As `encodedStore`. |
| `timing` | off | Wraps the store in `timedStore`. |
| `checkFolder` | `_docstore/write-check/` | Where `check()` writes. |

Gives `{ documents, cache, store, raw, check(), sweep(idleMs), journal(config) }`. `store` is what
everything goes through; `raw` the storage as given. `journal` is `journalEngine` without `documents`.

Give `storage` the store itself, not one wrapped in something that hides `getBytes`/`putBytes`
(`timedStore`, say: use `timing: true`), or compressed objects cannot be read.

A storage that takes bytes is always read through `encodedStore`, also with `compress` and
`encrypt` off, so objects stored either way stay readable.

### `BlobStore`

The interface every storage implements.

```ts
interface BlobStore {
  get(key: string, ifNoneMatch?: string): Promise<GetResult>
  put(key: string, body: string, condition?: PutCondition): Promise<PutResult>
  delete(key: string): Promise<void>
  list(prefix: string): Promise<Listed[]>
  listPages(prefix: string): AsyncIterable<Listed[]> // at most 1,000 a page
}

type GetResult = { status: 'ok'; body: string; etag: string } | { status: 'not-modified' } | { status: 'missing' }
type PutCondition = { ifMatch?: string; ifNoneMatch?: '*' }
type PutResult = { ok: true; etag: string } | { ok: false; reason: 'conflict' }
interface Listed { key: string; etag: string; modified: number } // modified: ms since 1970
```

`collect(pages)` turns the pages of a listing into one array; use it to write `list` in an adapter.

### `ByteStore`

A `BlobStore` that also has `getBytes(key, ifNoneMatch?)` and `putBytes(key, body: Uint8Array, condition?)`:
the same objects, as bytes. `MemoryStore`, `DiskStore` and `S3Store` are byte stores.

### `encodedStore`, `deriveKey`, `CannotDecode`

`encodedStore(inner: ByteStore, encoding): BlobStore`

| Option | |
|---|---|
| `compress` | `'zstd'`, `'gzip'`, or `{ with, from }` (`from`: least bytes worth compressing, default 1024). Unset: not compressed. |
| `encrypt` | `{ current, key(id, storageKey) }`: the id new writes use, and the 32-byte key for an id and object. Unset: not encrypted. |
| `unencrypted` | With `encrypt`: `'read'` (default) gives unencrypted objects; `'refuse'` fails on them. |
| `maxBytes` | The most an object may unpack to. Default 256 MB. |

Reads every kind of object whatever is configured (encrypted ones need their key).

`deriveKey(master, info)`: a 32-byte key from a master key of at least 32 bytes and a text (HKDF-SHA-256).

`storeAgain(store, prefix = '')`: writes every object under the prefix again through `store`, so each is stored the way it encodes now. Gives `{ written, changedMeanwhile }`.

An error from your `key` function is passed on as it is, not as `CannotDecode`.

`CannotDecode` (`.key`): thrown by `get` for an object that is damaged, altered, moved, written
with an unknown key, or in a layout this version does not know.

### `MemoryStore`

`new MemoryStore()`. Behaves like S3, in memory.

| Member | |
|---|---|
| `objects` | `Map<key, { body, etag, modified?, binary? }>`: what is stored, for assertions in tests. `binary`: put as bytes; `body` then holds one character per byte. |
| `calls` | `{ get, put }`: how many of each were made. |
| `now` | The clock for `modified`; replace it in tests. |

### `DiskStore`

`new DiskStore(root: string)`. The key `a/b.json` is the file `<root>/a/b.json`. Throws for an
empty root.

- One server process only.
- Keys are refused (an `Error`) when empty, absolute, ending in `/`, containing `.` or `..` parts,
  an empty part, a backslash or a NUL, or ending in `.docstore-tmp`.
- Versions are a hash of the content: the same content has the same version.
- Files named `.DS_Store`, `Thumbs.db` and `desktop.ini` are never listed.

### `DocCache`

`new DocCache(store: BlobStore, now = () => Date.now(), maxBytes = Infinity)`

| Member | |
|---|---|
| `get(key)` | `{ body, etag }` or `null`. Always asks the store whether its copy is current. |
| `peek(key)` | What is held, without asking. Only safe before a write that names the version. |
| `put(key, body, condition?)` | Writes to the store; holds the body on success, drops its copy on a conflict. |
| `delete(key)` | Deletes in the store and drops its copy. |
| `sweep(idleMs)` | Drops what was not used for that long. Returns how many. |
| `size`, `bytes` | Documents held, and the memory their content takes. |

`memoryOf(text)` is the memory a text takes: one byte per character if all are Latin-1, else two.

### `Documents`

`new Documents(cache: DocCache)`

| Member | |
|---|---|
| `read(key)` | `Promise<{ body: string; etag: string } \| null>` |
| `update<T>(key, parse, change, wrote?)` | `Promise<T \| null>`. See below. |
| `remove(key)` | Deletes whatever is there. Checked by `guardWrites`. |
| `removeIfUnchanged(key, etag)` | Deletes only that version. `false`, and nothing deleted, if it changed. |

```ts
update<T>(
  key: string,
  parse: (body: string) => T,
  change: (current: T | null) => T | null | undefined, // value: write it. undefined: leave. null: delete.
  wrote?: (before: string | null, after: string | null) => void, // versions: before the change, and left by it
): Promise<T | null>
```

- Resolves to what was written; to the current content when `change` returned `undefined`; to
  `null` after a delete.
- `change` may be called several times. `parse` may throw: the error is passed on.
- Throws `Error('the data kept changing while saving; try again')` after 12 collisions.
- Writes `JSON.stringify` of the value.

### `journalEngine`, `named`

`journalEngine<Owner, Change>(config)` → `{ open, applied, viewOf, named }`. See [journal.md](journal.md).

| Config | |
|---|---|
| `documents`, `key(owner)` | Where the journal is kept. |
| `id(change)`, `targets(change)` | A change's id, and the documents it is for (`{ type, id, needs? }`). |
| `types` | Per kind: `apply(doc, change, id)`, `update(owner, id, change, wrote?)`, and optionally `read`, `primary`, `empty`, `versions`. |
| `foldAt`, `foldBytes` | When `due()` says to fold. Defaults 50 changes, 100,000 bytes. |
| `chunk`, `full` | Changes per write (200); the most the journal holds (250). |
| `doneKept`, `replacedKept`, `namesKept` | 500, 50, 100. |

`open(owner, generation?)` gives the journal for one piece of work:

| Member | |
|---|---|
| `add(changes)` | Adds them; ones already there or folded lately are skipped. |
| `read(type, id)` | `{ doc, version, changed }` with the journal applied, or null. |
| `fold(again?)` | Writes the changes into the documents. `again`: read the journal first. |
| `due(foldAt?)` | Whether there is enough to fold. |
| `view()` | The journal as read: `replaced(version)`, `base(version)`, `pending(type, id, exists?)`, `version(base, pending)`, for apps that read their documents themselves. |
| `addedTo(type, id, base, exists?)` | What this work added for a document: `{ before, after, added, changedByFolding }`. |
| `known` | The journal as this work last saw it. |

### `guardWrites`, `WritingStopped`

```ts
function guardWrites<T>(mayWrite: (fresh: boolean) => Promise<boolean>, work: () => Promise<T>):
  { written: readonly { key: string; etag: string }[]; result: Promise<T> }
```

Every `Documents.update` and `remove` inside `work` first awaits `mayWrite`. `false` makes that
call throw `WritingStopped` (an `Error`). `written` fills as writes succeed, in order; a key written
twice appears twice.

### `ownerKind`, `Owner`, `SAFE_ID`

```ts
function ownerKind<Kind extends string>(folder: Kind, valid: RegExp = SAFE_ID): {
  of(id: string): Owner<Kind> // throws Error(`not an id of ${folder}`)
  folder(owner: Owner<Kind>): string // `${folder}/${id}/`
  all: string // `${folder}/`
}
interface Owner<Kind extends string = string> { readonly kind: Kind; readonly id: string }
const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/
```

An id must match both `valid` and `SAFE_ID`. `folder` itself must match `SAFE_ID`. An `Owner` can
only be made by `of`.

### `checkStorage`

`checkStorage(store: BlobStore, folder = '_docstore/write-check/'): Promise<string[]>`

Throws if the store lets a conflicting write through, or does not list an object just written.
Resolves to warnings (for example: conditional reads are ignored, so every read downloads).

### `timedStore`, `measured`

```ts
function timedStore(inner: BlobStore): BlobStore
function measured(work: () => Promise<unknown>): Promise<StorageTiming>

interface StorageTiming {
  calls: number // one per get, put, delete, list, and per page of listPages
  storeMs: number // time with at least one call running; overlapping calls count once
  totalMs: number
  kinds: Record<'read' | 'write' | 'list', { calls: number; ms: number }> // ms: durations added up
}
```

Calls made outside `measured` pass straight through.

## `@selkomark/docstore/s3`

Needs `@aws-sdk/client-s3`.

| Export | |
|---|---|
| `new S3Store(bucket: string, config: S3ClientConfig = {}, prefix = '')` | A `BlobStore` on S3 or anything S3-compatible. `prefix` is put before every key. Objects are written as `application/json`. |
| `s3FromEnv(env): S3Settings \| null` | `{ bucket, prefix, client, describe }` from `S3_*` variables (listed in the guide); `null` without `S3_BUCKET`. Throws for half a key pair or an unknown `S3_CHECKSUMS`. |
| `classifyS3Error(err)` | `'not-modified' \| 'missing' \| 'conflict' \| null`: what a provider's error means. |

## `@selkomark/docstore/gcs`

Needs nothing but Node's `fetch`.

| Export | |
|---|---|
| `new GcsStore({ bucket, prefix?, token?, endpoint?, fetch?, timeoutMs? })` | A `ByteStore` on Google Cloud Storage (JSON API). Versions are generations; conditional writes are `ifGenerationMatch`. Reads and listings are tried again when the service is busy or failing (408, 429, 5xx, a failed connection); writes and deletes only when it answers 429 (throttled, nothing done). `timeoutMs` (30,000): how long one call may take. |
| `gcsMetadataToken({ fetch?, now? })` | A `token` function for code running on Google Cloud: asks the metadata server, keeps each token until a minute before it runs out. |
| `GcsError` | Thrown for an answer that is an error: `status`, and Cloud Storage's message. |

## `@selkomark/docstore/testing`

`storeConformance` needs Vitest; the rest needs nothing.

| Export | |
|---|---|
| `storeConformance(name, make, options?)` | Registers the tests every `BlobStore` must pass. `make` returns `{ store, close? }` and is called per test. `options.objects`: how many objects the paging test writes (default 1,050). |
| `slowStore(inner, delays)` | Each call waits first. `delays`: `{ get?, put?, delete?, list? }` in ms, or `(op, key) => ms`. |
| `failingStore(inner, fail)` | `fail(op, key)` returns `false`, `'before'` (the store never sees the call) or `'after'` (the store did the work, the caller gets the error). Throws `StoreFailure`. |
| `StoreFailure` | The error, with `op`, `key` and `when`. |
| `countingStore(inner)` | `{ store, calls }`; `calls` has `get`, `put`, `delete`, `list`, `all` (ordered `{ op, key }`) and `reset()`. |

All three take bytes when the store inside does (`getBytes` and `putBytes` count, wait and fail as `get` and `put`), so they can sit under `encodedStore`.

For all three wrappers a listing is one call, whichever of `list` and `listPages` is used.
