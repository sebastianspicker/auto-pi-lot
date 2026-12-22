# 0017 — Tighter evidence binding and wider check pins

Implemented 2026-12-22. Amends [0010](0010-evidence-based-acceptance.md),
[0014](0014-recorded-execution-and-final-verification.md) and
[0016](0016-pinned-check-definitions.md).

## Context

Several paths led to a decision that did not rest on the evidence it named, or stopped a run for
a file that had nothing to do with it:

- One unreadable file in the evidence directory stopped every later decision of the run, even
  when no result referred to it. The directory is inside the workspace, so a session can put a
  file there.
- An edit made after the last accepted result, for example between a crash and the resume, went
  through final verification: the checks ran again, the reviews did not.
- A check directory swapped for a symbolic link kept its old pin while npm ran the scripts of the
  directory the link points into. Scripts reached through `npm --workspaces` were not pinned.

## Decision

1. **Unreadable evidence.** `readRunEvidence` in core reads the store for the gate and the worker.
   A file that cannot be read is skipped and reported to the operator, unless its id is a journaled
   proposal or is named by one: then the read fails and the run stops, as before. The same holds for
   such a file that is missing. So a failing review cannot be made to vanish by damaging or deleting
   its file. The worker stores every record before it reports, so a missing one is never a normal case.
2. **Reviews are bound on both sides.** A review counts only if the proposal of the reviewing
   attempt names it and if it judges the exact digest the host journaled for the candidate. The gate
   applies this to the reviewer's own acceptance as well, and the worker to the reviews it shows.
3. **Final tree.** The host passes the digest of the last journaled result to the verifier. If the
   tree is not the one that result recorded, verification fails before any check runs. The operator
   starts a new run; accepted work stays in the workspace.
4. **Check pins.** Symbolic links in the check's directory are resolved before `package.json` and
   `.npmrc` are looked up. When the check, a script in that `package.json` or an `.npmrc` uses npm
   workspaces, the manifest also records the `workspaces` patterns and the packages they select at
   the start (`workspaces`), from the nearest `package.json` at or above the check that lists them. The digest covers the patterns and each package's name, scripts and
   `config` block. A task may add a package, also with its own pattern. Editing, renaming or removing
   a pinned package, or adding a negated pattern, is a change.
5. **Changed files.** A proposal lists changed and deleted tests and configuration first, then a new
   configuration file at the root, then other changed files, then new files. New files cost a task
   nothing, so they no longer come before an edited test.
6. **Cache writes count.** `maxTokens` covers input, output and cache-write tokens. Cache reads stay
   uncounted.

## Consequences

- A run that was started before this change resumes with its old pins: `workspaces` is optional. The
  exception is a check whose directory is a symbolic link: its old pin was wrong, so the check is
  refused and the plan needs a new run.
- A tree edited by hand between crash and resume now fails verification instead of passing it. That
  includes staging or committing a file deletion of the run: git then no longer lists the file.
- With providers that report most new input as cache writes, an attempt reaches `maxTokens` sooner
  than before. The defaults are unchanged.
- The use of workspaces is found by its text: the long option, npm's environment form, the
  `.npmrc` setting, and `-w` or `-ws` in the same command as `npm`. A setting in the user's own
  `~/.npmrc` is not seen. A script that enters another package in another way
  (`cd packages/a && npm test`, `--prefix`, a tool that calls npm itself) is still not pinned; the
  reviewer sees the changed file.
- An unreadable file is reported at every decision until someone removes it.
- Two known limits of the fingerprint stay as they are, because changing them would change every
  stored digest: a file name that is not valid UTF-8 is recorded as `deleted`, and two trees that
  differ only in where a newline sits in a file name and a link target can share a digest.
