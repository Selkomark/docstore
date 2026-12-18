# Using docstore

For someone building an app on it. How it works inside is in [architecture.md](architecture.md);
every export with its signature is in [reference.md](reference.md).

- [What it is for](#what-it-is-for)
- [Set-up](#set-up)
- [Choosing where the data lives](#choosing-where-the-data-lives)
- [Keys and owners](#keys-and-owners)
- [Reading and writing documents](#reading-and-writing-documents)
- [The cache](#the-cache)
- [Stopping and undoing writes](#stopping-and-undoing-writes)
- [Older versions of a document](#older-versions-of-a-document)
- [At start-up](#at-start-up)
- [Measuring](#measuring)
- [Testing your app](#testing-your-app)
- [Errors](#errors)
- [What it does not do](#what-it-does-not-do)

## What it is for

Your app keeps its data as JSON documents, one object per document, in a bucket or a folder.
docstore reads and writes them so that two requests, or two servers, changing the same document at
the same moment never lose each other's change. There is no database server to run.

It fits data that belongs to one owner at a time (a user's settings, a team's board, a tenant's
catalogue) and is read and written a document at a time. It does not fit data you need to query
across owners ("all orders over 100"): that needs a database.

## Set-up

The package is not on npm yet. An app adds a released version to its `package.json` from GitHub,
as the built package attached to the release, or as the tagged source, which npm builds on install:

```json
{ "dependencies": { "@selkomark/docstore": "https://github.com/Selkomark/docstore/releases/download/v0.4.0/selkomark-docstore-0.4.0.tgz" } }
```

```json
{ "dependencies": { "@selkomark/docstore": "github:Selkomark/docstore#v0.4.0" } }
```

It is JavaScript with type declarations, so plain Node runs it. Node 24 or later.

One call sets everything up:

```ts
import { createDocstore } from '@selkomark/docstore'

const { documents: docs, check } = createDocstore({ storage: { disk: './data' } })
await check() // once, at start-up
```

That is a complete set-up for a small app with one server. Every feature is a switch in the same
object, off unless asked for, and switching one needs no change to your code or your data:

| Setting | |
|---|---|
| `storage` | `'memory'`, `{ disk: folder }`, or a store (`new S3Store(...)`, your own). The only one required. |
| `cache` | This server's memory of the documents. On by default; `{ maxBytes }` to bound it, `false` for none. |
| `compress` | `'zstd'`, `'gzip'` or `{ with, from }`. See *Compression and encryption*. |
| `encrypt`, `unencrypted` | `{ current, key }`; and `'refuse'` once nothing unencrypted is left. |
| `maxBytes` | The most a stored object may unpack to. |
| `timing` | `true` to count and time the storage calls of a request (`measured`). |
| `checkFolder` | Where `check()` writes its test objects. |

It gives back `documents`, `cache`, `store`, `check()`, `sweep(idleMs)` and `journal(...)`
([journal.md](journal.md)).

The same can be built by hand, one object around the other, when an app needs something in
between (the rest of this guide shows the pieces that way):

```ts
import { DiskStore, DocCache, Documents } from '@selkomark/docstore'

const store = new DiskStore('./data') // where the data lives
const cache = new DocCache(store) // this server's memory of it
const docs = new Documents(cache) // safe reading and writing
```

## Choosing where the data lives

| Storage | Use it when | Make it with |
|---|---|---|
| A folder on disk | One server process, no bucket. | `new DiskStore('./data')` |
| S3, Cloudflare R2, MinIO, Backblaze B2… | Several servers, or you want the provider to keep the data safe. | `new S3Store(bucket, clientConfig, prefix)` |
| Google Cloud Storage | The same, on Google Cloud. | `new GcsStore({ bucket, token })` |
| Memory | Tests, and trying things out. Gone when the process stops. | `new MemoryStore()` |
| Anything else | You have another storage with conditional writes. | [Write an adapter](adapters.md) |

**S3 and compatible storage** is in its own entry point and needs `@aws-sdk/client-s3`:

```ts
import { S3Store, s3FromEnv } from '@selkomark/docstore/s3'

const settings = s3FromEnv(process.env) // null when S3_BUCKET is not set
if (!settings) throw new Error('Set S3_BUCKET')
const store = new S3Store(settings.bucket, settings.client, settings.prefix)
console.log(`Storage: ${settings.describe}`) // no secrets in it
```

`s3FromEnv` reads these:

| Variable | |
|---|---|
| `S3_BUCKET` | Bucket name. Required. |
| `S3_ENDPOINT` | The provider's endpoint. Leave unset for AWS. |
| `S3_REGION` | Defaults to `AWS_REGION`, then `auto` with an endpoint, or `eu-north-1` on AWS. |
| `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` | Both or neither. Without them the usual AWS credential chain is used. |
| `S3_FORCE_PATH_STYLE` | "Bucket in the path" addresses. On by default with an endpoint. |
| `S3_CHECKSUMS` | `when_required` (default with an endpoint) or `when_supported`. |
| `S3_PREFIX` | A prefix for every key, for example `staging/`. |

You can also build the client configuration yourself and skip `s3FromEnv`.

**Google Cloud Storage** is in its own entry point and needs no package: it uses `fetch`.

```ts
import { GcsStore, gcsMetadataToken } from '@selkomark/docstore/gcs'

const store = new GcsStore({
  bucket: process.env.GCS_BUCKET!,
  prefix: 'staging/',          // optional
  token: gcsMetadataToken(),   // on Cloud Run, Compute Engine, GKE: the service account it runs as
})
```

- The service account needs the *Storage Object User* role on the bucket.
- Outside Google Cloud, give `token` a function that returns an access token, for example from
  `google-auth-library`: `token: async () => (await auth.getAccessToken())!`.
- For an emulator (fake-gcs-server), set `endpoint` and leave `token` out.
- Versions are the objects' generations. A document moved from another storage gets new versions;
  nothing else changes.
- **New in 0.3.0 and tested against a stand-in for the service, not the service itself.** Run
  `check()` against your real bucket before you trust it with data; it proves the conditional
  writes there.

Set the bucket up for it:

| | Why |
|---|---|
| **Not public** | Public objects may be served from a cache for up to an hour, so a read could miss a write. |
| **Soft delete off** (retention 0) | It is on by default and keeps, and bills, every replaced object for 7 days. Documents are replaced all the time. |
| **Object versioning off**, or with a lifecycle rule that removes old versions | The same reason. |
| On Compute Engine: an access scope that allows writing to storage | The default scope may be read-only. |

Cloud Storage takes about one write a second to the same object. A document written more often
than that is throttled: the store waits and sends again a few times, then the write fails with
`GcsError` 429.

**The folder on disk has limits a bucket does not:** one server process only (two processes
writing one folder can lose changes), no keys that differ only in letter case, and a key cannot be
both a document and a folder (`a` and `a/b`).

## Keys and owners

A document is named by a key, a path with `/` in it: `teams/t_42/settings.json`. You choose the
layout. Two rules keep it safe:

1. **Build keys from checked ids only.** An id that came from a request must never be able to
   leave its folder (`../other-team/…`).
2. **Say whose data a function touches** in its type, so it cannot be called without it.

`ownerKind` does both:

```ts
import { ownerKind, type Owner } from '@selkomark/docstore'

const teams = ownerKind('teams') // ids: letters, digits, "-" and "_", up to 128
const accounts = ownerKind('accounts', /^acc_[a-z0-9]{12}$/) // or your own pattern

const team = teams.of(request.teamId) // throws if it is not an id
teams.folder(team) // 'teams/t_42/'

// A function that takes an Owner cannot be handed a bare string, or an owner of another kind.
function settingsKey(team: Owner<'teams'>) {
  return `${teams.folder(team)}settings.json`
}
```

Make the owner once, where the request is authenticated, from the id your session gives you.
Never make it from a value the request body or address supplies.

A document that belongs to the whole app needs no owner: use a plain key such as
`app/feature-flags.json`.

## Reading and writing documents

### Read

```ts
const found = await docs.read(key) // { body, etag } or null
const settings = found ? (JSON.parse(found.body) as Settings) : null
```

`etag` is the document's version: it changes whenever the content does.

### Change (read, change, write)

`update` is the one way to write. You give it how to parse the document and a function from the
current content to the new content:

```ts
interface Settings { seats: number; name: string }
const parse = (body: string) => JSON.parse(body) as Settings

const saved = await docs.update(key, parse, (now) => ({ ...(now ?? { name: 'New team', seats: 0 }), seats: (now?.seats ?? 0) + 1 }))
```

What the function returns decides what happens:

| It returns | Then |
|---|---|
| a new value | it is written, and `update` resolves to it |
| `undefined` | nothing is written; `update` resolves to the current content |
| `null` | the document is deleted; `update` resolves to `null` |

`now` is `null` when there is no document yet, so the same call creates and changes.

**Your function may run more than once.** If someone else wrote the document between your read and
your write, the store refuses your write, and `update` reads again and calls your function with
the newer content. So the function must only compute: no emails, no counters outside it, no
`Date.now()` you rely on being called once. Compute from `now`, return the result.

**Make changes safe to repeat.** A network failure can hide a write that succeeded. If your caller
retries, the change runs again. Give each change an id and record it in the document:

```ts
await docs.update(key, parse, (now) => {
  if (now?.applied.includes(changeId)) return undefined // already there: write nothing
  return { ...now!, seats: now!.seats + 1, applied: [...now!.applied, changeId].slice(-500) }
})
```

### Create only

```ts
const created = await docs.update(key, parse, (now) => (now ? undefined : fresh))
// created === fresh if this call made it; otherwise it is the one that was there
```

### Delete

```ts
await docs.update(key, parse, () => null) // only the version that was read: safe against a concurrent change
await docs.remove(key) // whatever is there
```

### List

Listing goes to the store, not through `Documents`:

```ts
const files = await store.list(`${teams.folder(team)}boards/`) // [{ key, etag, modified }]
for await (const page of store.listPages('teams/')) { /* up to 1,000 at a time, for long lists */ }
```

A listing is the slowest and least steady call on most storage. If you can keep a small index
document instead (a list of board ids in the team's settings), do.

### Several documents

There are no transactions across documents. Order your writes so that stopping halfway leaves
something that is true and can be finished later: write the document that holds the content
first, and the one that points to it last; make every step safe to repeat.

## Many small changes to a large document

Use the change journal: [journal.md](journal.md).

## The cache

`DocCache` keeps the documents this server has read. It is safe with many servers because **every
read still asks the store "has this changed since the version I hold?"**: an unchanged document
costs a tiny answer, not a download, and a server never serves something another server has
overwritten.

```ts
const cache = new DocCache(store, Date.now, 200 * 1024 * 1024) // hold at most 200 MB of documents
setInterval(() => cache.sweep(60 * 60_000), 10 * 60_000).unref() // drop what nobody used for an hour
```

| Setting | Default | |
|---|---|---|
| 2nd argument, the clock | `Date.now` | Replace in tests. |
| 3rd argument, `maxBytes` | no limit | The most memory for document content. The least recently used are dropped first. A document larger than the limit is never held. |
| `cache.sweep(idleMs)` | you call it | Drops documents not used for that long. Without it, and without a limit, memory only grows. |

`cache.size` and `cache.bytes` say how much it holds. Dropping costs nothing but a download the
next time.

To run without a cache, give it a limit of zero: `new DocCache(store, Date.now, 0)`.

## Stopping and undoing writes

Sometimes work must stop writing because something changed under it: the account was deleted
while a slow request was still saving into it. `guardWrites` runs work with every `Documents`
write checked first and recorded:

```ts
import { guardWrites, WritingStopped } from '@selkomark/docstore'

const { written, result } = guardWrites(
  async (fresh) => accountStillExists(account, fresh), // asked before every write
  () => saveEverything(account), // any code; its writes are found wherever they are made
)
try {
  await result
} catch (err) {
  if (!(err instanceof WritingStopped)) throw err
  // `written` lists the documents this work wrote, with the version each write left.
  for (const { key, etag } of written) await docs.removeIfUnchanged(key, etag)
}
```

- `fresh` is `true` when the write is a retry after a collision: answer from the store then, not
  from something you remembered.
- `removeIfUnchanged` deletes a document only if it is still the version this work left, so
  nothing anyone wrote since is touched.
- The check follows the work through every `await` by itself; you do not pass anything along.

## Older versions of a document

Documents outlive the code that wrote them. Put a version number in each, and make `parse` return
today's shape whatever it reads:

```ts
function parseSettings(body: string): Settings {
  const raw = JSON.parse(body)
  if (raw.version === 2) return raw
  return { version: 2, name: raw.title ?? 'Team', seats: raw.seats ?? 0 } // version 1 called it "title"
}
```

The next `update` writes it back in today's shape. Nothing has to be migrated in one go.

## Compression and encryption

Both are off unless you ask. Wrap the store, and put everything else on top as before:

```ts
import { DocCache, Documents, DiskStore, encodedStore } from '@selkomark/docstore'

const store = encodedStore(new DiskStore('./data'), { compress: 'zstd' })
const docs = new Documents(new DocCache(store))
```

Your code still reads and writes text. What changes is what lies in the storage.

**Compression.** `'zstd'` (needs Node 24: Node 22 does not notice some damaged zstd data) or `'gzip'`. JSON usually becomes 4 to 10 times
smaller, so large documents upload and download faster. Content under 1024 bytes
(`{ with: 'zstd', from: 4096 }` to change that) and content that does not shrink is stored as
plain text.

**Encryption.** For sensitive data: whoever can read the bucket or the disk cannot read the
content (names, sizes and dates stay visible).

```ts
import { deriveKey, encodedStore } from '@selkomark/docstore'

const master = Buffer.from(process.env.DATA_KEY!, 'base64') // 32 random bytes, kept outside the storage
const store = encodedStore(inner, {
  compress: 'zstd',
  encrypt: {
    current: '2026',                                          // the key new writes use
    key: (id, storageKey) => deriveKey(keys[id], storageKey.split('/').slice(0, 2).join('/')), // one key per owner
  },
})
```

- An object remembers the id of the key it was written with. To replace a key, add the new one
  under a new id and make it `current`; old objects stay readable as long as `key` still knows
  the old id, and each is written with the new key at its next change.
- An encrypted object is tied to its name: copied to another key or another owner, it does not
  decrypt. Any change to the stored bytes is noticed (`CannotDecode`).
- **A lost key is lost data.** Keep the master key where the storage's own credentials cannot reach it.
- Once nothing unencrypted is left, set `unencrypted: 'refuse'`.
- The object's key is checked, not its bucket or prefix: two stores that share keys accept each
  other's objects under the same name. Give each its own master key.
- Compressing before encrypting lets sizes hint at content. If one document mixes secrets with
  text an outsider chooses, leave `compress` off for it.

**Turning it on for data that already exists** needs no migration: plain objects are read as they
are, and each is compressed or encrypted the next time it is written. Turning compression off
again is the same in reverse. Every server must run a version with `encodedStore` in place
*before* the first one starts writing encoded objects, or the older ones cannot read them.

To change everything at once instead of at each object's next write (compress old data now, move
to a new key, or go back to plain text before running older code), use `storeAgain`:

```ts
await storeAgain(encodedStore(inner, { compress: 'zstd' }), 'teams/') // { written, changedMeanwhile }
```

It is safe while servers write: an object that changed meanwhile is left as its writer stored it.

An object never unpacks to more than `maxBytes` (default 256 MB): reading one that would fails.

The store you wrap must take bytes (`ByteStore`): `MemoryStore`, `DiskStore` and `S3Store` do.

## At start-up

Everything relies on the storage refusing a write that would overwrite someone else's. Check once
before serving anyone:

```ts
import { checkStorage } from '@selkomark/docstore'

for (const warning of await checkStorage(store, '_myapp/write-check/')) console.warn(warning)
```

It writes one small object in that folder, tries the writes that must be refused, removes the
object, and throws if the storage let one through.

## Measuring

`timedStore` and `measured` count the storage calls one request makes and how long it waited:

```ts
import { measured, timedStore } from '@selkomark/docstore'

const store = timedStore(new S3Store(bucket, config)) // wrap once, at start-up

const timing = await measured(() => handle(request)) // around one request
// { calls: 5, storeMs: 412, totalMs: 430, kinds: { read: {calls, ms}, write: {…}, list: {…} } }
```

Nothing is logged or stored: what you do with the numbers (a `Server-Timing` header, a log line)
is yours.

## Testing your app

Use `MemoryStore` in tests: it behaves like S3 and needs nothing running.

```ts
import { MemoryStore, DocCache, Documents } from '@selkomark/docstore'
import { countingStore, failingStore, slowStore, StoreFailure } from '@selkomark/docstore/testing'

const memory = new MemoryStore()

// Two servers sharing one store: two caches over the same MemoryStore.
const serverA = new Documents(new DocCache(memory))
const serverB = new Documents(new DocCache(memory))

// What happens while the storage is slow.
const slow = slowStore(memory, { put: 300 })

// What happens when a call fails: 'before' the store saw it, or 'after' it did the work (a lost reply).
const flaky = failingStore(memory, (op, key) => (op === 'put' && key.endsWith('settings.json') ? 'after' : false))

// How many calls something costs.
const { store, calls } = countingStore(memory)
```

`memory.objects` is the map of what is stored, for assertions. The test kit needs Vitest only for
`storeConformance`.

## Errors

| You see | It means |
|---|---|
| `WritingStopped` | Inside `guardWrites`, your check said no. Nothing more was written. |
| `the data kept changing while saving; try again` | `update` collided 12 times in a row. Something is writing that document in a loop. |
| `not an id of teams` | `ownerKind(...).of()` was given something that is not an id. Treat it as a bad request. |
| `CannotDecode` (`cannot read <key>: …`) | `encodedStore` could not turn an object back into its content: damaged or altered, moved to another key, or its key is not known. The message says which. |
| `DiskStore: key … refused` | A key that could leave the folder, or that is not a document name. A bug in how the key was built. |
| `Your storage does not …` at start-up | `checkStorage` found the storage does not refuse conflicting writes. Do not use it. |
| An error from the storage itself (network, permissions) | Passed through unchanged. The write may or may not have happened: retry with a change that is safe to repeat. |

## What it does not do

- Queries across documents, indexes, or transactions over several documents.
- Protect two processes writing one folder on disk.
- Anything in the browser, or on edge runtimes: Node only.
- Not yet: the change journal (many small changes without rewriting a large document each time)
  and one configuration object with every feature switchable. Both are the next steps.
