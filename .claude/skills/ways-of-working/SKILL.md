---
name: ways-of-working
description: Rules of engagement for this repository - judging the scope of each request, git flow, branches, commits, pull requests, review, and releasing versions that apps pin and can roll back to. Use when the owner asks for any change, and before changing any file, creating a branch, committing, pushing, opening or merging a pull request, changing the version, tagging or releasing.
---

# Ways of working

## Scope: before starting any request

1. **Is there enough to go on?** If the goal or the behaviour is unclear in a way that would
   change what you build, ask first.
2. **Part of the work in hand**: do it on the current branch.
3. **Something else**: tell the owner, and ask whether to finish the current work first
   (recommended) or include it. Do not start it until they answer.
4. **Is it the library's?** This package serves several apps. What only one app needs belongs in
   that app, built on the library; say so rather than adding it here.

## Use several agents

Split sizeable work into parts that can run side by side (code, tests, documents, review), agree
the interfaces first, and give agents separate files. Agents do not commit or push: the lead
reviews, runs everything and does that. Before a pull request, an agent that did not write the
code reviews it. Small work (a few steps, one or two files): do it yourself.

## Branches

- `main` is the default branch. Apps never install `main`: they install a released version (below).
- All work happens on `feature/<name>` from the latest `main`:

  ```sh
  git switch main && git pull --ff-only
  git switch -c feature/<name>
  ```

- Never commit or push to `main` directly, and never force-push it. This holds for small fixes
  and documents too. GitHub enforces it (a ruleset on `main` and `release/**`): changes arrive
  only through a pull request whose `test` check passed, merged by squash; no force push, no
  deletion, for the owner too. Do not change or bypass the ruleset.

## Pull requests and review

1. Commit and push to the feature branch.
2. Run what CI runs and report the real results: `npm run typecheck`, `npm test`,
   `npm run test:package`.
3. Open a pull request into `main`: what changed, why, how it was checked, and whether anything
   stored or any export changes (a breaking change says so in its title).
4. **The owner squash-merges** (the only kind of merge the repository allows; the branch is
   deleted after). Never merge, approve or enable auto-merge yourself.

## Commits and pull request text

No AI signature or attribution of any kind: no `Co-authored-by` trailer for an AI, no "Generated
with" line, no session link, no AI as author or committer.

## Releases and versions

Every app pins one released version and moves to another when it chooses, so a bad release is
undone by pinning the one before:

```json
{ "dependencies": { "@selkomark/docstore": "github:Selkomark/docstore#v0.4.1" } }
```

### What gets a version

Every pull request that changes what an app gets (`src/`, the exports, the peer dependencies,
the Node version) is a release. Documents, tests, CI and `.claude/` alone are not.

| The change | Version | Example |
|---|---|---|
| A fix; nothing new, nothing an app must change | patch | 0.3.0 → 0.3.1 |
| Something new; apps that do not use it are unaffected | minor | 0.3.1 → 0.4.0 |
| An app must change its code or settings to move to it | major (while below 1.0: minor, and the title says **breaking**) | 0.4.0 → 0.5.0 |

### In the pull request

1. Set `version` in `package.json` (and `package-lock.json`: `npm version <patch|minor|major> --no-git-tag-version`).
2. Add the version to the top of `CHANGELOG.md`: what is new, what is fixed, and under
   **Moving to this version** every step an app must take, or "Nothing to do". Under
   **Going back** say whether an app can return to the version before with its data as it is.
   `src/release.test.ts` fails if the version has no entry.
3. Say the version in the pull request's title or first line.

### After the owner merges

The owner's merge is the approval to release. The `release` workflow then tags the merge
commit `v<version>` and publishes a GitHub release with that version's part of the changelog and
the built package (`npm pack`) attached.
Check that the tag and release exist. Never tag by hand what was not merged.

- **A released version never changes.** Never move, delete or re-use a tag. A mistake is fixed
  by the next version.
- **Old lines can still be fixed.** If an app cannot move up yet, branch `release/0.3` from tag
  `v0.3.1`, fix there through a pull request into that branch, release `v0.3.2`.
- The repository is public; it is not published to npm, and is under the MIT licence: ask
  before changing any of these. Nothing of an app or a person goes in a commit, a pull request or an issue.

### Going back must stay possible

An app that rolls back runs the older library on data the newer one wrote. So:

- **Data written by any earlier version stays readable**, always.
- **A new stored layout is released in two versions**: first one that can read it and does not
  write it, then one that writes it. An app that goes back one version can still read
  everything. (Compression was released this way.)
- A version that an app cannot go back from with its data as it is says so in **Going back**,
  and the owner decides.

### In the app

Moving an app to another version is that app's own pull request: change the pinned tag, run its
tests, read **Moving to this version** for every version in between.

## Definition of done

- Tests cover the change, and all pass, on two servers and with a failing store where it writes.
- `docs/` and the README describe it, in the same pull request.
- A change that apps get has a version and a `CHANGELOG.md` entry saying what they must do.
