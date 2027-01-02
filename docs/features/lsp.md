# Language servers (`lsp` slot)

Completions, errors, hover and go to definition in the editor, from the
program each language's own tools ship: a language server. It runs on the
daemon's machine, beside the files, so it works the same against the embedded
daemon and a remote one. Why it is built this way, and the rule that a server
asks first, is [ADR-027](../adr/027-a-language-server-runs-only-where-allowed.md).

| Layer | Where |
|---|---|
| Wire types | `crates/protocol/src/lsp.rs` |
| Logic | `crates/core/src/lsp/` (`mod.rs`, `frame.rs`, `approved.rs`) |
| HTTP | `crates/daemon/src/routes/lsp.rs`, mounted at `/api/lsp` |
| UI | `packages/ui/src/features/lsp/`, used by the editor |

## What the user gets

In the editor tab of a file whose language has a server on the machine:

- **Completions** as you type, with types, and the documentation of the one
  selected. Ctrl+Space asks for them; Tab or Enter takes the one selected.
- **Errors and warnings** underlined in the text; hover one to read it. The
  header counts them: "2 errors, 1 warning".
- **Hover** over a name for its type and documentation.
- **Parameter hints** while the arguments of a call are typed
  (Mod+Shift+Space asks for them).
- **Go to definition**: F12, or Command (Control) and a click. A definition in
  another file opens that file's tab.
- **Find references** (Shift+F12) in a panel under the text; Escape closes it.
- **Rename** a name everywhere (F2), in the files that are open.
- **Format** the file (Shift+Alt+F).

The header names the server beside the language (`rust-analyzer`, with `…`
until it is ready), or says what is in the way:

- **Turn on rust-analyzer**: the machine has the server, and the user has not
  yet said that servers may run in this repository. The button explains what
  that means and asks. The answer holds for every worktree of the repository
  and every language.
- **No language server**: the machine has none for this language. The button
  shows the command that installs one and copies it.
- **rust-analyzer stopped**: it ended, or could not be started, four times in
  a row. Press to start it again.

Nothing is shown for a language no server is known for, for a file outside
the worktrees of the registered repositories, and in the Markdown view.

## The servers

| Files | Server id | Programs looked for, in order | Install |
|---|---|---|---|
| `.rs` | `rust` | `rust-analyzer` | `rustup component add rust-analyzer` |
| `.ts .tsx .mts .cts .js .jsx .mjs .cjs` | `typescript` | `typescript-language-server` | `npm install -g typescript-language-server typescript` |
| `.py .pyi` | `python` | `pyright-langserver`, `basedpyright-langserver`, `pylsp` | `npm install -g pyright` |
| `.go` | `go` | `gopls` | `go install golang.org/x/tools/gopls@latest` |
| `.json .jsonc` | `json` | `vscode-json-language-server` | `npm install -g vscode-langservers-extracted` |
| `.css` | `css` | `vscode-css-language-server` | the same |
| `.html .htm` | `html` | `vscode-html-language-server` | the same |

A program is looked for in the worktree's `node_modules/.bin`, then on `PATH`
with the usual install folders added (`crates/core/src/path.rs`). The app
installs none. `rustup` puts a stand-in for `rust-analyzer` on the path whether
the toolchain has it or not, so for that one the daemon asks `rustup which`.

Adding a language is a row in `SERVERS` (`crates/core/src/lsp/mod.rs`) and its
extensions in `packages/ui/src/features/lsp/languages.ts`.

## How it works

- The window opens `GET /api/lsp/ws` for a worktree and a server. The daemon
  starts the program in the worktree's root and carries messages: one JSON-RPC
  message per text frame on the socket, with `Content-Length` headers on the
  program's pipes (`frame.rs`). It does not read them.
- **One socket is one server process.** It is started in a process group of
  its own and the group is killed when the socket closes, so a compiler the
  server started ends too. When the program ends, the socket closes.
- At most 12 servers run at once, over all clients.
- In the window, `connection.ts` keeps one socket per worktree and server, for
  every file of that worktree. It is kept for 15 seconds after the last editor
  left, so going from file to file does not start the server again. A socket
  that closes is opened again after 0.8, 1.6 and 3.2 seconds; after the fourth
  close in a row the server counts as stopped.
- The protocol is spoken by `@codemirror/lsp-client`. `workspace.ts` tells it
  which files are open and how to show another one; `problems.ts` counts what
  the server found; `sanitize.ts` cleans what the server says about a name
  before it is shown (no scripts, pictures, links or attributes).
- The server hears about the text as typed, not the file on disk. Text an
  agent wrote, which the editor takes from disk, reaches it the same way.
- The editor gets all of it as one CodeMirror extension:
  `useLanguageServer(root, path)` for `CodeEditor`'s `support` prop, and
  `LanguageServerChip` for the header.

## API

| Route | Request | Response |
|---|---|---|
| `GET /api/lsp/servers` | query `root` | `{ repo, approved, servers: [{ id, program, install }] }`. `program` is the name of the one found, or null |
| `POST /api/lsp/approve` | body `{ root, approved }` | the same, after the change |
| `GET /api/lsp/ws` | query `root`, `server` | a WebSocket, once the server is started |

`root` must be the root of a worktree of a registered repository:
`404 not_found` otherwise. The socket is refused with `403 not_approved` until
the repository is approved, `404 not_installed` when the machine has no
program (the message is the install command), `404 not_found` for an unknown
server id, and `429 too_many` when 12 run already. A browser cannot read why a
socket was refused, so the window asks `/servers` first.

The approval is kept in `data_dir/lsp/approved.json` by repository id, with
what tells the repository from another at the same path. Taking it back does
not stop servers that run; the window that asked closes its own.

## Events

| topic | kind | payload |
|---|---|---|
| `lsp` | `changed` | `{ repo, approved }`: the answer for a repository changed |

The window asks `/servers` again for every worktree it knows on this event and
on `connection`/`open`.

## Not built yet

- Nothing in the app takes an approval back; `POST /api/lsp/approve` with
  `approved: false` does.
- A file outside the registered worktrees gets no server. That includes the
  source of a dependency that "go to definition" opened: the file shows, and
  nothing in it can be followed further.
- Rename changes only the files that are open in an editor.
- References show in the server's own panel, not in the app's search.
- Two windows on one worktree run two servers.
- No code actions (quick fixes), no inlay hints, no symbol search, no outline.
- No setting for a server's own options, or for another program than the ones
  in the table.
- The untitled tab, the review tab, the editor window of its own
  (`?view=editor`) and the phone have none of it.
