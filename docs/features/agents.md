# Agents

Run several coding agents at once, each in a worktree, and see which is working
where and when it ends.

A **provider** is a coding-agent CLI (Claude Code, Codex, Gemini CLI, opencode,
Antigravity, or one you define). There are two ways to run one in a worktree:

- A **session** runs it in a daemon-owned terminal, so you can watch and type
  into it like any other terminal. Every provider can do this.
- A **chat** runs it as a structured conversation: a transcript of typed items
  (messages, tool calls, permission requests), a status, and an answer to
  "may I run this?" over the API. Only providers with `chat: true` can; today
  that is Claude Code, Codex and Antigravity. See [Chat sessions](#chat-sessions).

The two are independent: separate routes, separate lists, separate events.

Either can be started with a **model**: one of those the provider's own CLI
lists (`GET /models`). Without one the CLI uses its own default. See
[Models](#models).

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
- **A chat** starts the provider's CLI as a child process that signs in by
  itself, as it would in a terminal. The daemon reads the CLI's output to
  build the transcript, but only the fields named under
  [Chat sessions](#chat-sessions): a line is never stored or logged whole
  (some carry account details), and nothing is passed to the CLI but the
  messages you type and your answers to its permission requests.
- **Listing models** runs the provider's own command for it (never its status
  command). Its output is read for each model's id, name, description and
  effort levels and for nothing else, then dropped: it is not stored, and not logged, also not
  when it cannot be read (the log then names the provider and no more). Claude
  Code's answer has an `account` object beside its models; that part is
  skipped as the line is parsed and is never held.

## HTTP API

All under `/api/agents`. Errors use the usual `{ code, message }` body.

| Method and path | Does | Returns |
|---|---|---|
| `GET /providers` | Detects every provider | `Provider[]` |
| `POST /providers/{id}/login` | Starts the provider's sign-in in a terminal | `{ terminal_id }` |
| `POST /providers/{id}/logout` | Starts the provider's sign-out in a terminal | `{ terminal_id }` |
| `GET /models` | Lists the models of every usable provider (`?refresh=true`: ask the CLIs again) | `ProviderModels[]` |
| `PUT /models/shown` | Puts one model of a provider in the model menu, or takes it out. Body `{ provider, model, shown }` | `204` |
| `GET /sessions` | Lists sessions, oldest first | `Session[]` |
| `POST /sessions` | Starts an agent | `201` and the `Session` |
| `DELETE /sessions/{id}` | Forgets a session that has ended | `204` |
| `GET /spawned` | Lists the worktrees agents created that are still there, oldest first | `SpawnedWorktree[]` |

    Provider { id, name, installed, version, auth, can_login, can_logout, builtin, chat, images, modes, chat_modes }
      auth: "signed_in" | "signed_out" | "unknown"
      can_login, can_logout: the provider has a sign-in / sign-out command
      chat: true when the provider can run as a chat (POST /chats)
      images: true when a chat message to it can carry pictures
      modes: true when its chats have a mode
      chat_modes: the modes they can be in, in the order of the switch
      never_asks?: true when the person's own settings have it act without asking

    ProviderModels { provider, name, chat, default_label, models, default_effort_levels? }
      provider, name, chat: the Provider's id, name and chat
      default_label: name of the model the CLI uses when none is asked for
                     ("Opus 5.5"); null when it does not say
      models: AgentModel[]; empty when the CLI gave no list
      default_effort_levels: the effort levels of the CLI's default model; absent
                     when it has none or the CLI does not say
    AgentModel { id, name, description, effort_levels?, text_only?, shown? }
      id: what follows the CLI's model flag, verbatim
      effort_levels: how hard it can be told to think, least first, in the CLI's
                     words ("low", "xhigh"); absent when it has no levels
      text_only: true when the CLI says that the model takes no pictures (Codex:
                     `input_modalities`); absent otherwise
      shown: false when the model menu leaves it out (see "The model menu's
                     models" below); absent when it is in the menu
      name: the id again when the CLI gives no name; description: null when it gives none

    Session { id, provider, worktree, terminal_id, title, status, exit_code, started_at_ms, spawned, model, home, report? }
      status: "running" | "finished" | "failed"
      worktree: where the agent was started, as the file system names the
                directory (the path `GET /api/worktrees` lists), however the
                request spelled it
      home: the worktree whose workspace the session belongs to: `worktree`
            at the start, then a worktree the agent creates to work in
            (see "Where an agent belongs")
      effort: the effort level it was started with; absent for the CLI's own default
      spawned: paths of the worktrees this agent created (see "Worktrees an agent creates")
      model: the model it was started with; null for the CLI's own default
      report: what the agent itself last said it is doing; absent when it said
              nothing or has ended (see "What a terminal agent says it is doing")

    AgentReport { state, question, message, at_ms }
      state: "working" | "needs" | "done" | "idle" | "failed"
      question: with "needs", it waits for an answer, not for a permission
      message: with "needs", what it waits for in its own words; null when it
               gives none (Codex)
      at_ms: since when

    SpawnedWorktree { path, provider, kind, at_ms }
      kind: "terminal" | "chat": what the agent that created it was
      (see "Worktrees an agent creates")

    POST /sessions body: { provider, worktree, prompt?, title?, model?, effort? }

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
  installed, the prompt is over 16 KiB, the title is over 120 characters or
  the model is not acceptable (see [Models](#models));
  `404 not_found` for an unknown provider. `title` defaults to the first line
  of the prompt, or the provider's name. With a `model` the session's
  arguments gain the provider's model flag and the id, before the prompt:
  `claude --model sonnet -- <prompt>`.
- A session is `finished` when its process exits with code 0, otherwise
  `failed`. `exit_code` is null while running and when the process was killed.
- **Stopping** an agent is ending its terminal's process:
  `POST /api/terminal/{terminal_id}/kill` (the terminal feature's route). The
  session then ends by itself, and the terminal stays, so what the agent
  printed can still be read. `DELETE /api/terminal/{terminal_id}` (closing the
  tab) stops it too, and discards the output.
  `DELETE /sessions/{id}` only removes an ended session from the list and
  answers `400` for a running one.
- A session can outlive its terminal: the user may close the terminal's tab.
  The session stays listed until it is removed.
- Sessions are saved in `<data dir>/agents/sessions.json` after every change
  and come back when the daemon starts again (next section).

### Waiting for checks

An agent that opened a pull request often waits for its checks and then
merges it, for minutes, with a command in the background after its turn. So
that this does not look like an agent that hangs or is done, a chat says it:
`ChatSession.pull_step` is `{ kind, number? }` while the agent has such a
command running (`chat/pull_step.rs`), whether a turn runs or not.

- `checks`: `gh pr checks --watch`, `gh run watch`, or a command that sleeps
  or loops (`sleep`, `until`, `while`, `watch`) and looks at a pull request or
  a run (`gh pr checks`, `gh pr view`, `gh pr status`, `gh run view`,
  `gh run list`). Also when it merges after the wait.
- `merging`: `gh pr merge`.
- `number` is the pull request's, when the command names it by number or by
  the address of its page.
- It is read from the newest running command of the chat, and is gone when
  that ends or the agent does. A look that does not wait (`gh pr checks 12`)
  is no step.
- What it does not see: an agent that waits with no command running (it ended
  its turn and is woken later), tools other than `gh`, and agents in a
  terminal. Quotes are not followed, so a command that only names one of
  these in a quoted text counts while it runs.
- The app: a note beside the mode ("Waiting on checks of #532", "Merging
  #532"; `pullStep.ts`), and the tab, the agent view's dot and the sidebar
  show the chat as working also after the turn. The sidebar's line says
  "waiting on checks" or "merging" in place of "working". A chat that needs
  the person says that instead.

### Monitoring a pull request

`/monitor-pr [number or address]` has the agent wait for a pull request's
checks, look into the ones that fail, and say when it can be merged. Without a
number it is the pull request of the branch in the chat's home.

- **The skill.** When it starts, the daemon writes the skill `monitor-pr`
  (`crates/core/src/agents/skills/monitor-pr/SKILL.md`) into Claude Code's
  folder, unless the person has a skill or a command of that name
  ([ADR-025](../adr/025-the-app-installs-a-skill-for-claude-code.md)). To keep a
  changed copy, delete the line in it that says the app installed it.
- **The message** goes to the CLI as typed if the CLI has listed such a command
  (`GET /commands`). Otherwise the agent is sent the skill's text, whatever its
  provider. The transcript shows what was typed in both cases.
- **The state.** `pull_step` is `{ kind: "monitoring", number?, checks? }` from
  that message until its turn ends, also while the agent waits with
  `gh pr checks --watch` or fixes something. A command it left waiting in the
  background goes on with it, and so does the turn that this wakes the agent
  for. While `gh pr merge` runs it is `merging`. It ends with an error, an
  interrupt, a stop or another message. A turn that goes on after a restart of
  the daemon still monitors; a wait in the background ended with the old daemon.
- **The counts.** `checks` is `{ total, pending, failed }`, as `gh pr checks`
  lists them: a skipped check counts as done, and of one that ran again only the
  newest run counts. The daemon reads them every 20 seconds with `gh pr view`
  (`chat/monitor.rs`), only while a chat monitors. They are missing until they
  are read, when there are no checks, and when `gh` is missing or fails.
- Asked in other words ("watch my PR"), Claude may run the skill too, but the
  chat then shows only "Waiting for checks", above.

### Models

`GET /models` answers one `ProviderModels` per provider that is **installed
and not signed out**, in the order of `GET /providers`. A provider that is not
installed, or whose status command says it is signed out, has no entry; one
whose sign-in state is `unknown` has.

- The list is the CLI's own: the daemon runs the provider's listing command
  (see [Built-in providers](#built-in-providers)) in the data directory, so no
  worktree's settings apply, and keeps each model's id, name and description.
- **Models a CLI starts with but does not list.** A model can be out before
  the installed CLI names it: Claude Code 2.1.352 lists no Opus 5.6, yet
  `--model claude-opus-5-6` and a live chat's model change both get that
  model. A built-in provider can name such models (`also_offer`, in
  `crates/core/src/agents/providers.rs`; today only Claude Code's
  `claude-opus-5-6`, "Opus 5.6"). Each is added to the list right after the
  listed model it is like (`opus`), with **that model's effort levels**: an
  assumption, as the CLI tells none for it. It is not added when the CLI
  lists it, by that id or as the `resolvedModel` of any entry (a date or
  `[1m]` after the id is the same model), nor when the CLI gave no list. An
  entry is to be deleted once the CLI lists its model.
- `models` is empty when nothing lists the provider's models (Gemini CLI, a
  provider of yours without `models_args` or `models`), when the provider
  cannot be started with a model (one of yours without `model_flag`), and when the listing failed. A failure is never an
  error for the whole call: it is logged with the provider's id, and the entry
  is there with no models.
- Each listing may take 10 seconds and print 4 MiB; at most 500 models are
  kept. The call takes as long as the slowest provider.
- A list is kept in the daemon for **5 minutes** per provider and used again
  in that time. It is asked for again sooner when the provider's sign-in state
  changed, when its entry in `providers.toml` changed, and with
  `?refresh=true`, which asks every CLI. A listing that failed is tried again
  after 30 seconds. Each call still runs the status commands.
- `?refresh` takes `true` or `false`; anything else is `400 invalid`.

**The model menu's models.** `GET /models` lists every model, and marks the
ones the model menu leaves out with `shown: false`:

- With nothing chosen, the menu has the **first three** models of a provider,
  in the order its CLI lists them. No CLI says which of its models are its
  best; the order of its own list is the nearest thing to that.
- A model the daemon added to the list (see above) is in the menu **besides**
  those three, and is not counted as one of them: Opus 5.5, Opus 5.6, Fable,
  Sonnet. It can be taken out like any other.
- Ids that differ only in the effort level they end in (`gemini-4-neon-high`,
  `gemini-4-neon-low`; the words are `minimal`, `none`, `low`, `medium`,
  `high`, `xhigh`, `max`) are one model, and only the first listed of them is
  shown. Antigravity lists 23 ids that are 8 models; its menu starts with 3.
- `PUT /models/shown` with `{ provider, model, shown }` keeps a person's
  choice for one model, which wins over the rule above in both directions.
  Taking one of the first three out does not bring a fourth in. The provider
  must exist (`404 not_found`); the model must be an id that could be listed
  (`400 invalid`: empty, over 200 characters, with a blank, or starting with
  `-`), and is not checked against the list. At most 500 choices are kept per
  provider.
- The choices are in `<data dir>/agents/model-menu.json`, by provider and
  model id, so every window and device on the daemon has the same menu. A
  file that cannot be read counts as no choices.
- `shown` only says what the menu lists. A model that is left out can still
  be asked for in any request.

A `model` in a request (`POST /sessions`, `POST /chats`,
`POST /chats/{id}/model`):

- is trimmed; an empty one, null and a missing one all mean "no model": the
  CLI's own default.
- is `400 invalid` when it is over 200 characters, contains a NUL, or starts
  with `-` (it would be read as an option), and when the provider has no way
  to be started with a model.
- is **not** checked against the list: a list can be stale, and the CLI
  refuses what it does not know. What each CLI does when started with a
  model it does not know was not tried; a live Claude Code chat refuses the
  change and goes on (see [Chat sessions](#chat-sessions)).

An `effort` in `POST /sessions` is a level of the model's `effort_levels`:

- **Claude Code**: `--effort <level>`. **Codex**: `-c
  model_reasoning_effort=<level>`; it has no flag of its own for this, and
  `codex debug models` gives each model's `supported_reasoning_levels`. The
  arguments come before all others, also when the session is started again
  after a restart of the daemon.
- Codex takes any word there without complaint, so the daemon refuses a level
  that is not in the model's list (`400 invalid`). With no model asked for
  Codex does not say which levels its default has: the app offers none, and
  the API takes any single word.
- **Antigravity** has `--effort`, but its models say their level themselves
  (`gemini-4-neon-high`), and the flag beside one starts another model than
  either names. Its level is picked with the model, and an `effort` is
  refused. opencode's interactive session has no flag for one, and none is
  known for Gemini CLI: refused too.

### After a restart

When the daemon starts, before it answers its first request:

- A session that was **running** is started again **in the same terminal**
  (same `terminal_id`, so its tab reattaches and shows the old output above
  the new), with the provider's *resume arguments*: `args` followed by
  `resume_args` (see the provider table), and then the model flag and the
  session's `model` if it has one (`codex --no-daemon resume --last --model
  gpt-6-luna`).
  Its `id`, `title`, `started_at_ms`, `spawned` and `model` are unchanged and
  it is `running`.
- **The original prompt is never passed again**: that would make the agent do
  the work a second time. A provider without `resume_args` is simply started
  afresh in the worktree, idle.
- A session that had **ended** comes back as it was (`finished` or `failed`,
  with its exit code).
- A running session that cannot be started again (its provider is no longer
  installed or defined, its worktree is no longer a directory, or the terminal
  will not start) comes back `failed` with a null exit code. The reason is in
  the daemon log. Its terminal is still listed, ended, with the old output.
- If `sessions.json` cannot be read, that is logged and the daemon starts with
  no sessions.

What is saved is the `Session` object as the API returns it. There is no
prompt in it and no environment; the `title` is saved, and by default that is
the first line of the prompt. A file saved before sessions had a `model` is
read as sessions without one.

**Antigravity comes back by its conversation's id.** In a directory with no
conversation of its own, `agy --continue` opens the one of the nearest
directory above it (seen with 1.6.7), so an agent that was never used came
back in another project's. The daemon looks the directory up in `agy`'s own
`~/.gemini/antigravity-cli/cache/last_conversations.json` and passes
`--conversation <id>`; when exactly that directory is not in it, or the file
cannot be read, the agent starts afresh (`agents/antigravity.rs`).

**Claude Code that was never used starts afresh.** `claude --continue` in a
directory without a conversation prints "No conversation found to continue"
and exits 1 (2.1.352). So `--continue` is left out when Claude Code clearly
keeps none for that directory: no `.jsonl` in
`~/.claude/projects/<directory, every character but letters and digits as ->`
(or under `CLAUDE_CONFIG_DIR`). In doubt it is passed, as before: an unusual
or very long path, or no `projects` folder (`agents/claude_code.rs`).

Resume arguments continue "the most recent conversation in this directory",
which is what each CLI offers without knowing its own conversation id. Two
sessions of the same provider in the same worktree therefore both continue the
same, most recent conversation after a restart.

For the same reason **a session that moved is started again in its
`worktree`, not in its `home`**: in its home the CLI would not find the
conversation. This is a known limit. It keeps its `home`, so it is still
listed in that workspace and its tab is still there; only the agent's own
directory is where it began, until it moves again by itself.

`agents::Service::shutdown()` (called through `Core::shutdown()`) stops saving.
The daemon going away kills the agents' terminals; without this they would be
saved as failed and not started again.

### What a terminal agent says it is doing

Claude Code, Codex, opencode and Antigravity ask the terminal at their start
whether it understands OSC 7501 (`ESC ] 7501 ; ? ST`). When it answers, they
report each change of state from then on, such as
`ESC ] 7501 ; state=blocked:app=codex:kind=permission ST`. Nothing is
configured for this, in the CLI's own settings or for the session.

- **The daemon answers**, not the window, so an agent is heard with no window
  open. It only answers in a terminal it started an agent in: a `claude` typed
  into a shell gets no answer, because nothing would show what it says.
- **Only the CLI's own word counts.** Nothing is worked out from silence, the
  bell, the title or the text on the screen. An agent that reports nothing has
  no `report`, and the UI shows it as working, as before.
- `blocked` is `needs` and `error` is `failed`; `clear`, the end of the process
  and a restart of the daemon take the report away. It is never saved.
- opencode says everything a second time per conversation, with an `id`; those
  are left out. It says `idle` when a turn ends, never `done`, so a finished
  opencode shows as idle.
- What it waits for (`message`) is cut to one line of 300 characters without
  invisible ones (`unseen.rs`), and is neither logged nor put in an event.
- **Whatever prints in that terminal can report**, a file shown with `cat` too;
  the daemon cannot tell it from the agent. So a report only changes what is
  shown, and is kept from becoming a flood (`Pace` in `terminal/status.rs`):
  the report itself is always the newest, but its changes are announced at most
  four times a second per terminal, the last one always. The question is
  answered at most once a second, and not while an answer still waits to be
  read. The system notification has its own limit: see
  [notifications.md](notifications.md).

Recorded with Claude Code 2.1.352, Codex, opencode and Antigravity; the
sequences are in the tests of `crates/core/src/terminal/status.rs`.

## Events

| topic | kind | payload |
|---|---|---|
| `agents` | `started` | `{ id, provider, worktree, terminal_id }` |
| `agents` | `finished` | `{ id, provider, provider_name, worktree, exit_code, crashed? }` |
| `agents` | `worktree_spawned` | `{ repo, path, branch, agent: { kind, id, provider, worktree }, moved, from, workspace }` |
| `agents` | `moved` | `{ id, provider, home }`: a terminal session's `home` changed (see "Where an agent belongs") |
| `agents` | `status` | `{ id, provider, worktree }`: a terminal session's `report` changed; read it with `GET /sessions` |

`finished` is published for failures too; `exit_code` tells them apart (0 is
success, null means it was killed: stopped in the app, or, with `crashed:
true`, by something else). `started` always comes before `finished`.

The service consumes `terminal`/`exited` (`{ id, exit_code }`): that is the
only way it learns that an agent ended. It also consumes `worktrees`/`created`
and `worktrees`/`removed`, described next.

### Worktrees an agent creates

An agent can make a worktree itself (`git worktree add`, or its harness does).
The worktrees feature notices and publishes `worktrees`/`created` with
`origin: "external"`. This service then works out which agent made it:

1. The candidates are the running terminal sessions and the chats whose agent
   is alive, whose `worktree` is another worktree of the same repository.
   Running there is not enough: a candidate needs evidence.
2. A chat's evidence is a **call that creates worktrees**: a shell command
   that runs `git worktree add`, Claude Code's `EnterWorktree` tool, or a
   sub-agent started with `isolation: "worktree"`. No other call counts: a
   search for the worktree's name, or reading a file under it, says nothing.
   A call counts while it is under way (however long it waits for the
   person's permission) and for a while after it ended. **One call is
   credited with one worktree**: once a worktree is put down to it, it says
   nothing about the next one, unless it names that one.
3. If exactly one chat has such a call that names the new worktree (its path,
   its directory name or its branch, in the command or in the name given to
   `EnterWorktree`) and ended at most five minutes ago, that chat made it. A
   call with no worktree to its name yet beats one that already has one (the
   worktree was removed and made again by someone else). If several chats are
   left, nobody did.
4. Otherwise, if exactly one chat has such a call with no worktree to its
   name yet, that does not name this worktree and ended at most a minute ago,
   that chat made it (a sub-agent's worktree: the harness picks its name). If
   several do, nobody did.
5. Otherwise, if exactly one terminal session's terminal printed something or
   was typed into in the last 15 seconds, and no chat in the repository is in
   the middle of a turn, that session made it. Agents that sit idle, in a
   terminal or as an open chat, are no rivals. (A terminal's agent cannot be
   asked what it ran; 15 seconds is longer than the worktrees feature takes
   to notice a worktree when it has to poll.) What a terminal prints in the
   first 20 seconds after the daemon started its agent again does not count:
   that is the agent coming back.
6. Otherwise nobody did. The service never guesses: a worktree a person makes
   by hand while the agents sit idle in the repository is nobody's.

The winner's `spawned` gains the path, and `agents`/`worktree_spawned` says so:
`agent.kind` is `terminal` (a `Session`) or `chat` (a `ChatSession`),
`agent.worktree` is where the agent was started (it never changes), `branch`
is null for a worktree with no branch. `moved` is true when this made `path`
the agent's `home`, and `from` is the agent's `home` just before (see "Where
an agent belongs" for when an agent moves). A client that reads a payload
without them takes `moved` as false and `from` as empty.

The agent's session is changed and announced first, so whoever hears
`worktree_spawned` finds the session already up to date:

- A chat: `agent_chat`/`session` (with the new `spawned`, and the new `home`
  if it changed), then `agents`/`worktree_spawned`.
- A terminal session: it is saved, then `agents`/`moved` if its `home`
  changed, then `agents`/`worktree_spawned`.

Before that event the worktree is shown and joins the agent's workspace (see
"Workspaces: groups of worktrees" in [worktrees.md](worktrees.md)): the one
holding the agent's `home` as it was then, or for an agent at home in the
main worktree the workspace its first worktree started. `workspace` is that
workspace's id; empty when the worktrees feature is not at hand or the path
is no worktree of a registered repository.

Who made it is also written to `<data dir>/agents/spawned.json` (path,
provider, kind, time) and listed by `GET /spawned`. That record outlasts the
session: a session can be forgotten and a chat removed, and the worktree is
still known as that agent's. It is read again when the daemon starts, without
the worktrees whose directory is gone.

A worktree is linked once, however often it is announced; one that is in the
record is never linked to another agent. On `worktrees`/`removed` its path
leaves every `spawned` and the record. A worktree removed while the daemon
was not running is never announced, so when the daemon starts every saved
session and chat drops the `spawned` paths that are no longer directories.

The service also consumes `worktrees`/`listed` (what git lists for a
repository at the daemon's first look at it). For the agents of that
repository (the worktree they started in, their home or one they created is
listed) every `spawned` path that is not listed is dropped, from the record
too, whether or not its directory is still there.

When the service falls behind the event bus (it keeps 1024 events) it looks
at the worktrees instead of the events it missed: it asks the worktrees
feature for every repository's list, drops what is gone as above, and links a
worktree that is new since the last news of that repository, and that the
app did not make, as if its `created` had arrived: the agent moves by the
same rule, and the same events say so in the same order. A repository it
never heard of gives it nothing to compare with: nothing is linked there.

What can still go wrong: a person who makes a worktree by hand within a minute
of a chat's worktree call that made none (it failed, say), or while the only
active agent's terminal is printing, has it credited to that agent. Two chats
whose harness each makes a worktree at the same moment both go without.
`git worktree move` is a removal and a creation: the moved worktree is
nobody's unless its agent has evidence at that moment.

### Where an agent belongs

Every agent belongs to exactly one workspace, named by `home` (a worktree's
path). `worktree` (where it was started) and `spawned` (what it made or was
handed) keep their meaning and say who opened a workspace; `home` says where
the agent is listed.

- `home` is `worktree` at the start, for a terminal `Session` and for a
  `ChatSession`.
- **An agent that creates a worktree to work in moves there.** When a
  worktree is put down to an agent (see "Worktrees an agent creates"), it
  becomes the agent's `home`, whether the agent started in the main worktree
  or in another one. A later one moves it again: an agent that makes A, then
  B, then C ends in C, and each `worktree_spawned` has `moved: true` and the
  previous home in `from`.
- **Except when the agent is handing out work.** Then the worktree only
  joins `spawned`, and `worktree_spawned` has `moved: false`:
  - **A sub-agent's worktree** (chats only). The call the worktree is put
    down to is a sub-agent started with `isolation: "worktree"`, or a
    `git worktree add` that a sub-agent ran: the worktree is for the
    sub-agent to work in.
  - **A burst.** Another worktree was put down to the same agent less than
    1 second earlier (`FAN_OUT_WINDOW_MS`). This one does not move the
    agent, and the move the first worktree of the burst made is taken back:
    `home` is again what it was before the burst began (announced like any
    change of `home`, before this worktree's `worktree_spawned`, whose `from`
    is the worktree the agent is taken out of). Every further worktree within
    1 second of the one before it belongs to the same burst. If the home
    from before the burst was removed meanwhile, the agent goes to its
    `worktree`, or to the main worktree when that is gone too. What was made
    when is kept in memory only: after a restart of the daemon the next
    worktree starts afresh.
- **A chat started with `make_worktree: true`** has `awaiting_worktree: true`
  until the first worktree it creates or is handed. That one always becomes
  its `home`, also when it is a sub-agent's, and a burst that follows leaves
  the chat in it. `awaiting_worktree` is false from then on, and later
  worktrees follow the rules above.
- **A worktree a chat is handed** (`POST /chats/{id}/worktrees`) becomes its
  `home`, whether or not the chat was waiting for one: the agent is told to
  work there. It is no part of a burst: a worktree the chat makes right after
  moves it as usual. Handing a chat the worktree it started in, or one it
  already has, changes nothing, `home` included.
- When the home worktree is removed (`worktrees`/`removed`), the agent is at
  home in its `worktree` again; if that is what was removed, or is gone too,
  it is at home in the repository's main worktree (`repo` of the event), so
  it is still in a workspace. `awaiting_worktree` stays false.
- A change of `home` is published: `agent_chat`/`session` for a chat,
  `agents`/`moved` for a terminal session.
- `home` is saved, and an agent that moved is still in its new home after a
  restart. A session or chat saved before there was one is at home in its
  `worktree`. At the start of the daemon an agent whose home is no longer a
  directory goes back to its `worktree` if that is one; where neither is, it
  stays as it is (the repository is not known then).
- **Where an agent is started again.** A chat whose provider picks a
  conversation up by its id from any worktree of the repository (Claude
  Code's `--resume <id>`: `resumes_anywhere` on its adapter) is started again
  in its `home`, after a restart and when an ended chat is continued with a
  message, if its home is another worktree than `worktree` and still a
  directory; else in its `worktree`. Started in its home, it is told so with
  the next thing said to it (the app's note, as when a chat is handed a
  worktree): its work goes on there, not in `worktree`, and it is not to make
  another worktree for it. A terminal session is always started again in its
  `worktree`: the resume arguments of the CLIs (`--continue`, `resume
  --last`) find a conversation by the directory it was started in (see
  "After a restart" under terminal sessions).

An agent whose home is not in a repository's `worktrees`/`listed` (or in the
list asked for after falling behind the bus) moves the same way: to its
`worktree` if that is listed, else to the main worktree. One that cannot be
tied to the repository (its own worktree is gone and it made none) stays as
it is.

What can still go wrong: the 1 second is a guess at what an agent is doing.
An agent that hands out two worktrees more than 1 second apart (two
`git worktree add` commands, one after the other, for others to work in)
moves to each in turn and ends in the last. An agent that makes two worktrees
for itself within 1 second moves to neither. A terminal agent's sub-agents
cannot be seen, so a single worktree its harness makes for one moves the
terminal agent there.

**Where an agent is, is a workspace.** The worktrees feature shows a worktree
made outside the app only once it is a workspace (`Worktree.shown`,
docs/features/worktrees.md). This service asks it to show
(`worktrees::Service::show`) the `worktree` and `home` of every running
terminal session and of every chat, ended or not: when the daemon starts,
on `worktrees`/`listed`, when a session or a chat starts, when a worktree is
linked to its maker and when one is handed to a chat. A path that is no
worktree of a registered repository is skipped. `Core::new` connects the two
(`agents::Service::attach_worktrees`); without that nothing is shown and
falling behind the bus only drops the `spawned` paths that are no longer
directories.

Paths are kept as the file system names the directory, which is how git lists
worktrees: `POST /sessions`, `POST /chats` and `POST /chats/{id}/worktrees`
resolve symlinks, `.` and trailing slashes, and saved sessions and chats are
brought to that form when the daemon starts (where the directory exists). A
path inside a worktree is kept as it is, not mapped to the worktree's root.

### Diagnosing attribution

Every decision above is one `info` line of `workspace_core::agents` in the
log (`<data dir>/logs/workspace.log`; on macOS
`~/Library/Application Support/app.workspace.desktop/logs/workspace.log`;
see "Logs" in docs/architecture.md). Lines hold ids, provider ids and paths
only. For each worktree made outside the app:

- `new worktree credited to nobody: <why>`, where why is one of:
  `already known as an agent's`, `no agent is running in another worktree
  of this repository`, `no agent has evidence of making it`,
  `<n> agents have the same evidence (<evidence>)`, or `the only active
  terminal has a chat in the middle of a turn beside it`.
- `new worktree credited to <Terminal|Chat> <id>`, with `agent`, `provider`,
  `moved`, `from`, `home` and `why` (where it went: `it made the worktree to
  work in`, `made for a sub-agent`, `one of a burst: back in its home from
  before the burst`, `one of a burst, and its home from before the burst is
  gone`, `the chat was waiting for its first worktree`, or `the agent is
  gone meanwhile`).

Both have `worktree`, `branch`, `elsewhere` (running agents of other
repositories, not considered) and `candidates`, every agent considered as
`Kind:id(provider, worktree -> home, evidence[, working])`, where evidence
is `Named`, `NamedEarlier`, `Made`, `Active` or `no evidence`.

Other changes of `home` are logged too: `agent's home was removed`, `agent's
home is no longer a worktree of <repo>` (a `listed` or catch-up),
`worktree handed to the chat`, `saved chat's home is gone` (at startup), and,
when a chat whose work moved is started again, `moved chat resumed in
<place>` with `worktree`, `home` and `why` (`its work moved there`, or why
not: `its home is not a directory`, `no provider conversation id yet`, `the
provider cannot resume it from another directory`).

## Chat sessions

A chat is one run of a provider's CLI as a child process of the daemon (no
terminal), speaking JSON lines on its standard input and output. The daemon
turns those lines into a transcript and a status, and publishes every change
as an event.

Chats outlive the daemon: see [After a restart](#after-a-restart). An agent
nobody needs for a while is shut down, and its chat stays: see
[Agents that sleep](#agents-that-sleep).

### Routes

All under `/api/agents`. Errors use the usual `{ code, message }` body.

| Method and path | Body | Does | Returns |
|---|---|---|---|
| `GET /chats` | | Lists chats, oldest first | `ChatSession[]` |
| `POST /chats` | `{ provider, worktree, prompt?, images?, title?, mode?, model?, effort?, make_worktree? }` | Starts the agent; with `prompt` or `images`, also its first turn | `201` and the `ChatSession` |
| `GET /chats/{id}` | | The session and its transcript so far | `ChatTranscript` |
| `POST /chats/{id}/messages` | `{ text, images?, queue_id? }` | Sends a user message, which starts a turn. In an ended chat that is `resumable`, starts the agent again first. With `queue_id`, in a chat that `holds`, while a turn runs: the agent holds the message for its next step (see "A message during a turn") | `201` and the `user` item; `202` and `null` when the agent holds it |
| `DELETE /chats/{id}/queue/{queue_id}` | | Takes back a message the agent holds | `204`; `404` when it holds none by that id; `400` once it has read it |
| `POST /chats/{id}/interrupt` | | Stops the current turn; the agent stays | `204` |
| `GET /chats/{id}/permissions/{request_id}` | | All that a pending request asks for, when its `detail` is `truncated` | `200` `PermissionDetail` |
| `POST /chats/{id}/permissions/{request_id}` | `{ decision, message?, suggestion? }` | Answers a permission request | `204` |
| `POST /chats/{id}/questions/{request_id}` | `{ answers }` or `{ dismiss: true }` | Answers a question the agent asked the person, or leaves it unanswered | `204` |
| `POST /chats/{id}/mode` | `{ mode }` | Changes the agent's mode | The `ChatSession` |
| `POST /chats/{id}/model` | `{ model }` (a string, or null) | Changes the agent's model | The `ChatSession` |
| `POST /chats/{id}/effort` | `{ effort }` (a string, or null) | Changes how hard the agent thinks | The `ChatSession` |
| `POST /chats/{id}/continue-at-reset` | `{ on }` | Whether the chat goes on by itself when a usage limit that stopped it has reset (see [Going on after a usage limit](#going-on-after-a-usage-limit)) | The `ChatSession` |
| `POST /chats/{id}/mcp` | `{ reconnect? }` (a server's name) | Has the running agent look at its MCP servers again, after connecting to one of them again | The `ChatSession` |
| `POST /chats/{id}/title` | `{ title }` | Renames the chat | The `ChatSession` |
| `POST /chats/{id}/fork` | `{ before_item? }` | Makes a new chat that is a copy of this one, or of what came before one of the person's messages | `201` and the new `ChatSession` |
| `POST /chats/{id}/worktrees` | `{ path }` | Hands the chat a worktree someone else created for its work | The `ChatSession` |
| `GET /chats/{id}/workflows/{item_id}/agents/{index}` | | What one agent of a workflow said and did, see [its transcript](#the-transcript-of-an-agent-in-a-workflow) | `WorkflowTranscript` |
| `POST /chats/{id}/shell` | `{ command }` | Runs a shell command for the person, see [Shell commands](#shell-commands) | `201` and the `shell` item |
| `POST /chats/{id}/shell/{item_id}/stop` | | Ends that command and everything it started | `204` |
| `GET /commands?provider=&worktree=` | | Lists the provider's slash commands for a worktree | `ChatCommand[]` |
| `POST /chats/{id}/seen` | | Says that a person looked at how the chat finished: `unseen` goes, and a `session` event says so. Nothing if it was not unseen | `204` |
| `POST /chats/{id}/typing` | | Says that a person writes to the chat: its agent is not shut down for being idle now | `204` |
| `GET /chat-settings` | | How the daemon looks after chats | `ChatSettings` |
| `PATCH /chat-settings` | any of the fields of `ChatSettings` | Changes only what is given | The `ChatSettings` |
| `GET /chat-cleanup?days=` | | Which chats could be deleted. Deletes nothing | `{ unused, worktree_gone, running_commands }`, lists of ids. `running_commands`: the chats in which a shell command of the person's runs now |
| `POST /open-chats` | `{ chats }`, ids | Says which chats the tabs of a window hold | `204` |
| `POST /chats/{id}/stop` | | Ends the agent's process; keeps the transcript | `204` |
| `DELETE /chats/{id}` | | Stops it if needed and forgets it | `204` |

- `POST /chats` answers `404 not_found` for an unknown provider and `400
  invalid` when the provider has no chat mode (`chat: false`; the message says
  to use a terminal), is not installed, the worktree is not an absolute path
  to an existing directory, the prompt is over 256 KiB, the title is over 120
  characters or the model is not acceptable (see [Models](#models)). `title`
  defaults to the first line of the prompt, or the provider's name. It returns as soon as the process has started: with a
  prompt the session is already `working`, without one it is `idle`.
- **Pictures.** `images` is a list of `{ path, name? }`, in the order the
  agent is to see them; `text` (or `prompt`) may then be empty. A picture is
  named, not sent: `path` is a file the daemon kept (`POST /api/fs/drop`, or
  the copy an earlier message shows) or one in the chat's worktree. Links and
  `..` are followed before that is checked, and any other file is refused, so
  the route reads nothing else on the machine. What a file is comes from its
  bytes: PNG, JPEG, GIF or WebP. `400 invalid`, with a message to show as it
  is, for another type or a damaged file, more than 20 pictures, one over
  7.5 MB or 8000 pixels on a side (the API's limits: 10 MB in base64, 8000 x
  8000), 24 MB together, and a provider with `images: false`; `404 not_found`
  when the file is gone. All or nothing: a message with one bad picture is
  not sent, and no chat is started for it. A chat that begins with pictures
  alone is called after the first one.
- The daemon copies each picture to `<data dir>/agents/images/` and the
  `user` item holds the path of the copy, never the picture, so a saved chat
  stays small. A dropped file is removed after a week and a file of the
  worktree changes; the copy stays until the last chat that shows it is
  deleted. A copy that no saved chat shows (its message was dropped from a
  very long chat, or the daemon crashed) is removed at the next start of the
  daemon if it is over a day old and every saved chat could be read. A picture sent again by the path of its copy is not copied again.
- `make_worktree: true` is for a chat started in a workspace that has no
  worktree yet (docs/ui-shell.md, "Workspaces without a worktree"):
  `worktree` is the repository's main worktree, and the agent is asked to
  create a git worktree for the work on a new branch with a short name, to
  do the work there, and to create none if the task changes no files. The
  request goes to the agent after the user's words in the first message
  (the `prompt`, else the first `POST /messages`); the `user` item of the
  transcript holds the user's words only. It is said once. The worktree the
  agent then makes is linked to the chat the usual way (see "Worktrees an
  agent creates") and becomes the chat's `home`, whatever it is for; until
  then the chat has `awaiting_worktree: true` (see "Where an agent belongs").
- `POST /worktrees` is for a worktree the app made for the chat's work, when
  the user names such a workspace after its agent began. `path` joins the
  chat's `spawned` (the workspace counts as opened by that agent) and becomes
  its `home`, whether or not the chat was `awaiting_worktree` (which is false
  from then on): the chat belongs to that workspace and no longer to the one
  it was in. `agent_chat`/`session` says so; `agents`/`worktree_spawned` is not published, because no agent
  made it. The worktree is written to the record like one the agent made, so
  `GET /spawned` still lists it once the chat is removed. The agent is told, with
  its next message and outside the transcript, that the work has that
  worktree and to do the rest there. The worktree the chat
  started in, or one it already has, changes nothing, however the path is
  spelled. `400 invalid` when `path` is not an absolute path to an existing
  directory, and when another agent (a chat or a terminal session) already
  has that worktree in its `spawned`: a worktree has one agent. Both notes
  (this one and the request to make a worktree) are saved with the chat until
  they are delivered, so a daemon restart does not lose them; a chat whose
  agent has ended is told when it is continued.
- `POST /messages` answers `400 invalid` when the text is empty (and there are no `images`) or over
  256 KiB, **while a turn is running** (one turn at a time: wait for it or
  interrupt it first; but see "A message during a turn" below), and in a chat that has ended and cannot be continued
  (`running: false` and `resumable: false`; the message starts with "this
  chat has ended", and gives the reason when there is one to give).
- **A message to an ended chat that is `resumable` continues it.** The CLI is
  started again on the same conversation (in its `home` if its work moved
  there and the provider can, else in its `worktree`: see "Where an agent
  belongs"), in the
  session's `mode` and with its `requested_model` (Claude Code: `--resume
  <its session id>`, as after a restart), and the message is its next turn.
  The chat keeps its id, title, transcript, cost and `started_at_ms`. The
  route answers `201` with the `user` item as usual, once the process is
  started. Events, in this order: one `session` with `running: true`,
  `status: "working"` and `resumable: false`, then the `item` of the message,
  then the turn like any other. A second message sent at the same moment is
  answered "still working". A message sent while the chat is being stopped
  waits until the process has gone, then starts it again. Stop and interrupt
  work on the started chat like on any other; a chat stopped before its CLI
  answered stays `resumable`.
- If the CLI started this way will not pick the conversation up (it exits
  before it has finished a turn, and nobody stopped it), the chat ends the
  usual way: `failed`, with the CLI's error output in an `error` item. From
  then on it is `resumable: false`, also after a restart, so the next message
  is refused and the app starts a new chat instead of trying again.
- `POST /title` answers with the session and publishes `session`. `title` is
  one line of at most 120 characters (`400 invalid` when it is empty or
  longer). It works whether the agent is alive or not.
- A message written while the agent works is **queued** in the view. In a
  chat that `holds` (see "A message during a turn") the view gives the queue
  to the daemon at once, oldest first, and the agent reads each message at
  its next step. A message stays a queued row, which can be changed and
  removed, until its `user` item arrives; changing it (Up, or a press),
  Remove and Clear take it back from the agent first, and a paused queue is
  taken back whole. One being changed, and those after it, are not given to
  the agent until the change is saved. If the daemon refuses a message, the
  rest of the queue waits for the end of the turn. In any other chat the
  view does not send into a turn: the queue is sent when the turn ends,
  oldest first, one per turn, and that is also what happens to a message the
  agent did not read (the daemon was restarted, say). It is sent under the
  same `queue_id`, so it is never said twice. Queued messages sit at the end of the transcript as the
  person's bubbles, outlined with a dashed line and marked "Queued", each
  with Send now and Remove. A queued message is **changed in place**: Up at
  the start of the text bar (or a press on its bubble) puts the newest one in
  the bar, marked "Editing"; Up on its first line goes to the one before,
  Down on its last line to the one after, and Down past the newest gives the
  bar back what was being typed. Enter (or moving on) saves the change,
  Escape drops it, and saving an emptied message removes it. A message being
  changed keeps its place and is not sent: when the turn ends the queue waits
  for the change to be saved (`Draft.editing` in `drafts.ts`).
  Control+Enter (or Command+Enter) puts the message first in the queue and
  interrupts the turn, so it goes as soon as the agent lets go. With nothing
  typed it does the same to the message queued last: Enter, then
  Control+Enter, sends what Enter queued. The queue is
  the view's own, not the daemon's: it is kept with what is being written, for
  each tab in each workspace (see "Drafts" under "The agent tab"). The view
  takes the chat for working from the moment a new `user` item arrives, not
  only from the `session` event after it, so it never sends into the turn
  that item began.
- The queue **pauses** instead of sending when a person has to decide: after
  Stop (the button or Escape), when a queued message could not be sent (it is
  first in the queue again, in its place, and the text bar is left alone),
  and when the chat's agent has gone or its last turn `failed` (a queued
  message never becomes the first prompt of a new chat by itself). A paused
  queue says "Queue paused" with **Send** (the first message goes now, or
  when the turn that runs ends; the rest follow) and **Clear**. A message
  written while the queue is paused and the agent idle is sent at once and
  is not one of the queue, which stays paused. Control+Enter is not a pause:
  it interrupts and the queue goes on.
- A message that was sent at once and could not be sent goes back to the text
  bar. If something else was typed there meanwhile, it is put first in the
  queue, which pauses. It is never dropped.
- **A message during a turn.** A chat whose agent can take one says so:
  `holds: true` in its session (Claude Code, once its first lines have said
  that it reports what becomes of each message: `msg_lifecycle_v1`). There a
  message sent with a `queue_id` (a UUID the client makes) while a turn runs
  is not refused. The agent holds it and reads it at its next step: after the
  tool call that runs, in the same turn, which then answers both messages
  with one `result`. If no tool call follows, it is the next turn by itself.
  The route answers `202` with `null`. The message is **not in the
  transcript** until the agent reads it: its `user` item, with the
  `queue_id`, is added then, where the agent read it. The chat is `working`
  until the message is answered.
  - The same `queue_id` never makes two messages. Sent again while it is
    held: `202`. Sent again after it was read: `201` with the item it became.
    With no turn running it is sent at once, as any message (`201`).
  - `DELETE /chats/{id}/queue/{queue_id}` takes a held message back. The
    agent then never reads it.
  - `POST /interrupt` takes back everything the agent holds before it stops
    the turn: the agent would start on it as soon as it has let go. The
    messages are still in the queue of the client that sent them.
  - A message is not given to a turn that is being stopped (`400`, "still
    working"), and one without a `queue_id` is refused during a turn as before.
  - When a turn fails while the agent holds a message, the agent goes on to
    that message by itself. The client's queue would have paused there.
  - A message read in the middle of a turn is not a point the chat can be
    rewound to: a conversation is copied up to the end of a turn.
  - What the app has to tell the agent besides (the note about its
    worktree, what the person ran in a shell) goes with a message that starts
    a turn, not with one the agent holds: that one can be taken back.
  - Codex and Antigravity: `holds` is absent, and nothing changes.
- **A turn the agent starts by itself** is a turn like any other. Claude
  Code starts one when a task it left in the background ends (a sub-agent
  started with `run_in_background`): the chat is `working` again though
  nobody sent a message, text streams, a message is refused as "still
  working", and `POST /interrupt` stops it. The turn ends with its own
  `result` item. A user message that reached the agent just before such a
  turn is answered after it: the chat stays `working` from the message until
  the turn that answers it has ended, so the other turn's end does not look
  like the answer. When a turn ends well while a sub-agent still runs in the
  background, that sub-agent, its calls and its text stay `running`; they
  end when the CLI says so.
- `POST /interrupt` answers `204`. The turn's end arrives afterwards as events:
  a `result` item with `interrupted: true` and status `idle`. When no turn is
  running it does nothing, unless a sub-agent in the background waits for the
  person: then it stops what runs there, the status is `idle` at once, and no
  `result` item comes. A chat that waits for a usage limit to reset no longer
  does, in every case.
- `GET /permissions/{request_id}` answers with the request's `detail`, of the
  same `type`, without the limits that keep it small in the transcript. A
  client must not offer to allow a request whose `detail` is `truncated`
  before the person has seen all of this. `404 not_found` when the daemon no
  longer has it (the request is not pending), `400 invalid` when it is over
  1 MiB: such a request can only be denied.
- In a chat that is `still_working` (Codex, below), `POST /interrupt` ends the
  sub-agents that go on, also one that waits for the person. No `result` item
  comes, and the status is again what the turn made it.
- `POST /permissions/{request_id}`: `decision` is `"allow"` or `"deny"`;
  `message` (optional, with `deny`) is told to the agent as the reason.
  Answers `404 not_found` when the request is not pending: already answered
  (in another window, say), withdrawn by the agent, or unknown. Allow means
  "this one call". To also not be asked the same again, send `suggestion`
  with `allow`: the `id` of one of the request's `suggestions` ("Always allow
  `npm test *` in this chat"). It holds for this chat only, until its agent's
  process ends: nothing is written to a settings file (see
  [Providers](#providers) for how). `400 invalid` for an id the request does
  not list, and for a `suggestion` with `deny`; the request stays pending.
- `POST /questions/{request_id}` answers a question the agent put to the
  person (a `question` item, listed in the session's `questions`). `answers`
  has one entry for every question of the request, under the question's
  text: a string (the label chosen, or the person's own words) or, where the
  question has `multi_select`, a list of them:
  `{ "answers": { "Which colour?": "blue", "Which toppings?": ["ham", "cheese"] } }`.
  An answer is trimmed and cut at 2000 characters; a question takes at most
  20. `{ "dismiss": true }` leaves the question unanswered: the agent is
  told the person dismissed it and goes on (the item becomes `cancelled`).
  `400 invalid` when a question has no answer, when one that takes a single
  answer gets several, and for a key that is not one of the questions; the
  question stays pending. `404 not_found` when it is not pending any more.
  The turn waits until the question is answered or dismissed (or the turn is
  interrupted): a client that shows chats must be able to do both.
- `mode` says how much the agent does without asking: `"auto"` (the default:
  it acts by itself, and the provider's own safety check stops what looks
  risky, so routine commands are not asked about), `"ask"` (edits and commands
  are asked about), `"accept_edits"` (file edits are made, also with commands
  such as `mv` and `mkdir` in the folder, and the rest is asked about) or
  `"plan"` (it reads and plans and changes nothing). There is no
  mode that skips every check. A provider can have fewer (`chat_modes`): a new
  chat that asks for another starts in the provider's own default, and
  `POST /mode` answers `400 invalid`. `POST /mode` works in the middle of a turn and
  holds from the agent's next action. In an ended chat that is `resumable` it
  starts nothing: the mode is kept on the session (and `session` published),
  and the agent is started in it by the next message. In an ended chat that
  is not, it answers `400 invalid`. The session shows the new mode at once; if the agent
  refuses the change, or changes mode by itself (leaving plan mode), a
  `session` event says which mode it is really in. For Claude Code this is
  `--permission-mode` at the start and a `set_permission_mode` control request
  afterwards. A restored chat is started again in the mode it was in.
- `model` at the start is passed to the CLI with the provider's model flag
  (Claude Code: `--model <id>`) and is the session's `requested_model`.
  `POST /model` changes the model of a live chat, also in the middle of a
  turn, which goes on (the daemon holds nothing back: each CLI answers the
  change at once; what the running turn does with it is said with each
  harness below):
  `{ "model": "sonnet" }`, or `{ "model": null }` for the CLI's own default.
  It answers with the session, whose `requested_model` is already the new
  one, and publishes `session`. It answers `400 invalid` for a model that is
  not acceptable and in an ended chat that is not `resumable`. In an ended
  chat that is `resumable` it starts nothing: `requested_model` is kept, and
  the agent is started with it by the next message. The session's `model` (what
  the agent says it uses) follows when the agent has answered. If the agent
  refuses the model (it does not know it), `requested_model` goes back to
  what it was and a `session` event says so; nothing is added to the
  transcript. For Claude Code this is a `set_model` control request. A
  restored chat is started again with its `requested_model`.
- `effort` is a level of the chat's model (`effort_levels`), at the start or
  with `POST /effort`: `{ "effort": "low" }`, or `{ "effort": null }` for the
  CLI's own default. It works like the model: the session's `effort` is the
  one asked for (absent: the default), a live agent takes it from its next
  request to the model on, also in the middle of a turn, an ended chat that is
  `resumable` only keeps it, and a restored or continued chat is started with
  it. `400 invalid` for a level the model does not have, for a provider
  without levels, and in an ended chat that is not `resumable`. For a model
  the CLI does not list, any level the CLI has is accepted.
  The session's `effort_in_use` is what the agent says it works at, so the
  default can be named; it is asked for after a chat's first turn and after
  each change of effort or model.
  When `POST /model` changes to a model without the chat's level, the effort
  goes back to the default once the agent has taken the model, and a `notice`
  in the transcript says so.
  For Claude Code this is `--effort <level>` at the start and an
  `apply_flag_settings` control request afterwards. Checked with Claude Code
  2.1.352: the request changes `output_config.effort` of the next API request
  (seen by a stand-in API), `null` goes back to the default, no settings file
  is written, a level that does not exist is answered with `success` and
  ignored (which is why the daemon checks it), `--resume` alone does not bring
  the level back, and a level the model lacks becomes the nearest one it has,
  or none. (`/effort low` as a message works too, "this session only", but
  costs a turn.) Through a daemon: a change on a running chat, a turn after
  it, a change to a model without levels, a restart, and a chat continued
  after it was stopped.
- `POST /stop` and `DELETE` wait until the process has gone. They ask it to
  leave (interrupt, then close its input) and kill it after 2 seconds.
- Every route with an `{id}` answers `404 not_found` for an unknown chat.
- `GET /commands` answers with the slash commands the provider's CLI last
  listed, also before the daemon last started: the list for that worktree if
  a chat of the provider has run there, else the newest list the provider gave for any
  worktree (its built-in and personal commands at least; that worktree's own
  commands and skills may be missing), else `[]`. It starts nothing to find
  out: starting the CLI runs the user's session-start hooks. Both parameters
  are required (`400 invalid` without them); an unknown provider or path is
  an empty list. See [Slash commands](#slash-commands).

### Forking and rewinding

`POST /chats/{id}/fork` makes a new chat out of this one, which is never
changed: `{}` copies all of it (a fork), `{ "before_item": "i7" }` copies
what came before that message (a rewind; `i7` has to be a `user` item). The
copy has the same worktree, `home`, `mode`, `requested_model` and other
settings, the transcript items under the same ids, the title with a mark no
other chat has ("Fix it (copy)", "Fix it (copy 2)", "Fix it (rewound)"), and
`forked_from`. Its `spawned` is empty (a worktree is listed with the chat
that made it) and its cost starts at nothing.

- **No agent is started.** The copy is an ended chat that is `resumable`
  (`idle`, `running: false`); its first message starts the CLI on a copy of
  the provider's conversation (Claude Code: `--resume <the source's id>
  --fork-session --resume-session-at <message id>`). From then on it has a
  conversation id of its own and is resumed like any other chat. Where the
  copy ends is fixed when it is made and kept in its file, so what is said
  in the source afterwards, a restart of the daemon, or another copy of the
  same chat changes nothing about it.
- Pictures of the copied messages are shown from the same files as in the
  source; they stay until the last chat that shows them is deleted.
- A rewind to a chat's first message is an empty chat: its first message
  starts a new conversation.
- **Files are not touched.** The worktree stays as it is, also what the agent
  did to it after the message gone back to.
- **While a turn runs** (also one that waits for an answer) a fork has what
  came before that turn, and a `notice` item that says so; the source goes
  on. In a chat's first turn there is nothing to copy: `400 invalid`. A
  rewind works at any time.
- **Sub-agents and background commands** that still run belong to the
  source. In the copy they are `stopped`, and its agent is told with the
  first message not to wait for them.
- **What the agent still had to be told** (to make a worktree, or that the
  work was given one) goes with the copy. A rewound chat whose `home` is
  another worktree than it started in is told of it again.
- `rewindable_from` on the session names the first `user` item that can be
  gone back to; every later one can be too. To go back the daemon needs the
  provider's id of the message before, which it keeps for each `user` item.
  In a chat saved before it did, what was said until then can only be
  copied whole (`400 invalid` for a rewind). Where such a chat ends is not
  known either until its agent has said something more: a fork of it made
  before that starts its agent at once, to take the copy before the source
  goes on.
- `can_fork` is missing for a provider that cannot copy a conversation, and
  from an older daemon. `404 not_found` for an unknown chat or item; `400
  invalid`, with the reason, for an item that is not a `user` item, a chat in
  which nothing was said, one its CLI refused to resume, and one whose
  worktree or CLI is gone.
- If the CLI has lost the source's conversation when the copy first starts,
  the copy ends with the CLI's error, as a resume that fails does.

Checked with Claude Code 2.1.352, by hand and through a daemon (each chat was
asked which words it had been told):

- `--resume X --fork-session` answers under a new `session_id` and leaves the
  file of X byte for byte as it was. The conversation is read when the CLI
  starts, not with the first message.
- `--resume-session-at <uuid>` is not in `claude --help`. It cuts the copy
  after the message of that `uuid`, that message included. Every `assistant`
  and `user` line on stdout has a `uuid` (`--replay-user-messages` is not
  needed: the copy ends with the message *before* the person's). It worked
  for an answer, a tool call without its result, a turn that was
  interrupted, a slash command's answer, a turn that a background command
  started, and for messages from before a `/compact` and, by the earlier
  `session_id`, a `/clear`. A copy keeps the uuids, so it can be copied
  again at any of them. An unknown one ends the CLI with exit code 1 and "No
  message found with message.uuid of: …".
- `total_cost_usd` of a copy goes on from the source's when the source's
  process has ended, and starts at nothing while it is alive. The daemon
  takes what the first turn did not cost itself (`total_cost_usd` less
  `model_usage_since_last_result`) for the source's and leaves it out.
- The CLI can also put files back (a `rewind_files` control request with the
  uuid of a `user` line, started with
  `CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING=1`). It is not used, because it
  is not safe here: it put back the files the agent had changed with `Edit`
  and `Write`, deleted the one it had made, left the one a shell command
  had made, and threw away a line a person had since added to one of them.

### MCP servers

A chat's agent has the MCP servers of the person's own setup and of the
project. The session's `mcp_servers` says how each is. The daemon asks the
agent when a turn starts, when it ends, and on `POST /chats/{id}/mcp`; the
answer comes as a `session` event. With `{ "reconnect": "<name>" }` the agent
first connects to that server again, which is `connecting` until it has
answered. It is `400 invalid` for a chat whose agent is not running and for a
name the chat does not have. The list is empty once the agent has ended.

The CLI's answer holds each server's whole configuration. Only the name, the
state, the scope and the number of tools are read of it
(`crates/core/src/agents/chat/mcp.rs`); the command, the URL, the headers and
the environment are neither told to a client, saved, nor logged. An error can
repeat them, so everything in it that is in the configuration, any URL and
any long word with digits in it becomes "…", and it is cut to 200 characters.

Checked with Claude Code 2.1.352, with small servers made for it, by hand and
through a daemon:

- An `mcp_status` control request is answered with `mcpServers`, also before
  the first message. `status` was `pending`, `connected`, `failed`,
  `needs-auth` or `disabled`.
- `mcp_reconnect` with `serverName` answers `success`, or an `error` when it
  did not work; a server that never answers takes 30 seconds. A server that
  was repaired could be used in the same chat afterwards.
- **There is no on and off.** `mcp_toggle` works at once, but the CLI saves it
  in `~/.claude.json` for the directory, so the server was off in another
  chat there too. The list shows `off`; `/mcp` in a terminal changes it.
- **Signing in** (`mcp_authenticate`) gives a URL and waits for the browser to
  come back to an address of its own. That is left to `/mcp` in a terminal.
- **No waiting for approval was seen.** Under `claude -p` the servers of a
  project's `.mcp.json` were started without asking, in a directory nobody
  had trusted. Should a CLI report such a state, its own word is shown.

**Codex** (0.180.0, with small servers made for it) says when a server starts,
works or fails (`mcpServer/startupStatus/updated`). The daemon then asks for
the list (`mcpServerStatus/list`), so a chat without servers is never asked.
The answer has a server's URL and no other part of its configuration; an error
is cleaned as above. `reconnect` reloads the servers
(`config/mcpServer/reload`): Codex connects again to all that failed, and
leaves those that work. Signing in is `codex mcp login <name>` in a terminal.

### Slash commands

A slash command is a message: `POST /messages` (or the `prompt` of
`POST /chats`) with the text `/name arguments`. The provider's CLI runs it;
the daemon does nothing special with it, but for `/monitor-pr`
([Monitoring a pull request](#monitoring-a-pull-request)). What a command prints is an
`assistant` item, and the turn ends with a `result` as usual.

`GET /commands` says which there are, for a menu. For Claude Code the daemon
asks the CLI once each time it starts one (a chat started, or carried on
after a restart): an `initialize` control request, answered before any
message. Of the answer only `commands` is read; each entry's `name`,
`description` (cut to one line of 400 characters), `argumentHint` and
`aliases` are kept, the rest (it names the account) is dropped. The CLI's
internal commands (`__name`) are left out. When the CLI says its commands
changed (`system`/`commands_changed`), the new list replaces the old one.
The lists are kept per provider and worktree (the latest 40), also on disk
(`<data dir>/agents/commands.json`): after the daemon starts most chats are
asleep, and a list that is a little old is better than an empty menu.
A Codex chat lists `/compact` and the person's skills; the notes on Codex
above "Adding a provider" say how.

Checked with Claude Code 2.1.352:

- Through a daemon: the list (70 commands two seconds after the chat
  started, 90 a little later, after a `commands_changed`), and `/context`:
  its table came as one `assistant` item, the turn ended `done`, and the cost
  stayed as it was.
- By running the CLI with the same flags: `/cost` (an alias of `/usage`),
  `/model` (prints the current model and the choices), `/model sonnet` (the
  CLI then named that model), `/effort` and `/mcp` (one line each),
  `/compact` ("Not enough messages to compact." in an empty conversation),
  `/clear` (the CLI goes on under a new conversation id) and a name that is
  no command (the model answers that it is none). A permission request was
  still asked, and the allowed command ran, after `initialize`. A command
  that needs the terminal UI answers with one line saying so (`/help`:
  "isn't available in this environment").

### Shell commands

`POST /chats/{id}/shell` with `{ "command": "git status" }` runs a command
the **person** typed (`!git status` in the text bar). It is not a call of the
agent: the agent does not run it, no permission is asked, and it is no turn.
It runs at once, also while the agent works, does not hold up messages, and
wakes nobody: an ended chat that is `resumable` stays ended, one that is
[asleep](#agents-that-sleep) stays asleep, and an agent may go to sleep while a
command runs on. The code is
`crates/core/src/agents/chat/shell.rs`.

- **Where**: in the chat's `home`. In a workspace with no worktree yet that is
  the repository's main worktree, and the item says so (`main_worktree`).
  Every command starts there: a `cd` does not last beyond its own.
- **How**: `$SHELL -l -c <command>`, the shell a terminal of the app starts,
  as a login shell but not an interactive one: what only `.zshrc` sets
  (aliases, say) is not there. It has the daemon's environment, with the
  usual install directories added to `PATH`, and `TERM=dumb`. There is no
  terminal: standard input is empty and the command is in a session of its
  own, so a program that wants an answer ends or fails instead of hanging.
- **What it prints** is on the `shell` item while it runs (an `item` event at
  most every 250 ms), output and error output in the order they came, cut to
  about 8 KiB as a tool call's `output` is.
- **Its end**: a command is over when its output is closed and its shell has
  ended. So one left in the background (`npm run dev &`) keeps the item
  `running`, and can be stopped. One that sent its output elsewhere
  (`nohup x >log 2>&1 &`) is let go, as when a terminal closes. There is no
  time limit.
- **One at a time** in a chat: another is `400 invalid` until it is over.
  `400 invalid` too for an empty command, one over 16 KiB, and an ended chat
  that cannot be continued (nobody could be told).
- **Its start** may take long, or for ever in a folder on a network drive that
  is gone. The answer and the `running` item do not wait for it, and neither
  does anybody who reads the chat or writes to it. One that cannot start (its
  folder is gone, say) ends as `failed`, with the reason as its `output` and no
  `exit_code`. Stopped before it has started, it is `stopped` at once, the next
  command may run, and it is not started any more. If the system was already
  starting it by then, it is killed as soon as it has. The agent is not told of
  a command that never ran.
- **Stop** hangs up the whole process group and kills what is left of it
  after 250 ms. It does nothing once the command is over; `404` for an item
  that is no shell command. Deleting the chat stops its command first, and
  `Core::shutdown()` kills it, and `Core::quit()` waits until it is over, also
  when it was only just being started. `POST /stop` ends the agent only. A daemon
  that is itself killed (`kill -9`) cannot do either.
- **The agent is told** with the next message: every
  command that has ended since the last one (the latest 10), with its folder,
  its exit code or that it was stopped, and its output. This is a block of its
  own before the person's words, which the `user` item holds alone. One that
  still runs is told with the first message after its end. What is not told
  yet is saved with the chat. After a restart a command that was running is
  `stopped`, with what it had printed, and the agent is told so.
- **In a copy** of the chat (a fork or a rewind) the agent is told again of
  every command its conversation does not know: those that ended after the
  last message in the copy. A command that still runs goes on in the source
  only; the copy has it as `stopped`.
- **A chat of commands only** has no conversation yet: with the first message
  after a restart or a stop its agent starts a new one.
- **Who may**: the route is under `/api` with the daemon's token, exactly as
  `/api/terminal`, which can run anything too. The relay forwards both and
  decides nothing by path (it only cannot carry a terminal's WebSocket), so
  there is nothing it keeps terminals from that this route would open.

Checked with Claude Code 2.1.352, by running it with `stream-json` input:

- It has its own form for this, `<bash-input>`, `<bash-stdout>` and
  `<bash-stderr>`, and the model knows it: asked who ran such a command it
  said the user did. The daemon uses these tags under a line that says the
  same, and breaks up any such tag inside a command or its output.
- A message that starts with `!` is **not** run by the CLI in this mode: it is
  text for the model.
- The block has to come before the person's words. The CLI looks for a slash
  command in the last block of a message: with the output first,
  `/context` and a command with arguments ran as usual, with its own
  arguments only, and the model still knew the output, also in the turn
  after `/context`. With the output last, the CLI did not take a custom
  command as one (the model ran it as a skill).
- Through a daemon: output while it ran, a failing command, one stopped
  (0.3 s, nothing left of it), then a question about all three answered
  rightly; output not yet told, and a command cut off, across a restart; an
  ended chat; a chat of commands only; and an output that gave an order, which
  the agent did not follow.

### The transcript of an agent in a workflow

`GET /chats/{id}/workflows/{item_id}/agents/{index}` answers with a
`WorkflowTranscript`:

```ts
{
  items: ChatItem[],     // user (its task), assistant, tool, subagent, notice; at_ms is 0: not known
  truncated?: true,      // what came before `items` was left out
  missing?: "not_recorded" | "no_file" | "not_understood" // then `items` is empty
}
```

Claude Code does not print what these agents say. It writes it to a file for
each, in a folder that it names, and **neither the files' names nor their lines
are documented**: its documentation says that they change between versions. They
were read with 2.1.352. So this is an extra that any release can take away
([ADR-018](../adr/018-a-clis-own-files-are-an-extra.md)):

- `not_recorded`: the CLI named no folder, or no id for this agent (also a
  workflow that ran before the daemon kept the folder). `no_file`: there is no
  file (yet, or any more: the CLI deletes old ones). `not_understood`: there is
  one, and nothing in it makes sense to the daemon. All are answered with
  `200`; an unknown chat, workflow or agent is a `404`.
- Lines that are not understood are skipped, and so is a last one that is still
  being written.
- Files are only read, and only as plain files in Claude Code's own `projects`
  folder (`~/.claude`, or `CLAUDE_CONFIG_DIR`), links followed. The folder is
  kept with the saved chat and never sent to a client.
- Of a file the last 16 MiB are read, and the last 500 items or 2 MiB answered.
  Texts and outputs are cut as in a chat.
- Nothing is published when it grows. A client asks again when the agent's entry
  in the `workflow` item changes.

### Agents that sleep

Every live agent is a process of a few hundred megabytes. So the daemon shuts
down one that has sat **idle** for a while: 30 minutes, or what
`ChatSettings.sleep_after_secs` says (`0`: never; kept in
`<data dir>/agents/chat-settings.json`; a change is published as
`agent_chat`/`settings` and counts at once). The chat is then **asleep**:
`running: false`, `resumable: true`, `asleep: true`. Everything else is as it
was: status, transcript, mode, model, `updated_at_ms`. No item says so and no
notification is raised, only one `session` event. The next message starts the
agent again on the same conversation, exactly as for an ended chat.

A client shows a chat that is asleep as the idle chat it is, not as one that
ended (`chatAlive` in `housekeeping.ts`: `running` or `asleep`).

Idle is counted from the last thing that happened in the chat, or that a
person did with it (a mode or model picked, `POST /chats/{id}/typing`, which
the agent tab sends at most once a minute while someone types). An agent is
**never** shut down while

- a turn runs, or a permission request or a question waits for a person;
- a sub-agent or a command it left in the background still runs, or the CLI
  says it has any other task in the background (Claude Code:
  `system`/`background_tasks_changed`, which also lists a `Monitor`);
- it has timers of its own: once a Claude Code agent has used `CronCreate` or
  `ScheduleWakeup` it is left running, because they are in the memory of its
  process and nothing says when the last one is over;
- it is a copy that began at the end of a conversation whose last message is
  not known (a fork of a chat from before that was kept) and nothing was said
  to it yet: started again, it would take what the source heard since;
- it could not be started again (see `resumable`). A chat in which nothing
  was said yet has no conversation to go back to, and starts afresh.

A message that arrives while the agent is on its way out waits for it to go
and then starts it again: it is never lost. A mode or model picked in that
moment is kept for the next start. `POST /chats/{id}/stop` on a chat that is
asleep makes it an ended one; the app does so when its tab is closed.

Two things end with the process, as they do with a restart of the daemon:
"Always allow … in this chat" is asked about again, and what the agent's own
shell had set up (its variables; not its files) is gone.

Checked with Claude Code 2.1.352 and an idle time of 4 seconds: the process
was gone (by its process id), the next message was answered from memory, and
an agent with a `sleep 25` in the background, one with a `Monitor` and one
with a `CronCreate` each kept its process; the first slept once its command
had ended. After a restart of the daemon no `claude` process ran, `GET
/commands` had its list, and the next message was answered from memory.

### Keeping the Mac awake

`ChatSettings.keep_awake` (Settings, Chats: "Keep the Mac awake while agents
work"; off unless it is set) stops the daemon's Mac from going to sleep for
want of use while an agent works: a chat is in a turn, or a sub-agent of its
runs on after it. A turn that waits for a permission or an answer still runs,
so a phone can reach the agent to give it. A shell command left in the
background does not count, nor does an agent that runs in a terminal: the
daemon cannot tell when that one is in a turn.

The daemon runs `/usr/bin/caffeinate -i -w <its own process id>` for as long
(`chat/awake.rs`). It ends it when the last turn ends, the last agent is
stopped, the setting is turned off or the daemon shuts down; `-w` makes it end
by itself if the daemon crashes or is killed. It works on battery too.

- The display still turns off, and closing the lid, "Sleep" in the Apple menu
  and an empty battery still put the Mac to sleep.
- `awake_now` says whether the Mac is being kept awake at this moment. A change
  is published as `agent_chat`/`settings`. `pmset -g assertions` shows the same
  from outside.
- Only macOS. On any other system both fields are absent, the page does not show
  the setting, and `PATCH` with `keep_awake` is refused with `400`.

### Finished and not looked at

`ChatSession.unseen` is true from the moment a chat becomes `done` or `failed`
until a person looks at it (`POST /chats/{id}/seen`), asks it something or stops
it. The daemon keeps it with the chat, so it is the same in every window and
device and is still there after a restart. Falling asleep does not change it, a
turn that was interrupted does not set it, and `updated_at_ms` does not move.
What counts as looking is the client's to say: `features/attention/seen.ts`.
While a sub-agent (or a workflow) goes on after the turn, the chat is not
finished: `unseen` comes when that is over, also when a restart of the daemon
ended it. A command in the background does not count, since a server may be
left running for good.
Agents that run in a terminal have no such mark.

### Deleting chats

A chat is deleted for good (its file, and its pictures that no other chat
shows; an agent that is alive is stopped first) in these cases and no other:

1. A person deletes it: `DELETE /chats/{id}`, from the agent tab's history.
2. A person deletes chats of removed worktrees in Settings, Chats, one or all
   of them, after a confirmation.
3. A person removes a worktree in Settings and ticks "Also delete its chats".
   The box is never ticked beforehand. Removing a worktree in any other way
   (the sidebar, the command line, an agent) keeps its chats.
4. A person has set `ChatSettings.delete_unused_days` (Settings, Chats;
   Never, 30 days, 90 days, 1 year), after being told how many chats that
   deletes now. It is `0`, never, unless it is set, also when the settings
   cannot be read.

For 4, a chat goes when it has no process (it ended or is asleep, and no
[shell command](#shell-commands) of the person's runs in it), is not in a turn, waits for nobody, and was not **used** for that many days: nothing
happened in it (`updated_at_ms`) and nobody had it open. Someone has it open
when its transcript is asked for, or when a window lists it in `POST
/open-chats`, which each window sends at its start, when its tabs change and
every five minutes. It lists what its tabs hold in every workspace and in
every repository of that daemon, on screen or not (`openChats.ts`).

The daemon looks once a day, and soon after the setting changed; but only
while windows report, and only once they have for ten minutes without a gap of
over twelve. So after a start of the daemon it waits until the windows have
said what is open, and with no window open it deletes nothing. What it deletes
is published as `removed`, like any other. A message that arrives first keeps
the chat; one that arrives after is refused with `404`.

Deleting a chat ends a shell command that runs in it. The app says so when it
asks (`commandsWarning` in `housekeeping.ts`). An agent that falls asleep does
not end one.

Claude Code keeps its own record of each conversation in the user's
`~/.claude`. The daemon never touches that.

### Going on after a usage limit

When one of the account's usage limits refuses a turn, the turn fails and the
session has `limit_stop`: `resets_at_ms`, when that limit starts over, if the
provider said so. In a chat for which a person switched it on
(`POST /chats/{id}/continue-at-reset` with `{ "on": true }`; the session's
`continue_at_reset`), the daemon then sends the agent a message by itself a
minute after that: "The usage limit has reset. Continue from where you left
off." `limit_stop.continues_at_ms` says when. The message is a `user` item like
any other. The rules, and why, are in
[ADR-016](../adr/016-a-chat-goes-on-after-a-limit-only-as-told.md);
the code is `core/src/agents/chat/limit.rs`.

- It is off in a new chat and in a copy. Switched on while a limit holds, it
  counts for that limit too. Switched off, the chat waits no longer.
- Without a time from the provider, or with one that has passed, both times are
  null and nothing is sent.
- The agent goes on with the model, effort and mode the chat has. One that was
  put to sleep meanwhile is started again, as by any message. While a
  permission request or a question waits, nothing is sent.
- Writing to the chat takes `limit_stop` away. `POST /interrupt` and
  `POST /stop` end the wait only, and so does a rewind, whose copy the person
  goes on in.
- `limit_stops` counts how often a limit has stopped the chat since a person last
  wrote to it, and stays when the chat has gone on by itself. While it is not 0
  a client holds the messages that a person queued, and sends them only when
  told to: each counts as the person writing.
- If the provider says when the limit resets only after a person stopped the
  chat, the time is shown and the chat does not wait for it.
- After three messages of this kind the chat says that it stops doing so, until
  a person writes to it or switches it on again.
- The wait is saved with the chat, as a time of day and not as a countdown: it
  goes on after a restart. The clock is looked at every 30 seconds or sooner. A
  computer that slept through the reset sends the message when it wakes, unless
  that is more than 12 hours late: then the chat says so and nothing is sent.
- That the wait is over is written to disk before the message goes out, so a
  restart does not send it twice. If it cannot be written, nothing is sent and
  it is tried again.
- A chat that waits is not deleted as unused.

### After a restart

Every chat is written to `<data dir>/agents/chats/<id>.json`: the session, the
transcript (the latest 5000 items) and the provider CLI's own id for the
conversation. A change to the session (a turn began or ended, a request is
waiting) is written at once. A change to the transcript alone, and the agent's
end, are written about 0.75 seconds later, so a stream of text is a few
writes, and an agent that dies together with the daemon is not written down as
a chat that ended. A crash or a force-quit loses at most that last moment of
the transcript. The files are the user's conversations in the app's own data
directory (readable by that account only); no line from the CLI is kept whole
and no credential is in them. `DELETE /chats/{id}` deletes the file.

When the daemon starts, before it serves anything, every saved chat is listed
again **under the same id** with its transcript, title, model, cost,
`started_at_ms`, `home`, `awaiting_worktree` and `spawned` (without the
worktrees that are gone). A client that remembers a chat's id finds it
again. Nothing is published for this. What happens next depends on how the
chat was last saved:

| Last saved as | After the restart |
|---|---|
| Agent alive, no turn running (`idle`, `done`, `failed` with `running: true`), or asleep | **Asleep**, with the status it had. No process is started; the next message starts one (see [Agents that sleep](#agents-that-sleep)). If it could not be started again, it has ended (`running: false`, `resumable: false`), and a message is refused with the reason |
| Agent alive, in a turn (`working` or `needs`) | The CLI is started again on the same conversation, in its `home` if its work moved into another worktree that is still there (Claude Code; the agent is told so with the next thing said to it), else in its `worktree`, in the mode it was in and with its `requested_model` (Claude Code: the usual arguments plus `--resume <its session id>`, `--permission-mode <mode>` and, with a model, `--model <id>`), and the turn is picked up: the cut-short turn is closed with a `result` item (`interrupted: true`), then the daemon sends the agent "The app was closed during this turn. Continue from where you left off." as a `user` item (with the note that it works in its home, if it was started there), and the chat is `working` again |
| Ended (`running: false`: stopped, exited or failed) | Listed as it was. Not started by the restart; `resumable` is worked out anew, and the next message starts it again if it is true (see [Routes](#routes)) |
| Agent alive, in a turn, but it cannot be started again | Ended (`running: false`, `failed`), with a last `error` item "This chat could not be continued after the app restarted: …" and the reason: the provider is gone or not installed, the worktree is not a directory any more, or the agent had not yet said which conversation it was in |

- In every restored chat nothing is left open: unanswered permission requests
  and questions are `cancelled` and `pending` is empty (the process that asked is gone; the
  agent asks again if it still wants to), running tool calls and sub-agents
  are `stopped` (the restart cut them off; they did not fail), and streamed
  text is closed.
- The CLI of a chat that was in a turn is started in the background, one task
  per chat, so a slow or missing CLI does not hold the daemon up. Until it is
  up the chat already shows `running: true` and `working`.
- Interrupting or stopping a chat before its CLI is up again is honoured: the
  turn is not picked up.
- A chat in which nothing was ever said has no conversation to pick up; its
  CLI is simply started anew by the first message.
- If the CLI itself refuses to resume (Claude Code no longer has the
  conversation, say), it exits and the chat ends the usual way, with the
  CLI's error output in an `error` item.
- A chat that could not be continued stays ended; the restart does not try
  again. A message can, as long as the chat is `resumable`.
- A chat's file is written again at the start only if restoring changed the
  chat (something was left open, or `running`, `asleep` or `resumable` is not
  what was saved).
- `seq` goes on from where it was plus 100 000, so every event after a restart
  is newer than anything a client saw before it. A client that kept a
  transcript across the restart sees a skipped `seq` and fetches again.
- A saved file that cannot be read (damaged, another version, not named after
  its chat) is logged and skipped; the other chats still come back. A chat
  saved before there was a `requested_model` has none.
- When the daemon is told to stop, `Core::quit()` does all of what follows in
  3 seconds at most. A chat whose lock is held by a start that hangs, or a disk
  that hangs, delays neither the other chats' leaving nor the terminals, and
  when the time is up the process ends without them. A chat that was just being
  carried on, and whose agent is not started any more, stays cut off: the next
  daemon continues it. First `Core::shutdown()` calls
  `chat::Service::shutdown()`, which writes what is pending and then writes
  nothing more, so the agents dying with the daemon are not recorded as chats
  ending. From then on it announces nothing and starts no agent, or a client
  would take the end of a turn for the time to send its next message.
  `Core::quit()` then waits until the agents have left and the commands started
  from chats are over. An agent that is asked to leave ends
  its own commands, but it needs a moment for that: Claude Code 2.1.352 took
  0.1 to 0.2 s, and 1.6 s with a command that ignored the polite signals. One
  that has not left after 2 s is killed, and what it was running with it: the
  agent is held still (SIGSTOP) and looked at just before, so that its newest
  command is known too.
  Gone at once, the daemon left the command running, and after the restart the
  agent, told to continue, ran it a second time beside the first. Without that call (a crash, `kill -9`) the last write decides, which
  says the same thing unless the daemon saw the
  agent die in its own last moment.

### Types

    ChatSession {
      id, provider,
      worktree,        // where the agent was started: the listed path of that worktree
      home,            // the one worktree whose workspace the chat belongs to
      awaiting_worktree, // started with make_worktree and has no worktree of its own yet
      title,
      status,          // "idle" | "working" | "needs" | "done" | "failed"
      running,         // the agent's process is alive and can take a message
      model,           // e.g. "claude-fable-5-2"; null until the agent says
      requested_model, // the model asked for, e.g. "fable"; null for the CLI's default
      cost_usd,        // total so far, as the agent reports it; null if unknown
      mode,            // "auto" | "ask" | "accept_edits" | "plan"; null if the provider has no modes
      pending,         // PendingPermission[]: unanswered requests, oldest first
      subagents,       // SubagentSummary[]: every sub-agent started, oldest first
      spawned,         // string[]: paths of the worktrees this agent created or was handed
      started_at_ms, updated_at_ms,
      seq,             // number of this session's last event (see Events)
      resumable,       // an ended chat that the next message starts again
      asleep?,         // its idle agent was shut down; it did not end
      questions?,      // PendingQuestion[]: unanswered questions, oldest first
      activity?,       // ChatActivity: thinking or compacting, right now
      context?,        // ContextUsage: how full the context window is
      limits?,         // RateLimit[]: the account's usage limits
      limit_stops?,    // how often one has since a person last wrote; missing: 0
      holds?,          // true: the agent holds a message sent with a queue_id during a turn
      limit_stop?,     // LimitStop: a usage limit refused the last turn
      continue_at_reset?, // true: it goes on by itself when such a limit has reset
      other_mode?,     // the agent's mode when it is none of the four, e.g. "bypassPermissions"
      never_asks?,     // true: the person's own settings have the agent act without asking
      still_working?,  // true while a sub-agent goes on after the turn, and /interrupt ends it
      pull_step?,      // { kind: "checks" | "merging" | "monitoring", number?, checks? }: a command of the
                       // agent's waits for a pull request's checks, or merges one (see "Waiting for
                       // checks"), or the chat was asked to monitor one ("Monitoring a pull request")
      effort?,         // the effort level asked for; absent for the CLI's default
      effort_in_use?,  // the level the agent says it works at
      mcp_servers?,    // McpServer[]: of the running agent; absent when it has none
      can_fork?,       // true: POST /chats/{id}/fork works for this provider
      rewindable_from?, // id of the first user item the chat can be rewound to
      forked_from?     // ChatForkedFrom: the chat this one is a copy of
    }
    McpServer { name, status, scope?, tools?, error? }
      status: "connected" | "connecting" | "failed" | "needs_sign_in" | "off", or
      another word of the provider's; tools: how many, when connected
    PendingPermission { request_id, item_id, tool, kind, target, at_ms,
                        description?, detail?, suggestions? }  // as on the permission item
    PendingQuestion   { request_id, item_id, questions, at_ms }  // as on the question item
    ChatQuestion      { question, header, options, multi_select }
      header: a word or two, or null; options: { label, description }[], description may be null
    ChatActivity      { kind, tokens }
      kind: "thinking" | "compacting"; tokens: thinking tokens so far, or null
    ContextUsage      { used_tokens, max_tokens, percent }  // percent: 0 to 100
    RateLimit         { window, utilization, resets_at_ms, status }
      window: the provider's name, e.g. "five_hour", "seven_day"; utilization: 0 to 1, or null;
      status: the provider's word, e.g. "allowed", "allowed_warning", "rejected"
    LimitStop         { resets_at_ms, continues_at_ms }
      resets_at_ms: null if the provider did not say; continues_at_ms: null if it does not go on by itself
    ChatForkedFrom    { id, title, rewound }
      title: the source's when the copy was made; rewound: it ends before one of its messages
    SubagentSummary   { item_id, name, description, status } // item_id: a `subagent` or `workflow` item
    ChatCommand       { name, description, argument_hint, aliases }
      name, aliases: without the slash; argument_hint: e.g. "<model>", or null

    ChatTranscript { session: ChatSession, items: ChatItem[] }

Status, derived by the daemon:

| status | Means |
|---|---|
| `idle` | Nothing asked yet, or the last turn was interrupted or stopped |
| `working` | A turn is running: one a message started, or one the agent started by itself |
| `needs` | A turn is running and waits for a person: `pending` or `questions` is not empty |
| `done` | The last turn finished; its answer is in the transcript |
| `failed` | The last turn ended in an error, or the process died |

`model` and `requested_model` are two things. `requested_model` is what was
asked for, at the start or with `POST /model`: an `AgentModel.id`, or null.
`model` is what the agent reports, in its own words, once it has: asked for
`sonnet`, Claude Code reports `claude-sonnet-5-5`. To mark the picked model
in a menu compare `requested_model`; to show what is running use `model`.

`running` is separate from `status`: after a `done` or `failed` turn the agent
is normally still alive and takes the next message. `running: false` means the
process has gone (stopped, crashed, or left by itself); the session stays
listed until it is deleted.

`asleep` is true for a chat that has no process but did not end; see
[Agents that sleep](#agents-that-sleep). It is left out otherwise, and a daemon
from before it never sends it.

`resumable` says whether an ended chat can be continued: it is true when the
process has gone, the agent had said which conversation it was in (it does
with its first turn), its provider is installed and can pick a conversation
up (Claude Code can), the worktree is still a directory, and the CLI has not
refused to resume it before. It is false while `running` is true. The daemon
works it out when the agent ends, when it starts, and each time
`GET /chats/{id}` is read (a change is published as `session`); `GET /chats`
gives the last answer. A daemon older than this field never sends it: read a
missing `resumable` as false.

The fields marked `?` on the session are left out of the JSON when they
have nothing to say, and a daemon from before them never sends them:

- `questions`: see the `question` item below. A question is not in
  `pending`, so a client that only knows permission requests shows a chat
  that `needs` someone and no request to answer.
- `activity` is there only while a turn runs and the agent says it is
  thinking (`tokens` counts up as it thinks) or compacting the conversation.
  It is not kept over a restart. A change of `kind`, and its going away, is
  published at once; a change of `tokens` alone at most about once a second,
  so the last count seen may be a little behind.
- `turn_tokens` is what the agent has written in the turn that is running,
  so far, in tokens: the provider's own count of each answer of the turn
  that is complete, and a running count of the one being written (its
  thinking as the provider guesses it, its text and tool input at the
  characters a token that the chat's complete answers had, three until it
  has shown that). The provider's count takes the running one's place
  when the answer is complete, so the number can step back a little. The
  turn's `result` item has the final count. Absent when no turn runs, over
  a restart, and for a provider that does not say (Codex). A change of it
  alone is published as a change of an activity's `tokens` is.
- `context` is the provider's own count of how full the context window is,
  asked for after every turn: it is as of the end of the last turn, and
  arrives a moment after that turn's `result` item.
- `limits` has one entry for each usage window the provider has reported,
  each as last reported (at most 8). They are the account's, not the
  chat's: every chat of the same account says the same.
- `other_mode`: the agent can be in a mode this app does not offer, because
  of the user's own settings or a slash command. `mode` then keeps the last
  of the four it was in, which is no longer true, and `other_mode` names
  the real one in the provider's word. It goes away when the agent is in
  one of the four again (`POST /mode` gets it there).
- `can_fork`, `rewindable_from` and `forked_from`: see
  [Forking and rewinding](#forking-and-rewinding).

Every item has `id` (unique within the session, never changes; an item is
updated in place), `at_ms`, and `type` with these fields. A field marked `?`
is left out of the JSON when it has nothing to say (read a missing one as
null, an empty list or false); a daemon from before the field never sends it:

| type | Fields | Notes |
|---|---|---|
| `user` | `text`, `images?`, `queue_id?` | A message a person sent. `queue_id`: the one it was sent with, if any ("A message during a turn"). `images`: `{ path, name, media_type, width, height }[]`, its pictures; absent when there are none, and `text` is then never empty. Draw one with `GET /api/fs/image` (its folder as `root`, its file name as `path`); the file can be gone |
| `assistant` | `text`, `streaming`, `subagent` | The agent's text, or a sub-agent's. While `streaming` is true more arrives as `delta` events |
| `tool` | `tool`, `kind`, `target`, `description`, `status`, `added`, `removed`, `subagent`, `summary`?, `output`?, `diff`?, `diff_truncated`?, `background`? | One tool call |
| `subagent` | `name`, `description`, `prompt`, `status`, `background`?, `activity`?, `tool_uses`?, `tokens`?, `duration_ms`?, `result`?, `subagent`?, `started_at_ms`? | A sub-agent the agent started. `name` is its type, e.g. `Explore`; `prompt` is the task as the agent wrote it |
| `workflow` | `name`, `description`, `status`, `started_at_ms`?, `phases`, `agents`, `agents_omitted`?, `tool_uses`?, `tokens`?, `duration_ms`?, `error`? | A script of the agent's that runs many agents, in phases |
| `permission` | `request_id`, `tool`, `kind`, `target`, `calls`?, `status`, `description`?, `detail`?, `suggestions`? | The agent asks to be allowed a tool call. `calls`: the `tool` items it is about, by id. Codex names them, because its request has the shell around a command and one request can be for several files; not for a request to use the network that does not say for which command. Without them it is the nearest call of the same tool and target |
| `result` | `ok`, `interrupted`, `error`, `duration_ms`, `cost_usd`?, `output_tokens`?, `num_turns`? | The end of a turn |
| `error` | `message` | The agent's process died or could not go on |
| `notice` | `text`, `level` | Something the harness or one of its hooks says to the person |
| `shell` | `command`, `cwd`, `main_worktree?`, `status`, `exit_code?`, `output?`, `duration_ms?` | A shell command the person ran, see [Shell commands](#shell-commands) |
| `question` | `request_id`, `questions`, `answers`, `status` | The agent asks the person to choose |

- `tool` is the provider's own name for the tool (`Bash`, `Edit`,
  `mcp__server__tool`). `kind` says what it does, so the UI chooses the words:

  | kind | `target` | Claude Code tools |
  |---|---|---|
  | `read` | file path | `Read` |
  | `edit` | file path | `Edit`, `MultiEdit`, `NotebookEdit` |
  | `write` | file path | `Write` |
  | `command` | the shell command | `Bash` |
  | `search` | pattern or query | `Grep`, `Glob`, `WebSearch` |
  | `fetch` | URL | `WebFetch` |
  | `other` | null | everything else: show `tool` |

  A path inside the worktree is relative to it (`lib/auth.ts`); any other path
  is absolute. `target` is cut at 2000 characters.
- `description` on a `tool` item is what the call is for in the agent's own
  words ("Run the unit tests"), when the provider gives one: Claude Code does
  for `Bash`. Null otherwise, and absent from a transcript saved before the
  field existed (read it as null). It is cut at 2000 characters. A
  `permission` item has a `description` of its own, see below.
- Tool and sub-agent `status`: `running`, `done`, `failed` (it reported an
  error, or the agent died first), `denied` (a person or a permission rule
  refused it; it did not run) or `stopped` (it was cut short while it ran,
  and not by an error: the user interrupted the turn or stopped the chat, or
  the app restarted). A call that ends in an error after the user asked for
  the interrupt or the stop is `stopped` too. A daemon older than `stopped`
  says `failed` for all of these, and a transcript it saved keeps saying so.
- `added` and `removed` are line counts, set when an `edit` or `write` is
  `done` (a new file counts every line as added). Null otherwise. For a
  sub-agent's own edit the provider may not say what changed; the counts are
  then worked out from what the call asked for (the text it replaces and
  what it puts there), and `removed` is null for a file written whole.
- `summary` is one line more about the call than `target` says, at most 200
  characters: the lines a read asked for (`lines 10-59`, `from line 7`,
  `pages 1-5`), where a search looks (`in src, *.ts`), and for a tool of
  kind `other`, whose `target` is null, the gist of its input: a skill's
  name, a query, the first question asked, else the field that most often
  says it (`description`, `title`, `name`, `query`, `prompt`, …), else the
  input's first text field, else the input as compact JSON. Show it beside
  the target, or beside the tool's name when there is no target.
- `output` is what the call printed or answered, set when it ends: a
  command's output (and its error output after it), a search's hits, a
  fetched page's summary, and for any call that `failed` or was `denied`
  what it said about that. At most about 8 KiB: of a longer one the start
  and the end are kept, on whole lines where that costs little, with one
  line between them, `[… 120 lines not shown …]` (or `[… 9000 bytes not
  shown …]`). Not kept: a read's text (the file itself), an edit's or a
  write's "updated" (the `diff` says more), and a command that printed
  nothing.
- `diff` is what an `edit` or a `write` changed, as `DiffHunk[]`, set when it
  is `done`:

      DiffHunk { old_start, new_start, lines }
        old_start, new_start: line the hunk starts at, before and after,
                              from 1; 0 when not known
        lines: each with its sign first: " " unchanged, "-" removed, "+" added

  A new file is one hunk of `+` lines (`old_start` 0, `new_start` 1). A diff
  is cut to 20 hunks, 200 lines and 16 KiB, and each line to 400 characters;
  `diff_truncated: true` says it was. `added` and `removed` still count the
  whole change. For a sub-agent's own edit the hunks are worked out from
  what the call asked for, with 0 for both line numbers.
- A chat keeps at most 4 MiB of such detail (`output`, `diff`, a request's
  `detail`). Past that the oldest items lose theirs: the rows stay, what was
  behind them is gone the next time the transcript is fetched. No event says
  so. A request that is still `pending` keeps its own.
- `subagent` on a `tool` item is the `id` of the `subagent` item that made the
  call; null when the agent itself made it.
- `subagent` on an `assistant` item is the `id` of the `subagent` item that
  said it; null (absent in a transcript saved before the field existed) when
  the agent itself did. A sub-agent's text is no part of the conversation: a
  client leaves it out of the chat and shows it with that sub-agent. It comes
  whole, a block at a time (`streaming` is false, no `delta` events), and
  only while the `subagent` item is still kept. `prompt` and each such text
  are cut at 20000 characters.
- `background` on a `tool` item is true for a command the agent left running
  in the background. The agent gets its answer at once and goes on; the item
  stays `running`, also after the turn has ended, until the command ends,
  and then takes `done`, `failed` or `stopped` and, as `output`, the
  provider's one line on how it went ("Background command "…" completed
  (exit code 0)"). What the command printed is not there: the agent reads it
  from a file. Stopping the chat, or a restart, ends it as `stopped`.
- On a `subagent` item: `background` is true when the agent does not wait
  for it. While it runs, `activity` is what it is doing now in the
  provider's words ("Running List directory contents"; the latest only, at
  most 200 characters, gone once it has ended), and `tool_uses`, `tokens`
  and `duration_ms` are what it has made, used and taken so far; they are
  final once it has ended. `result` is its final report to the agent, set
  when it is `done` (at most 20000 characters; it counts towards the chat's
  4 MiB of detail and can be dropped like a tool's `output`). `subagent` is
  the id of the `subagent` item that started it, for a sub-agent started by
  a sub-agent; absent when the agent itself did. The session's `subagents`
  list has every one of them, flat, and the workflows too.
  `started_at_ms` is when the provider said that it began: a `running` one
  without it still waits to (or comes from a daemon older than the field).
- A `workflow` item runs in the background: it stays `running` after the turn
  has ended, until the provider reports its end. `phases` is `{ index, title
  }[]`, every phase the script names. `agents` is what the script has started
  or asked for so far, at most 200 (`agents_omitted` counts the others): how
  many there will be nobody knows. Each is `{ index, id?, label, status, phase?,
  model?, prompt?, tool?, activity?, started_at_ms?, tool_uses?, tokens?,
  duration_ms?, result?, error? }`. `phase` is the `index` of its phase.
  `status` is `waiting` (for a free place), `running`, `done`, `failed` or
  `stopped` (cut short with the workflow). `tool` and `activity` are the tool
  it used last and on what, while it runs. `prompt`, `result` and `error` are
  how these begin, on one line of at most 240 characters; they count towards
  the 4 MiB of detail. The numbers are the provider's: one that is absent was
  not reported, so a client shows none. `id` is the provider's own id for it:
  with one, what the agent said and called can be
  [asked for](#the-transcript-of-an-agent-in-a-workflow). It is not in the
  chat's transcript.
- A permission request or question outlives a turn while a sub-agent goes on
  after it, since it may be that sub-agent's. The chat stays `needs` until it is
  answered, the CLI withdraws it, or the chat is interrupted. An interrupt then
  stops that sub-agent and all else in the background, and the chat is `idle`.
  Recorded with Claude Code 2.1.352: between turns the CLI answers an interrupt
  with `control_cancel_request` and a `stopped` `task_notification`, and prints
  no `result`. So the daemon does not wait for one.
- What was left in the background (`background` on a `tool` or `subagent`, and
  every `workflow`) goes on when a turn fails, and ends with an interrupt:
  Claude Code stops it then (recorded).
- Permission `status`: `pending`, `allowed`, `denied`, or `cancelled` (the
  agent withdrew the request: the turn was interrupted or the agent ended).
  A permission item follows the `tool` item it is about, with the same
  `tool`, `kind` and `target`. "Codex wants to run a command" is
  `kind: "command"`; the command is `target`.
- `description` on a `permission` item is the provider's own line on the
  request, at most 500 characters. Claude Code gives a command's
  description ("Create file x1") and, for an edit, only the file's name.
- `detail` is what exactly is asked, where `target` does not say it all:

  | `detail.type` | Fields | For |
  |---|---|---|
  | `diff` | `path`, `hunks` (`DiffHunk[]`), `truncated`? | An edit: the text it replaces and what it puts there, with up to 3 unchanged lines around. The line numbers are 0: the agent does not say where in the file |
  | `content` | `path`, `text`, `truncated`? | A file written whole. At most 8 KiB of it |
  | `plan` | `text`, `truncated`? | The plan the agent wants to carry out (Claude Code's `ExitPlanMode`), Markdown. At most 24 KiB |
  | `command` | `text`, `truncated`? | A command longer than `target` holds, or one with `notes`, whole. At most 16 KiB |
  | `json` | `text`, `truncated`? | Any other tool: its input as indented JSON. At most 4 KiB |

  Each also has `notes`? (`{ text, warning? }[]`): what else the call has that
  is not shown otherwise. Above all that a command runs outside the sandbox;
  also that it runs in the background or how long it may, that an edit changes
  every place with its text, and any field the daemon does not know, as
  "`name`: value". `warning`: the request allows more than it seems to. Show
  them wherever the request can be allowed. At most 2 KiB; more of them sets
  `truncated`.

  Absent for a command that fits in `target` and has no `notes`, for a read,
  and for a call with no input. A client that does not know a `type` shows the target only.
- `suggestions` are the ways to allow the request and not be asked again in
  this chat: `{ id, label }[]`, at most 8. `label` is the daemon's wording
  for a button ("Always allow `npm test *` in this chat", "Always allow
  edits in this chat", "Always allow access to `/path` in this chat"). Send
  the `id` as `suggestion` with `allow`. They are only of use while the
  request is `pending`. Which are offered is the provider's choice; see
  [Providers](#providers). `label` is never cut: one that a button cannot show
  whole is not offered (over 1000 characters or 10 lines, an empty line, or a
  character that does not show, `core/src/unseen.rs`).
- `result`: `ok` false with `interrupted` true is an interrupted turn (`error`
  null); `ok` false otherwise carries the reason in `error`, for example that
  the CLI is not signed in. `duration_ms` is the provider's own figure.
  `cost_usd` is what this turn alone cost (the session's `cost_usd` is the
  total): the provider's figure for the turn where it gives one, else what
  the total grew by; absent when neither is known, as for the first turn
  after the agent was started again. `output_tokens` is what the agent wrote
  in the turn and `num_turns` how many steps it took, roughly one for each
  answer or round of tool calls (0 for a turn that asked nothing of the
  model, such as `/compact`).
- `question`: one to a few questions asked together (at most 8, each with at
  most 20 options; a question is cut at 1000 characters, a `header` at 100,
  a label at 200, an option's `description` at 1000). `status` is `pending`,
  `answered`, or `cancelled` (dismissed, or the turn was interrupted or the
  agent ended first). `answers` is empty until it is `answered`, then has
  for each question's text the list of what was chosen or said:
  `{ "Which colour?": ["blue"], "Which toppings?": ["ham", "cheese"] }`. The
  call itself has no `tool` item. A person may answer in their own words
  instead of a label. A question that is `pending` is still there when the
  transcript is fetched again (a window reloaded, another window), and is
  `cancelled` when the daemon restarts: the agent is told to go on, and asks
  again if it still wants to know.
- `error` items are written by the daemon: "Claude Code stopped unexpectedly
  (exit code 3). It said: …" with the end of the CLI's error output. What the
  CLI was running (a shell command, an MCP server) is ended then: while it
  works, the daemon looks once a second at what its process has started
  (`agents/chat/leftovers.rs`, macOS and Linux). A command that started less
  than a second before the crash can be missed.
- `notice`: plain text, cut at 2000 characters. `level` is `info` or
  `warning` (something was stopped: a hook blocked the prompt). The daemon
  writes one itself, "Claude Code ended the session.", when the CLI exits
  with code 0 between turns and nobody stopped it. A daemon
  older than this item never sends it; a saved transcript without any reads
  as before.
- `shell`: a command the person ran, `{ command, cwd, main_worktree?, status,
  exit_code?, output?, duration_ms? }`. `status` is `running`, `done` (exit
  code 0), `failed` or `stopped` (by the person, or by the app closing).
  `exit_code` is absent while it runs and when it was stopped; a command that
  a signal ended has 128 and the signal's number. `output` has no escape
  codes, and counts towards the chat's 4 MiB of detail. See
  [Shell commands](#shell-commands).

### Events

Topic `agent_chat`, on `GET /api/events` like every other event.

| kind | payload | Means |
|---|---|---|
| `settings` | `ChatSettings` | How the daemon looks after chats was changed. Not about one chat: it has no `seq` |
| `session` | the whole `ChatSession` | Started, or something in it changed: status, `running`, `asleep`, `still_working`, `pull_step`, `pending`, `questions`, `subagents`, `spawned`, `home`, `awaiting_worktree`, `model`, `requested_model`, `mode`, `other_mode`, `cost_usd`, `activity`, `turn_tokens`, `context`, `limits` |
| `item` | `{ session_id, seq, item }` | An item was added, or replaced (same `item.id`) |
| `delta` | `{ session_id, seq, item_id, text }` | Append `text` to the `assistant` item `item_id` |
| `removed` | `{ id }` | The chat was deleted |

Each `session`, `item` and `delta` event of a session carries the next `seq`
of that session: 1, 2, 3, … with no gaps (but for one jump when the daemon
restarts, see [After a restart](#after-a-restart)). That makes a transcript easy to keep
exact:

1. Subscribe, and hold on to events for the chat.
2. `GET /chats/{id}`. It includes everything up to `session.seq`.
3. Apply the held and later events whose `seq` is greater; drop the others.
4. If a `seq` skips a number (events can be dropped on a slow connection), or
   the stream reconnects (`connection`/`open`), fetch again.

A permission request reaches every window as a `session` event with status
`needs` and the request in `pending`, plus the `permission` item. Listing
"what needs me" across worktrees needs only `GET /chats` and `session` events.
A question does the same with `questions` and a `question` item.

While the agent thinks, its token count changes many times a second. A
`session` event for a change of `activity.tokens` alone is published at most
about once a second, so these do not flood the stream; every other change,
the start and the end of the activity included, is published at once. A
sub-agent's progress (`activity`, `tool_uses`, `tokens`) comes as `item`
events for its `subagent` item, as often as the provider reports it: a few
times while it works. A `workflow` item comes the same way, whole each time.

Chats do not publish on topic `agents`, and do not use a terminal.

### TypeScript client

`packages/ui/src/features/agents/chat.ts` has the types above and:

| Export | Does |
|---|---|
| `providerSupportsChat(provider)` | `provider.chat === true`; otherwise use `startSession` (terminal) |
| `fetchChats()`, `startChat(request)`, `fetchChat(id)` | The `GET`/`POST` routes |
| `adoptWorktree(id, path)` | `POST /chats/{id}/worktrees`: the chat is handed a worktree made for its work |
| `sendChatMessage(id, text)`, `interruptChat(id)`, `stopChat(id)`, `removeChat(id)` | The action routes |
| `runShell(id, command)`, `stopShell(id, itemId)` | Runs a shell command of the person's in the chat's worktree; ends it |
| `forkChat(id, beforeItem?)` | `POST /chats/{id}/fork`; answers with the copy's `ChatSession`. A view uses `copyChat` (`fork.ts`), which also puts the copy in the lists |
| `renameChat(id, title)` | `POST /chats/{id}/title`; answers with the `ChatSession` |
| `answerPermission(id, requestId, "allow" \| "deny", message?, suggestion?)` | Answers a request. `suggestion`: with `"allow"`, a suggestion's `id`, to not be asked the same again in this chat |
| `answerQuestion(id, requestId, answers)` | Answers a question: `answers` is `{ [question text]: label \| label[] }`, one entry for every question |
| `dismissQuestion(id, requestId)` | Leaves a question unanswered; the agent goes on without it |
| `fetchChatCommands(provider, worktree)` | `GET /commands`; `[]` from a daemon that has no such route yet |
| `watchChat(id, onChange, onError?)` | Keeps one transcript current (steps 1 to 4 above); `onChange(null)` when it is removed. A fetch that fails with anything but `not_found` is tried again after 0.5s, 1s, 2s … up to every 15s, and at most 2000 events are kept while it waits. Returns a stop function |
| `watchChats(onChange, onError?)` | Keeps the session list current, without transcripts. However many watch, the window makes one request and keeps one list. A request that fails leaves the list as it was, with events still applied, and is made again after 1 s, 2 s, 4 s… (at most 30 s; not after a `404`). Returns a stop function |
| `knownChats()`, `forgetChat(id)` | The list as far as it is known (null: not yet), for code with no watcher of its own; and dropping a chat whose own route answered `not_found`, so the next event does not bring it back |
| `applyChatEvent(transcript, event)`, `applyChatListEvent(sessions, event)` | The pure reducers the watchers use |
| `CHAT_TOPIC` | `"agent_chat"` |

`housekeeping.ts` beside it has `chatAlive(chat)` (`running` or `asleep`: ask
this, not `running`, to tell whether a chat ended), `noteTyping(chat)`,
`fetchChatSettings()` (null on a daemon that has none) and
`updateChatSettings(patch)`, `fetchChatCleanup(days)` and `deleteChats(ids)`
(for good: ask first).

### Providers

| Provider | `chat` | Why |
|---|---|---|
| Claude Code | yes | `claude -p --input-format stream-json --output-format stream-json --verbose --include-partial-messages --permission-prompt-tool stdio` |
| Codex | yes | `codex app-server`, JSON-RPC over standard input and output ([ADR-017](../adr/017-codex-chats-through-app-server.md)). Marked experimental by the CLI, so it also still runs in a terminal: Settings → Chats has the choice |
| Antigravity | yes | `agy acp`, the Agent Client Protocol over standard input and output ([ADR-020](../adr/020-antigravity-chats-through-acp.md)). It also still runs in a terminal: Settings → Chats has the choice |
| opencode | no | It speaks the same protocol, but its `execute` tool ran code without asking (2.5.1) |
| Gemini CLI | no | Not looked at |
| Your own providers | no | Nothing says which dialect they speak |

Checked by running Claude Code 2.1.352 through a daemon, signed in: a turn
with streamed text; a `Write` that asked for permission and was allowed (the
file appeared, `+2 −0`); a `Bash` command that was denied (it did not run, the
agent said so and the turn ended `done`); a `sleep 30` interrupted while
running (ended in 0.3 s, status `idle`); an `Explore` sub-agent with its tool
call; stop (0.4 s). `--permission-prompt-tool` is not listed in `claude
--help` but is accepted, and is what makes the CLI ask instead of refusing.

Pictures, checked with Claude Code 2.1.352 and Haiku through a daemon: a
`user` line whose `content` is `{ type: "image", source: { type: "base64",
media_type, data } }` blocks and then the text. The number drawn in a picture
was read back when it was sent with the first message, with a later one, on
its own, and after a daemon restart; after the restart the agent also still
knew the pictures from before it. The CLI makes a picture over the API's
limits smaller by itself (a 9000 pixel wide one and a 9 MB one were both
answered); the daemon's limits are there for a provider that does not.

What a Claude Code chat does and does not do:

- It runs with the user's own Claude Code settings in that worktree:
  permission rules, hooks, MCP servers, `CLAUDE.md`, default model. A tool
  call those rules already allow runs without a request (seen with a plain
  `echo`). One they forbid should show as `denied` without a request; that
  was not exercised.
- **Slash commands work**, typed as a message (see
  [Slash commands](#slash-commands)). The ones that open a screen in the
  terminal print text instead, or say they are not available here.
- **No terminal UI features**: the model is picked through the API instead
  of the CLI's own picker (`/model <name>` works too).
- **Questions to the person** (`AskUserQuestion`) are asked in a card of the
  chat view (see "The agent tab"). The switch is the constant
  `ASK_USER_QUESTION_ENABLED` in `crates/core/src/agents/chat/claude.rs`:
  set to `false`, the CLI is started with `--disallowed-tools
  AskUserQuestion` and the agent asks in plain text. A question nobody can
  answer would hang the turn, so it is on only because the card is there.
  Checked with Claude Code 2.1.352: the
  question arrives as a `can_use_tool` request for `AskUserQuestion` with
  `input.questions` (`question`, `header`, `options` of `label` and
  `description`, `multiSelect`) and `requires_user_interaction: true`. The
  answer is `allow` with `updatedInput`: the same input plus `answers`, an
  object from each question's text to the label, as a string, or to a list
  of labels for a `multiSelect` question (the CLI then told the agent
  `"Which toppings?"="ham,cheese"`). An answer in the person's own words
  goes the same way, alone or in the list: the CLI passed on
  `"Which colour?"="teal, please"` and the agent took it. Dismissing answers
  `deny` with a `message`: the agent got it as the call's failed result,
  said that there was no answer, and the turn ended well. The daemon shows
  the question as a `question` item and makes no `tool` item for the call.
- **Changing the model** was checked against Claude Code 2.1.352, without a
  turn (so nothing was asked of a model): after `initialize`, a `set_model`
  request with `"model": "sonnet"` was answered `success` with
  `response.model: "claude-sonnet-5-5"`; one with no `model`, with
  `"model": null` and with `"model": "default"` each went back to the default
  model; one with a model that does not exist was answered `error` ("Model
  '…' not found") and the process went on. Through a daemon: a chat started
  with `model: "sonnet"` and no prompt, `POST /model` with `haiku` (the
  session's `model` became `claude-haiku-5-5`), with an unknown model
  (`requested_model` went back to `haiku`) and with null (`model` became the
  default's). In the middle of a turn, with the real CLI and a real model
  (2.1.352): a turn started on `haiku` called `Bash` (`sleep 5`); `set_model`
  with `sonnet`, sent while the command ran, was answered `success` at once,
  and the turn's next request, the answer after the command, came from
  `claude-sonnet-5-5` (the `result` line's `modelUsage` named both). `--model`
  together with `--resume` was not exercised with the real CLI.
- **What hooks and the harness say to the person** becomes a `notice` item.
  Seen from Claude Code 2.1.352, with hooks set up for it:
  - a `system`/`informational` line (`content`, `level`): a hook's
    `systemMessage` ("Stop says: …", "UserPromptSubmit says: …") and a prompt
    a hook blocked (`level: "warning"`);
  - a `system`/`hook_response` line, which the CLI prints for `SessionStart`
    hooks. Its `output` is what the hook printed: a JSON object, then perhaps
    context for the agent (SageOx prints both). Only the object's
    `systemMessage` is read; the rest is for the agent and is not kept or
    shown. A start hook runs again each time the chat is carried on in a new
    process, so its message is shown once per chat;
  - a `system`/`compact_boundary` line: "The conversation was compacted to
    make room: from 182,000 tokens to 9,400." (or "… compacted, as asked: …"
    after `/compact`), from its `compact_metadata`: `trigger` (`manual` or
    not), `pre_tokens` and `post_tokens`. Seen for `/compact`; the line of a
    compaction the CLI starts by itself was not recorded.

  A tool call a hook refused is a `denied` tool item, as before. What a hook
  adds for the agent (`additionalContext`, plain output) is never shown.
- **Tool output and diffs** (checked with Claude Code 2.1.352, from recorded
  runs): a tool's result is a `user` line with a `tool_result` block and,
  for the agent's own calls, a `tool_use_result` beside it. `Bash` gives
  `stdout` and `stderr` there (a failed one gives only a string, and the
  block's text has the output); `Edit` gives `structuredPatch`
  (`oldStart`, `newStart`, `lines`); a `Write` that created a file gives
  `type: "create"`, its `content` and an empty patch. A sub-agent's own
  calls come with the block only, no `tool_use_result`: their output is the
  block's text, and their diff is worked out from the call's input. Only the
  fields named here are read.
- **What a permission request asks** (same check): the `can_use_tool`
  request carries the tool's `input`, a `description`, and
  `permission_suggestions`, the CLI's own "don't ask again" offers. Seen:
  `addRules` (a rule such as `Bash` / `touch x1 *`, with `destination:
  "localSettings"`), `addDirectories` and `setMode` (`acceptEdits`), the last
  two with `destination: "session"`. The daemon offers these three kinds and
  nothing else, and always sends the chosen one back, in `updatedPermissions`
  of the `allow` answer, with `destination: "session"`: a rule the CLI would
  have written to `.claude/settings.local.json` holds for the conversation
  only. Checked with the real CLI: after allowing `touch x1` with its
  `addRules` entry rewritten to `session`, a second `touch x1` ran without a
  request; after a `setMode` entry, the CLI said `permissionMode:
  "acceptEdits"` (the session's `mode` follows) and an `Edit` and a `Write`
  ran without a request. A rule that allows also covers a command with
  `dangerouslyDisableSandbox: true`, without a request (documented, and seen
  with 2.1.352); see "Leaving the sandbox" below. For a request that is itself
  outside the sandbox, or has a field the daemon does not know, no suggestion
  is offered. `addDirectories` was not sent back in any run. A
  `setMode` to a mode the app does not have (`bypassPermissions`, `dontAsk`),
  to `default` or to `plan`, a rule that denies, and any kind not named here
  are not offered. `ExitPlanMode` asks with the plan in `input.plan` and no
  suggestions.
- **Leaving the sandbox is always asked about.** The CLI lets a command with
  `dangerouslyDisableSandbox: true` run without a request when a rule allows
  the command, in accept-edits mode when it only touches files in the folder,
  and in auto mode. So the daemon gives every process it starts a rule to ask
  about `Bash(dangerouslyDisableSandbox:true)`, right after `initialize`, with
  an `apply_flag_settings` request. It wins over all of these. It is not
  written anywhere, ends with the process and leaves the person's own settings
  and `--settings` flag as they are. Checked with 2.1.352 and a stand-in API:
  in all four modes, at the start, after a resume and a fork, and after a
  change of mode or effort. If the CLI refuses the rule, or its
  first message comes before an answer about it, the chat says so.
  Agents in a terminal are not given it.
- **One turn at a time.** A message sent during a turn is refused, unless
  it has a `queue_id` and the CLI holds messages ("A message during a turn"
  above): a `user` line written to the CLI during a turn is read after the
  tool call that runs. The line carries a `uuid` the daemon makes for it, new each time
  the message is given to the CLI; the
  CLI's `command_lifecycle` lines (`queued`, `started`, `cancelled`) say
  what becomes of it, and `cancel_async_message` takes it back.
- **Thinking is not in the transcript**: the CLI sent it empty. That it is
  thinking is the session's `activity`: from the `content_block_start` of a
  `thinking` block in the agent's own stream to the next block or stop, with
  the count from the `system`/`thinking_tokens` lines (`estimated_tokens`)
  the CLI prints meanwhile. Those lines do not say whose thinking they
  count, so one outside such a block (a sub-agent's) is not read.
- **What a turn has written** (`turn_tokens`, `Written` in `claude.rs`): an
  answer's `message_delta` has `usage.output_tokens`, thinking included, and
  those of a turn add up to its `result`'s. Until an answer has one it is
  counted as it comes: the `thinking_tokens` of its thinking blocks, and the
  characters of its text and tool input. Those are three to a token (1,684
  characters of prose were 578 tokens) until the chat's own complete answers
  have shown their rate: the characters they had, and their `output_tokens`
  less `output_tokens_details.thinking_tokens`, once that is 100 tokens and
  between two and six characters a token. The rate is the chat's, and is
  kept from turn to turn. The
  `output_tokens` of `message_start` and of `assistant` lines is a
  placeholder and is not read, nor is a sub-agent's stream.
- **A line has a limit.** What the CLI prints is read line by line, for every
  provider. A line of more than 64 MB is skipped and the chat says so; the next
  line is read as usual. If its start says that it ended the turn, the turn is
  over (`ChatCodec::decode_cut`). A request of Codex in such a line is refused, and
  so is one that waits for a change of files when the line changes that.
  Without a limit, one line that never ended took all the memory of the daemon.
  Real lines can be long: they hold the pictures and documents that tools
  return.
- **Compacting** is `activity` too: from a `system`/`status` line with
  `status: "compacting"` to the next `status` line that says otherwise
  (recorded: `status: null, compact_result: "success"`). A `status` line
  that only names the mode has no `status` field and changes nothing.
- **Usage** (checked with Claude Code 2.1.352, from recorded runs):
  - A `result` line has `total_cost_usd` (the session's total, also across
    a resume), `num_turns`, `usage.output_tokens` and
    `model_usage_since_last_result`, an object by model with `costUSD`: the
    turn's cost is the sum of those. Without that object it is the
    difference of two totals.
  - After every `result` the daemon sends a `get_context_usage` control
    request and reads `totalTokens`, `maxTokens` and `percentage` from the
    answer (recorded: 21778, 400000, 5) into `context`. The window a
    `result` line names for a model (`modelUsage.*.contextWindow`, 1000000
    in the same run) is not the one in use, so it is not read.
  - A `rate_limit_event` line has `rate_limit_info.unifiedWindows`, an
    object by window (`seven_day`) with `utilization` (0 to 1), `resetsAt`
    (seconds) and `status`. Those become `limits`. The line's own `status`,
    `resetsAt` and `errorCode` are of the limit that decided over the
    request. A turn was stopped by a limit when its `result` is an error and
    the agent's last `assistant` line has `error: "rate_limit"`; it resets at
    that `resetsAt` if that `status` is `rejected`. Not with
    `credits_required`: then only buying more helps. Nothing else of that
    line, of the context answer or of a `get_usage` answer is read or kept:
    they describe the account.
- **A mode the app does not have**: a `permissionMode` that is none of
  `auto`, `default`, `acceptEdits` and `plan` (`bypassPermissions`,
  `dontAsk`) becomes the session's `other_mode`, cut to letters, digits, `_`
  and `-`. Not seen from the real CLI in a recorded run: the app never asks
  for such a mode.
- **A request the app does not know**: any `control_request` other than
  `can_use_tool` is answered with an error, so that the CLI does not wait,
  and the person is told once per kind in a `warning` notice: "The agent
  asked the app for something it cannot do here (`<subtype>`). The request
  was refused."
- **Sub-agents** are known by their type (`Explore`), the task description
  the agent gave them and the task itself (the `prompt` of the `Agent` call).
  What a sub-agent says is the `text` blocks of the `assistant` lines whose
  `parent_tool_use_id` is its call; its `stream_event` lines are not read.
  Its task lines (recorded with Claude Code 2.1.352) are read by the
  `tool_use_id` of its call: `system`/`task_started` (`is_backgrounded`),
  `task_progress` (`description`: what it is doing; `usage` with
  `total_tokens`, `tool_uses`, `duration_ms`) and `task_notification`
  (`status`, `summary`: its final report, `usage`). A sub-agent hands its
  report back with a tool of its own (`SubagentHandback`): then the report is
  in `handback_report.text` and `summary` is a note about it, not read. That
  call is no row: its `message` is the sub-agent's last text. The `summary` of
  one that was stopped is its description, not a report. `task_updated` says
  nothing that is shown. The report also comes with the call's result, in
  `tool_use_result.handbackReport.text`, or `tool_use_result.content`, with `totalTokens`, `totalToolUseCount` and
  `totalDurationMs`; the `tool_result` block has it wrapped in a note to
  the agent, which is only read when there is no other. A sub-agent started
  by a sub-agent is told by the `parent_tool_use_id` of the `assistant` line
  that starts it: that was not recorded with the real CLI.
- **Workflows** (the `Workflow` tool) are read by `chat/workflow.rs`, from
  lines recorded with Claude Code 2.1.352 that its documentation does not
  describe: every field may be missing, and an agent in a state the daemon
  does not know is left as it was. The call is answered at once with
  `status: "async_launched"`; `task_started` has `task_type:
  "local_workflow"` and `workflow_name`; each `task_progress` has the `usage`
  of the whole and either `workflow_progress` (every phase and agent) or
  `workflow_agent_tool_calls` (only counts); `task_notification` ends it.
  An agent in `state: "start"` without `startedAt` waits; `error` with
  `endedWithRun` was stopped, not failed. `transcriptDir` in the call's result
  and each agent's `agentId` say where its transcript is, which
  `chat/workflow_transcript.rs` reads
  ([ADR-018](../adr/018-a-clis-own-files-are-an-extra.md)).
- **Commands in the background**: one (`Bash` with `run_in_background`) is a
  task too: `task_started` with `task_type: "local_bash"` and
  `is_backgrounded: true`, a result at once with
  `tool_use_result.backgroundTaskId`, and when it ends a `task_notification`
  whose `summary` is one line ("Background command "…" completed (exit code
  0)"). The `tool` item stays `running` from the first to the last. A
  notification `status` of `completed` is `done`; `killed`, `stopped` or
  `cancelled` is `stopped`; anything else `failed` (`completed`, `stopped`
  and `failed` were recorded).
  A sub-agent sent to the background stays `running` until the CLI reports
  its end (`system`/`task_notification`), and so do its own calls. Recorded
  with Claude Code 2.1.352: the turn's `result` comes first; when the
  sub-agent ends, the CLI wakes the agent with a turn of its own: `system`/
  `init`, `system`/`status` with `status: "requesting"`, streamed text, and a
  second `result` that carries `origin: { kind: "task-notification" }` (a
  turn a message started has `origin: null`). The daemon takes `status:
  "requesting"`, which the CLI prints before each request to the model, as
  the sign that a turn is running, and a `result` with an `origin` as the end
  of a turn that answers no message. A background sub-agent's own requests
  print no such `status` line.
- **Carried on after a restart**, see [After a restart](#after-a-restart).
  Claude Code's own `session_id` is kept for that. Checked by running Claude
  Code 2.1.352 by hand with the arguments above: `session_id` is on the
  `system`/`init` line (printed when the first message arrives, not at start)
  and on `result`; a second process with `--resume <session_id>` reported the
  same id and remembered the first one's conversation; and a process killed
  (`kill -9`) while a `Bash` call was running was resumed the same way, told
  to continue, ran the command again and finished the turn. The restore
  itself is tested against the scripted CLI, not the real one.
- **An ended chat is continued by its next message** (stopped by the user, or
  its CLI exited) while it is `resumable`: the CLI is started again on the
  same conversation, see [Routes](#routes). The daemon keeps the latest 5000
  items of a chat.
- What the agent itself remembers after a resume is Claude Code's business:
  it keeps its conversations per directory under `~/.claude`. If that record
  is gone the resume fails and the chat ends with the CLI's error.
- A signed-out CLI was not tried. It should end the first turn with a failed
  `result` whose `error` says so; sign in with `POST /providers/{id}/login`.

What a Codex chat does and does not do (`chat/codex.rs`,
[ADR-017](../adr/017-codex-chats-through-app-server.md)), checked with Codex
0.179.0 and `gpt-5.6-luna` through a daemon:

- **It asks before it starts a command or changes a file**, whatever the
  person's own Codex settings say; a rule in them that allows a command still
  does. What it may do is said for the conversation alone. `config.toml` and
  the rules in `~/.codex` were the same before and after.
- **Each request for a command says that it may run outside the sandbox.**
  Codex does not tell whether the model wants that from the start, so the
  chat cannot say that it stays inside. Such a request always has a `detail`:
  a list must not offer to allow it. The reason in `description` is the
  model's own and comes after what the app has to say.
- **Input for a command that already runs in the sandbox is shown, not
  asked about**, as a call `Input`: Codex tells it only afterwards. To allow
  `bash` or `python3` is to allow what is typed into it. For a command
  outside the sandbox Codex asks.
- **Sub-agents** have a row each with what they run and say. They ask too, and
  the request says so; one whose request still waits when the chat's own turn
  ends asks again. An interrupted turn ends them with their commands. After a
  turn that went well they go on in the background, and Stop ends them.
- **A request shows all that it allows.** A command is shown as it will run,
  with the shell around it. If there is more to it (another directory, input
  for a program that runs, more permissions, a second try without the
  sandbox, or a field this version does not know), `detail` has every field.
  A change has every file in it: one file as `diff` or `content`; several
  files, a deleted or a moved one as one patch in `json`.
- **What cannot be shown whole is refused** and a notice says so: a request
  for a whole folder, for more permissions in general, a change with a field
  this version does not know, and more than 50 requests at once.
- **A tool of an MCP server** is asked about with its name and input as Codex
  gave them when the call began (`mcpToolCall`), not as the request has them:
  Codex passes on what a server writes, and a server can make its own question
  look like a request of Codex's. A request that does not match a call Codex
  has just begun, and has not asked about, is the server's own question. It is
  refused, and a notice names the server. One that could be about such a call
  but has a part this version does not know is refused too, and the notice
  names that part. If the server marks the tool as destructive the card says
  so, as the server's claim; that a tool is harmless is not passed on. If Codex calls a tool without
  asking, the server can still ask about that same call in Codex's words, so
  the card says that the server can have written the request.
- A file that a change would replace is named. It is looked up on a thread of
  its own; without an answer in 50 ms the request says that it is not known.
- **Codex can ask the person to choose** (`item/tool/requestUserInput`), shown
  like a question of Claude Code. Outside its plan mode it does that only with
  the feature `default_mode_request_user_input`, which the daemon switches on
  for the conversation and Codex calls "under development". Codex waits for
  the answer; dismissed, it reads that nothing was answered. A question with a
  secret answer is refused, since the chat keeps answers, and so is one that
  is too long or has a field this version does not know.
- **There is no "Always allow".** What Codex offers for it is a rule that
  reaches further than the chat.
- An allowed command runs in Codex's sandbox unless the model asked for more
  (see above): it can write in the worktree and the temporary folders and has
  no network. When that stops it, Codex asks again to run it without the
  sandbox.
- The reason given with a "no" is added to the running turn, since Codex's
  answer has no place for it.
- An interrupted turn takes its commands along, also the ones earlier turns
  left running.
- **A sub-agent can go on after the chat's own turn.** The session then has
  `still_working` and keeps the status of the turn, since the chat takes a
  message all the same. `POST /interrupt` ends the sub-agent, its commands and
  what it asks for, with a `turn/interrupt` for its own conversation, and one
  it had just asked for as soon as that starts. The tab, the sidebar, the
  Agents tab and the history show the chat as working, a line above the text
  field says why and has Interrupt (Escape does the same), and closing the tab
  does not stop the chat (`StillWorking.tsx`).
- The model and the effort are said when the conversation is opened, and
  changed from the next turn on. A change in the middle of a turn is taken
  too (`thread/settings/update` was answered at once, with a
  `thread/settings/updated` after it, and the turn went on to its end:
  checked with 0.180.0 and a real model; which model then answered was not
  looked at). "Default" is looked up (the person's setting,
  else what Codex lists as its default), since Codex cannot be told to forget
  one. Codex takes any name for a model; a wrong one fails the next turn.
- After a restart `thread/resume` goes on with the conversation, in the
  worktree the chat is at home in. It asks as before. If Codex no longer has
  the conversation, each message fails and says so.
- **Pictures** go with the message as `{ type: "image", url: "data:…" }` items
  of the turn's `input`, before the text. Checked with Codex 0.179.0: one
  picture with `gpt-5.6-luna`, and six of together 20 MB with a stand-in for
  the model.
- **The context meter** shows `thread/tokenUsage/updated`: the tokens of the
  last request to the model (`last`, not `total`) of `modelContextWindow`. A
  sub-agent's does not count.
- **Codex's plan** (`turn/plan/updated`) is a row, "Updated Plan · 1 of 3 done:
  Write the test", with the steps under it, and each change of it is a new
  row. It says how far the agent is and asks for nothing. Claude Code's
  `TodoWrite` is counted the same way (`plan.rs`). A sub-agent's plan is also
  its `activity`. Codex 0.179.0 gives its model the tool for it only with
  `tools.update_plan.enabled` in the person's own settings, which the daemon
  leaves as they are.
- **Compacting**: the item `contextCompaction` is the session's `activity`
  while it runs, and a line says afterwards that the conversation was
  compacted. Codex does not say how long it was. (Recorded with 0.180.0 and a
  stand-in for the model.)
- **Usage limits** come with each turn (`account/rateLimits/updated`). Codex
  says how long a window is, and the daemon names it: `five_hour`,
  `seven_day`, else e.g. `30_day`. A limit that is not the account's own has its
  name added. The status is the daemon's: `allowed_warning` from 80%,
  `rejected` at 100%. A turn that ends with `usageLimitExceeded` was refused by
  a limit, so the chat can go on at the reset (`limit_stop`). Codex sends only
  what is new, so the daemon keeps what it said of each limit. The time is that
  of the limit's windows at 100%, the later of two. There is none if credits, a
  workspace's own limit or a spending limit is the reason, or if two limits are
  used up, since Codex does not say which one refused. (Recorded with 0.180.0 and a stand-in for the service.)
- **Slash commands** are `/compact` and the person's skills (`skills/list`,
  asked again on `skills/changed`; one that is switched off is left out).
  `/compact` becomes `thread/compact/start`, which is a turn of its own; with
  words after it, it is a message like any other. A message that starts with
  the name of a skill goes to the model as it was written, with the skill
  beside it, and Codex adds the text of the skill's file. A message with `/`
  in front waits until the skills are known. The commands of Codex's own
  terminal screen (`/status`, `/review`) are not there. (Recorded with 0.180.0
  and a stand-in for the model.)
- **Its modes are Ask, Accept edits and Plan.** Each new chat starts in Ask: a
  mode picked for another agent does not count. Commands are asked about in all
  of them. In Accept edits the daemon allows changes to files of the worktree,
  also new, moved and deleted ones. It still asks about a file outside it, one
  behind a link that leads out, one with a name on its way that begins with a
  dot (`.git`, `.codex`, `.env`), and a change that Codex wants to make outside
  its sandbox. Plan is Codex's own plan mode with a sandbox that only reads;
  changes to files are refused, and the plan is shown as text. A change of mode
  counts from the next request on, but Codex's plan mode and the sandbox begin
  and end with the next turn. (Checked with 0.180.0 and a stand-in for the
  model.)
- **Fork and rewind** start the copy with `thread/fork`, up to a turn
  (`lastTurnId`) or whole, with the same settings as a new chat. The id of each
  turn that ends is what the daemon keeps to go back to (`Update::At`). Codex
  copies only the conversation: files stay as they are. It cannot copy up to a
  turn that was cut off (the agent was stopped, or crashed), so such a turn is
  not in the copy, and a notice there says so. Once the chat has gone on after
  it, a whole copy has it again. A chat from before the daemon kept the turns
  can be forked whole, and rewound to messages sent since then; for the others
  the daemon says that it cannot. (Checked with 0.180.0
  and a stand-in for the model: also from a copy, during a turn, after an
  interrupted one, before and after `/compact`, and after a daemon restart.)
- Not there: cost.

What an Antigravity chat does and does not do (`chat/acp/`,
[ADR-020](../adr/020-antigravity-chats-through-acp.md)), checked with `agy`
1.6.7 through a daemon and with lines it wrote. The model was a stand-in and
the home empty: nothing but the usage limits was tried with a Google sign-in,
and nothing with a real model.

- **Its modes are Ask, Accept edits and Plan.** agy has none that acts by
  itself. It asks before it runs a command in each, and before it changes a file
  in all but Accept edits. Each new chat starts in Ask: a mode picked for
  another agent, or in an earlier chat, does not count. The chat puts agy in the
  mode before the first message, and again at once when agy leaves it.
- **With "Tool Permission" at `always-proceed` in agy's own settings the chat
  acts without asking**: agy then asks in no mode. "Acts without asking" stays
  beside the status pills, already in an empty chat (`never_asks` of the
  provider, then of the session), there is no choice of mode, and a notice says
  what to change (`never_asks` in `agents/antigravity.rs`). agy reads this when
  it starts. A rule there that allows a
  single command holds. Nothing in a project's folder had such an effect.
- **A request can be allowed once or denied.** agy offers no "Always allow".
  The card shows the command, the new file or the change, and says when a file
  is replaced whole, a command keeps running after the answer, a sub-agent
  asks, or a link leads to another file. What the app does not know, or where
  agy says two different things, is shown as it came. What cannot be read is
  refused and a notice says so.
- After a "no" agy ends its turn. A reason goes to it as the next prompt, and
  the chat's turn goes on with that.
- **A question of agy's is text** with numbered options. The next message
  answers it.
- **The turn goes on while a command runs in the background**, and Interrupt
  ends both. A command that agy starts to stay (`IsDaemon`) lets the turn end.
  It has a row as running in the background and ends with the chat's process.
- **Sub-agents** have a row each with what they run. The turn ends after them.
- **The model** is changed with the next message at the latest; in the
  middle of a turn `session/set_model` is answered at once and the turn goes
  on (checked with agy and a real model). Its name says
  the thinking level (`gemini-3.8-flash-low`), so there is no separate choice.
- agy gives a file before and after a change; `line_diff.rs` finds the lines.
- After a restart `session/resume` goes on with the conversation.
- **Usage limits** come from `agy usage --json`, since `agy acp` does not tell
  them. The daemon runs it after a turn, also one that failed, unless nobody is
  signed in; at most every five minutes for all chats together; and shows the limits of the group the chat's model is in
  (Gemini, or Claude and GPT). A warning starts at 80%, which is the app's own
  choice. What the command prints is not stored or logged. Checked once with a
  Google sign-in: it used no turn and no tokens. Signed out it ends at once
  with an error and does not start a sign-in. That a limit refused a turn is
  not told apart, so a chat does not go on by itself at the reset.
- **Slash commands** are those agy says it has (`available_commands_update`),
  the person's skills among them; agy runs them from the text of a message.
  Of a `/compact` that worked it says nothing but the end of the turn, so the
  notice that the conversation was compacted is the daemon's. One that failed
  ends the same way, after a text that says so, and has no notice.
- **Its list of steps** (`update_steps`) is a plan like those of the others,
  with skipped and failed steps marked.
- **An error of the model's service fails the turn.** agy says it as a text
  ("⚠ agent executor error: …") and ends the turn as if all was well. The daemon
  takes a text that begins so for the error if nothing of the model's comes
  after it: after what the model writes, agy counts the tokens. A refused
  request (429) is tried again by agy for some minutes first.
- Pictures and the context meter work. Not there: cost, forking and rewinding.

### Adding a provider

`crates/core/src/agents/chat/` has two traits. `ChatAdapter` gives the
arguments that start the CLI as a chat and, with `resume_args(session_id)`,
the ones added to carry an earlier conversation on in a new process (the
default is `None`: that provider's chats end with the daemon; the id is what
the codec reported as `Update::ProviderSession`). `fork_args(session_id, at)`
gives the ones that start on a copy of a conversation instead, up to the
message `at` (an id the codec reported as `Update::At`); the default `None`
means its chats cannot be forked or rewound; a provider that is told in the
conversation gives no arguments, and its codec gets `Beginning::copy`.
`ChatCodec` translates for one
session: `decode(line)` turns a line of the CLI's output into `Update`s
(text, tool start and end, sub-agent, permission request, end of turn), and
`user_message`, `interrupt` and `answer` produce the lines to write back
(`answer` also takes the id of a suggestion the codec offered with the
request, and keeps what that id stands for);
A line that is empty is not written: the agent cannot take it yet, and the
codec sends it later with `Update::Send`.
`begin` is told which conversation to carry on, the model and the effort. It
is for a CLI that takes them in the conversation: its adapter says so with
`told_in_conversation`, and they are then left off the command line.
`hello` gives lines to write once when the process starts (Claude Code's asks
for the slash commands, reported as `Update::Commands`).
`set_mode` and `set_model` are optional: the lines that change the mode or
the model of the running agent (the default is `None`: `POST /mode` or
`POST /model` then answers `400`). A codec that implements `set_model`
reports the agent's answer as `Update::ModelChange`. The flag that starts
the CLI with a model is the provider's `model_flag`, not the adapter's.
A provider that can see pictures says so with `takes_images` on the adapter
(`Provider.images` follows from it) and implements `message_with_images` on
the codec, which gets them checked and in base64.
Register the adapter under the provider's id in `chat::builtin_adapters()`;
`Provider.chat` follows from that. The transcript, status, events and process
handling are shared and need no change.

## Built-in providers

What was seen to work with each CLI, and what not:
[agent-cli-matrix.md](agent-cli-matrix.md).

| id | Session | With a prompt | After a restart | Sign in | Sign out | Status check | Chat |
|---|---|---|---|---|---|---|---|
| `claude` | `claude` | `claude -- <prompt>` | `claude --continue`, or afresh | `claude auth login` | `claude auth logout` | `claude auth status` | yes |
| `codex` | `codex --no-daemon` | `codex --no-daemon -- <prompt>` | `codex --no-daemon resume --last` | `codex login` | `codex logout` | `codex login status` | yes |
| `gemini` | `gemini` | `gemini --prompt-interactive <prompt>` | `gemini` (afresh) | `gemini` (it asks on start) | none | none | no |
| `opencode` | `opencode --standalone` | `opencode --standalone --prompt <prompt>` | `opencode --standalone --continue` | `opencode auth login` | `opencode auth logout` (it asks which) | none | no |
| `agy` | `agy --no-server` | `agy --no-server --prompt-interactive <prompt>` | `agy --no-server --conversation <id>`, or afresh | `agy login` | `agy logout` | `agy login --status` | no |

The prompt is always passed as one argument, never through a shell.

**Each session does its own work.** Codex, opencode and Antigravity can leave
the work to a background server that all their windows share. The process in
our terminal is then only a screen: after Stop, or after the app was quit, the
agent would work on with nobody watching. `--no-daemon`, `--standalone` and
`--no-server` keep the work in the session's own processes. Older versions do
not know these flags, so each is passed only when the CLI's `--help` lists it
(asked at each start; once per provider when the daemon starts). Seen with
opencode 2.5.1 and, on a private app server, Codex 0.179: without the flag a
`sleep 40 && touch file` went on after Stop and made its file; with it nothing
was left running. The conversations are the same ones either way.

Models:

| id | Models are listed by | What is read | Model flag |
|---|---|---|---|
| `claude` | `claude -p --input-format stream-json --output-format stream-json --verbose`, sent one `initialize` control request on its standard input | `models[]` of the answer: `value` (the id), `displayName`, `description`, `resolvedModel` | `--model` |
| `codex` | `codex debug models` | JSON `models[]` with `visibility: "list"`: `slug` (the id), `display_name`, `description` | `--model` |
| `gemini` | nothing known | | `--model` |
| `opencode` | `opencode models` (one `provider/model` per line) | the line, as the id | none: `OPENCODE_CONFIG_CONTENT`, see below |
| `agy` | `agy models` | `id<TAB>name` per line | `--model` |

- Claude Code is started as for a chat but sent no message, so nothing is
  asked of a model. Lines are read until the `control_response` to our
  request, then its input is closed and it leaves (it is killed if it has not
  after 2 seconds). The entry with `value: "default"` is not a model to pick:
  it gives `default_label`, the `displayName` of the other entry with the
  same `resolvedModel` ("Opus 5.5"), or null when there is none.
- A line without a tab among lines with tabs is not a model ("Fetching
  available models...", which `agy` prints on its error output anyway). A
  line with blanks in what would be its id never is.
- **opencode gets its model in its environment.** Its interactive session has
  no flag for one (2.5.1: `opencode --model <id>` prints the help and exits
  1; `opencode run` and `opencode mini` have it, but those are another
  interface). It reads settings from `OPENCODE_CONFIG_CONTENT`, over those in
  its files, so the session gets `{"model":"<id>"}` there. Settings the
  daemon's own environment has in that variable are kept. It works because of
  `--standalone`: the shared background server has an environment of its own.
  A version without that flag can ignore the choice.
  Checked with 2.5.1: a session started this way answered with that model.
- Checked by running a daemon on this machine with Claude Code 2.1.352, Codex
  0.179, opencode 2.5.1 and Antigravity 1.6.6 installed and Gemini CLI not:
  `GET /models` answered Claude Code (14 models, default "Opus 5.5"), Codex
  (2), opencode (15) and Antigravity (23), no entry for Gemini CLI, in
  under 3 seconds; again from the kept lists in 0.2 seconds.
- `--model` was read from the `--help` of `claude`, `codex` (also under
  `codex resume`) and `agy`. Sessions of all three were started with
  one and came back with it after a restart (Codex 0.179, Claude Code 2.1.352,
  Antigravity 1.6.7). Gemini CLI's flag is from its documentation.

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
  sign-out command is known for it, so it has none here, and no resume
  arguments either: after a restart it is started afresh.
- The "After a restart" arguments were read from each CLI's `--help`:
  `claude --continue` ("Continue the most recent conversation in the current
  directory"), `codex resume --last` ("Continue the most recent session
  without showing the picker"; sessions of other directories are left out
  unless `--all`), `opencode --continue` ("Continue the last session") and
  `agy --conversation` ("Resume a previous conversation by ID").
  `opencode --continue` was run in a directory with no session and started a
  new one, and so does `codex resume --last`. `claude --continue` exits 1, so it is not
  passed there.
- `opencode auth list` prints stored integrations instead of answering yes or
  no, so opencode's sign-in state is `unknown`.
- A one-word prompt that is also a subcommand name (for example `update`) may
  be read by the CLI as that subcommand.

Binaries are looked up on `PATH` plus `/opt/homebrew/bin`, `/usr/local/bin`
and, under the home directory, `.local/bin`, `.cargo/bin`, `.bun/bin`,
`.npm-global/bin` and `.opencode/bin`. A Mac app started from Finder has a
minimal `PATH`, so `PATH` alone would miss most installs. The same search path
is passed as `PATH` to the processes the service starts.

## Agent marks

Wherever the app names an agent it draws a mark before the name: agent tabs,
the sidebar's rows, the model menu's headings, the selector on the text bar,
the Environment's Agents tab, "needs you", the notification history, a tab's
chat history, Settings > Agent accounts and Terminal agents. `AgentLogo`
(`features/agents/AgentLogo.tsx`) draws it, in the desktop app and on the
phone alike. It is decoration (`aria-hidden`); the name is always said beside
it. On an agent tab, and the sidebar row that mirrors it, the name beside the
mark is not drawn: the mark and the model name the tab, and the name is there
for a screen reader (`.sr-only`) and in the tooltip. A workspace's row in the
sidebar is the same: it draws one mark for each harness its agents are of,
stacked with the one used last on top, then "working 2m", and the names are
the stack's label and tooltip (docs/ui-shell.md, "Workspaces").

Claude Code, Codex and Antigravity get their maker's own mark on the maker's
own background. The agent is matched by its name or id (`brandOf`):

| Agent | Mark | Background | File, and where it is from |
|---|---|---|---|
| Claude Code | The Claude icon: ivory spark (`#FAF9F5`) | Clay (`#D97757`, with the icon's own gradient) | `logos/claude.svg`: `ClaudeIcon-Rounded.svg`, unchanged, from Anthropic's [press kit](https://www.anthropic.com/press-kit) |
| Codex | The OpenAI Blossom of the Codex logo | Black under a light theme with a white Blossom; white under a dark theme with a black one. These are the two colours of the logo pack | The path in `AgentLogo.tsx`: the symbol of `OAI_Codex_Lockup_Black.svg`, without the wordmark, from `Codex-logos.zip` on OpenAI's [brand page](https://openai.com/brand/) |
| Antigravity | The full-colour symbol | White, as on Antigravity's own app icon; a hairline around it under a light theme | `logos/antigravity.svg`: `antigravity-symbol-full-color.svg`, unchanged, from the [press kit](https://antigravity.google/press) |

Every other agent, a provider of your own included, gets the app's neutral
mark: two letters of its name on a small tile, in the theme's text colours.
To add a maker's mark, add its file to `logos/`, a case to `brandOf` and to
`AgentLogo`, and a row here.

### What the makers' terms say

The marks are used to name the makers' own products, next to the product's
name. This repository is public, and none of the terms below was found to
grant that use outright. Dev chose to use the marks on 31 December 2026 to
make the app look better; no permission was asked for. The terms, read the
same day:

| Agent | Terms | What they say |
|---|---|---|
| Claude Code | [Trademark guidelines](https://www.anthropic.com/legal/trademark-guidelines) | Trademarks only "as specifically permitted by us and only in materials we approve beforehand" |
| Codex | [Brand guidelines](https://openai.com/brand/) | Product logos only within the usage terms ("solely for the purposes expressly authorized by OpenAI") or "with separate permission". The guidelines show the Blossom with the wordmark; here the name stands beside it as text |
| opencode | [Brand guidelines](https://opencode.ai/brand) | The most open: tools that work with it may say so. But at least 16 by 20 pixels, clear space of half the logo's width, no recolouring, and "Do not put other words next to the logo" |
| Antigravity | [Press assets](https://antigravity.google/press) | Files to download, no terms for them; Google's [general terms](https://partnermarketinghub.withgoogle.com/brands/google/trademarks-and-terms/terms-and-conditions/) ask for an approved request |
| Gemini CLI | the same general terms | as above |

Icon collections (Simple Icons, Lobe Icons) license their own files, not the
trademark, so they are not used. If a maker asks for its mark to go, remove
its case from `brandOf`: the agent falls back to the neutral mark.

## Your own providers

Create `<data dir>/agents/providers.toml`. It is read on every request, so
edits apply without a restart.

    [[provider]]
    name = "Aider"              # required
    program = "aider"           # required: a binary name or an absolute path
    id = "aider"                # optional; derived from the name
    args = ["--no-auto-commits"]  # optional; always passed
    prompt_flag = "--message"   # optional; default: the prompt is the last argument
    resume_args = ["--restore-chat-history"]  # optional; added after args to carry on
                                # with the last conversation after a daemon restart
    login_args = ["--login"]    # optional; enables "Sign in"
    logout_args = ["--logout"]  # optional; enables "Sign out"
    status_args = ["whoami"]    # optional; must exit 0 only when signed in
    version_args = ["-V"]       # optional; default ["--version"]
    model_flag = "--model"      # optional; the flag a model id follows. Without it
                                # no model can be passed, and none is offered
    models_args = ["--list-models"]  # optional; a command that prints one model
                                # per line: `id`, or `id<TAB>name`
    models = ["gpt-x", "o9"]    # optional, instead of models_args: a fixed list of ids

Ids are 1 to 32 characters of `a-z`, `0-9`, `-` and `_`. An entry that reuses a
built-in id is skipped. `models_args` and `models` cannot both be given; an id
in `models` is at most 200 characters, with no blanks and no leading `-`. The
`models_args` command is run with the same limits as the built-in ones (10
seconds, in the data directory), and its output is read for ids and names
only. If the file does not parse, or has an unknown key, the
whole file is ignored and the reason is written to the daemon log; the built-in
providers keep working.

## UI

### The agent tab

One agent tab is one chat in one workspace (`AgentView.tsx`; the tab kind is
`tab.tsx`, see [../ui-shell.md](../ui-shell.md)).

- **Which workspace**: the tab's `ws`, else the selected workspace. A tab
  that follows the selection shows each workspace's own chat.
- **In a workspace with no worktree yet** (a draft, the sidebar's **+**): the
  tab shows only the chats started in that draft, so it begins empty. The
  first message is `POST /chats` in the repository's main worktree with
  `make_worktree: true`, and the chat is noted as the draft's
  (`noteDraftChat`). When the draft gets its worktree (its agent made one, or
  the user named it) the tab keeps the chat, the text being typed and the
  queue: it is the same workspace under its name.
- **Drafts** (`drafts.ts`): the text in the text bar and the queue are kept
  for each tab in each workspace (`localStorage["agents.drafts"]`, by tab id
  and workspace id). Text typed for one workspace stays there when the tab
  moves to another, and is back when the tab returns and after a reload. A
  draft is renamed when a workspace with no worktree becomes its worktree,
  and removed when its tab is closed. A queue that comes back after a reload
  is sent as any queue is, once the tab's chat is known and has loaded.
- **Another agent tab**: `newAgentTab(paneId?)` (`show.ts`) opens a new tab
  pinned to the selected workspace (`ws`) in the focused pane, which starts as
  an empty chat. It is "New agent" at the top of the Environment tray's Agents
  tab (on a narrow screen, which has no tray, the sidebar's Agents `+`), the tab strip's `+` → Agent,
  and the command `agents.newTab` ("New agent tab", `Mod+N` and `Ctrl+N`;
  registered in `Background.tsx`, so it works with the sidebar hidden; a
  focused terminal keeps `Ctrl+N`). It is off with no repository open.
- **An agent has one home workspace** (docs/ui-shell.md, "Which workspace
  an agent belongs to"): the worktree it runs its work in, which is where
  it started until it makes a worktree to work in or is handed one ("Where an
  agent belongs" above). A worktree an agent *created* for others to work in
  does not list that agent; it only says who opened it. The tab asks the store which agents are a
  workspace's (`chatsOf`, `agentsOf`), so a tab in the main workspace never
  takes or keeps a chat a draft still holds, and a draft has no terminal
  agents. Wherever "of that workspace" is said below, that is what is meant.
- **Showing an agent**: `showAgentTab(workspaceId, agent)` (`show.ts`) brings
  an agent's tab to the front in a workspace, for a chat and for a terminal
  agent alike: the tab that has it there; else, for an agent the lists do not
  have yet, the tab that has it pinned to another workspace, which is then
  selected too (a second tab would show the agent twice); else an agent tab
  there with nothing of that workspace to show; else a new tab. Asked to show
  an agent in a workspace that is not its home (it made that worktree and
  stayed where it was), it binds nothing: a tab there would let go of it at
  once. The Environment tray's Agents tab and the "opened" toast's Show use
  it.
- **Which chat**: `tab.ref` holds the chat's id, so the chat survives moving
  or splitting the tab and a reload. If the tab has no chat of its workspace
  (nothing bound, the daemon forgot it, or the tab moved to another
  workspace), a tab that follows the selection takes the chat it showed in
  that workspace last, else the newest chat of that workspace, in both cases
  only one that no other agent tab of the same stage shows; with none, a
  terminal agent that runs there (below), else it is an empty chat. Each
  workspace has its own stage (docs/ui-shell.md), and the tab's workspace is
  the one whose stage holds it, also while that workspace is not the selected
  one. A tab looks again when another agent tab of its stage lets go of a
  chat (it closed, or moved on). An agent another tab of this window is just
  starting is held back too (`starting.ts`): the daemon announces a chat
  before it answers the request that started it, and until that answer nobody
  can tell the tab's own chat from one started elsewhere. So while a tab waits
  for the answer, no other tab takes up a chat (or terminal session) that came
  since, in the same worktree with the same provider. With the answer the tab
  is bound to its own, and any other can be taken up as usual; so can they all
  when the start fails. After `/clear` or a pick of another harness
  the tab takes no older chat in that workspace until it is bound again (its
  next chat started, or it was shown one). `showAgentTab` selects the
  workspace it is given first, so the tab is found or opened in that
  workspace's stage. A
  tab opened for one workspace (`ws` set: a second agent tab, a split)
  always starts as an empty chat. No error is shown for a chat the
  daemon no longer has. A tab keeps its binding until the daemon's list of
  chats is known: only an answer (or a `404` from a daemon that has no chats
  at all) can unbind it, not a request that failed while the daemon was
  still starting after the app was reopened.
- **Empty chat**: only the 44px "Ask anything" text bar. Enter sends,
  Shift+Enter is a new line (on a phone: [Mobile](mobile.md#layout-on-small-screens)), and the bar grows with its text (to 160px). The
  first message is `POST /chats` with the prompt; later ones `POST
  /messages`. While a turn runs the send button is Stop (`/interrupt`), and
  so is Escape in the text bar and the command `agents.stop` ("Stop agent");
  Enter queues the message: for the agent's next step in a chat that
  `holds`, else for when the turn ends (see "Chat sessions").
  Enter while the chat's transcript still loads queues the message too. A
  message sent after the agent's process has gone (`running: false`) goes to
  the same chat when the daemon says it can start the agent again
  (`resumable: true`; the mode switch and the model menu then change that
  chat too). Otherwise, and on a daemon without `resumable`, it starts
  a new chat with the same provider; the chat that ended stays on screen
  until the new one has started, and stays if it cannot start. After Stop,
  the mode switch, a queued row's button and Allow or Deny, the focus is
  back in the text bar. With no repository open the bar says so.
- **Files**: a file dropped on the text bar, pasted into it or picked with
  its paperclip button is kept by the daemon (`POST /api/fs/drop`). A picture
  goes with the message as a picture (next item); the path of any other file
  is written where the caret was, with the caret after it. While it is on its
  way the bar says "Adding file…", and Enter or Send waits for it, so a
  message never goes without the file. A dropped folder is refused with a
  line that says so.
- **Pictures** (`messageImages.ts`, `Pictures.tsx`): a PNG, JPEG, GIF or
  WebP shows as a small square over the text, with a button that takes it
  out, and is sent in the message's `images`; at most 20, and a message can
  be pictures alone. One longer than 2576 pixels on a side, or over 3.75 MB,
  is drawn smaller before it is sent to the daemon: the models see no more
  detail than that, and it keeps within the lower limits some services have
  (5 MB in base64 on Amazon Bedrock) and the API has for a conversation with
  more than 20 pictures (3000 pixels). A file that says it is a picture and
  cannot be read as one goes in as a path. While the chosen model is
  `text_only`, a message with pictures stays in the text bar and a line over
  it says why: Codex would leave them out and say nothing. The model a CLI
  uses by default is known only once a chat runs on it. The pictures are part of the
  draft, of a queued message (also while it is changed), of a message put
  back because it could not be sent, of Retry, and of a message brought back
  with Up. In the transcript they are over the words of the person's bubble;
  a press on one shows it large, until Escape or another press. One whose
  file is gone shows its name in a dashed box. A long transcript loads only
  the pictures near the screen. A harness without `Provider.images` (or an
  older daemon) gets the path in the text as any file, and a line over the
  text bar says so before the message is sent. A picture a tool returned (the
  agent reading one, say) is not drawn: the transcript does not carry it.
- **Mode**: the pill on the status line; a press, Shift+Tab in the text bar
  or `agents.cycleMode` goes to the next mode. A chat shows its own mode
  (`session.mode`), also once it has ended, and a live chat is told
  (`POST /mode`); while that request is on its way the daemon's older word
  does not take a second press back. The mode picked last
  (`localStorage["agents.mode"]`) is the mode of the next empty chat, but for an agent
  without Auto, whose chats all start in Ask. Before the list of agents has
  come, it counts only for the agent it was picked for
  (`localStorage["agents.modeOf"]`), and any other starts in Ask. While
  the agent is in a mode the app does not have (`other_mode`), the pill says
  the agent's own word for it, and a press goes back to the last of the
  app's modes.
- **Slash commands** (`commands.ts`, `SlashMenu.tsx`): while the message is
  one word that starts with `/`, a list opens over the text bar with the
  commands whose name or alias matches what is typed: the app's own first,
  then the provider's from `GET /commands` for this worktree (asked each time
  the list opens). Up and Down move the highlight, Tab writes the command's
  name into the text bar for its arguments, Enter (or a click) runs it, or
  completes it like Tab when its hint starts with a required `<argument>`,
  and Escape closes the list until the text changes. With only `/` typed,
  Enter does not run a command of the app that throws work away (`/clear`,
  the first row): one letter of its name must be typed first. A provider's command is
  sent as the message `/name arguments` like any other (first message, later
  message, or queued while the agent works), so a command the list does not
  have still runs when typed in full. The app's own (`APP_COMMANDS`; each
  has a `run` id the view switches on) are never sent: `/model` with no name
  opens the model menu, and with one picks the listed model whose id or name
  it is (or has in it), `default` being the harness's own; a name the list
  does not have is sent to the agent as it stands, for its CLI to take.
  `/effort <level>` changes the effort where the model has levels (a word
  that is not one of them goes to the agent, as does every `/effort` of a
  model without),
  `/mcp` opens the list of the chat's MCP servers (below; with words after
  it, or in a chat without servers, it goes to the agent),
  `/auto-continue [on|off]` switches going on after a usage limit
  (below; the list has it once there is a chat),
  `/mode <auto|ask|accept-edits|plan>` and `/plan` change the mode as the
  mode switch does, and `/stop` (also `/interrupt`) is Stop. `/resume`
  (also `/history`, `/chats`) opens the chat history and `/rename <title>`
  renames the tab's chat (both below). `/fork` (also `/branch`) and
  `/rewind` (also `/checkpoint`) copy the chat, below; the list has them only
  for a chat that can be copied (`can_fork`). They stand in
  for a provider's command of the same name.
  `/clear` (also `/new`, `/reset`) makes the tab an empty chat with the same
  harness and stops the agent of the chat it leaves (`POST /stop`), unless
  that agent is in the middle of a turn, which it finishes; the chat itself
  stays on the daemon. The tab stays an empty chat (it does not take up an
  older chat of the workspace) until it has a chat again: its next message
  starts one, one is opened from the chat history, or `showAgentTab` binds
  one. Before any chat of the provider has run on this
  daemon the list has only the app's commands. A provider without a
  chat runs in its terminal, where its own slash menu works as it does in any
  terminal.
- **Fork and rewind** (`fork.ts`, `RewindList.tsx`): both go on in a copy
  ([Forking and rewinding](#forking-and-rewinding)), and the chat itself
  stays in the history as it was. `/fork` and the command `agents.fork`
  ("Fork chat") open the copy in a new agent tab beside this one, also while
  the agent works (the copy then ends before the turn that runs).
  `/rewind` and `agents.rewind` ("Rewind chat") open a list over the text
  bar with the messages the person sent, from the whole transcript and the
  newest first, with the keys of the chat history below: typing filters, Up
  and Down move, Enter chooses, Escape or a press elsewhere closes. "Rewind
  to here", an icon beside Copy on a message, does the same for that
  message. This tab then shows a copy that ends before the message, and the
  message's text and pictures are in the text bar to be changed; nothing is
  sent. Text that was in the bar comes back with Up, pictures that were in
  it stay, and queued messages are held. The chat the tab leaves has its
  agent stopped, as with `/clear`. Both places say that files in the
  worktree stay as they are now. Rewinding is not offered while the agent
  works (`/rewind` says to stop it first), and neither is offered in a
  sub-agent's view, for a provider that cannot copy a conversation, or, for
  a rewind, on messages from before `rewindable_from`.
- **Chat history** (`ChatHistory.tsx`, `history.ts`): `/resume` (also
  `/history`, `/chats`) and the command `agents.history` ("Show chat
  history") open a list over the text bar with every chat of the tab's
  workspace (`chatsOf`: the set the tab chooses its chat from, so a
  workspace with no worktree yet lists only the chats started in it), the
  one updated last first. A row has a status dot, the chat's title, "This
  tab" on the chat the tab shows or "In another tab" on one another agent
  tab shows, what the chat is doing (`chatMark`: "Working", "Needs you" for
  a request nobody answered, "Ended" once its agent has gone (not while it is asleep); nothing for a
  chat that waits for a message, or for a copy nobody has written in yet),
  "Copy" or "Rewound" on a copy of another chat (its tooltip names that
  one), its harness and when it last changed ("3m ago"). The list has a filter field, which has the keyboard: typing
  keeps the chats with that in their title (`/resume login` opens the list
  with `login` typed), Up and Down move the highlight, Enter opens the
  highlighted chat, and Escape or a press anywhere else closes the list;
  after Escape or a pick the focus is back in the text bar. Each row has two buttons, reached
  with Tab:
  - **Opening** a chat binds the tab to it (`tab.ref`; the tab is no longer
    the empty chat `/clear` asked for). A chat another agent tab shows is
    not shown twice: that tab comes to the front instead (`showAgentTab`).
    The chat the tab leaves is treated as `/clear` treats it: it stays on
    the daemon; its agent finishes a turn it is in the middle of, and an
    idle agent is stopped (`POST /stop`) unless another agent tab shows the
    chat. A stopped chat is continued by its next message when the daemon
    can start it again (`resumable`). What was queued was written for the
    chat that was left: the queue is paused, and waits for Send or Clear.
  - **Rename** turns the row's title into a field: Enter or the tick saves
    it (`POST /title`), Escape gives it up.
  - **Delete** asks first, in the app's confirm dialog (`confirm`,
    app/overlays), then removes the chat and its transcript from the daemon
    (`DELETE /chats/{id}`). For a chat in the middle of a turn the question
    says that its agent is stopped, and the button reads "Stop and delete".
    Deleting the chat the tab shows leaves the tab an empty chat, as after
    `/clear`: it takes no older chat of the workspace in its place. If the
    daemon cannot delete it, the reason shows and the tab keeps the chat.
- **A chat's title**: the daemon's `title` (the first line of the first
  message until it is changed). `/rename <title>` gives the tab's chat
  another (`POST /title`; one line, at most 120 characters, which the view
  checks before asking). `/rename` with no title, Enter on its row of the
  slash menu, and the command `agents.rename` ("Rename chat") write
  `/rename ` and the title in use into the text bar, to be changed and sent
  with Enter. Without a chat there is nothing to rename, and a line says so.
  The title shows on the tab after the model (`.ag-tab-chat`; `chatTitle`
  leaves out a title that is empty or only repeats the harness's name), in
  the Environment tray's Agents tab (where a name typed for the tab wins), and
  in the Agents rows of a narrow screen's sidebar. In a
  narrow tab strip the title is the first to give way; pointing at the label
  says harness and title in full.
- **Retry**: when the last turn of the chat failed, was stopped, or lost
  its agent (`retryOf` in `history.ts`: the transcript ends with a `result`
  that is not `ok`, or with an `error` that does not follow a turn that
  ended well), the row that says so has a "Retry" button. It sends the last
  message of the person again, as any message is sent: at once, to the same
  chat when its agent is alive or can be started again, else as the first
  message of a new chat; behind what waits when messages are queued. What
  is typed in the text bar stays. There is no button while a turn runs, on
  an older turn, on a turn the agent began by itself, or in a sub-agent's
  transcript.
- **Shell commands** (`shellCommand` and `asTyped` in `composer.ts`,
  `ShellRow.tsx`): text whose very first character is `!` is a command the
  person runs (`!git status`). The bar says "Shell" and its text is in the
  code font; Enter, or the send button ("Run command", also in a turn, where
  it is otherwise Stop), runs it now: it is never queued. `!` alone does
  nothing. Escape takes the `!` away and leaves the rest as a message, before
  it stops anything. `/` opens no menu there; `@` still names files. Up brings
  a command back with its `!`. **A message that starts with `!`** needs a
  space before it, which is not sent; Up brings such a message back with the
  space. In an empty tab the command first starts a chat with no prompt,
  titled after the command, in the tab's mode and model (and with
  `make_worktree` in a draft); a message sent before that chat is there goes
  to it too. A command that could not run is in the bar again, with the
  reason. Its row shows the command after a `!`, with its output open under it
  (a press shuts it), Copy, "exit code 2", "stopped" or "no output" when that
  is how it ended, "in the main worktree" when the workspace had none of its
  own, and Stop while it runs. It never folds with the agent's calls, and
  Retry stays on the turn that failed before it.
- **A command's hint**: while the arguments of a listed command are typed
  and there is nothing to choose from, one quiet row in the list's place
  says what it takes (`/compact [instructions]`) and what it does.
- **Lists in a short pane**: a list over the text bar is never taller than
  the room between the bar and the top of the pane (`--ag-menu-room`, set by
  the view); it scrolls instead of being cut off.
- **Files by name** (`mentionQuery` in `commands.ts`, `MentionMenu.tsx`):
  a word that starts with `@` at the caret (at the start of the text or
  after white space) opens a list of the files of the chat's worktree
  (`GET /api/fs/files`, asked once for each opening; ranked as "Go to file"
  ranks them, 20 rows). Up and Down move, Enter or Tab writes the path,
  relative to the worktree and followed by a space, in the word's place (in
  quotes when it has a space), and Escape closes the list. The `@` is not
  kept: a file is given to the agent as its path.
- **Earlier messages**: Up with the caret at the very start of the text bar
  (and no list open) brings back the message before, newest first: the
  transcript's `user` messages, then what was sent from this view. Once
  there, Up and Down move through them; Down past the newest gives back what
  was being typed. Any other key, or a press in the text, makes the message
  on show the one being written.
- **Queued rows**: a press on a row's text puts that message back in the
  text bar to be changed (what was typed there goes first in the queue). Its
  "send now" button does what Control+Enter does: the message is first, the
  turn is interrupted, and it goes when the agent lets go; with the agent
  idle it goes at once.
- **A command's choices** (`choices.ts`, `ChoiceMenu` in `SlashMenu.tsx`):
  once a listed command's name is typed in full and a space follows
  (`/effort `, which is also what Enter on a command that needs an argument
  leaves in the text bar), the same list shows the values of its first
  argument, narrowed by what is typed of it. They come from the command's own
  hint when it spells them out (`<low|medium|high>`, `[on|off]`; a
  `<placeholder>` is not a choice, and a hint with fewer than two values gives
  no list). `/model` lists the models of the tab's harness instead, as the
  model menu does (the default first, the one in use marked). A command that
  needs its argument starts on a row (the model in use, else the first); one
  that runs without starts on none, so Enter still sends it as typed and Down
  goes into the list. Enter or a click sends `/name value`; Tab writes it into
  the text bar; a value more is typed after (`/mcp disable`, or a command
  with further arguments such as `/code-review high`) is always written, not
  sent. A model is not sent as a message: it changes the way the model menu
  changes it (`POST /chats/{id}/model` for a chat that runs, and not while
  the agent works), so the selector and the chat agree. Escape closes the
  list; a value the list does not have is sent as typed.
- **Transcript**: user bubbles, the agent's text as markdown with the HTML
  agents mix into it (see "What the agent's text may draw" below), a
  `notice` as a quiet row of plain text (a hook's words are never read as
  markdown or markup), tool activity (below), and the end of a turn. It follows the end until the
  reader scrolls up, more than 48px from it; sending brings the end back.
  (Only scrolling up lets go: content that grows, or a smooth scroll still
  on its way, does not.) While the reader is away from the end a "Jump to
  latest" button floats over the bottom of the transcript, clear of the
  Environment tray; it reads "Needs your answer", in the accent colour, when
  the card of a pending request or question is further down than what is on screen.
  - **A long chat** (`useEarlier.ts`): a chat opens with its newest 200
    blocks in the page (a block is a message, a card, or a run of tool
    calls). Earlier ones come in above them, 100 at a time, as the reader
    scrolls up to within 1200px of the first, or presses "Show earlier
    messages" at the top. What the reader sees stays where it is: the row
    that was first is measured before and after, and the scroll position
    corrected before the paint, because the app's web view (WebKit) does no
    scroll anchoring. For the same reason rows must not change height as they
    come into view (`content-visibility: auto`). What is drawn stays drawn
    until the chat is opened again, so an opened row, a selection and the
    reader's place are never lost to new messages. A request or question that
    waits for an answer is always in the page, with all that follows it, and
    so is a shell command of the person's that runs: its row has the Stop.
    Copying or selecting everything takes what is drawn.
  - **The end of a turn** (`turnSummary`, `usage.ts`): "Done · 1m 12s · 18.4k
    tokens · $0.0025", from the `result` item's `duration_ms`,
    `output_tokens` and `cost_usd`, each only when it is there (and not 0);
    or "Stopped", or the error.
  - **When something was said** is the tooltip of a message, the reader's
    and the agent's, from `at_ms`.
  - **What the agent is doing** (`activityText`): the waiting line at the
    end is three animated dots while the agent thinks: while the session's
    `activity` says so, or while the agent works and no row says so
    (`showsThinking`, `composer.ts`). It never reads "Thinking…": beside
    the dots is what the turn has written so far (`turn_tokens`),
    "1.2k tokens", going up from the number on screen to the new one over
    the second the next takes to come (`useCountUp`, `motion.ts`; at once
    with reduced motion, and when it steps back). With a daemon that does
    not count the turn, a thinking `activity` that has a count puts that
    there, "~269 tokens". A `compacting` activity reads "Compacting the
    conversation…" in place of the dots. The line shows for an `activity` also while a sub-agent or a
    command runs: it is the agent's own. The count stays for the whole
    turn: while the agent's words arrive or a call of its runs, the dots
    go (those say that it works) and the count is alone on the line,
    still going up.
  - **Copy** (`Copy.tsx`): a code block has a bar with its language's name
    ("text" when none is given) and Copy; a user bubble has Copy under its
    right end (beside "Show more" on a long one), never beside it, where a
    wide bubble leaves no room. That one shows when the message is pointed at
    or has the keyboard (always, where there is no pointer). An agent's
    message has none: select the text. The button says "Copied" for 1.5
    seconds, or "Could not copy".
  - **Copying selected text** lights it up, here and in every view, the
    terminal and the editor too (`app/ui/copyPulse.ts`): it swells a little
    and a band of light runs over it. With reduced motion it is only tinted
    for that moment. Text selected in a text field has no effect: the page
    cannot ask where it is.
  - **A long user message** (more than 14 lines or 1400 characters) shows
    its first twelve lines, faded at the end, and "Show more" / "Show less".
- **Tool activity** (`tools.ts`, `ToolRows.tsx`): the agent's words are the
  content; what it does is one quiet line.
  - A call is a row worded from `kind` and `status`: "Read lib/auth.ts",
    "Running npm test", "Edited lib/auth.ts +9 −4". A command with a
    `description` shows that and no verb ("Run the unit tests"). One without
    shows its first line, less any `cd <dir> &&` (or `;`) it starts with. The
    row's tooltip is the stored `target`. Nothing stored is changed. The path
    of a Read, Edited or Wrote row is a button that opens the file in an
    editor tab (a relative path is in the chat's worktree). A `summary` is a
    quiet word after the target ("in src, *.ts"). A tool of kind `other` has
    no target and says its name and its `summary`: "Used Skill · review"; an
    MCP tool's name is made readable (`mcp__github__create_issue` is "github
    · create_issue").
  - **A row opens to what happened** (`aria-expanded`), when there is
    something to show: a command to the command and, under it, its `output`;
    an edit or a write to its `diff` (`DiffView` in `Diff.tsx`); anything
    else to its `output`. The text of the row is the button; where it is a
    path that opens the file, the arrow after it is. Command and output each
    have Copy. Output is plain monospaced text without its terminal escape
    codes (`stripAnsi`: the daemon keeps them) and, like a diff, scrolls in
    its own box. Whether a row is open is kept in the row and is not saved.
  - **A call that `failed` opens by itself**, once, to about three lines of
    its `output` (they scroll; closing and opening the row shows all of it).
    It does so when it is the last call of the run that ends the transcript,
    and in a fold when the fold is opened. The few lines are a compromise
    with "keeps its height" below: the reason is in sight, and little moves
    when it comes and when the row folds away. A row that stays keeps them
    open when the next call starts. A sub-agent's own failed call does not
    open under its row: the sub-agent deals with it.
  - **In the background**: a command with `background: true` that still runs
    reads "Running in the background: npm run dev", with a steady dot, not
    the pulsing one of a call the agent waits for, and it does not hide the
    thinking dots. Once it has ended the row has its closing line (`output`)
    after the command.
  - A run is tool calls, sub-agents and allowed requests with nothing else
    between them. In a run, everything before the first call that is still
    `running` folds into one row, "Ran 3 commands, read 2 files, edited 1
    file +12 −4": counts by kind in the order they first came, and the lines
    changed. It is a button (`aria-expanded`) that opens to the rows. Fewer
    than two calls never fold.
  - Calls that are `running` stay rows. In the run that ends the transcript,
    when nothing is running, the last call stays a row too: the next call
    takes its place, so the transcript keeps its height while the agent works
    through one call after another. The run folds whole once text or the end
    of the turn follows it.
  - Failed and denied calls fold with the rest and are counted in red on the
    folded row ("2 failed"), whose dot is red too. A `stopped` call (cut
    short by Stop, an interrupt or a restart) reads "Stopped npm test" with
    a plain dot, and is not counted as failed. A request that is pending,
    denied or withdrawn is never folded: it ends the run.
  - A sub-agent's calls, and the sub-agents it started (`subagent` on their
    items), are drawn under its row, one step further in, and fold there by
    the same rules while it works. Once it is over it folds with the calls around it
    as "ran 1 agent"; opened, its row is followed by its own folded calls.
    Calls that failed inside it count on every fold above them.
  - A sub-agent's row is a button (`onAgent`), in a fold too: it shows the
    sub-agent. See "A sub-agent's view" below. The arrow after it opens the
    sub-agent's detail in place: the task (`prompt`); while it runs, what it
    does now (`activity`); once it is over "12 tool uses · 18.4k tokens · 1m
    02s" and its report (`result`, as markdown). One with `background: true`
    is marked "in the background" and has the steady dot.
- **A sub-agent's view** (`subagent.ts`): a click on a sub-agent, on its row
  in the transcript or in Environment > Agents, shows what it is doing in the
  chat's agent tab. `showSubagent(chatId, itemId)` sets it, by chat
  (`useSubagentView`); it is not saved. The view is a second `Transcript`
  over the chat's own, made by `subagentView(items, id)`: the task (`prompt`,
  else `description`) as a message, then the sub-agent's text, its calls, the
  sub-agents it started with their calls, and the requests about them in the
  order they came, then "Done", or why it did not finish. It follows the sub-agent live and has the thinking dots
  while the sub-agent runs and no call of its is running. A bar that stays at
  its top (`.ag-subhead`) has the way back ("‹ Claude Code") and the
  sub-agent's status dot, type and description. The chat's transcript stays
  mounted under it (`.ag-body[data-sub]` hides it), so going back is where
  the reader was. The text bar stays the agent's: sending a message goes
  back to the chat. `mainItems(items)` is the chat without what sub-agents
  said. A sub-agent whose item the daemon no longer keeps shows the chat.
- **The swarm panel** (`SwarmPanel.tsx`, its rules in `swarm.ts`) is above the
  composer, in the chat and in a sub-agent's view. It has a line for each
  sub-agent and workflow that runs, and for those that ended since the last
  message of the person. A lone sub-agent the agent waits for has no panel: its
  row says it all. The head counts every agent, those inside a workflow too
  ("6 agents, 5 running, 1 done"). A line has the state, the description, what
  it does now, and the tools, tokens and time.
  - Only what the provider reported is shown. Of a running one the time counts
    on from `started_at_ms`; one that is over shows its `duration_ms`, or no
    time. A sub-agent with no `started_at_ms` and no sign of life is "Waiting".
  - A sub-agent started by another is indented under it. Of a long list those
    that are done fold into one line. When all is over the panel folds to its
    head, and the next message takes it away.
  - A click on a line shows that sub-agent or workflow; a second click goes back.
  - A narrow pane leaves out the tokens, then the tools.
- **A short window** (500px or less, such as a phone on its side): the panel
  takes at most 28% of the height, less with a line about the queue under it,
  and scrolls. Lines in `.ag-foot` with `role="group"` share a row where they
  fit; give a new one that role, so that the chat or the workflow's agents keep
  their room. While the panel is there, the heading with the way back scrolls
  away with the rest; a click on the panel's line goes back too.
- **A workflow's view** (`Workflow.tsx`) opens like a sub-agent's. It has the
  phases in order, also those not started or not reached, each with its agents.
  A click on an agent shows its task, its model, and its answer or error, as
  far as the CLI reports them, and "Open transcript" once it has begun and the
  CLI has given its id.
- **An agent's transcript** (`WorkflowTranscript.tsx`) lies over the workflow's
  view, which is as it was on the way back. It is asked for when it opens and
  again when the agent's entry in the item changes, at most every 1.5 seconds.
  Nothing changes after its end, so it is then asked for once more, 3 seconds
  after an answer that failed, found no file, or may have come before the last
  lines were written.
  It rests on
  [files the CLI does not promise](#the-transcript-of-an-agent-in-a-workflow):
  when there is nothing to read it says why, over the previews.
- Agents that run in a terminal have no panel: their own screen shows what they
  start.
- **Width, and the Environment tray**: rows run the pane's whole width, with
  24px of padding at the sides and no cap. Where the tray floats over the
  pane (one agent pane, `data-tray="shown"`) the transcript, and a
  workflow's view, wraps around it:
  what is level with the tray ends 24px to its left, what is under its
  bottom edge runs the whole width. See "Wrapping around the tray" below.
- **Approval** (`Approval.tsx`): a `permission` item that is `pending` is a
  card, "<Harness> wants to run a command", with Deny and Allow
  (`POST /permissions/{request_id}`). It shows the request's `description`
  (not when it only repeats the file's name) and what exactly is asked, by
  `detail.type`: `diff` as a diff (`DiffView`) under the file's path,
  `content` as the path and the file's text, `command` as the whole command,
  `json` as the tool's name and its input. Without a `detail`, or with a
  type the app does not know, it shows the target. Above it are the `notes`,
  the warnings among them in the warning colour ("Runs outside the
  sandbox: …"). Nothing is shortened in
  silence: each block scrolls in a box of its own (with the arrow keys too),
  and a `truncated` one says "There is more than is shown here." Such a
  request has no Allow, no "Always allow" and no A or Y key, only Deny and
  **Show all of it**, which loads the whole (`GET /permissions/{request_id}`)
  in the same, taller, box. Allow comes once the end of it has been in sight.
  When the daemon no longer has all of it, or it is too long to show, the card
  says so and the request can only be denied. Under a text
  of several lines is their number ("13 lines."), and under a box that scrolls
  "Scroll to see all of it.", as scrollbars can hide themselves. Long lines
  wrap. A character that does not show, or that turns the text around, is
  written as its code (`‹U+202E›`, `lib/unseen.ts`; the daemon has the same
  set in `core/src/unseen.rs`), in the "Always allow" buttons too.
  Deny opens a field, "Tell the agent what to do instead": Enter (or Deny)
  sends the denial, with what was written as its `message`, or with none;
  Escape (or Back) goes back to the two buttons. With the keyboard on one of
  the buttons that answer, A or Y allows and D or N opens the field. The
  card itself never takes the keyboard, so a click on its text followed by
  typing cannot answer. The pending card is `[data-approval="pending"]`. Once
  answered, anywhere, it collapses to "Allowed" / "Denied" / "Not answered"
  and the target.
  - **Always allow**: under the two buttons, one quiet button for each of the
    request's `suggestions`, with the daemon's wording ("Always allow
    `npm install *` in this chat"). It allows this call and sends the
    suggestion's `id`; Allow stays "this one call". The answered line says
    "Allowed" either way: the item does not record which was chosen.
  - **A plan** (`detail.type` `plan`: the agent asks to leave plan mode) is
    drawn as the plan itself, as markdown in a box that scrolls, with
    Approve (allow) and Keep planning (deny, with a field for what to
    change). A suggestion there reads "Approve and switch this chat to auto
    mode". Claude Code sends none with a plan today. The agent leaves plan
    mode by itself once the plan is approved, and the mode switch follows the
    `session` event. The answered line, "Approved" or "Kept planning", opens
    to the plan again.
- **Question** (`Question.tsx`): a `question` item that is `pending` is a card,
  "<Harness> asks a question", with each question's `header` and text, its
  options as radio buttons (checkboxes when `multi_select`) with their
  descriptions, and "Other" with a field for the person's own words. Writing
  in the field picks Other; Other with nothing written is no answer yet.
  Answer (or Enter in a field) is on once every question has an answer, and
  sends them (`answerQuestion`). Skip leaves them unanswered
  (`dismissQuestion`) and the agent goes on. The card is a form like any
  other for the keyboard, and never takes it by itself. If the answer cannot
  be sent the card stays, with what was picked; answered in another window
  meanwhile (`not_found`) is no error. The card is
  `[data-question="pending"]`, and "Needs your answer" counts it. Picks that
  were not sent are lost when the view is closed or moves to another chat;
  the question itself is not. Once answered it is one line for each question
  with its answer, or "Not answered". The bell's list and the notification
  say "Claude Code asks Which colour?": a click goes to the chat, where it
  is answered.
- **Model**: it is a selector on the text bar's top-left while the agent
  has the whole stage (not in a pane beside others, nor on a phone); under a
  tab strip every agent tab has the provider's mark and its model (not the
  provider's name), and the tab in front the menu button right after them,
  before the chat's title. With both, the menu opens beside the
  one pressed. Both say the model the agent is on
  (`runningModel.ts`): the chat's `model`, in words ("claude-opus-5-5" is
  "Opus 5.5"); until the agent has reported one, and for a terminal agent,
  the model it was asked for; with neither, "Default". A chat whose agent is
  not running says the model picked for its next message. The menu lists
  `GET /models` (asked again each time it opens): one
  section per provider that is installed and not signed out, and in it
  "Default" (the CLI's own choice) and each model chosen for the menu
  (`menuModels` in `types.ts`: those not marked `shown: false`, three per
  provider until more are added, and the model in use whatever is chosen).
  When any model is left out, the menu ends in "More models…", which opens
  Settings > Agent accounts. `/model` lists the same models; a model that is
  left out can still be typed in full. Providers
  that are not installed or are signed out are not in the menu. Picking a
  model of the provider a live chat runs changes that chat's model
  (`POST /chats/{id}/model`); picking one of another provider starts a new
  empty chat on the tab (the old one stays on the daemon, and its agent is
  stopped as `/clear` stops it; a queue pauses); with no live chat
  the pick is used for the next start. A turn that runs is no obstacle: the
  model changes under it, and a pick of another provider leaves the chat to
  finish its turn, as `/clear` does. Everything but the current row is
  disabled only while a first message is on its way to a chat the daemon has
  not answered with yet. The last pick is the default of the next empty
  chat (`localStorage["agents.harness"]` for the provider,
  `localStorage["agents.model"]` for the model), else the first listed
  provider with `chat: true` and its default. A daemon without `GET /models`
  gets one section per installed provider with "Default" only.
- **A provider without a chat** (`chat: false`): the tab shows a terminal
  agent (`GET /sessions`, `TerminalEmbed`), or "Start <name>"
  (`POST /sessions`), with the effort picker beside it when the model picked has
  levels, and, when signed out, "Sign in". There is no text bar.
  A terminal session is bound to its tab like a chat (`tab.ref` holds the
  session's id; `agentForTab`, AgentView.tsx): one session shows in one tab,
  the session a tab starts is that tab's, and a second agent tab can start a
  second agent. A tab that follows the selection, with no chat to show and no
  other harness picked for it by hand, takes the newest running session of
  the workspace that no other tab shows, whatever harness the tab would
  otherwise have: a workspace whose agent runs in a terminal shows that
  terminal. A session that ended lets go of its tab. In a workspace with no
  worktree yet the tab shows no terminal agent, and Start is disabled with
  the reason ("Codex needs a worktree to run in. Name this workspace to make
  one."): a chat is asked to make its own worktree, a program in a terminal
  cannot be, and it would work in the main worktree. Naming the workspace
  makes the worktree, and Start works there. Picking another harness
  on such a tab leaves the agent running and makes the tab an empty one.
- **A tab opened for one workspace** (`ws`) keeps showing it when another
  workspace is selected. Its label then names its workspace's branch after
  the harness (`.ag-tab-ws`), in the tab strip and in the Agents rows
  of a narrow screen's sidebar; in its own workspace, and on a tab that follows the selection, there
  is no branch.
- **Status pills**: `StatusPills` (features/statusline) on the text bar's
  line, given the worktree and, once there is a chat, its id, its model and
  what it knows of Claude Code's status line input (`statusExtra`,
  `usage.ts`): `cost`, `context_window` (from the session's `context`: how
  full it was when the last turn ended) and `rate_limits` (from `limits`).
  The pills are what the user's own status line command prints.
- **Context** (`ContextNote.tsx`): needs no status line command. Once the
  context window is 60% full, a quiet "Context 72% full" stands beside the
  mode switch, with the token counts in its tooltip.
- **Limits** (`LimitNote.tsx`): when an entry of the session's `limits` has a
  `status` other than `allowed`, a quiet line beside the mode switch says
  which and when it starts over: "5-hour limit 92% used, resets 3:40 PM", or
  "Weekly limit reached, resets Fri 9:00 AM". With several, the one reached
  shows and the tooltip has them all. It goes away once the window has
  started over.
- **After a limit** (`ContinueNote.tsx`): when a limit has stopped the agent
  and the provider said when it resets, a line over the text bar says so:
  "Usage limit reached. Resets at 3:40 PM", with "Continue then". That switches
  on, for this chat, that it
  [goes on by itself](#going-on-after-a-usage-limit), and the line becomes
  "Usage limit reached. Continues at 3:41 PM" with "Cancel". While it is on and
  no limit holds, the line says so and has "Turn off"; without a reset time
  from the provider it says that the chat does not go on. Messages in the
  queue do not go out by themselves after a limit, also when the agent went on by
  itself: "Usage limit: 2 messages are waiting", and Send sends them,
  one per turn (`limit_stops`). The command
  `/auto-continue [on|off]` and "Continue by itself after a usage limit" in
  the palette switch it at any time, once there is a chat. Stop while the agent
  waits, and any message, end the wait.
- **MCP servers** (`McpList.tsx`): `/mcp` and the command "Show MCP servers"
  open a list over the text bar: each server, its state in words (how many
  tools, why it failed) and its scope, with a button that connects again to
  one that failed or needs a sign-in. The agent is asked when the list opens,
  and every 2 seconds while a server is connecting. While one has failed,
  "MCP server failed" stands beside the mode switch until the list was opened
  once; the same failure in another chat of the window is not said again. A
  chat without servers shows none of this.

#### What the agent's text may draw

`Markdown.tsx` (the parser), `html.tsx` (the HTML allowlist), `HtmlPreview.tsx`
(whole pages), `files.ts` (files through the daemon).

| Written | Drawn |
|---|---|
| Paragraphs, headings, fenced and inline code, `**bold**`, `*italic*`, `***both***`, `~~struck~~` | As such. Headings never above `h3`. The first word after a fence's marks is its language; the rest of that line (`title="a.ts"`) is allowed and not used |
| `__bold__`, `_italic_` | As such, around whole words only: `snake_case_name` and `pkg/__init__.py` stay as written |
| Lists | Nested, numbered, and task lists (`- [x]`) with a box that cannot be ticked |
| Tables (`\| a \| b \|` over `\|---\|---\|`) | A table that scrolls sideways in its own box. Column alignment is kept |
| `> quotes`, `---` rules | As such |
| `[text](https://…)`, `<https://…>`, a bare `http(s)://…` | A link that opens in a browser tab (`workspace:open-url`) |
| `![alt](https://…)`, `<img src>` | The image. One in the worktree (`![x](docs/shot.png)`) comes from `GET /api/fs/image` |
| `[text](docs/plan.html)`, `` `docs/plan.html` ``, a bare path ending in `.html` | A button that opens the page as a preview under the message. A link to any other file opens it in an editor tab |
| A file's path: `` `lib/auth.ts:42` `` in backticks, or bare (`src/main.rs:10:4`) | A button that opens the file in an editor tab, with the cursor on the line (and column) when one is written. A path needs a `/` and an extension, so `and/or` and `1/2` are not links; a bare path also needs a common ending (`ts rs py md json` … the list is `FILE_EXTENSIONS` in `Markdown.tsx`), and `example.com/a.html` is not a file. Whether the file exists is not checked |
| Inline tags: `a b strong i em u s del ins code kbd samp var mark small sub sup span br wbr img picture source abbr cite q time` | The element, with markdown still read inside it. `&nbsp;`, `&#39;` and the like are decoded |
| `<details>` with `<summary>` | A fold, with markdown read inside it |
| A line that starts with `div p table center h1`…`h6 ul ol dl blockquote pre hr figure` or a sectioning tag | That block, to its closing tag, through the allowlist |
| A fenced `html` block, or a page written straight into the text (`<!doctype html>` … `</html>`) | A preview: Preview / Source. A page starts on Preview, a snippet on Source |
| `<!-- comments -->` | Nothing. One that is never closed is text like any other |
| A fenced `mermaid` block | Its source, as code. Not drawn: the diagrams feature is a canvas, not a Mermaid renderer |
| Any other tag (`<script>`, `Vec<String>`) | In running text, the text as written. Inside an HTML block, unknown tags keep only what is inside them |

Safety rules. The agent's text is not trusted: it can quote a web page or a
file that was written to attack whoever reads it.

- **Nothing the agent writes reaches the app's page as markup.** There is no
  `innerHTML`. HTML is parsed into an inert document (`DOMParser`: no script
  runs, nothing loads) and React elements are built from it, tag by tag.
- **Allowlist, not blocklist.** Only the tags above are built, and for each
  only these attributes: `title`; `href` on `a`; `src`, `alt`, `width`,
  `height`, `align` on `img`; `srcset`, `media`, `type` on `source`;
  `colspan`, `rowspan`, `align` on cells; `start` on `ol`; `open` on
  `details`. No `style`, `class`, `id`, `name`, `target` or `on…` attribute
  is ever copied. `script`, `style`, `iframe`, `object`, `embed`, `svg`,
  `math`, `form` and its controls, `template`, `link`, `meta`, `base`,
  `audio`, `video` are dropped with everything inside them.
- **Addresses.** A link or image address is kept only if it is plain
  `http://` or `https://`, or a path on this machine. `javascript:`, `data:`,
  `file:`, `blob:`, `tauri:` and protocol-relative (`//host`) addresses are
  refused: the words stay, the link does not. A click never moves the app's
  own page; a web link goes to a browser tab, which has its own checks
  (docs/features/browser.md).
- **A whole page is shown in `<iframe sandbox="" srcdoc>`.** The empty
  `sandbox` gives the page an origin of its own that matches nothing and
  switches off scripts, forms, pop-ups and navigating the app, so the page
  cannot call the daemon's API with the app's token or reach the desktop
  shell's commands. A content policy written into the page says it again
  (`default-src 'none'`; only images, styles and fonts may load) and its
  links do nothing. **Scripts stay off**, so an interactive page (tabs, a
  SageOx plan's inspectors) shows its first state only. Never add
  `allow-scripts` or `allow-same-origin` there without showing that the
  frame still cannot reach the daemon or Tauri: together they undo the
  sandbox.
- **A page is not opened in a browser tab.** A browser tab loads `http(s)`
  only, and serving the file from the daemon would hand the page the
  daemon's own origin. A page an agent serves itself (`ox plan render`
  prints a `http://localhost` address) opens in a browser tab like any link.
- **Remote images and styles do load** (in the transcript and in a preview),
  without a referrer. That tells the server it was fetched, as in any
  markdown viewer.
- **Bounds.** HTML nested deeper than 24 levels is drawn as its text, a block
  stops at 2000 elements, a page over 2 MB is shown as source only, an image
  file over 20 MB is refused.
- **Streaming.** Text may end mid-construct. An open fence, tag or fold runs
  to the end; half a tag at the very end (`<a href="htt`) is held back until
  it is whole, and so is a comment that is not closed yet; a table is a table once its rule line is there; a page is
  previewed only once its fence is closed, so the frame does not reload with
  every word.

#### Wrapping around the tray

The tray is fixed in the window, only as tall as its content, and the
transcript scrolls past it. So "level with the tray" is a band of the pane,
not of the content (`trayExclusion.ts`, `useTrayExclusion.ts`).

- **The unit is a block**, not a line: a row, or one paragraph, heading, list
  item or code block of a message. A block keeps clear of the tray while its
  top edge is above the tray's bottom edge (plus 12px). So text is wrapped
  again only when a block crosses that one line, not line by line during a
  scroll, and a block that changes never moves anything above it: the
  reader's place holds without correcting the scroll position. The cost: one
  very tall block (a long code block) stays narrow until its top has passed.
- **Any row is covered**, with no list of row kinds. The hook marks
  containers and CSS does the rest: the children of a `[data-tray-wrap]`
  (`.ag-chat` first) get `margin-right: var(--ag-tray-clear)` and a matching
  `max-width`, up to the one child marked `[data-tray-free]`; it and all
  after it are left alone. Two attributes change per crossing, however long
  the transcript is. The row that the edge cuts becomes a `[data-tray-wrap]`
  itself if it is a plain stack of blocks (block layout, no text of its own,
  no border, background or clipping), and so on into a list: three levels.
  A row that must stay whole can say `data-tray-whole`. A row with its own
  `max-width` needs a rule like `.ag-user`'s to keep it while level with the
  tray.
- **Measured, not assumed**: `exclusion(tray, scroller, content)` gives the
  edge and how much to leave free (`--ag-tray-clear`, on `.ag-scroll`) from
  the tray's real box, so the tray's height, `--tray-w` and the window can
  change. It is null, and nothing is marked, when the tray is hidden, a menu
  over split panes, or gone (the narrow layout). Text is never squeezed under 200px.
- **When**: on scroll (a binary search over the rows' tops; nothing is
  written unless a block crossed), when the tray, the pane or the content
  changes size (`ResizeObserver`), and after each draw. All in viewport
  coordinates, so there is no scroll offset to track.
- **While the agent writes** the end stays in view as before: a block that
  steps aside gets taller, the content's size changes, and the transcript's
  own observer scrolls to the end again. Stepping aside never moves the
  block's own top, so this settles and cannot loop.
- The text bar is separate: `useUnderTray` ends it left of the tray once the
  tray has grown down onto it. A terminal agent's panel ends at the tray.

`agentData.ts` holds what the tabs share (providers, the chat list from
`watchChats`, terminal sessions, the model lists, each tab's picked provider
and model, the open menu),
with one set of watchers for all tabs.

### Text put in the text bar

Other parts of the app can put a text in an agent's text bar, for the person to
read, change and send. `textBar.ts` is the only way in, and it never sends:

- `putInTextBar(worktree, tabId, text)` adds it after what is already there and
  shows the tab; `tabId` null opens a new agent tab. It says what became of the
  text: `done`, `no text bar`, `busy` while a queued message is being changed
  there, or `command` when a command is there (it starts with `!` or `/`): what
  comes after a `!` is run in the person's shell. Keep the text until it is
  `done`.
- `hasTextBar` is true only for a tab that shows a text bar for certain. An
  agent that runs in a terminal has none.
- `AgentPick.tsx` lets the person pick which agent: `useAgentPick(worktree)` and
  `<AgentPick />`.
- `fenced(text, language)` quotes a text that may hold backticks. Its first line
  ends in `quoted`, which is how `holdsQuote` (`composer.ts`) knows such a quote.
  A text without one is put in a quote by `putInTextBar`.
- **A text with such a quote is never a command**, also when a `!` or a `/` is
  put before it later, or it comes back from the queue or with Up: Enter says so
  and sends nothing. Take the quote's first line away by hand and it is a text
  like any other.
- **It names no file** (`withoutMentions`): each `@` that could begin a file's
  name has a backslash before it. Claude Code 2.1.352 puts the file that `@path`
  names in the message, also in a fence, and also from outside the worktree
  (`@/…`, `@../…`). Checked by running it, with a stand-in for the API that kept
  what it was sent. What other agents do with `@` was not checked.

The review tab's comments use it (docs/features/changes.md, "Comments"), and
what GitHub says about a pull request (docs/features/worktrees.md, "Handing it
to an agent"). Text that somebody else wrote has rules of its own: see
[ADR-015](../adr/015-outside-text-reaches-an-agent-only-through-a-person.md).

### Settings: Terminal agents

The older panel for agents that run in terminals (`AgentsPanel.tsx`; also the
`?view=agents` pop-out) shows:

- **New agent**: pick an installed provider, optionally type a prompt, and it
  starts in the active worktree (`useShell().activeWorktree`). With a
  workspace that has no worktree yet selected that is the main worktree, and
  the form says so ("Runs in main, the main worktree: this workspace has no
  worktree yet"): a terminal agent is never a draft's. Disabled, with
  the reason shown, when no worktree is selected, no agent CLI is installed,
  the providers are still being checked ("Checking installed agents…", which
  can take a few seconds) or that check failed (the reason, and "Try again").
- **Sessions** grouped by the worktree that is their home (one group however
  the path is written), the active worktree first, each with its
  provider and state (Running, Finished, Failed (exit N), Stopped). Clicking
  one dispatches `workspace:focus-terminal` with `{ id: terminal_id }` and
  switches the main area to the terminal. A session whose terminal no longer
  exists says "Terminal closed" and is not a link; the panel knows from
  `GET /api/terminal`, which it reads with the sessions, on `terminal` events
  and again when a session is clicked (closing an ended terminal publishes no
  event). A running session has a Stop button, which keeps the terminal; an
  ended one can be removed from the list.
- **Providers** with install and sign-in state, and a Sign in button that
  starts the login terminal and shows it. Sign-in state is read again when
  that terminal exits.

It reloads sessions on every `agents` event, and sessions and providers every
time the events connection (re)opens (`connection` / `open`), because anything
that happened while it was down, a daemon restart included, was not announced.
If Stop finds the agent's terminal already gone (`404`), the list was out of
date: the panel reloads it instead of showing an error.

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
- **Models**, under each provider that lists any (`GET /models`): how many of
  them are in the model menu, and, opened, every model with a tick. Ticking
  one puts it in the menu and unticking takes it out (`PUT /models/shown`),
  at once and for every window on the daemon. A change the daemon refuses is
  undone and said. On a daemon without `GET /models` there is no such list.

### Settings: Chats

`ChatsPanel.tsx`, feature id `chats`. The settings are the daemon's: every
window and device on that daemon shows the same.

- **Chat or terminal**, for each installed agent besides Claude Code that can
  run as a chat (Codex and Antigravity): whether a new one is a chat or runs in a terminal
  (`RunInChoice.tsx`, `runIn.ts`). Kept on this device, unlike the rest. The
  store takes `chat` away from a provider that is to run in a terminal, so
  everything that offers agents follows. A chat that is there stays one.
- After how long an idle agent is shut down (10 minutes, 30 minutes, 1 hour,
  4 hours, 1 day, or never). See [Agents that sleep](#agents-that-sleep).
- After how long an unused chat is deleted (never, 30 days, 90 days, 1 year).
  Any choice but never says how many chats would go now and asks first. See
  [Deleting chats](#deleting-chats).
- The chats whose worktree is gone (`GoneChats.tsx`), with their number, to
  delete one or all after a confirmation. A worktree on a disk that is not
  connected looks gone too, which the confirmation says.

## For tests in other crates

`workspace_core::agents::testing` has `FakeSpawner` and `FakeRunner`. Build the
service with `agents::Service::with_runner(ctx, spawner, runner)` so a test
never runs a real CLI. `FakeSpawner::respawns()` lists the terminals started
again after a restart; building a second service on the same data directory is
the restart. A fake terminal has never been active until the test says so
with `FakeSpawner::active_now(id)` or `active_at(id, at_ms)`, which is what
lets a terminal session be linked to a worktree it "created". `crates/daemon/tests/agents.rs` shows how to assemble a
`Core` around it.

A command that lists models fails with a `FakeRunner` until the test says
what it prints: `FakeRunner::printing(program, output)` (for `claude`, the
lines it answers with), changed later with `print(program, Some(output))` or
`print(program, None)`. `sign(program, exit_code)` changes a program's
sign-in state on a runner already in use, and `directories()` lists where
each listing command was run.

For chats there is `ScriptedClaude`: `sh` running a script
(`FAKE_CLAUDE_SCRIPT`) that prints what Claude Code prints, decoded by the
real Claude codec. A word in the user message picks what it does (`hello`,
`edit`, `permission`, `subagent`, `worktree`, `swarm`, `hang`, `garbage`,
`fail`, `crash`, `quit`, and `which`, answered with "resumed <id>" or "fresh" depending on how it was
started). Its model is `claude-test-1`, or what follows `--model` in its
arguments; a `set_model` request is answered with `full-<id>`, or with an
error for the model `no-such-model`. Asked to `initialize`, it lists two slash
commands, `compact` and `usage`.
Build the service with

    agents::Service::with_chat_adapters(
        ctx, spawner,
        Arc::new(FakeRunner::default().with("claude", None, Some(0)).at("claude", "/bin/sh")),
        scripted_claude(),
    )

`crates/core/src/agents/chat/tests.rs` covers the permission round trip,
interruption, a crash mid-stream and malformed lines this way, and restarts:
a second service on the same data directory after `chat.flush()` (what a
crash leaves) or `chat.shutdown()`. `chat.put_idle_to_sleep(now_ms)` is what
the daemon does by itself now and then, with the time given by the test:
nothing waits for time to pass.
