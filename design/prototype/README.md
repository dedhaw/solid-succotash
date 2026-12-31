# Workspace clickable prototype

An animated, clickable prototype of the Workspace window, built from the wireframes in `../wireframes`. Design only: nothing under `apps/desktop` uses it.

Open `index.html` in a browser. No build step, no dependencies (fonts load from Google Fonts).

- `js/core.js`: all state, actions and the simulated agents. Everything else only renders.
- One script and stylesheet per region: `sidebar` (and welcome), `topbar` (and menus, toasts, confirm), `stage` (panes, tabs, splits), `agent`, `env` (Environment tray), `tools` (terminal, browser), `editor`, `diagrams`.
- `CONTRACT.md`: the rules the parts were built against (regions, state shape, actions, geometry, product rules).

Drag a tab to a pane's edge to split, onto another tab strip to move it, or along its strip to reorder. Click a file in the Environment tray to open it in the editor.

Keys: Cmd/Ctrl+O open repository or repo menu, Cmd/Ctrl+B sidebar, Cmd/Ctrl+1-9 workspace, Cmd/Ctrl+\ split.

Checked with a scripted headless click-through only; animations and drags have not been tested by hand. Finder and folder deletion are shown as toasts, since a page cannot do either.
