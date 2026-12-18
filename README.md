# @selkomark/docstore

Documents kept as JSON objects in a blob store (S3, Cloudflare R2, Google Cloud Storage, a folder on disk, memory),
written so that concurrent writers never lose each other's changes. No database server: the store
is the only source of truth, so any number of app servers can run side by side.

[MIT licence](LICENSE). Node 24 or later, ES modules, written in TypeScript and shipped as
JavaScript with type declarations, so it runs in plain Node. The test kit (`/testing`) needs
Vitest, and the S3 adapter `@aws-sdk/client-s3`: the app installs those itself.

## Install

Not published to npm yet. Install a released version from GitHub, either the built package attached
to the release:

```sh
npm install https://github.com/Selkomark/docstore/releases/download/v0.4.0/selkomark-docstore-0.4.0.tgz
```

or the tagged source, which npm builds on install:

```sh
npm install github:Selkomark/docstore#v0.4.0
```

Versions: [CHANGELOG.md](CHANGELOG.md). An app pins one and goes back by pinning an older one.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Security issues: [SECURITY.md](SECURITY.md).

```sh
npm ci
npm run typecheck
npm test
npm run test:package   # builds dist/ and loads every entry point in plain Node
```

## Documentation

| | |
|---|---|
| [docs/guide.md](docs/guide.md) | **Using it**: set-up, choosing a storage and configuring it, keys and owners, reading and writing, the cache, undoing writes, older document versions, testing your app, errors. |
| [docs/architecture.md](docs/architecture.md) | **How it is built**: the idea, the layers and files, what every storage must guarantee, how a read, a write and a delete work step by step, what is guaranteed by which layer, what each operation costs, and why it is designed this way. |
| [docs/reference.md](docs/reference.md) | **Every export** with its signature, by entry point. |
| [docs/journal.md](docs/journal.md) | **The change journal**: many small changes to large documents, one small write each. |
| [docs/adapters.md](docs/adapters.md) | **Adding another storage**: the interface, the rules that are easy to get wrong, and the tests that prove an adapter. |

The examples in the guide are run by `src/guide.test.ts`, so they stay true.

## In a few lines

```ts
import { createDocstore, ownerKind } from '@selkomark/docstore'

const { documents: docs } = createDocstore({ storage: { disk: './data' } })
const teams = ownerKind('teams')

const team = teams.of('t_42') // throws for an id that could leave its folder
const key = `${teams.folder(team)}settings.json` // teams/t_42/settings.json

// Read, change and write. If someone else wrote the file meanwhile, the change is made again on theirs.
await docs.update(key, JSON.parse, (now: { seats: number } | null) => ({ seats: (now?.seats ?? 0) + 1 }))
```

Everything else is a switch in the same object, off unless asked for:

```ts
createDocstore({
  storage: new S3Store(bucket, clientConfig), // or { disk: './data' }, or 'memory'
  cache: { maxBytes: 150e6 },                 // or false
  compress: 'zstd',
  encrypt: { current: '2026', key },
  timing: true,
})
```

`S3Store` (S3, R2 and compatible) comes from `@selkomark/docstore/s3` and needs
`@aws-sdk/client-s3`; `s3FromEnv(process.env)` reads the usual `S3_*` settings. `GcsStore`
(Google Cloud Storage) comes from `@selkomark/docstore/gcs` and needs no package.

## The pieces

| Piece | What it is for |
|---|---|
| `createDocstore` | Everything below set up from one configuration, each feature a switch. |
| `BlobStore` | The interface every storage implements: `get`, `put` with a condition, `delete`, `list`. |
| `MemoryStore` | In memory, for tests and trying things out. |
| `DiskStore` | A folder on disk, for one server process. |
| `S3Store` (`/s3`) | S3 and S3-compatible storage. |
| `GcsStore` (`/gcs`) | Google Cloud Storage. |
| `encodedStore` | Optional: compresses (zstd, gzip) and/or encrypts (AES-256-GCM) what is stored. Off unless asked for; plain objects stay readable. |
| `DocCache` | Optional memory in front of a store. Every read still asks the store "changed since this version?", so a server never serves what another has overwritten. Bounded by `maxBytes`. |
| `Documents` | Read-change-write of one JSON document with conditional writes and retries; safe deletes. |
| `journalEngine` | A change journal: small changes to large documents cost one small write each, and are folded into the documents later. |
| `guardWrites` | Run some work with every write checked first ("may this still write?") and recorded, so exactly what it wrote can be undone. |
| `ownerKind` | Whose data: a user, a team, a tenant. Keys are built from checked ids only. |
| `checkStorage` | Run once at start-up: fails if the storage does not refuse conflicting writes. |
| `timedStore`, `measured` | Count and time the storage calls of one request. |
| `testing` (`/testing`) | `storeConformance` (the tests every storage adapter must pass) and stores that are slow, fail on purpose, or count calls. |

## Another storage

Implement `BlobStore` and run `storeConformance` against it. What everything else relies on:

- **`put` with `ifMatch`** replaces only that version; **with `ifNoneMatch: '*'`** only creates.
  Of two writers naming the same version, exactly one succeeds. This must be atomic.
- **`get` with `ifNoneMatch`** answers `not-modified` for that version (an optimisation: answering
  `ok` is slower but correct).
- **A listing shows an object that was just written.**

## Limits

- For data that is read and written one document at a time, and that belongs to one owner at a
  time. An app that needs queries across owners still needs a database.
- `DiskStore` protects writers inside one process only.
- Coming next: the change journal (small changes appended to one small file and folded into the
  large documents later) and one configuration object with every feature switchable.
