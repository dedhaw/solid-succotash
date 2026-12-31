# ADR-019: One daemon at a time owns a data directory

**Status:** Proposed
**Date:** 2026-12-31
**Decision makers:** Waiting for dedhaw
**Related:** [ADR-001](001-daemon-owns-everything-with-a-lifetime.md)

## Context

The daemon loads its state when it starts, keeps it in memory and writes whole
files. ADR-001 counts on one daemon per machine, but nothing made sure of it.
Two daemons on one data directory undo each other's saves, and both carry on
the same chats, so an agent's command runs twice at once.

The port does not keep them apart. A daemon that quits closes its port first
and then takes up to 3 seconds to finish. The daemon in the desktop app takes
any free port, and the installed app shares its data directory with a
development build.

## Decision

A daemon locks `<data dir>/daemon.lock` before it reads or writes anything
there, and keeps the lock until its process is gone. It is a lock of the
operating system (`File::try_lock`), not the presence of a file.

A new daemon that finds the directory locked waits up to 5 seconds. Then it
ends and says which process has it: `workspaced` on stderr, the desktop app in
a dialog.

## Consequences

### Positive
- However a daemon ends, also by a crash or `kill -9`, the system drops the
  lock. There is nothing to clean up by hand.
- A restart may start the new daemon before the old one has gone.

### Negative
- Two copies of the desktop app can no longer be open on the same data, such as
  the installed one next to `make run-local`.
- A version from before this decision takes no lock, so it is not noticed.
- Some network disks have no locks. The daemon starts there with a warning and
  without this protection.

### Rules
- A program that builds a `Core` on a user's data directory MUST call
  `data_lock::own` first. Tests with a directory of their own need not.
- The wait MUST stay longer than quitting can take (`QUIT_LIMIT` in
  `crates/core/src/lib.rs`).
- The lock MUST NOT be passed on to child processes, which can outlive the
  daemon, and MUST NOT be given back before the process ends.
- Nothing may delete `daemon.lock` or take its presence for a running daemon.

## Enforced by

- `crates/daemon/src/data_lock.rs` and its tests.
- `crates/daemon/tests/binary.rs`: a second daemon waits, says why it does not
  start, and starts after a crash while a command of the first lives on.
- `a_data_dir_in_use_is_waited_for_and_then_named_in_plain_words` in
  `apps/desktop/src-tauri/src/lib.rs`.
- Review only: a new program that builds a `Core` without the lock.

## Alternatives considered

- **A file with the process id.** It stays behind after a crash, and the id may
  by then belong to another program. The lock file holds the id too, but only
  for the message.
- **The port as the lock.** It is closed early, and differs between daemons.
- **The lock inside `Core::new`.** It would have to end with the `Core`, but
  writes can go on after that until the process ends.

## References

- [Architecture](../architecture.md)
- Issue #431
