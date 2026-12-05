---
name: architecture
description: The library's architecture and testing rules. Use before adding or changing anything in src/ - a store adapter, a layer, an export, a stored layout, an error - when reviewing such a change, or when architecture.test.ts, the conformance suite or guide.test.ts fail.
---

# Architecture

Read [`docs/architecture.md`](../../../docs/architecture.md) before writing code. It is the source
of truth; this is a summary.

## Layers

Each file imports only files below it (`src/architecture.test.ts`):

```
journal.ts      the change journal
documents.ts    read-change-write, guardWrites
cache.ts        this server's copies
encoded.ts  timed.ts  check.ts  disk.ts  s3.ts  gcs.ts      around or on a store
store.ts        BlobStore, ByteStore, MemoryStore    owner.ts (imports nothing)
```

- The core (`src/index.ts`) imports nothing but Node's own modules. `@aws-sdk/client-s3` only in
  `s3.ts` and `s3config.ts` (entry point `/s3`); `gcs.ts` uses only `fetch` (entry point `/gcs`); Vitest only in `testing/conformance.ts` and tests
  (entry point `/testing`).
- Nothing here knows an app: no framework, no schema library, no app's words in names or messages.
- Node 24 or later. No build step: the source is what apps import.

## Rules

- **A new store** implements `BlobStore` (and `ByteStore` if it can), gets its own entry point if
  it needs a dependency, and must pass `storeConformance`. See `docs/adapters.md`.
- **Behaviour around a store** is a wrapper with the same methods, not a change to the stores.
- **Every feature is optional** and off unless asked for. Nothing changes for an app that does not
  use it, stored bytes included.
- **Stored layouts** (the encoded object header, `journal.json`) are pinned by tests with fixed
  bytes. A new layout gets a new version number, and every earlier one stays readable. Never edit
  such a test to make a change pass.
- **Correctness under concurrency comes first.** A change to `documents.ts`, `cache.ts`,
  `journal.ts` or a store needs a test with two servers on one store and a test with a failing
  store (`failingStore`, before and after the write).
- **Errors** an app should tell apart are classes (`WritingStopped`, `CannotDecode`); messages are
  plain and name the key, never the content.

## Adding an export

1. Code in the right layer, exported from `src/index.ts` (or `s3-entry.ts`, `gcs-entry.ts`, `testing/index.ts`).
2. Tests first. An example in `docs/guide.md` gets a twin in `src/guide.test.ts`.
3. `docs/reference.md` (the signature), `docs/guide.md` (how to use it), `docs/architecture.md`
   (if a layer or guarantee changes), the README's table of pieces.

## Check

`npm run typecheck` and `npm test`.
