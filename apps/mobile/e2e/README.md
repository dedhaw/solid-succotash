# The iPhone app's tests

Two suites. Both start a throwaway `workspaced` with made-up repositories and
the stand-in agents of the BDD suite (`daemon.ts`). On a Mac a real agent CLI
is kept out of its reach, since a message to one costs money; the run stops if
the daemon finds one anyway.

|           | `make test-phone`                                                      | `make test-sim`                                                                               |
| --------- | ---------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| Where     | this folder                                                            | [`../sim-tests`](../sim-tests)                                                                |
| What runs | the built UI, in Playwright's WebKit with an iPhone's screen and touch | the built app, in an iPhone simulator, driven by XCUITest                                     |
| For       | what the UI does: nearly everything                                    | what only iOS can show: its keyboard, the Keychain, pairing links, plain HTTP, the background |
| Needs     | nothing more                                                           | Xcode, and `make ios-init` once                                                               |
| In CI     | after a merge, and before a release                                    | no                                                                                            |

## This suite

    make test-phone                          # build, then everything
    make test-phone ARGS="agent.spec.ts"     # one file
    npx playwright show-report apps/mobile/playwright-report

Each worker has a daemon of its own. A test gets `phone`: a page that is paired
with it, `phone.openRepo()` and the daemon itself, to act as another device
(`daemon.api`) or as a machine that goes away (`daemon.down()`, `daemon.up()`).
`E2E_UI_PORT` (1630) is the port the UI is served on.

Find things as a person does, by role and name, and tap them. What a native
command answers can be faked through `window.__TAURI_INTERNALS__`.

## The simulator suite

`run.ts` builds the app, creates a simulator called "Workspace tests", runs
`Tests/PhoneTests.swift` in it and deletes it. Other simulators are left alone.
The tests are one story: when one fails, those after it are skipped. A picture
of the end of each is in `sim-tests/build/pictures`. At the end it checks that
the daemon's token is in none of the app's own files (ADR-013).

`ARGS="--no-build"` uses the app as it was last built, `ARGS='--device "iPhone
17e"'` another model.
