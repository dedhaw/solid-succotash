# Workspace wireframes

Static mocks of the Workspace window, agreed on a design canvas on 30 Dec 2026. Design only: nothing under `apps/desktop` uses these files.

- `../plans/workspace-ui-spec.html`: start here. One self-contained page with the decisions, all 41 screens, layout numbers, colours and behaviour. Also saved to ox plans as `workspace-ui-screens-rules-and-behaviour`.
- `screens/*.dc.html`: the 41 artboards as they are on the canvas, 1410x800 each, inline-styled. `screens/canvas.json` is the canvas index (titles and positions). They load a `support.js` that only exists on the canvas; opened directly they still show the markup.
- `generate.py`: the script that wrote most of the artboards. It was run from a scratch folder (it reads `project/Selected.dc.html` and needs a `PREV` folder), so treat it as a record of the exact values, not a ready tool. Environment variables pick the variant: `TAB`, `VIEW`, `WT`, `CHAT`, `SIDE`, `NOTIF`, `SEL`, `OUT`, `TITLE`.

## Settings screens

The eight `Set*.dc.html` screens sit on a second canvas page, "Settings" (`pages` in `screens/canvas.json`). They are written by `generate_settings.py`, which borrows the page head from `Selected.dc.html`; its input and output paths are the ones used when it was last run and need pointing at `screens/` before running it here.
