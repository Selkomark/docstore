# Changelog

Every released version, newest first. Apps pin one: the release's
`selkomark-docstore-<version>.tgz`, or `github:Selkomark/docstore#v<version>` (from 0.4.0 on).
How versions are chosen and released: `.claude/skills/ways-of-working/SKILL.md`.

## 0.4.1

- Fixed: a zstd-compressed object cut short at the very end (inside zstd's checksum) could be read
  back as if it were whole on Node 24 releases before about 24.14, which decompress such a frame
  without an error. The frame is now checked to be complete before it is decompressed, on every
  Node. Gzip objects and encrypted objects were not affected.
- CI tests on the oldest supported Node (24.0.0) as well as the newest Node 24.

**Moving to this version:** Nothing to do.

**Going back:** Yes, with the data as it is.

## 0.4.0

**Breaking for how apps install it; no change to the API or to stored data.**

- Shipped as JavaScript with type declarations (`dist/`), built by `npm run build`, so it runs in
  plain Node without a TypeScript loader. Every export and type is the same as in 0.3.0.
- Each GitHub release has the built package attached (`selkomark-docstore-<version>.tgz`).
- `npm run test:package` builds the package and loads every entry point in plain Node.
- Package metadata (repository, homepage, keywords); CONTRIBUTING, CODE_OF_CONDUCT, SECURITY,
  and issue and pull request templates.

**Moving to this version:** The GitHub source archive (`/archive/refs/tags/v0.4.0.tar.gz`) has no
`dist/` and no longer works. Depend on the release's built package
(`https://github.com/Selkomark/docstore/releases/download/v0.4.0/selkomark-docstore-0.4.0.tgz`) or
on `github:Selkomark/docstore#v0.4.0`, which npm builds on install. Nothing else changes.

**Going back:** Yes, with the data as it is (pin 0.3.0 the way it was installed before).

## 0.3.0

- `GcsStore` (`@selkomark/docstore/gcs`): Google Cloud Storage as a store, through its JSON API
  with plain `fetch` (no package to install), and `gcsMetadataToken()` for code running on Google
  Cloud. Tested against a stand-in built from the documented API, not yet against the service:
  run `check()` on your bucket first.
- `checkStorage` also names the version it has just replaced and requires the write to be
  refused: the case a real writer hits. A storage that passed before and fails now was not safe.

**Moving to this version:** Nothing to do. To move data from S3 to Cloud Storage, copy the objects
as they are (same keys, same bytes): versions are new, everything else is the same.

**Going back:** Yes, with the data as it is.

## 0.2.0

- `createDocstore(config)`: the whole library from one configuration, with each feature a switch
  (`cache`, `compress`, `encrypt`, `timing`), and `check()`, `sweep()` and `journal()` on what it
  gives back. The pieces can still be put together by hand, as before.

**Moving to this version:** Nothing to do.

**Going back:** Yes, with the data as it is.

## 0.1.1

- The MIT licence (`LICENSE`). Version 0.1.0 was released without one.
- No change to the code.

**Moving to this version:** Nothing to do.

**Going back:** Yes, to 0.1.0, with the data as it is.

## 0.1.0

The first version in its own repository.

- Stores: `S3Store` (S3, R2 and compatible), `DiskStore`, `MemoryStore`, behind `BlobStore` and `ByteStore`.
- `DocCache`, `Documents` (read-change-write with conditional writes), `guardWrites`.
- `ownerKind`, `checkStorage`, `timedStore`.
- `encodedStore`: compression (zstd, gzip) and encryption (AES-256-GCM), off unless asked for; `storeAgain`.
- `journalEngine`: the change journal.
- `/testing`: `storeConformance` and stores that are slow, fail or count.

**Moving to this version:** Node 24 or later. From a copy kept inside an app: nothing else to do.

**Going back:** not applicable.
