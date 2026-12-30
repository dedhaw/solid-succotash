# Diagrams

A tab for drawing system architecture: boxes and other shapes, text, arrows
that stay attached to the shapes they connect, pan and zoom, undo, and export
to PNG or SVG. The canvas is [Excalidraw](https://github.com/excalidraw/excalidraw)
(MIT), bundled with the app; it works offline.

UI only: `apps/desktop/src/features/diagrams/`. There is no daemon code; files
go through the `fs` slot's API (`docs/features/editor.md`), so diagrams work
the same against the embedded daemon and a remote one.

## What the user gets

- A list of the worktree's diagrams on the left; click one to open it.
- **New diagram** asks for a name and creates the file. Rename and delete are
  on each row (delete asks first).
- Edits are saved automatically, 0.8 s after the last change. The header says
  `Edited`, `Saving…`, `Saved` or `Not saved`. Pending edits are also written
  when you open another diagram, switch tab, or switch worktree.
- If the file changed on disk under your unsaved edits (an agent rewrote it),
  nothing is written; you choose **Reload from disk** or **Overwrite**.
- A diagram you have not edited is refreshed from disk when you come back to
  the tab or the window, so an agent's changes show up.
- With no worktree selected there is one **scratch diagram**, kept in this
  device's `localStorage` (key `workspace.diagrams.scratch`) and nowhere else.
- The theme follows the app: dark, or light when the system asks for it.
- Works in a pop-out window (`?view=diagrams`). A pop-out does not know the
  main window's worktree yet, so today it shows the scratch diagram.

## Where files live

    <worktree>/diagrams/<name>.excalidraw

One folder, not nested. The files are plain JSON, so they diff and merge in
git like any other source file, and a coding agent can read and write them.

Names typed in the app start with a letter or digit and then use letters,
digits, spaces, `.`, `-` and `_`, up to 80 characters; `/`, `\` and `..` are
refused, and `.excalidraw` is added if missing. The list also shows files
created by other tools as long as they are plain `*.excalidraw` file names.
`names.ts` is the only place that turns a name into a path.

The fs API refuses files over 5 MB. Diagrams only get that large through
embedded images; the app says so instead of saving or opening.

## File format

The standard Excalidraw scene format, written by Excalidraw's own
`serializeAsJSON`. The files open unchanged in excalidraw.com, the VS Code
Excalidraw extension and Obsidian's plugin.

```json
{
  "type": "excalidraw",
  "version": 2,
  "source": "workspace",
  "elements": [],
  "appState": { "viewBackgroundColor": "#ffffff" },
  "files": {}
}
```

- `elements`: the shapes, in drawing order (later is on top).
- `appState`: canvas settings (background colour, grid).
- `files`: embedded images, keyed by file id, as data URLs.

An empty file is treated as an empty diagram. A file that is not JSON, or has
no `elements` list, is not opened and the tab says why.

## For coding agents: creating or editing a diagram

Write `diagrams/<name>.excalidraw` in the worktree with the JSON above. The
app picks the change up when the user returns to the tab; if they have
unsaved edits they are asked which version to keep, so prefer small, complete
writes over many partial ones.

A minimal labelled box, a second box, and an arrow bound to both:

```json
{
  "type": "excalidraw",
  "version": 2,
  "source": "agent",
  "elements": [
    { "id": "api", "type": "rectangle", "x": 0, "y": 0, "width": 180, "height": 80,
      "boundElements": [{ "id": "api-label", "type": "text" }, { "id": "api-db", "type": "arrow" }] },
    { "id": "api-label", "type": "text", "x": 60, "y": 28, "width": 60, "height": 25,
      "text": "API", "fontSize": 20, "fontFamily": 5, "textAlign": "center",
      "verticalAlign": "middle", "containerId": "api" },
    { "id": "db", "type": "rectangle", "x": 320, "y": 0, "width": 180, "height": 80,
      "boundElements": [{ "id": "api-db", "type": "arrow" }] },
    { "id": "api-db", "type": "arrow", "x": 185, "y": 40, "width": 130, "height": 0,
      "points": [[0, 0], [130, 0]], "endArrowhead": "arrow",
      "startBinding": { "elementId": "api", "focus": 0, "gap": 5 },
      "endBinding": { "elementId": "db", "focus": 0, "gap": 5 } }
  ],
  "appState": { "viewBackgroundColor": "#ffffff" },
  "files": {}
}
```

Rules that matter:

- Every element needs a unique `id`, a `type` (`rectangle`, `ellipse`,
  `diamond`, `text`, `arrow`, `line`, `freedraw`, `image`, `frame`), and
  `x`, `y`, `width`, `height`. Anything else left out (colours, stroke,
  `seed`, `version`) is filled in with defaults when the file is opened.
- An arrow stays attached only if both sides agree: the arrow has
  `startBinding` / `endBinding` naming the shapes, and each shape lists the
  arrow in its `boundElements`. `points` are relative to the arrow's `x`, `y`.
- A label inside a shape is a `text` element with `containerId` set to the
  shape, listed in the shape's `boundElements`.
- When editing an existing file, keep the elements and fields you do not
  mean to change, and keep ids stable so bindings survive.
- Stroke and fill colours are written for a light canvas; the app shows them
  inverted in dark mode. Do not pre-invert them.

## UI notes

- `DiagramCanvas.tsx` is the only file that imports Excalidraw. It is loaded
  with `React.lazy` the first time a diagram is shown, so the library is not
  in the main bundle, and it is replaced by a textarea in the panel tests.
  Nothing at all is loaded until the tab is first shown.
- Excalidraw reports pointer moves and its own start-up as changes. The
  wrapper only reports a change to the drawing that follows real input, so
  opening a file never rewrites it.
- Writes for one file run one at a time, each sent with the modification time
  the previous one returned (`expected_modified_ms`).
- Excalidraw's fonts are served by the app from `/excalidraw-assets/`
  (`apps/desktop/vite-excalidraw-assets.ts`). Without that it would download
  them from a public CDN. They add about 13 MB to the built app, nearly all
  of it the CJK handwriting font, which is only fetched when CJK text is drawn.
- Left out on purpose: live collaboration, links to hosted services, the
  shape library panel (it links to an online catalogue and would not be
  saved), the AI text-to-diagram dialog, and the "open" / "save to" file
  dialogs (the list on the left owns files). Mermaid-to-diagram is kept.
- Root `package.json` pins `react` and `react-dom` with `overrides`:
  Excalidraw 0.18 declares React 19 support but depends on two older Radix
  packages that do not, and npm would otherwise install a second copy of
  React 18 beside the app's.

## Events

None.

## Not built yet

- Pop-out windows do not receive the active worktree.
- A save that fails after you have already switched worktree is not reported.
- No shared shape library, no export to draw.io / Mermaid formats.
- Export to PNG/SVG uses the browser's download or file picker; inside the
  desktop and mobile web views this has not been tried.
