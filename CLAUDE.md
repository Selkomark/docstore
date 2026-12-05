# docstore

`@selkomark/docstore`: documents as JSON objects in a blob store, for Node and TypeScript. A
library other projects embed; it knows nothing about any of them.

- Before changing code or tests, read `docs/architecture.md` and follow the `architecture` skill
  (layers, the three entry points, stored layouts). `src/architecture.test.ts` enforces the imports.
- Before changing, committing or pushing anything, follow the `ways-of-working` skill: work on
  `feature/<name>` from `main`, open a pull request, and leave the merge to the owner.
- Every export is in `docs/reference.md`, every example of `docs/guide.md` and the README runs in
  `src/guide.test.ts`: change them in the same pull request as the code.
- What is stored outlives the code: the layouts in `src/encoded.ts` and `src/journal.ts` are pinned
  by tests with fixed bytes. They change only on the owner's word, with old data still readable.
- Apps pin released versions (`v0.1.0`) and roll back by pinning an older one: a change that apps
  get has a version and a `CHANGELOG.md` entry, and is released when the owner merges it.
- The repository is public. Not on npm (`"private": true` in `package.json` keeps it off), under the
  MIT licence: ask before publishing or changing the licence. Being public, nothing of any app or
  person goes in here: no real names, addresses, keys, bucket or account ids, also not in tests.
