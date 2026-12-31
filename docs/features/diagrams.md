# Diagrams

A tab for drawing system architecture: boxes and other shapes, text, arrows
that stay attached to the shapes they connect, pan and zoom, undo, and export
to PNG or SVG. The canvas is [Excalidraw](https://github.com/excalidraw/excalidraw)
(MIT), bundled with the app; it works offline.

UI only: `apps/desktop/src/features/diagrams/`. There is no daemon code; files
go through the `fs` slot's API (`docs/features/editor.md`), so diagrams work
the same against the embedded daemon and a remote one.

## What the user gets

One **Diagrams** tab browses every diagram of its workspace (the one whose
stage holds the tab: it keeps its diagram, mounted and hidden, while another
workspace is selected; the tab is named after the diagram it shows) (the
design's tab is labelled "Diagrams", with the list inside it). The layout is
the clickable prototype's (`design/prototype/js/diagrams.js`, mocks DrawTab,
DrawConflict, DrawSplit, SoloDraw); the canvas is Excalidraw.

- **List** (DIAGRAMS, left, 196px): the worktree's diagrams; click one to open
  it. The first one opens by itself. **+** makes `untitled-N`, opens it and
  puts its row into rename. Each row has Rename (also a double click) and
  Delete on hover or focus: rename is a field in the row (a refused name
  shakes it; Escape cancels), delete asks "Delete? Yes / No" in the row.
  Deleting the open diagram opens the next one.
- **Narrow pane** (under 560px, e.g. beside an agent): the list is hidden; the
  button at the left of the header slides it over the canvas. Picking a
  diagram, pressing the canvas or Escape puts it away. It is the pane's width
  that counts, not the window's. The Export menu stays inside the pane too
  (`app/shell/withinPane.ts`).
- **Header**: the name, the save status and **Export** (PNG or SVG, drawn by
  Excalidraw's own exporter, on the file's background).
- **Save status**: `Edited`, `Saving…`, `Saved`, `Not saved`, and `Updated
  from disk` for a moment after an agent's version was loaded. Edits are saved
  0.8 s after the last change, and when you open another diagram, switch tab
  or switch workspace.
- **Changed on disk**: the open file is compared with the disk when the tab or
  the window comes back and every 3 s while the tab shows. With nothing
  unsaved the new version is shown without asking. With unsaved edits nothing
  is written and a banner slides down: **Overwrite** or **Reload from disk**.
  A save that fails for another reason shows the reason there with **Try
  again**.
- **Zoom strip** (bottom left): − / the zoom in percent / +. The percentage
  fits the drawing to the view. It drives Excalidraw; nothing is scaled here.
- **Tools**: Excalidraw's own toolbar, top centre, in the app's colours.
- With no workspace there is one **scratch diagram**, kept in this device's
  `localStorage` (key `workspace.diagrams.scratch`) and nowhere else. It has
  no list.
- The theme follows the app: dark, or light when the system asks for it. A
  diagram with the default white background is drawn on the app's own canvas
  colour with a dotted grid that moves with the drawing; the file keeps its
  background. A background chosen in Excalidraw's menu is shown as chosen.
- Works in a pop-out window (`?view=diagrams`). A pop-out does not know the
  main window's worktree yet, so today it shows the scratch diagram.

## Which diagram a tab shows

The tab's `ref` (docs/ui-shell.md) is the file's path in the worktree,
`diagrams/<name>.excalidraw`. It is written whenever another diagram is
opened, renamed or deleted, so the tab comes back to the same diagram after a
reload or a move to another pane. A ref whose file is not in the selected
workspace falls back to the first diagram.

To show a diagram from elsewhere (a file list, an agent's "Wrote
diagrams/…"), call `openDiagram(path)` from `features/diagrams/ref.ts`: it
points the open Diagrams tab at the file, or opens a tab. Pending edits to
the diagram that was showing are saved first.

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
app picks the change up within a few seconds while the tab shows, and when
the user returns to it; if they have unsaved edits they are asked which
version to keep, so prefer small, complete writes over many partial ones.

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
  with `lazySource` (`docs/ui-shell.md`) the first time a diagram is shown, so the library is not
  in the main bundle, and it is replaced by a textarea in the panel tests.
  Nothing at all is loaded until the tab is first shown. The frame
  (`frame.tsx`: header, banner, zoom strip; `WorktreeDiagrams.tsx`: list and
  files) drives it through a small handle: `zoomBy`, `fit`, `exportAs`.
- Excalidraw reports pointer moves and its own start-up as changes. The
  wrapper only reports a change to the drawing that follows real input, so
  opening a file never rewrites it.
- Writes for one file run one at a time, each sent with the modification time
  the previous one returned (`expected_modified_ms`). The disk check ignores
  what it read if a save of ours went out meanwhile.
- The fs API has no cheap "has it changed" call, so the disk check reads the
  file. That is fine for diagrams of ordinary size on a local daemon; an fs
  change event would be better.
- A hidden tab keeps its size, but its pane may have moved: the canvas
  re-measures when the tab shows again, when its size changes and when the
  pointer enters it. Nothing above the canvas is animated with a transform,
  because Excalidraw would measure the wrong place (so a diagram arriving
  from disk fades in; it does not scale in as the prototype's shapes do).
- Excalidraw's colours are set through its documented CSS variables
  (`diagrams.css`, under `.dg-canvas .excalidraw.theme--dark`). Its file,
  image-export and theme menu items are turned off with `UIOptions`. Two
  things have no option and are hidden by class name: the library button, and
  its own zoom and undo buttons (`.layer-ui__wrapper__footer-left`), which sit
  where the zoom strip is; undo and redo stay on the keyboard. If a later
  Excalidraw renames that class, both zoom controls show.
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
- Export saves through a download link; inside the desktop and mobile web
  views this has not been tried.
- The new frame has not been looked at on screen: it was built from the
  prototype's stylesheet and checked with unit tests and a build only.
- The prototype's own tool strip is not rebuilt: Excalidraw's toolbar has
  more tools and cannot be left out through its options.
