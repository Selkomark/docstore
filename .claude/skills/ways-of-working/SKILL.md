---
name: ways-of-working
description: Rules of engagement for this repository - judging the scope of each request, git flow, branches, commits, pull requests, review and versions. Use when the owner asks for any change, and before changing any file, creating a branch, committing, pushing, or opening or merging a pull request.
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

- `main` is the default branch. Apps install from tags on it.
- All work happens on `feature/<name>` from the latest `main`:

  ```sh
  git switch main && git pull --ff-only
  git switch -c feature/<name>
  ```

- Never commit or push to `main` directly, and never force-push it. This holds for small fixes
  and documents too. GitHub does not enforce it, so it is on you.

## Pull requests and review

1. Commit and push to the feature branch.
2. Run what CI runs and report the real results: `npm run typecheck`, `npm test`.
3. Open a pull request into `main`: what changed, why, how it was checked, and whether anything
   stored or any export changes (a breaking change says so in its title).
4. **The owner squash-merges.** Never merge, approve or enable auto-merge yourself.

## Commits and pull request text

No AI signature or attribution of any kind: no `Co-authored-by` trailer for an AI, no "Generated
with" line, no session link, no AI as author or committer.

## Versions

- Apps pin a tag (`github:Selkomark/docstore#v0.1.0`). The owner decides when to tag; ask.
- Before 1.0: a minor version may break an export, never a stored layout. Data written by any
  earlier version stays readable.
- Not published to npm, private, licence undecided: ask before changing any of these.

## Definition of done

- Tests cover the change, and all pass, on two servers and with a failing store where it writes.
- `docs/` and the README describe it, in the same pull request.
- Apps that use the library are told what changes for them, in the pull request text.
