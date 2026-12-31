# App icon

The icon agreed on the design canvas on 31 Dec 2026. The Mac app ships it (`apps/desktop/src-tauri/icons`), and so does the iPhone app (`apps/mobile/src-tauri/icons`). Otherwise design only: nothing else under `apps/` uses these files yet. The app has no final name, so the icon is a symbol with no letters.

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

## The Mac app's icon files

`apps/desktop/src-tauri/icons` holds the dark icon. Nothing builds these files; to remake them after the drawing changes:

1. Render the SVG to PNG at each size on a transparent canvas, one render per size (not one large render scaled down). They were made with headless Chromium: a page with a transparent background holding the SVG, `--default-background-color=00000000 --window-size=N,N --screenshot`.
2. The tile does not fill the canvas. Apple's grid is a tile of 824 in a canvas of 1024, and the tile is snapped to whole pixels with equal margins: 14 in 16, 26 in 32, 52 in 64, 104 in 128, 206 in 256, 412 in 512, 824 in 1024. The 16 and 32 px renders use `icon-dark-small.svg`.
3. `32x32.png`, `128x128.png`, `128x128@2x.png` (256) and `icon.png` (512) are those renders. `icon.icns` is all seven sizes, put in an `.iconset` folder and packed with `iconutil -c icns`.
4. `icon.ico` (Windows, not shipped today) fills the canvas: 16, 24, 32, 48, 64 and 256 px, stored as PNG, with the 32 px one first.

The tile has no drop shadow, which Apple's template has.

## The iPhone app's icon files

`apps/mobile/src-tauri/icons` holds the dark icon on a square tile that fills the canvas, with no rounded corners and no transparency: iOS cuts the corners itself. How the files are made and how they reach the Xcode project is in [`docs/features/mobile.md`](../../docs/features/mobile.md#the-app-icon).

## Not done yet

- A one-colour version for the menu bar.
- At 16 px the pupil is about one pixel tall, so that size may need its own drawing.
- The icon has not been checked against existing logos or trademarks.
