# Loaders

Four loader designs drawn from the app icon (the frog and its golden-cut boxes), made on the design canvas on 31 Dec 2026. The app's loader, `packages/ui/src/app/ui/Loader.tsx`, draws all four (see "Loading states" in `docs/ui-shell.md`): Boxes at 14 px, Froak at 24 px, Peek at 40 px, and Blink when asked for by name. The component has its own copy of the drawings; these files are the design of record.

| | Dark | Light | What moves | Loop |
|---|---|---|---|---|
| **Boxes** | <img src="loader-boxes-dark.svg" width="72" alt=""> | <img src="loader-boxes-light.svg" width="72" alt=""> | The four boxes light up one after another, largest first | 1.6 s |
| **Blink** | <img src="loader-blink-dark.svg" width="72" alt=""> | <img src="loader-blink-light.svg" width="72" alt=""> | The frog looks left, blinks, looks right | 3.2 s |
| **Peek** | <img src="loader-peek-dark.svg" width="72" alt=""> | <img src="loader-peek-light.svg" width="72" alt=""> | The frog rises from behind the big box, waits, and sinks | 2.6 s |
| **Froak** | <img src="loader-froak-dark.svg" width="72" alt=""> | <img src="loader-froak-light.svg" width="72" alt=""> | The mascot's face: the pupils glance side to side and the eyes blink | 3.2 s |

The dark versions are drawn for a dark surface and have no background of their own, so they are faint on a white page.

## The mascot

The frog's working name is Froak. Its face is the icon's eyes plus a flat, slightly downturned mouth and two nostril dots. Below about 24 px the mouth and nose fade and only the eyes read. Blink and Peek show the frog behind the big box, so only its eyes are visible there.

## Notes

- Each SVG carries its own CSS. Only `transform` and `opacity` are animated.
- With Reduce Motion on, nothing moves and each loader rests fully drawn.
- Sizes: Boxes and Froak hold up at the app's inline size (14 px). Blink and Peek need about 24 px or more.
- `Loaders.dc.html` is the artboard as it is on the canvas. It loads a `support.js` that only exists there.
- Colours are the icon's: bone `#ecdcbd`, blush `#ffb3c1`, near-black `#1b1917`.

## Not done yet

- The motion was checked as paused frames in headless Chrome, not watched live.
