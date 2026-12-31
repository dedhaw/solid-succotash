# Status line

The pills on the agent text bar's line ("● ox", "Fable 5.2 │ ━━━━────── 42% │
$3.20", "Usage ━━──────── 18%") are **the user's own status line**: whatever
the status line they set up for Claude Code prints, cut into pills. This
feature runs that command for a worktree and returns its output as text and
as styled pieces.

This is an API with a TypeScript client, and the pills component built on it
(see [The pills](#the-pills)).

## What "the user's status line" is

Claude Code has a `statusLine` setting: a shell command that reads a JSON
description of the session on stdin and prints one or more lines, usually with
terminal colours ([Claude Code docs](https://code.claude.com/docs/en/statusline)).
For example, in `~/.claude/settings.json`:

```json
{ "statusLine": { "type": "command", "command": "sh ~/.claude/statusline-command.sh" } }
```

The daemon finds the command the way Claude Code would
(`crates/core/src/statusline/settings.rs`). The first of these files that has
a `statusLine` wins:

| `source` | File |
|---|---|
| `managed` | `/Library/Application Support/ClaudeCode/managed-settings.json` (macOS), `/etc/claude-code/managed-settings.json` (Linux) |
| `local` | `<main checkout>/.claude/settings.local.json`. Claude Code keeps this file at the repository's main checkout for all of its worktrees, so a copy inside a linked worktree is not read |
| `project` | `<worktree>/.claude/settings.json` |
| `user` | `~/.claude/settings.json`, or `$CLAUDE_CONFIG_DIR/settings.json` |

- A `statusLine` whose `type` is not `"command"`, or with no command, means no
  status line, and hides the files below it.
- `disableAllHooks: true` (which also turns the status line off in Claude
  Code) in local, project or user settings, or `allowManagedHooksOnly: true`
  in managed settings, leaves only a managed status line.
  `disableAllHooks: true` in managed settings turns it off entirely.
- A settings file that is missing or is not a JSON object is skipped.

On a machine with SageOx, `ox` installs `ox statusline` as the project-local
status line; it prints "● ox …" and then runs the user's own
`~/.claude/settings.json` status line underneath. That is where the first pill
in the design comes from. Nothing here knows about `ox`: it is just the
configured command.

## Where things live

| Layer | Path |
|---|---|
| Wire types | `crates/protocol/src/statusline.rs` |
| Logic | `crates/core/src/statusline/` (`mod.rs` runs the command, `settings.rs` finds it, `ansi.rs` parses the output) |
| HTTP | `crates/daemon/src/routes/statusline.rs` |
| Client | `apps/desktop/src/features/statusline/api.ts` (mirrors the wire types) |
| Pills | `apps/desktop/src/features/statusline/StatusPills.tsx` (+ `useStatusLine.ts`, `layout.ts`, `statuspills.css`) |

Nothing is stored or cached. Every call runs the command once.

## HTTP API

`POST /api/statusline`, token required like the rest of `/api`.

```ts
type StatusLineRequest = {
  worktree: string;       // absolute path of a worktree of a registered repository
  session_id?: string;    // the Claude Code session, if known
  model?: { id?: string; display_name?: string };
  columns?: number;       // width the command is told (COLUMNS); default 120, kept within 20..500
  extra?: object;         // more of Claude Code's input, if known: cost, context_window, rate_limits, …
};

type StatusLine = {
  reason: null | "not_configured" | "disabled" | "untrusted" | "timed_out" | "failed" | "empty";
  message: string | null;   // reason in words
  source: null | "managed" | "local" | "project" | "user";
  text: string;             // output without escape sequences, lines joined by "\n"
  raw: string;              // output exactly as printed
  lines: Line[];            // one per non-blank line
  truncated: boolean;       // more than 16 KiB was printed; the rest was dropped
  refresh_interval: number | null; // statusLine.refreshInterval, in seconds
};

type Line    = { text: string; spans: Span[]; segments: Segment[] };
type Segment = { text: string; spans: Span[] };
type Span = {
  text: string;
  fg?: string; bg?: string;   // "red" … "bright-white", or "#rrggbb"
  bold?: true; dim?: true; italic?: true; underline?: true; strike?: true; inverse?: true;
  link?: string;              // http(s) target of an OSC 8 hyperlink
};
```

There is no `command` field, and unknown fields are ignored: a request cannot
choose what runs.

### The answer is a success even when there is nothing to show

`200` with `reason` set, not an error, for everything that is not the caller's
mistake:

| `reason` | Meaning | Output |
|---|---|---|
| `null` | ran, exited 0, printed something | yes |
| `not_configured` | no settings file names a command | none |
| `disabled` | settings switch it off | none |
| `untrusted` | Claude Code was not told to trust this repository (see Safety); the command did not run | none |
| `timed_out` | still running after 3 seconds; stopped | what it printed until then |
| `failed` | could not be started, or exited non-zero; `message` has the exit code and the first line of its error output | what it printed |
| `empty` | ran, exited 0, printed nothing | none |

Errors (`{ code, message }`): `404 not_found` when `worktree` is not the root
of a worktree of a registered repository; `400 invalid` for a body that does
not parse or a `worktree` that is not an absolute path.

### What the command is given

It runs as `/bin/sh -c <command>` in the worktree, with `COLUMNS` and `LINES`
set (it has no terminal) and a `PATH` that includes the usual install
directories (Homebrew, `~/.local/bin`, …), since the Mac app starts with a
minimal one. On stdin it gets JSON in
[the shape Claude Code sends](https://code.claude.com/docs/en/statusline#available-data),
holding what the daemon knows:

```json
{
  "cwd": "/code/storefront",
  "workspace": { "current_dir": "/code/storefront", "project_dir": "/code/storefront", "added_dirs": [] },
  "session_id": "…",                                        // if the request had it
  "model": { "id": "claude-fable-5-2", "display_name": "Fable 5.2" }  // if the request had it
}
```

`extra` is merged in at the top level (and `extra.workspace` into
`workspace`), so a client that knows the session's cost or context use can
pass `{ "cost": { "total_cost_usd": 3.2 }, "context_window": {
"used_percentage": 42 } }` and the user's script will show them. `cwd`,
`workspace.current_dir` and `workspace.project_dir` are always the worktree,
whatever `extra` says. If only one of `model.id` and `model.display_name` is
given it is used for both.

Fields the daemon cannot know and the client did not pass are simply absent
(Claude Code's own documentation tells scripts to expect that before the first
response). A script then typically prints `--` or `$0.00` for them.

## Parsing: lines, spans and segments

`raw` is terminal output. `lines` is that output as data
(`crates/core/src/statusline/ansi.rs`):

- **Lines.** The output is split at newlines. Each line is trimmed; lines with
  nothing visible are dropped.
- **Spans.** Colour and weight escape sequences (SGR) become fields on runs of
  text; consecutive characters in the same style are one span. The sixteen
  terminal colours are sent by name (`green`, `bright-black`): their real
  colour is the theme's to choose. 256-colour and true-colour values are sent
  as `#rrggbb`. Style carries from one line to the next until reset, as in a
  terminal. OSC 8 hyperlinks set `link`, for `http` and `https` targets only.
  Every other escape sequence and control character is dropped, so no escape
  sequence reaches a client through `text`, `lines` or `message` (only `raw`
  has them).
- **Segments.** Each line is also cut into segments.

### The segment rule

Within a line, exactly two things separate segments:

1. a **bar** (`|`, `│`, `┃` or `¦`) that stands alone: white space, or the
   start or end of the line, on both sides. The bar is dropped;
2. a run of **two or more spaces**.

Segments are trimmed and empty ones dropped. Nothing else splits: not `·`,
`•`, `/`, `-` or a single space, and not a bar inside a word (`a|b`).

| Line | Segments |
|---|---|
| `Fable 5.2 │ ━━━━────── 42% │ $3.20` | `Fable 5.2`, `━━━━────── 42%`, `$3.20` |
| `● ox  3 discussions · 1 plan  ● rec` | `● ox`, `3 discussions · 1 plan`, `● rec` |
| `Usage ━━──────── 18%` | `Usage ━━──────── 18%` |
| `main a\|b` | `main a\|b` |

A line's own `spans` still contain its separators, so there are three ways to
draw pills and the client can change its mind without a daemon change:

- **one pill per line**: `line.text` / `line.spans`. This is what the design
  shows (the middle pill keeps its `│`), and what `pills(status)` returns;
- **one pill per segment**: `line.segments`, or `pills(status, true)`;
- **its own rule**, from `raw` or `text`.

## When to refetch

The daemon publishes no event for this: the command's output depends on things
only the command knows. Claude Code re-runs it after each assistant message
and every `refreshInterval` seconds if the user set one. The UI should ask
again:

- when the active worktree, session or model changes;
- on `agents` / `started` and `finished` for that worktree, and `connection` / `open`;
- every `refresh_interval` seconds when the answer has one (`refreshDelay(status)`);
- not at all while the window is hidden.

Each call starts a process, so do not poll faster than once a second, and
abort the previous request (`signal`) before sending the next.

## TypeScript client

`apps/desktop/src/features/statusline/api.ts`:

| Export | |
|---|---|
| `fetchStatusLine(worktree, context?, signal?)` | `Promise<StatusLine>`; `context` is `{ session_id?, model?, columns?, extra? }`. Rejects with `DaemonError` only for a bad worktree or an unreachable daemon |
| `pills(status, split = false)` | `Pill[]` (`{ text, spans }`): one per line, or one per segment with `split` |
| `cssColor(color)` | a span's `fg`/`bg` as CSS: `#rrggbb` as is, a terminal colour as `var(--ansi-<name>, <default>)`, anything else `undefined` |
| `ANSI_DEFAULTS` | the default for each of the sixteen terminal colours; a theme overrides one by defining `--ansi-<name>` |
| `refreshDelay(status)` | milliseconds until the next refetch, or `null` |
| types | `StatusLine`, `StatusLineRequest`, `StatusLineContext`, `Model`, `Line`, `Segment`, `Span`, `Pill`, `Reason`, `Source` |

From Rust: `core.statusline.run(StatusLineRequest)`.

## The pills

`<StatusPills worktree sessionId? model? extra? />` is the whole feature for a
view: it fetches, draws and remembers. The agent chat renders it on the text
bar's line. It ports the prototype's pills (`design/prototype/js/agent.js`,
`.ag-pill*` in `css/agent.css`); its classes are `sl-`.

- **One pill per line** of output (`pills(status)`), in the script's colours
  (`cssColor`). Bars are the `━` and `─` the script printed. Where the script
  left text uncoloured, `━` is drawn in `--ok` and `─` and the separators in
  `--dim`, as in the design. Hyperlinks are not clickable.
- **Nothing is rendered** (no element, no words) for `not_configured`,
  `disabled`, `untrusted`, `failed`, `empty`, or a worktree the daemon
  refuses. `timed_out` keeps the last good pills (or, without any, what the
  command printed in time). An unreachable daemon keeps them too.
- **Fetching** (`useStatusLine.ts`): on mount; when `worktree`, `sessionId`,
  `model` or `extra` change by value; every `refresh_interval`; on `agents` /
  `started` and `finished` for the worktree and `connection` / `open`; when
  the window is focused or shown again. One request at a time, at most one
  start a second, none while the document is hidden (one is made when it is
  shown again). A change of worktree aborts the request in flight; a change
  of the rest lets it finish and asks once more with the newest values. The
  pills on screen stay until an answer replaces them, and each pill keeps its
  element across refreshes, so the line does not jump.
- **Overflow** (`layout.ts`, `fitCount`): every pill is also rendered out of
  sight at its own width; with those widths and the measured width of the
  component (a `ResizeObserver`, since the line changes with the sidebar, the
  tray and the splits) as many pills as fit are drawn and the rest become
  24px circles carrying the first word of the pill cut to three characters:
  each by name up to two, beyond that two names and "+N". At least one pill
  is always drawn; alone and still too wide, it is cut with an ellipsis.
  Clicking the stack wraps the line to show every pill, with one circle to
  close it again. A circle's tooltip is the pill's full text.
- **Reordering**: drag a pill by its six-dot grip; the others slide out of
  the way (220ms) and it settles on release (180ms). Dropped on the stack it
  becomes a circle; a named circle dragged out of the stack becomes a pill
  where it is dropped. With the keyboard: focus a grip, then Left / Right.
- **What is remembered** (`localStorage`, `workspace.statusPills.v1`, one
  entry for the whole app): `order`, and `shown`, the most pills to draw
  before stacking (set by dragging onto or out of the stack; unset means as
  many as fit). **A pill is identified by its line number** in the status
  line's output, not by its text: the text changes on every refresh (a
  percentage, a cost, the model's name), while a script prints its lines in
  the same order. Lines the order has not seen follow in printed order, and
  lines that are absent for a while keep their place for when they return.
- New pills scale and fade in (`sl-pill-in`, the prototype's `ag-pill-in`).
  Motion stops under `prefers-reduced-motion`.

The component fills the width its parent gives it (`flex: 1; min-width: 0`)
and has no margin of its own. A host can set `--ag-ring` (the surface behind
the circles) and `--ag-chip` (a circle's fill), as the prototype's `.ag-root`
does.

## Safety

The feature runs a shell command, so what it will run is narrow.

- **Only the user's own configured command.** The command is read from the
  Claude Code settings files listed above. The request has no field for one,
  and `extra` only becomes data on the command's stdin.
- **Only in registered worktrees.** `worktree` must be the root of a worktree
  git lists for a repository the user registered
  (`worktrees::Service::worktree_root`), as for `/api/changes`.
- **Only in repositories Claude Code already trusts.** A repository's own
  `.claude/settings.json` can name a status line, and a repository can come
  from anyone. Claude Code does not run it until the user accepts its trust
  dialog for the repository, and neither does the daemon: it reads Claude
  Code's record of that (`projects["<main checkout>"].hasTrustDialogAccepted`
  in `~/.claude.json`) and answers `untrusted` without running anything when
  it is not there. As in Claude Code, this applies whichever file the command
  came from, trust is keyed on the repository's main checkout (which covers
  its linked worktrees), and trusting a folder above a repository does not
  count. So this feature never runs a command that Claude Code would not
  already run in that directory.
- **Bounded.** 3 seconds, then the command and every process it started are
  killed (it runs in its own process group). At most 16 KiB of output is kept
  (cut at a line end); a command that prints more is stopped. 4 KiB of error
  output is read for the failure message.
- **Output is data.** Escape sequences are parsed, not passed on (see above).
  `link` is limited to `http(s)`; the UI should still not open one without the
  user asking. `cssColor` only ever returns a checked colour.

## Tests

No test reads or runs this machine's real settings: each builds the service
with `Service::with_sources` pointing at a temporary "home", and uses shell
one-liners as the command.

- `crates/core/src/statusline/ansi.rs`: lines, spans, colours, hyperlinks, the
  segment rule, dropped control sequences; one test uses the bytes of a real
  two-part status line.
- `crates/core/src/statusline/settings.rs`: precedence, non-command values,
  broken files, `disableAllHooks` / `allowManagedHooksOnly`, trust.
- `crates/core/src/statusline/tests.rs`: the service against temp repositories
  (stdin JSON, working directory, linked worktrees, untrusted and unregistered
  directories, timeout, failure, empty and endless output). The test that
  waits to see a timed-out command's children die is in the slow tier.
- `crates/daemon/tests/statusline.rs`: the route end to end, including the
  exact JSON the client mirrors and that a command in the request never runs.
- `apps/desktop/src/features/statusline/api.test.ts`: the client and helpers.
- `apps/desktop/src/features/statusline/layout.test.ts`: how many pills fit,
  the circles, the remembered order.
- `apps/desktop/src/features/statusline/StatusPills.test.tsx`: what is drawn
  for each `reason`, every refetch trigger with fake timers, overflow with
  stubbed widths, reordering by keyboard and by pointer.

## Known gaps

- **The pills have not been looked at on screen**: built from the prototype's
  stylesheet and tested in jsdom, which lays nothing out.
- **What the pills can show depends on their host** passing `sessionId`,
  `model` and `extra` (cost, context use). Without them a script's model,
  context and cost show their "unknown" forms. The daemon does not read
  Claude Code's session transcripts to fill them in.
- **One pill per line only.** A status line that prints everything on one
  line is one long pill; `pills(status, true)` would cut it at separators but
  nothing chooses that yet.
- The prototype shows a single pill below 520px of view width whatever fits;
  here the measured width alone decides.
- **Trust is read from an undocumented file.** `~/.claude.json` and its
  `hasTrustDialogAccepted` key are Claude Code's private state (checked
  against Claude Code 2.1.352). If the format changes the answer becomes
  `untrusted`, never an unintended run. With `CLAUDE_CONFIG_DIR` set, the file
  is looked for at `$CLAUDE_CONFIG_DIR/.claude.json`, which is an assumption.
- **Managed settings**: only the `managed-settings.json` file is read, not
  `managed-settings.d/`, MDM profiles or server-managed settings. `--settings`
  flags of a running Claude Code are not known to the daemon either.
- **Unix only.** The command runs through `/bin/sh`. On Windows the answer is
  `failed`.
- **A command that leaves a background process holding its output open** is
  waited for until the timeout and then stopped with it, and answers
  `timed_out` (with its output).
- **No caching or coalescing**: two clients asking at once run the command
  twice.
- Only what Claude Code documents as the status line's stdout is handled:
  `padding` and `hideVimModeIndicator` are ignored.
