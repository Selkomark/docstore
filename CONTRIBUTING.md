# Contributing

Thanks for helping. Docstore is a small library that several apps depend on, and what it stores
outlives the code, so changes go through a few fixed steps.

## Before you start

- For anything bigger than a small fix, open an issue first and describe the problem. Something
  only one app needs usually belongs in that app, built on the library.
- Security problems go to [SECURITY.md](SECURITY.md), never to a public issue.

## Working on it

Node 24 or later.

```sh
npm ci
npm run typecheck
npm test
npm run test:package   # builds dist/ and loads every entry point in plain Node
```

- Read [docs/architecture.md](docs/architecture.md) before changing code. `src/architecture.test.ts`
  checks the layers.
- Every export is listed in [docs/reference.md](docs/reference.md), and every example in
  [docs/guide.md](docs/guide.md) and the README runs in `src/guide.test.ts`. Update them in the same
  pull request as the code.
- **Stored layouts are fixed.** `src/encoded.ts` and `src/journal.ts` are pinned by tests with fixed
  bytes. Data written by any earlier version must stay readable; a new layout ships in two
  versions (first read it, then write it).
- A new storage adapter follows [docs/adapters.md](docs/adapters.md) and passes the conformance
  suite in `/testing`.
- No real names, addresses, keys, bucket or account ids anywhere, tests included.

## Pull requests

- Branch from `main` as `feature/<name>` and open a pull request into `main`.
- Say what changed, why, how you checked it, and whether anything stored or exported changes.
- A change apps get (`src/`, the exports, peer dependencies, the Node version) bumps the version in
  `package.json` and adds a `CHANGELOG.md` entry with **Moving to this version** and **Going back**.
  The maintainer can do this for you.
- The maintainer squash-merges; merging to `main` releases the version.

By contributing you agree that your work is licensed under the [MIT licence](LICENSE).
