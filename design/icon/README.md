# App icon

The icon agreed on the design canvas on 31 Dec 2026. Design only: the apps still ship the old placeholder icon, and nothing under `apps/` uses these files yet. The app has no final name, so the icon is a symbol with no letters.

| Dark | Light |
|---|---|
| <img src="icon-dark.svg" width="160" alt="Dark icon: a bone frog looking over a blush square, on a near-black tile"> | <img src="icon-light.svg" width="160" alt="Light icon: a black frog with bone eyes looking over a blush square, on a white tile"> |

## What it is

- **The boxes** are a golden cut: each box is 0.618 of the one before it. They also read as the app's panes.
- **The frog** looks over the edge of the largest box, like an agent you can check on. Its eyes are arches that run straight down into the body, with an oval inside and a flat bar for the pupil.
- The frog is our own drawing. It was inspired by frogs with raised eyes and a deadpan stare, and it does not copy any existing character.

## Colours

| | Tile | Small boxes | Big box | Frog | Eyes | Pupil |
|---|---|---|---|---|---|---|
| Dark | `#1b1917` | `#ecdcbd` bone | `#ffb3c1` blush | `#ecdcbd` | `#fff4ec` | `#1b1917` |
| Light | `#ffffff` | `#1b1917` | `#ffb3c1` blush | `#1b1917` | `#ecdcbd` | `#1b1917` |

## Files

- `icon-dark.svg`, `icon-light.svg`: the icon on a 100 by 100 grid, tile included (corner radius 22.5).
- `icon-dark-small.svg`, `icon-light-small.svg`: for 32 px and below. The two smallest boxes are joined into one.
- `IconPair.dc.html`: the artboard as it is on the canvas ("Round 8: the dark and light pair"). It loads a `support.js` that only exists on the canvas; opened directly it still shows the drawing.
- The favicon is drawn from the small pair and lives in `packages/ui/public`: `favicon.svg` (both drawings in one file, chosen by the colour scheme), `favicon.png` (32 px, dark, for Safari) and `apple-touch-icon.png` (180 px, dark, on a square with no rounded corners). Both apps serve that folder.

## Not done yet

- The real icon files for the Mac and iPhone apps (`apps/desktop/src-tauri/icons`, `apps/mobile/src-tauri/icons`).
- A one-colour version for the menu bar.
- At 16 px the pupil is about one pixel tall, so that size may need its own drawing.
- The icon has not been checked against existing logos or trademarks.
