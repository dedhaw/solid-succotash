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
  `xterm-256color`, `COLORTERM` to `truecolor` and `TERM_PROGRAM` to
  `Workspace` (your `env` can override). What another terminal says about
  itself (`ITERM_SESSION_ID`, `KITTY_WINDOW_ID` and the like) is not passed
  on. If the daemon has no locale, `LANG` is `en_US.UTF-8`.
- `cwd` must be an absolute path to an existing directory.
- Errors: `Error::Invalid` for a bad `cwd`, a program that cannot be started,
  or a bad environment variable name.
- The returned id is the terminal id. Wait for the `terminal` / `exited` event
  with that id to learn when the process ended and with what code.

### Continue in a restored terminal (Rust)

    spawner.respawn(&terminal_id, SpawnRequest { cwd, program, args, env, title })?;

After a daemon restart, a command you started is listed as ended (see "After a
restart"): the terminal feature never runs a command again by itself. If your
feature knows how to carry on (an agent session does), call `respawn` with the
terminal's id. The terminal keeps its id, its place in the list and what it
showed; a dim `[restored: continuing]` line follows, then the new process's
output. Tabs bound to the id keep working.

- It is not async, so it can be called while services are being built, before
  the daemon serves anything.
- `title: None` keeps the terminal's title.
- `Error::Invalid` if the terminal's process is still running. If no terminal
  has that id, one is started under it.
- `terminal` / `created` is published, as for any started process.

### When a terminal was last active (Rust)

    spawner.last_activity_ms(&terminal_id)   // Option<u64>, ms since the Unix epoch

When the terminal's process last printed something or was sent input. `None`
for an unknown terminal and for one that has done neither since it started.
The agents feature uses it to tell an agent that is doing something from one
sitting idle.

### Show a terminal (UI)

    window.dispatchEvent(new CustomEvent("workspace:focus-terminal", { detail: { id } }));
    useShell.getState().setActiveMain("terminal");

The terminal's tab comes to the front; if it has none, one is opened for it
(a terminal that was started a moment ago is shown without waiting for the
list). If the terminal no longer exists, nothing is opened and a toast says
"That terminal was closed." Either order of the two lines works.

Or call it directly: `openTerminalTab(id)` from `features/terminal/terminals`,
and `newTerminalTab(paneId?)` for a new shell in a new tab.

### Put a terminal inside your own view (UI)

    import { TerminalEmbed } from "../terminal/TerminalEmbed";
    <div style={{ height: 300 }}><TerminalEmbed id={terminalId} title="codex" active={focused} /></div>

`TerminalEmbed` is one daemon terminal by id (`TerminalView` behind a lazy
import, so xterm.js loads only when one is drawn; if that fails it offers to try
again, see `docs/ui-shell.md`). It fills its parent.

| Prop | Meaning |
|---|---|
| `id` | the terminal id |
| `title` | accessible name ("Terminal: <title>") |
| `active` | true: it takes the keyboard focus (unless someone is typing in a field elsewhere) |
| `visible?` | for a view that stays mounted while hidden: fitted again each time this turns true |
| `shell?` | true for the user's own shell: its exit code is not shown |
| `onDisconnect?` | the connection dropped; the terminal may be gone |

Set the CSS variable `--tl-bg` on the parent when the terminal sits on
something other than a pane's surface (`--surf`): xterm paints itself with it.
Mount it with `key={id}` if the id can change. It never ends the terminal:
whoever started the process does that.

### End a process but keep its output

`POST /api/terminal/{id}/kill` (or `terminal::Service::kill`) ends the process
and leaves the terminal listed, `running: false` with a null `exit_code`, so
what it printed can still be read. `DELETE /api/terminal/{id}` also removes the
terminal and its scrollback. Use kill for "stop", delete for "close".

### Events

| topic | kind | payload |
|---|---|---|
| `terminal` | `created` | `{ id, title, cwd }` |
| `terminal` | `exited` | `{ id, exit_code, crashed? }` |
| `terminal` | `activity` | `{ id, command, live_cwd }` |
| `terminal` | `status` | `{ id }` |

- `exit_code` is `null` when the process did not end by itself: it was killed
  through this API, the terminal was removed, or a signal ended it. In that
  last case `crashed` is `true` (it is left out otherwise): the process
  crashed or was killed from outside.
- `created` always comes before `exited` for the same id.
- `exited` is published exactly once per terminal, including when a running
  terminal is removed.
- `activity` says that `command` or `live_cwd` of a running terminal changed
  (see "What runs in a terminal" below) and carries the new values, `null`
  for one that is not known. It is published only on a change, never for a
  terminal that has ended.
- `status` says that the agent in a terminal reports another state (see "What
  a terminal agent says it is doing" in [agents.md](agents.md)). Features read
  it with `Spawner::report`; clients get it as the session's `report`.

To type into a terminal as its keyboard would, call `typeInto(id, text)`
(`api.ts`): the editor's Run button does. It opens a socket of its own and
waits until the terminal has shown something (a new shell its prompt, 2.5
seconds at most), so the text is not printed once before the prompt and again
after.

## HTTP API

All under `/api/terminal`, with the daemon token like every `/api` route.

| Route | Body | Answer |
|---|---|---|
| `GET /` | | `200` `[{ id, title, cwd, running, exit_code, shell, command?, live_cwd? }]`, oldest first |
| `POST /` | `CreateTerminal`, see below | `201` `{ id, title, cwd, running, exit_code, shell, command?, live_cwd? }` |
| `DELETE /{id}` | | `204`. Kills the process if running, then forgets the terminal |
| `POST /{id}/kill` | | `204`. Ends the process; the terminal stays listed with its scrollback. Fine to repeat |
| `POST /{id}/clear` | | `204`. Forgets the output, but for the line being written; every attached client gets a `reset`. Does nothing while a full-screen program is shown |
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

### What runs in a terminal

So that a tab can name itself after what it is doing, each terminal says:

- `command`: what the job in the pty's foreground is, as a few words
  (`npm run dev`, `cargo test`, `vim notes.md`). **It is not the command
  line.** It is the program's name without its folder, then the plain words
  that follow, three words at most. The words stop at the first argument that
  starts with `-`, or contains `=`, `://` or `@`, or contains white space; an
  argument that is a path is shown by its last part. So `mysql -pS3cret shop`
  is `mysql`, `curl -H "Authorization: Bearer x" https://…` is `curl`,
  `ssh user@host` is `ssh`, and `python manage.py runserver 0.0.0.0:8000` is
  `python manage.py runserver`. The reason: this text is broadcast on
  `/api/events`, returned by `GET /api/terminal`, shown as a tab's name and
  saved by the window, and command lines carry passwords, tokens and
  addresses. Do not widen the rule without that in mind
  (`format_command` in `terminal/activity.rs`).
  It is left out while the terminal's own process is in front, which is a
  shell waiting at its prompt, or the command a terminal was started for (its
  `title` already names that). It is also left out once the process has ended
  and when the daemon cannot read the process (another user's, as under
  `sudo`), or while the job is still a copy of the shell that has not become
  its program. A pipeline is named after its first program and keeps that name
  while the rest of it runs, even after the first program has ended.
- `live_cwd`: the folder the foreground process is in now. It follows `cd`,
  unlike `cwd`, which stays where the terminal started. After the process has
  ended it is where the process last was.

The daemon samples every running terminal twice a second from one thread
(`terminal/activity.rs`: the foreground process group of the pty, then
`sysctl` and `proc_pidinfo` on macOS, `/proc` on Linux). A command is reported
once two samples in a row saw it, so it shows after about a second and what a
prompt runs for a moment never shows; going back to the prompt shows at the
next sample. A new folder is reported the same way, once two samples in a row
saw it, so a script that changes folder at every step is not reported at
every step. A change publishes `terminal` / `activity`; nothing is published
for a terminal once it has been removed. On Windows, and on a
daemon older than these fields, both are left out: use `title` and `cwd`.

Killing (through either route) sends a hang-up to the process and everything
in its process group, then force-kills the group if the process is still there
250 ms later. Of a command (`shell: false`: an agent, say) nothing is left:
every process it started, and those started by them, gets the same, also in a
process group of its own. Codex runs each shell command in one. A process
whose parent had already ended is not found, and on Windows only the command
itself is ended. In the user's own shell, what they detached (`nohup`) stays.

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

0. A text frame `{ "type": "attached", "process": "..." }`. `process` names the
   process in the terminal and is another one after each start, so what was
   typed on a phone without a connection goes only to the process it was meant
   for. An older daemon does not send it: then it is thrown away, and the app
   says so.
1. One binary frame with the scrollback (the most recent 256 KiB of output),
   if there is any. It starts with the modes that were set in output older than
   that (bracketed paste, mouse reports, the alternate screen, a hidden cursor
   and so on), so a client that attaches late behaves like one that was there
   all along.
2. Binary frames with live output. Each frame is everything printed since the
   previous one, so a burst arrives as a few large frames. Nothing is lost or
   repeated between the scrollback and the live stream.
3. A text frame `{ "type": "reset" }` when this client has fallen more than
   the scrollback behind, or when the terminal was cleared, followed by one binary frame with the whole current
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
it should clear its screen first. What old programs asked the terminal is in
the scrollback too: the app does not answer it again in a terminal it has shown
before (`replay.ts`), or the answers would be typed at the prompt. The app also dials again when the event
stream was found dead, for example after sleep (`docs/architecture.md`, Event
contract): a terminal's own connection says nothing when it is quiet.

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
- What the scrollback drops goes through `terminal/modes.rs`, a small parser
  that only follows the modes a program turns on and off. A replay is those
  modes, then the bytes kept. If the cut fell inside an escape sequence, its
  start is put back too. A mode the parser does not list is lost once it has
  scrolled out: add it to `FLAGS` there.
- Killing sends a hang-up to the process group, waits briefly, then force-kills
  the group, so a process that ignores the hang-up still ends and takes the
  processes it started with it. The process is the leader of its own group
  (the pty layer starts it in a new session). `terminal/family.rs` finds what a
  command started outside that group, by asking the system for every process's
  parent.
- When the daemon stops, or a terminal is removed, its pty is closed and its
  process is killed. `Service::shutdown()` ends commands and what they started
  before it returns (at most half a second). Processes do not survive a daemon restart; terminals do
  (next section).
- `packages/ui/src/features/terminal/`: `TerminalView` connects one
  terminal's WebSocket to the screen, and `Xterm` is the only file that uses
  xterm.js (tests mock it). xterm.js is loaded when the first terminal is
  shown. `TerminalTab` is a pane tab, `terminals.ts` the window's list of the
  daemon's terminals and what tabs do with them, `Background` the commands.
  `TerminalPanel` (its own row of terminals) is what a pop-out window
  (`?view=terminal`) and widgets show.

## After a restart

Terminals are saved in `<data dir>/terminal/` and come back when the daemon
starts again, before it answers its first request, so the first
`GET /api/terminal` already lists them under the ids they had. A tab bound to
a terminal id attaches as before and gets the scrollback replayed.

| What it was | How it comes back |
|---|---|
| The user's shell (`shell: true`), running | A **new shell** under the same id, in the same directory, with the old output above a dim `[restored: new shell]` line. If the directory no longer exists it starts in the home directory and the line says so. A shell that had shown nothing gets no line, except that one. If no shell can be started, it comes back ended. |
| A shell that had ended | Ended, with its output and exit code. |
| A command (`program` given: an agent, a sign-in, anything else), ended | Ended, with its output and exit code. |
| A command that was still running | **Ended**, with its output and a null exit code, as if killed. It is never run again by this feature. An agent session continues its own (see `agents.md`). |

The order of the list is kept, and new terminals go after the restored ones.
A removed terminal is forgotten: `DELETE` deletes its files.

What is on disk, per terminal:

- `<id>.json`: `id`, `title`, `cwd`, `shell`, `seq` (place in the list),
  `ended`, `exit_code`.
- `<id>.log`: the scrollback as a client would get it: raw bytes, 256 KiB and
  the modes before them.

The program, its arguments and its environment are **not** saved: nothing
could run them again, and an environment value may be a secret. A restored
shell therefore has the daemon's environment, not the `env` it was first
created with. The scrollback is whatever was on screen, which can include
something sensitive a program printed, so the directory and its files are
readable by the owner only (`0700` / `0600`).

When things are written:

- Starting, ending and removing a terminal: at once.
- Output: 500 ms after it arrives, by a thread of its own (`terminal-save`).
  The thread reading the pty only sets a flag. So a crash or a force-quit
  loses at most the last half second of output, and still restores.
  The flag is set under the lock that guards the output, before any client
  is told about it, and cleared under the same lock when the copy to write
  is taken: a save at any moment includes everything a client has been
  shown, or leaves the flag set for the next one.
- `Service::shutdown()` (called through `Core::shutdown()` when the app quits
  or `workspaced` gets Ctrl+C or SIGTERM) writes what is pending and then stops saving
  for good. The daemon going away kills every process; without this those
  kills would be saved as "ended" and no shell would be restarted. Dropping
  the service does the same.

A file that cannot be read (damaged, or naming another id than its own file
name) is reported in the daemon log and skipped; the other terminals still
come back. If the directory itself cannot be read, the daemon starts with no
terminals. Neither stops it from starting.

A full-screen program that was cut off may have left the screen in its own
mode, so what it had turned on is turned off again, and the colours are reset,
before anything new is printed (`Modes::undo`). Only what is on is turned off:
leaving an alternate screen nobody entered would move the cursor to the top,
and the new prompt would be written over the old output.

`Service::with_options` replaces the 500 ms (with `None`, only
`Service::flush()` writes output) and the environment of restored shells, so
tests depend on neither timing nor the developer's shell.

## In the workspace window

One terminal tab is one daemon terminal: the tab's `ref` is the terminal id.

- **A terminal tab belongs to the workspace it was opened in** (each
  workspace has its own stage, docs/ui-shell.md). Selecting another workspace
  takes the tab off the screen and leaves its shell running, its view
  mounted and hidden; it is there on return.
- **New terminal** (`Mod+T`, the palette, or any `openTab("term", { fresh:
  true })`): the tab opens at once and starts a shell in the worktree of the
  workspace the tab is in (`tabWorkspace`, not whatever is selected by the
  time the shell is asked for), or in the home folder when no repository is
  open (the welcome screen gives way).
- **Its name** is kept in the workspace store (`tab.title`, `tab.sub`) for the
  tab strip and the sidebar, and follows the daemon's `command` and
  `live_cwd` (`autoName` in `terminals.ts`), also while its workspace is not
  selected: while a command runs, the command ("npm run dev") with the folder
  as the second line; at the prompt, the folder the shell is in ("app") with
  the shell's name ("zsh"). A terminal something else started keeps the
  daemon's title, with its folder. A name the user typed (`tab.name`,
  `renameTab`) is another field and always shows instead. A daemon that
  reports neither field: "Terminal N" and the shell's name, as before.
- **Closing the tab ends its shell** (no question asked, as in the
  prototype), in whichever workspace the tab is; so does its workspace going
  away (a draft discarded, a worktree removed), because its stage goes.
  Selecting another workspace or switching repository ends nothing
  (`watchClosedTabs` compares the terminal tabs of every stage). A command
  something else started (an agent, a login) that is still running is left
  alone: closing only takes the tab away.
- **Ended**: when the process exits, what it printed stays and a note says
  "Ended" (or "Exit 2" for a command that failed) with **Restart**, which
  starts a new shell in the same folder in the same tab and removes the old
  terminal.
- **Reload, and reopening the app**: tabs are saved with the layout. A
  restored tab attaches to its terminal again and the daemon replays the
  scrollback. After the daemon restarted, the terminal is there under the
  same id: a shell is running again below its old output, anything else shows
  as ended with Restart (see "After a restart"). If the terminal is gone (it
  was removed elsewhere), the tab says "Terminal ended" with Restart; it does
  not start a shell by itself. That is only said once the daemon has answered
  with its list of terminals: a tab that mounts while the daemon is still
  starting (the app was just reopened) keeps trying its terminal and starts
  nothing.
- **Terminals without a tab** (started by an agent or another window) are in
  the command palette: "Open terminal: <name> (<folder>)", one per terminal
  the daemon has. A terminal that has a tab in another workspace is shown
  there (`showTab`: that workspace is selected); it never gets a second tab.
  `workspace:focus-terminal` does the same.
- Commands: `terminal.new` (`Mod+T`), `terminal.clear`, `terminal.close` (`Mod+W` on a Mac),
  `terminal.next` / `terminal.previous` (`Mod+Shift+]` / `[`, across the
  selected workspace's panes),
  `terminal.show.<id>`. The last three need a terminal tab in front.
- A hidden tab stays mounted (the stage hides it with `visibility`), so output
  keeps arriving. The terminal is fitted when it is first laid out, when its
  tab comes to the front, and 80 ms after its pane stops changing size, so a
  pane gliding into a split resizes the process once.
- Look: Geist Mono 12.5px, 16px 18px padding, the palette's colours (muted
  text on the pane surface; green, bone, blush, blue, red). Line height is
  1.35, not the mocks' 1.5, so that boxes drawn by programs join up.

## Keys and files

- Rows are the font's own line height (`lineHeight: 1`). xterm multiplies
  that height, not the font size, so a larger value pulls the rows apart and
  breaks the boxes programs draw.
- **Command+K clears the terminal** that has the keyboard, on a Mac, as in
  Terminal.app, iTerm2 and Ghostty: screen and scrollback go, the line at the
  cursor stays. The daemon does it (`Service::clear`), so it holds for every
  window and phone showing the terminal, after a reload and after a restart. A
  prompt of two lines keeps its last one until the next Return. In a
  full-screen program (`vim`) nothing happens. The palette is on
  Command+Shift+P there. "Clear terminal" is also a command, on every
  platform; off the Mac it has no key, because Control+K is the shell's and
  Control+L already clears the screen there.
- Shift+Enter sends Escape then Return, which command-line agents read as a
  new line. A plain Return would send the prompt.
- On a Mac, Command+Left and Right go to the ends of the line, Command+Delete
  clears it, and Option+Left and Right move by a word. Off the Mac,
  Ctrl+Shift+C copies the selection (Ctrl+C interrupts).
- **Option on a Mac types characters** (`#` on a UK layout, `@ [ ] { } | ~` on
  a German one, accents on any), as in Terminal.app, iTerm2 and VS Code. It
  used to be Meta always, which made those characters impossible to type.
  Settings → Terminal → "Use Option as Meta" brings that back for shells and
  agents that use Option+letter; the choice is kept per Mac
  (`optionKey.ts`, localStorage) and open terminals follow it at once.
- A file dropped on a terminal, or a picture pasted into it, is sent to the
  daemon (`POST /api/fs/drop`, see editor.md) and its path is typed at the
  prompt, quoted for the shell. Pasted text is pasted as text.

## On a touch screen

All of this is behind `isTouchOnly()`; a Mac has none of it.

- **Key row** (`KeyRow.tsx`), under the terminal: the keys the on-screen
  keyboard lacks (Esc, Tab, Ctrl and the arrows) and Paste. Ctrl goes with the
  next key only, typed or from the row: Ctrl then `c` interrupts. Tapping the
  row leaves the keyboard open.
- **A finger** (`touchScreen.ts`; xterm itself knows a mouse only): a drag
  scrolls and glides on. In a full-screen program it is the wheel, so `less`
  and `vi` get arrow keys and a program that uses the mouse gets wheel turns. A
  long press selects the word there (a path or an address is one word, also
  over two lines), a drag after it selects more, and Paste is then **Copy**. A
  tap is a click: it opens the keyboard or follows a link.
- **Text without key presses** (`touchKeyboard.ts`): a suggested word,
  dictation and its corrections, and delete held until it takes whole words
  change xterm's hidden field and press no key. The difference is sent as
  the keys that do the same. The field always holds one character, because iOS
  repeats a held delete only while there is something to delete. Capitals,
  corrections, curly quotes and long dashes are off.
- **VoiceOver** (`readableRows.ts`) reads the lines on the screen, each as one
  text. xterm's `screenReaderMode` is not used: it lets every key into the
  hidden field as well, and speaks all output as it comes. New output is not
  spoken by itself.
- **Typing without a connection** (`unsent.ts`) waits for up to a minute and is
  sent when the connection is back. When the daemon was restarted meanwhile,
  or it took longer, it is dropped and a toast says so: the new shell may be in
  another folder. What goes into a connection that is dead but still looks open
  is lost: the daemon does not confirm input.

## Limits, on purpose for now

- Scrollback is raw bytes, trimmed from the front. A replay can start in the
  middle of a character, which shows as one odd character. Modes are kept (see
  "How it works"); colours, the cursor's place and scroll margins set before
  the cut are not.
- One size per terminal: the last client to ask has it. A view asks when it
  connects, when its size changes and when it gets the keyboard. So opening a
  Mac's terminal on the phone makes it narrow on the Mac as well, until someone
  clicks into it there.
- Two clients on one terminal both answer a program that asks the terminal
  something, so the program gets the answer twice.
- A restart keeps a terminal's output, not its process: a restored shell is a
  new shell (no history of the old one's variables, jobs or directory
  changes: it starts where the terminal was created), and a command that was
  running is shown as ended.
- The saved scrollback is the same raw bytes, so what a full-screen program
  had drawn may replay as a jumble above the restored prompt.
- A live view keeps up with any amount of output only while it stays within
  256 KiB of the process. Beyond that it is reset to the scrollback, so the
  oldest part of a very large burst can only be seen by a client that kept up.
- Killing reaches the process group. A job an interactive shell put in its own
  group, or a child that ignores hang-ups while its parent does not, is left
  alone, as it is when any terminal closes.
