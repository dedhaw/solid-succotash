# Terminal

Real terminals, owned by the daemon. A terminal is a process attached to a
pty; it keeps running when every window closes, and any number of clients
(another window, a phone) can watch and type into the same one.

Other features use it to run things: agents and logins start their processes
through `Spawner`, which this feature implements.

## For other features

### Start a process (Rust)

    let id = spawner.spawn(SpawnRequest { cwd, program, args, env, title }).await?;

- `program` is looked up on `PATH` unless it is a path. `args` are passed as
  they are, never through a shell.
- `env` is added on top of the daemon's own environment. `TERM` is set to
  `xterm-256color` and `COLORTERM` to `truecolor` (your `env` can override).
- `cwd` must be an absolute path to an existing directory.
- Errors: `Error::Invalid` for a bad `cwd`, a program that cannot be started,
  or a bad environment variable name.
- The returned id is the terminal id. Wait for the `terminal` / `exited` event
  with that id to learn when the process ended and with what code.

### Show a terminal (UI)

    window.dispatchEvent(new CustomEvent("workspace:focus-terminal", { detail: { id } }));
    useShell.getState().setActiveMain("terminal");

The Terminal tab selects that terminal, loading it first if it is new. If the
terminal no longer exists (its tab was closed), the tab keeps showing what it
was showing and says "That terminal was closed."

### End a process but keep its output

`POST /api/terminal/{id}/kill` (or `terminal::Service::kill`) ends the process
and leaves the terminal listed, `running: false` with a null `exit_code`, so
what it printed can still be read. `DELETE /api/terminal/{id}` also removes the
terminal and its scrollback. Use kill for "stop", delete for "close".

### Events

| topic | kind | payload |
|---|---|---|
| `terminal` | `created` | `{ id, title, cwd }` |
| `terminal` | `exited` | `{ id, exit_code }` |

- `exit_code` is `null` when the process did not end by itself: it was killed
  through this API, the terminal was removed, or a signal ended it.
- `created` always comes before `exited` for the same id.
- `exited` is published exactly once per terminal, including when a running
  terminal is removed.

## HTTP API

All under `/api/terminal`, with the daemon token like every `/api` route.

| Route | Body | Answer |
|---|---|---|
| `GET /` | | `200` `[{ id, title, cwd, running, exit_code, shell }]`, oldest first |
| `POST /` | `CreateTerminal`, see below | `201` `{ id, title, cwd, running, exit_code, shell }` |
| `DELETE /{id}` | | `204`. Kills the process if running, then forgets the terminal |
| `POST /{id}/kill` | | `204`. Ends the process; the terminal stays listed with its scrollback. Fine to repeat |
| `POST /{id}/resize` | `{ cols, rows }` | `204` |
| `GET /{id}/ws` | | WebSocket, see below |

Errors are the usual `{ code, message }`: `404 not_found` for an unknown id,
`400 invalid` for a bad request, including a body that is missing or is not
valid JSON.

`shell` is `true` for the user's own shell (a terminal created without
`program`) and `false` for a command something started. The UI uses it to word
an exit: a shell the user left just "ended", whatever its status (on macOS a
plain `exit` in a fresh shell reports 1), while a command that exits non-zero
is shown as a warning.

Killing (through either route) sends a hang-up to the process and everything
in its process group, then force-kills the group if the process is still there
250 ms later.

`CreateTerminal`: every field is optional, so `{}` is a valid body.

| Field | Meaning | Default |
|---|---|---|
| `cwd` | absolute directory to start in | home directory of the daemon's user |
| `program` | program to run | the user's shell (`$SHELL`), as a login shell |
| `args` | arguments; needs `program` | none |
| `env` | `{ "NAME": "value" }`, added to the daemon's environment | none |
| `cols`, `rows` | size in character cells, 1 to 1000 | 80 x 24 |
| `title` | tab title | the program's name |

A terminal whose process has ended stays listed, with `running: false` and its
scrollback, until it is deleted. A daemon holds at most 256 terminals.

### WebSocket: `GET /api/terminal/{id}/ws?token=...`

Daemon to client:

1. One binary frame with the scrollback (the most recent 256 KiB of output),
   if there is any.
2. Binary frames with live output. Each frame is everything printed since the
   previous one, so a burst arrives as a few large frames. Nothing is lost or
   repeated between the scrollback and the live stream.
3. A text frame `{ "type": "reset" }` when this client has fallen more than
   the scrollback behind, followed by one binary frame with the whole current
   scrollback. The client clears its screen and carries on from that frame.
   A client is never sent output with a silent gap in it.
4. One text frame `{ "type": "exit", "exit_code": 3 }` when the process ends
   (`exit_code` is `null` if it was killed). If the process had already ended
   when the client attached, this comes right after the scrollback.

Client to daemon:

- Binary frame: raw input bytes, as typed.
- Text frame `{ "type": "resize", "cols": 120, "rows": 40 }`.
- Anything else is ignored.

The socket stays open after the process ends, and is closed by the daemon when
the terminal is removed. A client that reconnects gets the scrollback again, so
it should clear its screen first.

Several clients may be attached at once. They all see the same output; input
from each is delivered in the order it arrives. There is one size per terminal:
the last resize wins. A client should only send a size it really has: one
that has not laid the terminal out yet (a tab in the background) sends none.

A client that reads slowly does not slow the others down and costs the daemon
no memory: nothing is queued per client. Each client just remembers how far it
has read and takes the rest from the scrollback when it is ready. One that
falls more than the scrollback behind gets a `reset` (above), which shows it
exactly what a client attaching at that moment would see.

## How it works

- `crates/core/src/terminal/`: `Service` keeps the terminals. Each has three
  threads (pty I/O is blocking): a reader that copies output into the
  scrollback, a writer that feeds queued input to the pty, and a waiter that
  owns the child process, notices its exit and carries out kills.
- Every byte of output has a position. An attached client (`LiveOutput`) keeps
  the position it has read up to and is woken when there is more; it then
  takes everything newer from the scrollback in one piece.
- Killing sends a hang-up to the process group, waits briefly, then force-kills
  the group, so a process that ignores the hang-up still ends and takes the
  processes it started with it. The process is the leader of its own group
  (the pty layer starts it in a new session). The signal is sent with the C
  library's `killpg`, declared in `terminal/signal.rs` because the crate does
  not depend on `libc`.
- When the daemon stops, or a terminal is removed, its pty is closed and its
  process is killed. Terminals do not survive a daemon restart.
- `apps/desktop/src/features/terminal/`: `TerminalPanel` is the tab row,
  `TerminalView` connects one terminal's WebSocket to the screen, and `Xterm`
  is the only file that uses xterm.js (tests mock it). xterm.js is loaded when
  the first terminal is shown.

## Limits, on purpose for now

- Scrollback is raw bytes, trimmed from the front. A replay can start in the
  middle of an escape sequence; terminal emulators recover within a few bytes.
- One size per terminal. Two windows of different sizes showing the same
  terminal will fight; the most recently resized one wins.
- Terminals are not persisted across daemon restarts.
- A live view keeps up with any amount of output only while it stays within
  256 KiB of the process. Beyond that it is reset to the scrollback, so the
  oldest part of a very large burst can only be seen by a client that kept up.
- Killing reaches the process group. A job an interactive shell put in its own
  group, or a child that ignores hang-ups while its parent does not, is left
  alone, as it is when any terminal closes.
