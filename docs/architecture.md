# Architecture

How docstore is put together and why. For using it, see [guide.md](guide.md).

- [The idea](#the-idea)
- [Layers](#layers)
- [Files](#files)
- [The store contract](#the-store-contract)
- [How a read works](#how-a-read-works)
- [How a write works](#how-a-write-works)
- [How a delete works](#how-a-delete-works)
- [Guarded writes](#guarded-writes)
- [What is guaranteed, and by which layer](#what-is-guaranteed-and-by-which-layer)
- [What it costs](#what-it-costs)
- [Decisions](#decisions)
- [Where it is going](#where-it-is-going)

## The idea

Object storage (S3 and the like) has one operation that makes it usable as a database for small
documents: the **conditional write**. "Replace this object only if it is still version X" and
"create this object only if it does not exist" are atomic: of two writers naming the same version,
the storage lets exactly one through.

docstore builds everything on that one guarantee:

- A change is always "read the document, compute the new one, write it naming the version read".
  If the write is refused, someone else got there first: read again and compute again.
- So no writer ever overwrites a change it has not seen, without locks, without a coordinator and
  without the servers knowing about each other.
- The storage is the only source of truth. A server's memory is a cache that is checked against
  the storage on every read, so servers can be added, removed and restarted freely.

## Layers

Each layer knows only the one below it. An app can stop at any layer.

```mermaid
flowchart TB
  app["Your app: what a document holds, its key, how older versions are read"]
  journal["journalEngine (optional): small changes in one small file, folded into the documents later"]
  docs["Documents: read-change-write with retries, safe deletes<br/>guardWrites: may this work still write? what did it write?"]
  cache["DocCache: this server's copies, checked against the store on every read"]
  timed["timedStore (optional): counts and times the calls of one request"]
  enc["encodedStore (optional): compresses and encrypts what is stored"]
  store["BlobStore: get, put with a condition, delete, list"]
  s3["S3Store"]
  disk["DiskStore"]
  mem["MemoryStore"]
  other["your adapter"]

  app --> journal --> docs --> cache --> timed --> enc --> store
  store --- s3
  store --- disk
  store --- mem
  store --- other
  owner["ownerKind: keys from checked ids"] -.-> app
  check["checkStorage: proves the store refuses conflicting writes"] -.-> store
```

| Layer | Knows about | Does not know about |
|---|---|---|
| `BlobStore` and its adapters | bytes under keys, versions (etags) | JSON, documents, owners |
| `encodedStore` | a `ByteStore`, compression, keys | JSON, documents, owners |
| `DocCache` | a `BlobStore`, memory limits | what is in a body |
| `Documents` | a `DocCache`, JSON, retries | what a document means, keys' layout |
| `journalEngine` | `Documents`, changes with ids, your `apply` | what a change means |
| `ownerKind` | ids and folders | storage |
| Your app | everything above | |

## Files

```
src/
  index.ts          what `@selkomark/docstore` exports
  store.ts          BlobStore (the interface), MemoryStore
  disk.ts           DiskStore
  encoded.ts        encodedStore, deriveKey, CannotDecode: compression and encryption
  cache.ts          DocCache
  documents.ts      Documents, guardWrites, WritingStopped
  journal.ts        journalEngine: the change journal (docs/journal.md)
  owner.ts          ownerKind, Owner
  check.ts          checkStorage
  timed.ts          timedStore, measured
  s3-entry.ts       what `@selkomark/docstore/s3` exports
  s3.ts             S3Store, classifyS3Error      (the only file that imports the AWS library)
  s3config.ts       s3FromEnv
  testing/          what `@selkomark/docstore/testing` exports
    conformance.ts  storeConformance: the tests every BlobStore must pass
    stores.ts       slowStore, failingStore, countingStore
```

`src/architecture.test.ts` checks the layers: a file imports only files below it, and the AWS
library and Vitest stay in their entry points.

Three entry points, so that an app pays only for what it uses: the core imports nothing but
Node's own modules; `/s3` needs `@aws-sdk/client-s3`; `/testing` needs Vitest.

Two parts use Node's `AsyncLocalStorage` (`documents.ts` for `guardWrites`, `timed.ts`), and
`disk.ts` uses the file system. That is what ties the package to Node.

## The store contract

Everything above the store relies on exactly this, and `storeConformance` tests it:

| Operation | Must |
|---|---|
| `put(key, body, { ifMatch: etag })` | Replace only if the object's current version is `etag`; otherwise answer `conflict` and change nothing. A missing object is a conflict. **Atomic.** |
| `put(key, body, { ifNoneMatch: '*' })` | Create only if there is no object; otherwise `conflict`. **Atomic.** |
| `put(key, body)` | Overwrite. |
| every successful `put` | Return the new version, and a later `get` returns that same version. A changed body has a changed version. |
| `get(key)` | `ok` with body and version, or `missing`. |
| `get(key, etag)` | `not-modified` if the current version is `etag` (answering `ok` is allowed: slower, still correct). **Never** `not-modified` for an object that changed or was deleted. |
| `delete(key)` | Remove it; no error if it is not there. |
| `list(prefix)`, `listPages(prefix)` | Every key that starts with `prefix` (a string prefix), each with its version and when it changed. An object just written is listed. |

The two conditional writes are the whole foundation. A storage without them cannot be used, and
`checkStorage` refuses one at start-up.

## Compression and encryption

`encodedStore` sits below the cache, directly on a store that takes bytes (`ByteStore`:
`getBytes`, `putBytes`). So the cache holds text ready to use (an unchanged document is never
decoded again: the store answers "not modified"), and everything above is unaware of it. Versions
stay the store's own, of the bytes as stored, so conditional writes work as before.

An encoded object starts with a header that no JSON text can start with:

```
00 44 53     NUL "DS"
01           layout version
flags        bits 0-1: compression (0 none, 1 zstd, 2 gzip); bit 2: encrypted
if encrypted:  key id length (1 byte), key id, 12-byte nonce, AES-256-GCM ciphertext, 16-byte tag
else:          the content
```

- Anything that does not start this way is plain text. That is how old objects stay readable,
  and why content that is neither compressed nor encrypted is stored exactly as without the layer.
- Compression comes before encryption. Small content, and content that does not shrink, is not compressed.
- zstd is written with its own checksum of the content (gzip always has one), so damage to an
  object that is only compressed is noticed too. Unpacking stops at `maxBytes`.
- Flag bits this version does not know are refused, not ignored.
- Encryption authenticates the header, the key id and the object's own key together with the
  content, with a fresh random nonce per write. A changed byte, a wrong key, or an object moved
  to another name fails with `CannotDecode`; nothing is ever returned half-decoded.
- With a random 96-bit nonce, one key should encrypt well under 2^32 objects: derive a key per
  owner (`deriveKey`, HKDF-SHA-256) rather than using one for everything.
- Not hidden: object names, sizes, dates, and how often each changes.

`src/encoded.test.ts` pins the layout with fixed bytes: later versions must keep reading them.

## How a read works

```mermaid
sequenceDiagram
  participant A as App
  participant D as Documents
  participant C as DocCache
  participant S as Store
  A->>D: read(key)
  D->>C: get(key)
  C->>S: get(key, version held)
  alt unchanged
    S-->>C: not-modified
    C-->>D: body and version from memory
  else changed, or not held
    S-->>C: ok: body, version
    Note over C: keep it, drop the least recently used if over the limit
    C-->>D: body, version
  else gone
    S-->>C: missing
    Note over C: drop it
    C-->>D: null
  end
  D-->>A: { body, etag } or null
```

A read always costs one call to the store. What the cache saves is the download and, for the
app, the parsing: an unchanged document is answered in a few bytes.

## How a write works

`Documents.update(key, parse, change)`:

```mermaid
flowchart TB
  start([update]) --> held{"first try, and this<br/>server holds the document?"}
  held -- yes --> usecache["start from the copy held<br/>(no call to the store)"]
  held -- no --> read["read it from the store"]
  usecache --> compute
  read --> compute["next = change(parse(body))"]
  compute --> what{next is}
  what -- "undefined" --> confirm["held copy? ask the store whether it is still current;<br/>if not, compute again on the current one"] --> done1([resolve to the current content])
  what -- "a value" --> guard["inside guardWrites? ask mayWrite"]
  what -- "null" --> del["delete: see below"]
  guard --> put["put(key, JSON, naming the version it started from)<br/>or 'create only' if there was none"]
  put -- ok --> done2([resolve to next])
  put -- conflict --> wait["drop the copy, wait a short random time"] --> read
```

Points worth knowing:

- **The first try trusts the copy in memory.** It does not ask the store first, because the
  write itself names the version: if the copy was stale, the store refuses the write and the
  second try reads afresh. A write therefore costs one call, not two.
- **A change that turns out to change nothing** (`undefined`) cannot be confirmed by a write, so
  then, and only then, the store is asked whether the copy held is still current.
- **Retries** wait a random time that grows with each attempt (up to 250 ms) so that writers who
  collided spread out. After 12 collisions `update` gives up with an error.
- **`change` may run several times**, once per try. It must only compute.
- The body written is `JSON.stringify(next)`.

## How a delete works

Not every storage has a conditional delete. So a document is deleted in two steps:

1. Replace the version that was read with a small marker (`{"deleted":true}`), conditionally.
   If someone changed the document since, this is refused and the delete starts over.
2. Remove the object.

A reader that arrives between the two steps sees the marker and treats it as "no document". If
the process stops between them, the marker stays; it reads as missing, and the next write of that
key replaces it.

`removeIfUnchanged(key, etag)` is the same two steps for a version taken from a listing or from
`guardWrites`.

## Guarded writes

`guardWrites(mayWrite, work)` runs `work` inside an `AsyncLocalStorage` context that holds the
check and a list. `Documents` looks for that context before each write:

- Before every write it calls `mayWrite(fresh)`; `fresh` is true on a retry after a collision,
  when an earlier answer must not be relied on. A "no" throws `WritingStopped`.
- After every successful write it records `{ key, etag }`.

Because the context follows the work through every `await`, code between the caller and the
write (your services, your repositories) passes nothing along and cannot forget to.

This is the tool for "the thing I am writing into was deleted while I was writing". It does not
make several writes atomic: it lets the caller stop, and undo exactly what this work wrote
(`removeIfUnchanged` for each recorded version), leaving alone anything written since.

## What is guaranteed, and by which layer

| Guarantee | Given by |
|---|---|
| Two writers of one document never lose either change. | The store's conditional `put` + the retry in `Documents.update`. |
| A server never serves a document another server has overwritten. | `DocCache` asking the store on every read. |
| Dropping anything from memory loses nothing. | `DocCache` writing through: the store has it first. |
| Memory for documents is bounded. | `DocCache`'s `maxBytes`, if you set it, and `sweep`, if you call it. |
| A delete never removes a change it has not seen. | The marker step in `Documents`. |
| A key cannot leave its owner's folder. | `ownerKind` (and `DiskStore` refuses such keys by itself). |
| A reader never sees a half-written document on disk. | `DiskStore`: temporary file, flush, rename. |

Not guaranteed, by design:

- **Several documents changing together.** There are no transactions. Order writes so that
  stopping halfway is true and can be finished; make each step safe to repeat.
- **A change applied exactly once across a lost reply.** If the store did the write and the
  answer was lost, the caller sees an error and may run the change again. Record an id per change
  in the document to make that harmless.
- **Order between different documents.** Each document has its own versions.

## What it costs

Per operation, in calls to the store:

| Operation | Calls |
|---|---|
| `read` | 1 (a small answer when unchanged) |
| `update`, document held in memory, no collision | 1 |
| `update`, not held | 2 (read, write) |
| `update` that changes nothing | 1 (the question whether the copy is current) |
| each collision | +2 (read again, write again) and a short wait |
| delete through `update` | 2 more (marker, remove) |

A whole document is read and written every time. A document of 1 MB that changes on every click
costs 1 MB per click: split it, or wait for the change journal.

## Decisions

| Decision | Why |
|---|---|
| The storage is the only source of truth; servers hold no state of their own. | Any number of servers, no coordination, restarts lose nothing. |
| Conditional writes and retries, not locks. | A lock needs a holder that can die holding it. A refused write needs nothing cleaned up. |
| The cache asks the store on every read. | Correct with many servers at the price of one small call. A cache that trusted itself for N seconds would serve overwritten data for N seconds. |
| Bodies are strings, parsed by the app. | The library need not know any document's shape, and an unchanged document is never parsed. |
| The app supplies `parse` on every `update`. | Reading older versions stays next to the code that knows them. |
| S3 and the test kit are separate entry points. | The core has no dependencies. |
| Deleting is two steps with a marker. | Works on storage without conditional deletes. |
| `guardWrites` uses `AsyncLocalStorage`. | No parameter to thread through every layer, so no place to forget it. |
| Owners are a branded type. | "Whose data" is checked by the compiler, not by convention. |

## Where it is going

1. **One configuration object**: `createDocstore({ storage, cache, journal, … })` with every
   feature switchable, replacing the constructors and the positional options.
2. **A build step**, so an app need not run TypeScript itself, and tests of the file layout.
3. **Google Cloud Storage** as a store beside S3 (`GcsStore`, its own entry point): it has the
   conditional writes this needs (`ifGenerationMatch`), with generations in place of ETags.
   Until then GCS works through its S3-compatible endpoint only if that passes `checkStorage`.
4. Not planned: running outside Node (Workers), and syncing with browsers.
