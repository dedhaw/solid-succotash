# Agents

Run several coding agents at once, each in a worktree, and see which is working
where and when it ends.

A **provider** is a coding-agent CLI (Claude Code, Codex, Gemini CLI, opencode,
Antigravity, or one you define). A **session** is one run of a provider in a worktree. It
runs in a daemon-owned terminal, so you can watch and type into it like any
other terminal.

## Credentials

The app never reads, copies, stores, logs or sends a provider's credentials.

- **Sign-in** starts the provider's own login command in a terminal. You
  complete it there, exactly as you would in your own shell.
- **Sign-out** starts the provider's own logout command in a terminal, the
  same way. The app deletes nothing itself and opens no credential file:
  whatever is removed, the provider's command removes. Some CLIs ask a
  question first (opencode asks which integration to remove), so you finish
  it in that terminal.
- **Sign-in status** is the exit code of the provider's own status command.
  Its output is discarded without being read. No credential file is opened.

## HTTP API

All under `/api/agents`. Errors use the usual `{ code, message }` body.

| Method and path | Does | Returns |
|---|---|---|
| `GET /providers` | Detects every provider | `Provider[]` |
| `POST /providers/{id}/login` | Starts the provider's sign-in in a terminal | `{ terminal_id }` |
| `POST /providers/{id}/logout` | Starts the provider's sign-out in a terminal | `{ terminal_id }` |
| `GET /sessions` | Lists sessions, oldest first | `Session[]` |
| `POST /sessions` | Starts an agent | `201` and the `Session` |
| `DELETE /sessions/{id}` | Forgets a session that has ended | `204` |

    Provider { id, name, installed, version, auth, can_login, can_logout, builtin }
      auth: "signed_in" | "signed_out" | "unknown"
      can_login, can_logout: the provider has a sign-in / sign-out command

    Session { id, provider, worktree, terminal_id, title, status, exit_code, started_at_ms }
      status: "running" | "finished" | "failed"

    POST /sessions body: { provider, worktree, prompt?, title? }

Details worth knowing:

- `GET /providers` runs each installed CLI's version command and, where there
  is one, its status command, with a 5 second limit each. It takes as long as
  the slowest of them. `auth` is `unknown` when the CLI has no yes/no status
  command, is not installed, or did not answer.
- `POST /providers/{id}/login` and `/logout` start the command in a terminal
  titled `Sign in to <name>` or `Sign out of <name>` and answer at once; they
  do not wait for it. Read `GET /providers` again when that terminal exits
  (`terminal`/`exited`) to see the new state. They answer `404 not_found` for
  an unknown provider and `400 invalid` when the provider has no such command
  (`can_login` / `can_logout` is false) or its CLI is not installed.
- `POST /sessions` answers `400 invalid` when the worktree is not an absolute
  path to an existing directory on the daemon's machine, the provider is not
  installed, the prompt is over 16 KiB or the title is over 120 characters;
  `404 not_found` for an unknown provider. `title` defaults to the first line
  of the prompt, or the provider's name.
- A session is `finished` when its process exits with code 0, otherwise
  `failed`. `exit_code` is null while running and when the process was killed.
- **Stopping** an agent is closing its terminal: `DELETE /api/terminal/{terminal_id}`
  (the terminal feature's route). The session then ends by itself.
  `DELETE /sessions/{id}` only removes an ended session from the list and
  answers `400` for a running one.
- Sessions are kept in memory. They are gone after the daemon restarts.

## Events

| topic | kind | payload |
|---|---|---|
| `agents` | `started` | `{ id, provider, worktree, terminal_id }` |
| `agents` | `finished` | `{ id, provider, worktree, exit_code }` |

`finished` is published for failures too; `exit_code` tells them apart (0 is
success, null means killed). `started` always comes before `finished`.

The service consumes `terminal`/`exited` (`{ id, exit_code }`): that is the
only way it learns that an agent ended.

## Built-in providers

| id | Session | With a prompt | Sign in | Sign out | Status check |
|---|---|---|---|---|---|
| `claude` | `claude` | `claude -- <prompt>` | `claude auth login` | `claude auth logout` | `claude auth status` |
| `codex` | `codex` | `codex -- <prompt>` | `codex login` | `codex logout` | `codex login status` |
| `gemini` | `gemini` | `gemini --prompt-interactive <prompt>` | `gemini` (it asks on start) | none | none |
| `opencode` | `opencode` | `opencode --prompt <prompt>` | `opencode auth login` | `opencode auth logout` (it asks which) | none |
| `agy` | `agy` | `agy --prompt-interactive <prompt>` | `agy login` | `agy logout` | `agy login --status` |

The prompt is always passed as one argument, never through a shell.

What was checked, and what was not:

- Subcommands and flags for `claude` (2.1), `codex` (0.179), `opencode`
  (2.5) and `agy` (Antigravity CLI 1.6.6) were read from their `--help`.
- `claude auth status`, `codex login status` and `agy login --status` were
  seen to exit 0 when signed in. That they exit non-zero when signed out was
  not tested (`agy`'s help says it exits 1).
- `agy --prompt` is not used: it prints an answer and exits.
  `--prompt-interactive` starts a session with the prompt.
- The sign-out commands were read from each CLI's `--help`. None was run, so
  as not to sign this machine out.
- `gemini` was not installed, so its row is from its documentation only. No
  sign-out command is known for it, so it has none here.
- `opencode auth list` prints stored integrations instead of answering yes or
  no, so opencode's sign-in state is `unknown`.
- A one-word prompt that is also a subcommand name (for example `update`) may
  be read by the CLI as that subcommand.

Binaries are looked up on `PATH` plus `/opt/homebrew/bin`, `/usr/local/bin`
and, under the home directory, `.local/bin`, `.cargo/bin`, `.bun/bin`,
`.npm-global/bin` and `.opencode/bin`. A Mac app started from Finder has a
minimal `PATH`, so `PATH` alone would miss most installs. The same search path
is passed as `PATH` to the processes the service starts.

## Your own providers

Create `<data dir>/agents/providers.toml`. It is read on every request, so
edits apply without a restart.

    [[provider]]
    name = "Aider"              # required
    program = "aider"           # required: a binary name or an absolute path
    id = "aider"                # optional; derived from the name
    args = ["--no-auto-commits"]  # optional; always passed
    prompt_flag = "--message"   # optional; default: the prompt is the last argument
    login_args = ["--login"]    # optional; enables "Sign in"
    logout_args = ["--logout"]  # optional; enables "Sign out"
    status_args = ["whoami"]    # optional; must exit 0 only when signed in
    version_args = ["-V"]       # optional; default ["--version"]

Ids are 1 to 32 characters of `a-z`, `0-9`, `-` and `_`. An entry that reuses a
built-in id is skipped. If the file does not parse, or has an unknown key, the
whole file is ignored and the reason is written to the daemon log; the built-in
providers keep working.

## UI

The panel (`apps/desktop/src/features/agents/`; for now the body of the
"agent" tab, see [../ui-shell.md](../ui-shell.md)) shows:

- **New agent**: pick an installed provider, optionally type a prompt, and it
  starts in the active worktree (`useShell().activeWorktree`). Disabled, with
  the reason shown, when no worktree is selected or no agent CLI is installed.
- **Sessions** grouped by worktree, the active worktree first, each with its
  provider and state (Running, Finished, Failed (exit N), Stopped). Clicking
  one dispatches `workspace:focus-terminal` with `{ id: terminal_id }` and
  switches the main area to the terminal. A running session has a Stop button;
  an ended one can be removed from the list.
- **Providers** with install and sign-in state, and a Sign in button that
  starts the login terminal and shows it. Sign-in state is read again when
  that terminal exits.

It reloads sessions on every `agents` event.

### Settings: Agent accounts

Settings has an **Agent accounts** panel (`AccountsPanel.tsx`, feature id
`accounts`), the place to sign in to each agent's own account or subscription.
It lists every provider with its version and state (Signed in, Signed out,
Installed, sign-in unknown, Not installed) and offers:

- **Sign in** when the provider is installed, `can_login`, and not known to be
  signed in. **Sign out** when it is installed, `can_logout`, and not known to
  be signed out. **Check again** re-reads the list.
- The flow's terminal is shown inside the panel, under the provider's row, so
  Settings does not have to be closed. One flow is shown at a time.
- When that terminal exits, providers are read again. Exit code 0 closes the
  inline terminal and deletes it (`DELETE /api/terminal/{id}`). Anything else
  keeps it on screen, so the error can be read, until **Close** deletes it.
  **Cancel** deletes a running one.
- Closing Settings does not stop a running flow: its terminal stays in the
  Terminal tab and can be finished there.
- With a daemon on another machine, a note says the sign-in runs there.

## For tests in other crates

`workspace_core::agents::testing` has `FakeSpawner` and `FakeRunner`. Build the
service with `agents::Service::with_runner(ctx, spawner, runner)` so a test
never runs a real CLI. `crates/daemon/tests/agents.rs` shows how to assemble a
`Core` around it.
