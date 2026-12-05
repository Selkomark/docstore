# Changelog

Every released version, newest first. Apps pin one: `github:Selkomark/docstore#v<version>`.
How versions are chosen and released: `.claude/skills/ways-of-working/SKILL.md`.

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

**Moving to this version:** Node 24 or later. From the copy inside Lingo: nothing else to do.

**Going back:** not applicable.
