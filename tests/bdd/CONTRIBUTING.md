# Adding a scenario

Read [README.md](README.md) first for how to run the suite.

## The bar

A scenario says what a person set out to do and what they then saw. It is
worth keeping only if it would go red when that journey breaks.

- **Name it after the person and the goal**: "Dana runs a command in a
  worktree's terminal", not "Terminal test" or "POST /api/terminal works".
- **Steps speak the user's language.** No selectors, button names, routes or
  API names in a `.feature`. Those belong in a driver.
- **One `When`.** Two actions are two scenarios.
- **`Given` seeds; `When` acts; `Then` observes.** Seed through the daemon's
  API when the state lives in the daemon. Only state that lives in the window
  (which worktree is selected) is set up by clicking.
- **Every scenario has a `Then` about something the user sees or keeps**:
  listed, saved, still there after a reload. "The panel rendered" is not one.
- **See it fail.** Before you trust a green scenario, break what it covers
  (or change the expected text) and run it. If it stays green, the `Then`
  checks the wrong thing.
- **`@pending` is for behaviour that is specified but not built**, with a
  comment saying what is missing. `@wip` is for a scenario you are still
  wiring. Neither is ever used to make a red scenario disappear.

## Where things go

For a fix in area `<area>` (connection, shell-state, terminal, agents,
worktrees, editor, machines, relay, notifications, models):

| What | Where |
|---|---|
| The scenario | `acceptance/features/<area>.feature`. One file per area; add to it if it exists. |
| A new `Given` or `When` sentence | `acceptance/business-actions/<slug>.md`, one sentence per file |
| A new `Then` sentence | `acceptance/verifications/<slug>.md`, one sentence per file |
| Browser interactions | `acceptance/drivers/web/<area>.ts` (kebab-case file name) |
| Daemon API calls | `acceptance/drivers/daemon/<area>.ts` |

Do not edit another area's step definitions or the shared helpers
(`drivers/web/page.ts`, `drivers/web/shell.ts`, `drivers/daemon/api.ts`) to
suit your scenario: eleven branches touch this directory at once. Add a verb
to your own driver module instead, and import the helpers.

## Reuse these steps verbatim

They already exist. Writing a second step definition for the same sentence
stops the compile.

| Step | Does |
|---|---|
| `Given <persona> has Workspace open and connected to the machine` | Loads the UI already pointed at the run's daemon. The start of almost every scenario. |
| `Given <persona> has the repository "repo-NN" in Workspace` | Registers a fixture repository with the daemon. Put it before the step above. |
| `Given <persona> has selected the "main" worktree of "repo-NN"` | Opens the repository and selects the worktree in the sidebar. Needs the two steps above. |
| `Given <persona> has Workspace open on a device that has never connected` | A browser with no saved machine: the connect screen is showing. |
| `When <persona> adds the repository "repo-NN" by its path` | Adds a repository by typing its path on the welcome screen. |
| `When <persona> creates a worktree of "repo-NN" for the new branch "<branch>"` | |
| `When <persona> runs "<command>" in a new terminal` | Lowercase letters, digits and spaces only. |
| `When <persona> adds "<text>" to the file "<file>" and saves it` | Same limit on the text. |
| `When <persona> sends a test notification from Settings` | |
| `When <persona> connects to the machine with its address and token` | Through the connect screen. |
| `Then <persona> sees the "<branch>" worktree of "repo-NN" in the sidebar` | |
| `Then <persona> sees "<text>" in the terminal` | |
| `Then <persona> still sees "<text>" in the file "<file>" of "repo-NN" after reloading Workspace` | In the editor after a reload, and on disk through the daemon. |
| `Then <persona> sees "<title>" among the recent notifications` | |
| `Then <persona> sees that Workspace is connected to the machine` | |

Personas: **Dana** (works at the machine, already connected) and **Sam** (on
a device that has to connect first). Add one in `acceptance/personas.md` only
if neither fits; invented names only.

## New step sentences must not collide

Attest stops the compile when one sentence matches step definitions in two
files, and placeholders are greedy: `{persona} sees "{text}" in the terminal`
and `{persona} sees "{text}" in the {place}` both match the same step.

- **Every new sentence names its own area's noun** outside the placeholders:
  "…in the agents list", "…on the relay panel", "…among the saved machines".
- **Check before you write it**:

      grep -rn '^    - ' tests/bdd/acceptance/business-actions tests/bdd/acceptance/verifications

- Name the file after the sentence (`agent-listed-as-running.md`) and use the
  same slug as its `source.id`.
- `make bdd` compiles with `--strict`: a step that matches nothing fails the
  run instead of silently dropping the scenario.

## Fixture repositories

`scripts/bdd.sh` creates `repo-01` .. `repo-40` for every run. Each has
`README.md`, `notes.txt` (`notes for repo-NN`), `greeting` (`greetings from
repo-NN`), `src/main.rs` and one commit on `main`. Steps refer to them by
name; the driver turns a name into a path with `repoPath(ctx, "repo-NN")`.

All scenarios of a run share one daemon and run at the same time, so:

- **use only repositories from your own range, one per scenario**;
- **never assert on a whole list** (repositories, terminals, notifications):
  other scenarios are adding to it. Look for your own item.
- give things you create (branches, files, machine names) names of your own.

| Range | Area |
|---|---|
| 01-09 | the baseline scenarios (01-04 in use) |
| 10-12 | connection |
| 13-15 | shell-state |
| 16-18 | terminal |
| 19-20 | agents |
| 21-24 | worktrees |
| 25-28 | editor |
| 29-30 | machines |
| 31-32 | relay |
| 33-34 | notifications |
| 35-36 | models |
| 37-40 | spare |

## A worked example

The terminal scenario, top to bottom.

`acceptance/features/terminal.feature`:

```gherkin
Feature: Terminal
  A terminal opens in the selected worktree and runs on the machine, so a
  command sees that worktree's files.

  @critical
  Scenario: Dana runs a command in a worktree's terminal
    Given Dana has the repository "repo-03" in Workspace
    And Dana has Workspace open and connected to the machine
    And Dana has selected the "main" worktree of "repo-03"
    When Dana runs "cat greeting" in a new terminal
    Then Dana sees "greetings from repo-03" in the terminal
```

The `Then` asks for what the command printed, which only appears if the
terminal really ran in that worktree. Asking for `cat greeting` would pass on
the echo of the keys alone.

`acceptance/verifications/terminal-shows.md` binds the `Then` sentence to a
driver verb and says what must be true of its result:

````markdown
---
aliases:
  verification:
    - '{persona} sees "{text}" in the terminal'
---

# Then: the terminal shows text

```yaml runspec=verification
version: 2
source:
  kind: verification
  id: terminal-shows
operations:
  - call:
      surface: web
      module: terminal
      verb: shows
    body:
      text: $TEXT
    assert:
      - expr: ".data.shown == true"
        check: the terminal shows the expected output
```
````

A `Given` uses `aliases: fast:` with `runspec=fast`, a `When` uses `primary`,
a `Then` uses `verification` (with `kind: verification`). `"{text}"` in the
sentence arrives as `$TEXT` in the body. Assertions are only `==` and `!=`
against a literal, so the verb does the judging and returns a boolean.

`acceptance/drivers/web/terminal.ts` holds the verb:

```ts
export const verbs = {
  /** Whether the terminal this scenario opened with `run` shows `text`. */
  async shows(
    ctx: VerbContext,
    body: { text: string },
  ): Promise<{ shown: boolean; screen: string }> {
    const pane = ctx.state.get(PANE_KEY);
    if (typeof pane !== "string") {
      throw new Error("This scenario has not opened a terminal yet.");
    }
    const screen = await screenOf(ctx, pane, body.text);
    return { shown: screen.includes(body.text), screen };
  },
};

export const verbsMeta = {
  shows: { title: "Look for text in the terminal" },
};
```

`run` left the pane of the terminal it opened in `ctx.state`, which lasts for
the scenario; `screenOf` reads that pane and waits for the text.

Returning what was read (`screen`) beside the verdict puts it in the report,
so a failure shows what was there instead.

## Writing a driver

Helpers in `drivers/web/page.ts`; each is one row and one screenshot in the
report, and throws with its label when the browser could not do it:

| Helper | For |
|---|---|
| `open(ctx, label)` | Load or reload the app. |
| `see(ctx, selector, label)` / `gone(ctx, selector, label)` | Wait for something to appear or leave. |
| `click`, `fill` | `fill` works on `<input>` and `<textarea>` only. |
| `typeKeys(ctx, text, label)`, `press(ctx, key, label)` | Type into what has focus (terminal, code editor). |
| `read(ctx, selector, project, label, { done })` | Read the page, waiting until `done` holds. |
| `textOf`, `textContaining` | The text of one element. |
| `findByText`, `clickText` | Find a control by role and name (its text or `aria-label`). The first choice for buttons, tabs and menu items. Skips anything in an `inert` or `aria-hidden` region. |
| `q(value)` | Quote a value for an attribute selector. |

From `drivers/web/shell.ts`, which knows the window so that area drivers do
not have to: `openRepository(ctx, repo)`, `selectWorktree(ctx, repo, branch)`,
`selectedWorktree(ctx)`, `workspaces(ctx, branch, label)`,
`showTab(ctx, "Editor")`, `tabInFront(ctx)`, `tabView("Terminal")`,
`openSettings(ctx, "Machines")`, `closeSettings(ctx)`, `connected(ctx, label)`.
From `drivers/web/worktrees.ts`: `openWorktreesPage(ctx, repo)`. From
`drivers/web/terminal.ts`: `openTerminal(ctx)`, `runIn(ctx, pane, command)`,
`screenOf(ctx, pane, wanted)`. From
`drivers/daemon/api.ts`: `daemonCall(ctx, method, path, { query, body })`,
`repoPath(ctx, repo)`, `daemonFacts(ctx)`.

### The window changes; go through `shell.ts`

The shell has been redesigned twice since this suite began, and each time
every driver that named a bar or a layout class broke. So:

- **Never name where a control sits** (`.topbar`, `.sidebar`, `.main .tabs`).
  Find it by role and name inside `.shell`:
  `clickText(ctx, { within: ".shell", candidates: "button", text: "Settings" }, …)`.
- **Use the helpers above for everything about the window**: which repository
  is open, which worktree is selected, which tab is in front, opening
  Settings. If the shell changes again, `shell.ts` is the one file to fix.
- The hooks `shell.ts` itself relies on are the ones `docs/ui-shell.md` gives
  as the shell's contract: `.shell[data-repo]`, the regions' `aria-label`s
  (`Welcome`, `Workspace`, `Workspaces`, `Environment`, `Repositories`), and
  `.st-view[aria-label="<kind>"][aria-hidden="false"]` for the tab in front.
- **One repository is open at a time.** A worktree is selected by opening its
  repository first (`selectWorktree` does both). The agents list, the
  terminal and the editor are tabs of the stage and exist only once a
  repository is open: call `openRepository` before looking for them.
- **Hidden things stay in the page.** The welcome screen, a lone pane's tab
  strip and closed menus are `inert` / `aria-hidden`, not removed. A bare
  `click` on one times out; `clickText` does not see them.

Things that will cost you an hour if nobody tells you:

- **Import siblings with a `.js` ending and types with `import type`**:
  `import { click } from "./page.js"`. Drivers are transpiled and shipped
  into the microVM; a `.ts` specifier or a runtime import of
  `@sageox/attest` is refused. Only files under `drivers/` travel, and each
  must export a `verbs` object with at least one verb.
- **A selector must match exactly one element**, in plain CSS. No text
  selectors, no XPath. Use the hooks the app gives people: `aria-label`,
  `title`, roles, `:has()`, `:not([hidden])`. Hidden panels stay mounted, so
  scope to the visible one.
- **You may not change app source to add a test hook in a BDD change.** If
  there is no stable way to reach something, use `findByText`, or tag the
  scenario `@pending` and say why.
- **`press` knows lowercase letters, digits, space and named keys** (`Enter`,
  `Tab`, `Escape`, `Backspace`, arrows). No capitals, punctuation or
  modifiers: no `Cmd+S`, no `.`, no `/`, no `-`. Pick commands and text that
  need none (`cat greeting`), or reach the action another way (the editor
  scenario saves through "Save and close").
- **Terminals are shared: never type before you have found your own tab.**
  Every window lists every terminal on the daemon, and until your new one
  exists the panel shows somebody else's. `.terminal-pane:not([hidden])` is
  therefore not "my terminal", and keys typed too early land in another
  scenario's shell. Use `openTerminal(ctx)` from `drivers/web/terminal.ts`: it
  returns the pane of the terminal this scenario just opened (a tab that is
  new, selected, and started in the selected worktree). Then `runIn(ctx, pane,
  command)` and `screenOf(ctx, pane, wanted)`, always with that pane. Select a
  worktree first; it is part of how the terminal is recognised.
- **Never sleep.** Wait for the thing: `see`, `gone`, or `read` with `done`.
- **`read` runs your functions in the page**, as source text. Build them with
  `JSON.stringify` for any value you splice in, and only read.
- **The daemon's token comes from `daemonFacts(ctx)` and nowhere else.**
  Never put it, the daemon's address or a path of the run in a `.feature` or
  a step definition.
- **The page is a build of the UI**, so there are no React dev warnings in
  the console to rely on.

## Running your scenario

Use ports of your own, so you can run beside everyone else:

    BDD_UI_PORT=1531 BDD_DAEMON_PORT=7551 make bdd BDD_ARGS="features/<area>.feature"

`BDD_ARGS` goes to `attest exec`: a feature path, `--scenario "<exact name>"`
to rerun one scenario, `--tag critical`.

A green narrowed run says nothing about the rest. Before you push, run the
whole suite once with no `BDD_ARGS` and quote that run's id.

## Reading a failing run

The last lines of the run name each failed scenario and the check that did
not hold:

    failed   features/terminal.feature › Dana runs a command in a worktree's terminal — the terminal shows the expected output: .data.shown == true but got false

Then:

    make bdd-report            # builds and opens the HTML report of the last run
    make bdd-report RUN=<id>   # a particular run

Open the scenario's page: every step, every browser action under it with a
screenshot taken after it, the browser console on failure, and the network
log. What a verb returned is under the step ("Driver API call"), which is
where `screen`, `worktrees` or `titles` show what was really there.

Which kind of red is it?

- **exit 4**: a check failed. The app or the scenario is wrong.
- **exit 2**: the harness could not run: setup, a microVM that did not boot,
  or the warm-up (the UI could not load or reach the daemon at all). Nothing
  was learned about the app. `BDD_KEEP=1` keeps the daemon and UI logs.
- **exit 3**: compiled plans are stale. `make bdd` always recompiles, so this
  only shows up when calling `attest exec` by hand.
