# ADR-027: A language server runs only in a repository the user allowed it in

**Status:** Proposed
**Date:** 2027-01-01
**Decision makers:** dedhaw asked for what an editor like VS Code has
(completions, and more); an agent chose language servers, who runs them, and
that they ask first
**Related:** [ADR-001](001-daemon-owns-everything-with-a-lifetime.md),
[ADR-003](003-one-feature-one-slot-per-layer.md),
[ADR-007](007-logs-never-hold-what-people-or-agents-wrote.md),
[ADR-012](012-a-repositorys-command-runs-only-as-approved.md)

## Context

The editor coloured code and completed words from the open file. Completions
that know the project, errors, hover and go to definition come from a language
server: the program a language's own tools ship (`rust-analyzer`,
`typescript-language-server`), spoken to in the Language Server Protocol.

Two things had to be settled.

The files are on the daemon's machine, which may not be the window's. A server
reads the project from disk, so it has to run where the files are.

A language server runs code from the repository it looks at. `rust-analyzer`
runs build scripts and macros; the TypeScript server loads plugins from
`node_modules`. Opening someone else's repository must never run their code
([ADR-012](012-a-repositorys-command-runs-only-as-approved.md)), and opening a
file would.

## Decision

The daemon starts language servers, as children of its own, in a new slot
`lsp`. A client opens a WebSocket for a worktree and a server; the daemon starts
the program there and carries its messages both ways.

- **No server starts in a repository before the user said it may.** The answer
  is kept by the daemon for one registered repository, holds for all its
  worktrees, and can be taken back. It is an answer for the repository, not for
  a text: what a server runs there is not one thing that could be shown.
- **Only in a worktree of a registered repository.** Any other folder gets no
  server, so there is always a repository the answer belongs to.
- **The daemon carries messages and does not read them.** They hold the text
  of files, so they are never logged, and neither is what a server writes
  beside them.
- **One socket, one server.** The server ends when its socket closes, with
  everything it started. Two windows on one worktree run two.
- **The app ships and installs no server.** It uses what the machine has, the
  worktree's own `node_modules/.bin` first, and says which one is missing.

## Consequences

### Positive
- A remote daemon works as the embedded one: the servers are beside the files.
- Every language with a server gets every feature, with a row in a table.
- Opening a repository still runs nothing from it.

### Negative
- One question per repository before anything lights up.
- The answer covers everything the server will ever run there, also after a
  pull changes a build script. ADR-012 asks again when a text changes; this
  cannot.
- A server per window costs memory, and a window that is reloaded makes the
  server read the project again.
- Nothing works until the user installed a server themselves.

### Rules
- A language server MUST NOT be started for a repository unless the store of
  approvals says so for that repository.
- An approval MUST NOT count for another repository at the same path, or for
  one that was taken off the list and added again.
- A language server MUST be started only in the root of a worktree of a
  registered repository.
- Messages to and from a language server, and what it writes to its error
  output, MUST NOT be logged.
- A server MUST end when its client goes, with the programs it started.
- What a server says about code is shown as HTML; it MUST go through
  `sanitizeHTML` first.
- Anything else that runs a repository's own tooling for the editor (a debug
  adapter, a formatter) MUST ask the same store.

## Enforced by

- `crates/core/src/lsp/tests.rs`:
  `no_server_starts_in_a_repository_before_the_user_said_it_may`,
  `another_repository_at_the_same_path_is_asked_about_again`,
  `a_folder_that_is_no_registered_worktree_gets_nothing` and
  `a_server_ends_with_its_session_and_what_it_started_ends_too`.
- `crates/daemon/tests/lsp.rs`:
  `a_socket_is_refused_until_the_repository_is_approved`.
- `packages/ui/src/features/lsp/lsp.test.tsx`: nothing is started before the
  answer; `sanitize.test.ts`: what is let through.
- `scripts/starts-guard.sh`: the server is started through `process.rs`.
- That nothing is logged, and that a later feature asks the same store: review
  only.

## Alternatives considered

- **Language smarts in the window** (CodeMirror's own completions, a TypeScript
  worker in the page). No server to run and nothing to approve, but it knows one
  file, not the project, and only the languages someone wrote it for.
- **One server shared by every window.** Saves memory. Two clients of one server
  need their request numbers rewritten and their open files merged, which is a
  project of its own. It can come later behind the same route.
- **Asking again whenever the repository changes.** A server reruns build
  scripts on every change; the question would never stop.
- **Shipping servers with the app, or installing them.** Many megabytes each,
  one per language, each with its own updates. An install button that runs the
  command in a terminal can come later.
- **No question, as most editors did before workspace trust.** Against ADR-012.

## References

- [Language servers](../features/lsp.md)
- [Editor](../features/editor.md)
