# Agent CLIs: what works

What was seen on 31 December 2026 on macOS, with each CLI run for real through
a daemon, on its cheapest model, in throwaway folders. How each one is started
is in [agents.md](agents.md#built-in-providers).

| CLI | Version |
|---|---|
| Claude Code | 2.1.352 |
| Codex | 0.179.0 |
| opencode | 2.5.1 |
| Antigravity (`agy`) | 1.6.7 |
| Gemini CLI | not installed: only "not installed" was tested |

**yes**: seen to work. **fixed by #N**: broken on `main` when this was
written; works with that pull request. **no**: broken or missing in the app.
**CLI: no**: the CLI does not have it. **not tested**: nobody looked.

| | Claude Code, chat | Claude Code, terminal | Codex | opencode | Antigravity |
|---|---|---|---|---|---|
| Found, with version | yes | yes | yes | yes | yes |
| Signed in or out | yes | yes | yes | CLI: no yes/no answer, shown as unknown | yes [^agy] |
| Starts | yes | yes | yes [^update] | yes | yes |
| Lists models | yes | yes | yes | fixed by #251 | yes |
| Starts with a chosen model | yes | yes | yes | fixed by #251 | yes |
| Switches model in a session | yes | not tested | not tested | not tested | not tested |
| Effort chosen in the app | yes | the API only, with #346 | fixed by #346 | CLI: no | with the model: each level is one of its models |
| Message, streamed answer | yes | yes | yes | yes | yes |
| Shows tool calls | yes | yes | yes | yes | yes |
| Asks, approve | yes | yes [^auto] | yes | yes | yes |
| Asks, deny | yes | yes [^auto] | yes | yes | yes |
| Interrupt a turn | yes | yes | yes [^bg] | yes | yes |
| Stop leaves nothing running | yes | yes | fixed by #227 and #251 [^server] | fixed by #251 | yes |
| Message during a turn | on 1 January 2027, 2.1.352: with a queue id the CLI holds it and reads it after the tool call that runs; without one the daemon refuses it (400) | yes | yes | yes | yes |
| Slash commands | yes | yes | yes | yes | yes |
| `/monitor-pr` | the CLI lists the skill the app installs [^monitor]; a run was not tested | not tested | not tested | not tested | not tested |
| Reads an image | yes | yes | yes | attached; the free model used takes none | yes |
| Comes back after a daemon restart | yes | yes | yes | yes | yes |
| The same, started but never used | not tested | fixed by #286 | yes | yes | fixed by #255 |
| Usage and limits | yes, in the app | not tested | in the CLI (`/status`) | in the CLI, context only | in the CLI (`/usage`) |
| Notification when it ends | not tested | name fixed by #267 | name fixed by #267 | yes | name fixed by #267 |
| "Needs you" while it asks | yes, from the daemon | fixed by #322 [^says] | fixed by #322 [^says] | fixed by #322 [^says] | fixed by #322 [^says] |
| Says when it is done | yes, from the daemon | fixed by #322 | fixed by #322 | CLI: no, it only says it is idle | fixed by #322 |
| Error when not installed | not tested | not tested | not tested | not tested | yes, names the program |
| When signed out | yes, says so in the chat | the CLI's own screen | the CLI's own screen | not tested | not tested |
| Process killed from outside | yes, can go on; ending the command it ran is fixed by #309 | session says failed; notification not tested | announced since #293 | announced since #293 | announced since #293 |
| Quits cleanly by itself | not tested | yes | yes | yes | yes |

### Codex as a chat

With #383, #384, #385 and #390, Codex runs as a chat too. The column above is
Codex in a terminal. The chat, with the real CLI:

| | Codex, chat |
|---|---|
| Starts, streamed answer, tool calls | yes |
| Model and effort | yes; the model was also switched in a session, and back to the default |
| Asks, approve and deny | yes, for commands and for a change to two files; a reason for "no" arrives |
| Interrupt, Stop | yes, and the command it ran is gone |
| Comes back after a daemon restart | yes, it knew the conversation; a turn that was cut off went on |
| Process killed from outside | yes, also in the middle of a turn, while a request waited or a command ran: the chat says so, nothing was carried out, and the command is gone. The chat can go on after the first time; killed again before a turn ends, it has ended |
| "Needs you" while it asks | yes, in the sidebar and the bell |
| A second try without the sandbox | asks, allowed and denied. Every request for a command says that it may run outside the sandbox, since Codex does not tell |
| Network | off in the sandbox (`curl` failed). A request for the network by itself was not seen: Codex sends it only with a proxy that is off by default |
| An MCP server's tool | asks, allowed and denied. A server's own question is refused, also one that copies Codex's words [^forge], except when Codex is set to call that tool without asking (see [agents.md](agents.md)) |
| A sub-agent's command | asks, allowed and denied, also after the chat's own turn ended. Interrupt ends it, with #445 also after that turn [^later] |
| Codex's own questions | yes, with #421 |
| Images | yes, with #422: one picture; six of together 20 MB with a stand-in for the model. For a model that takes none, the app says so before sending and keeps the picture, with #471 [^later]; not for the first message of a chat on Codex's own default model |
| Context meter | yes, with #423 |
| Its plan | yes, with #468: a row says how far it is, and a sub-agent's plan is under the sub-agent [^later]. Codex makes plans only with `tools.update_plan.enabled = true` in its own settings |
| Usage and limits | yes, with #502: both limits, and a refused turn that can go on at the reset [^later]. Not seen with a real account |
| Slash commands | yes, with #509: the skills and `/compact` [^later]. The other commands are in Codex's terminal screen only |
| MCP servers | yes, with #503: a list with one that failed, which could be connected again [^later] |
| Modes | Ask, Accept edits and Plan. No Auto |
| Fork and rewind | yes, with #515 [^later]. A turn that was cut off is left out of a copy, which says so |
| Message during a turn | the app keeps it and sends it after the turn [^web]; the daemon refuses it (400) |
| When signed out | the app lists it as signed out and offers no models; a chat that is there fails with Codex's 401. That it says "not signed in" is only in a test |
| When not installed | not offered; the daemon names the program it looked for |

### Antigravity as a chat

With #490 and those after it, Antigravity runs as a chat too, through
`agy acp`. The column above is Antigravity in a terminal. The chat was tried
with the real agy 1.6.7, an empty home and a stand-in for the model, through a
daemon. **No answer of a real model has been seen in it.**

| | Antigravity, chat |
|---|---|
| Starts, streamed answer, tool calls, changes to files | yes |
| Model and effort | yes; each level is one of its models. Switched in a session, the next request asked for the other model |
| Asks, approve and deny | yes, for commands and new or changed files. Once only: agy offers no "always allow" |
| Modes | Ask, Accept edits and Plan, with #492. agy has no Auto |
| When agy's own settings say never to ask | it acts without asking, and the chat says so all the time, with #501 [^web] |
| Interrupt, Stop | yes, and the command it ran is gone |
| Comes back after a daemon restart | yes, it knew the conversation |
| A sub-agent's command | asks, and has the sub-agent's row |
| Its own questions | as text with numbered options; the next message answers |
| Images | yes, also from the browser [^web] |
| Context meter | yes, the tokens agy says, in the daemon's answers |
| Its list of steps | yes, with #510 [^web] |
| Slash commands | yes, with #510: the menu shows those agy lists [^web]. A person's skill was in the daemon's list, and given to the model when it was sent |
| Usage and limits | with #506. The command behind it was run once with a real sign-in; the row in the app is only in tests |
| An error of the model's | the turn fails with agy's words, with #513: an ordinary message and `/compact`, refused by the stand-in. A real limit was not reached |
| When signed out | only in a test |
| MCP servers | not tested |
| Fork and rewind | no |

opencode has the same protocol but stays in the terminal: one of its tools ran
code without asking.

Not looked at for any of the terminal agents: how the sidebar shows these states. The daemon's
session status was right in every row above unless it says otherwise.

[^agy]: Without credentials `agy login --status` exits 1. A signed out session
    was not started, since it might open a browser.
[^update]: When a new version is out, Codex shows its update question first and
    the prompt waits behind it: #211. All but opencode also ask whether to
    trust a folder they do not know.
[^auto]: Started with `--permission-mode manual`. In the owner's "auto" mode it
    did not ask.
[^later]: Seen with Codex 0.180.0, with a stand-in for the model.
[^says]: From the CLI's own reports over OSC 7501, see
    "What a terminal agent says it is doing" in agents.md once #322 is merged.
    Seen in the daemon's answers, for a permission and for a question. Codex
    does not say what it waits for.
[^bg]: Codex keeps a command it had put in the background; its `/stop` ends
    it. That is its own design.
[^monitor]: Claude Code 2.1.352, asked for its commands with the skill in its
    folder. A chat of another provider is sent the skill's text instead.
[^forge]: The real CLI and two test servers, with a stand-in for the model.
[^web]: The web UI in headless Chrome, with a stand-in for the model.
[^server]: Seen with a private app server, not with the shared one.

Approvals were asked for with settings for that session only: Codex `-s
read-only -a on-request`, opencode `permission.bash = "ask"`, Antigravity
`toolPermission: "request-review"`. With the settings on this machine, Codex
and opencode ran the same command without asking.

## Doing it again

Use a daemon of your own (`workspaced --data-dir <temp> --port <free>`) and
throwaway folders. Things that got in the way:

- Accepting a trust question writes to the CLI's global settings. Trust for one
  session: Codex `-c 'projects={"<dir>"={trust_level="trusted"}}'`, Antigravity
  `--settings '{"trustedWorkspaces":["<dir>"]}'`. Put them in a provider of
  your own ([agents.md](agents.md#your-own-providers)).
- To see what is left after Stop, have the agent run `sleep` with a number
  nobody else uses, and look for that.
- On a very busy machine opencode can give up waiting for its own server
  ("Connection lost"). It was seen once in more than 20 starts.
