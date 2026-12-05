# Changelog

Every released version, newest first. Apps pin one: `github:Selkomark/docstore#v<version>`.
How versions are chosen and released: `.claude/skills/ways-of-working/SKILL.md`.

## 0.1.1

- The MIT licence (`LICENSE`). Version 0.1.0 was released without one.
- A compressed object that unpacks to nothing is reported as damaged (`CannotDecode`).
- Node 24 or later is required: Node 22 does not notice zstd data that is cut short.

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
