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
| Effort chosen in the app | yes | no, #210 | no, #210 | no, #210 | no, #210 |
| Message, streamed answer | yes | yes | yes | yes | yes |
| Shows tool calls | yes | yes | yes | yes | yes |
| Asks, approve | yes | not tested [^auto] | yes | yes | yes |
| Asks, deny | yes | not tested [^auto] | yes | yes | yes |
| Interrupt a turn | yes | yes | yes [^bg] | yes | yes |
| Stop leaves nothing running | yes | yes | fixed by #227 and #251 [^server] | fixed by #251 | yes |
| Message during a turn | daemon refuses it (400); the app's queue was not tested | yes | yes | yes | yes |
| Slash commands | yes | yes | yes | yes | yes |
| Reads an image | yes | yes | yes | attached; the free model used takes none | yes |
| Comes back after a daemon restart | yes | yes | yes | yes | yes |
| The same, started but never used | not tested | fixed by #286 | yes | yes | fixed by #255 |
| Usage and limits | yes, in the app | not tested | in the CLI (`/status`) | in the CLI, context only | in the CLI (`/usage`) |
| Notification when it ends | not tested | name fixed by #267 | name fixed by #267 | yes | name fixed by #267 |
| "Needs you" while it asks | yes, from the daemon | no, #184 | no, #184 | no, #184 | no, #184 |
| Error when not installed | not tested | not tested | not tested | not tested | yes, names the program |
| When signed out | yes, says so in the chat | the CLI's own screen | the CLI's own screen | not tested | not tested |
| Process killed from outside | yes, can go on; the command it ran stays, #209 | not tested | announced since #293 | announced since #293 | announced since #293 |
| Quits cleanly by itself | not tested | yes | yes | yes | yes |

Not looked at for any of them: how the sidebar shows these states. The daemon's
session status was right in every row above unless it says otherwise.

[^agy]: Without credentials `agy login --status` exits 1. A signed out session
    was not started, since it might open a browser.
[^update]: When a new version is out, Codex shows its update question first and
    the prompt waits behind it: #211. All but opencode also ask whether to
    trust a folder they do not know.
[^auto]: It was in the owner's "auto" mode, which did not ask.
[^bg]: Codex keeps a command it had put in the background; its `/stop` ends
    it. That is its own design.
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
