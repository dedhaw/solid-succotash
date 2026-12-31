# Loaders

Four loader designs drawn from the app icon (the frog and its golden-cut boxes), made on the design canvas on 31 Dec 2026. These are proposals: the app still uses the trunk-and-branches loader in `packages/ui/src/app/ui/Loader.tsx`, and nothing under `apps/` or `packages/` uses these files.

| | Dark | Light | What moves | Loop |
|---|---|---|---|---|
| **Boxes** | <img src="loader-boxes-dark.svg" width="72" alt=""> | <img src="loader-boxes-light.svg" width="72" alt=""> | The four boxes light up one after another, largest first | 1.6 s |
| **Blink** | <img src="loader-blink-dark.svg" width="72" alt=""> | <img src="loader-blink-light.svg" width="72" alt=""> | The frog looks left, blinks, looks right | 3.2 s |
| **Peek** | <img src="loader-peek-dark.svg" width="72" alt=""> | <img src="loader-peek-light.svg" width="72" alt=""> | The frog rises from behind the big box, waits, and sinks | 2.6 s |
| **Eyes** | <img src="loader-eyes-dark.svg" width="72" alt=""> | <img src="loader-eyes-light.svg" width="72" alt=""> | Only the head; the pupils glance side to side | 1.8 s |

The dark versions are drawn for a dark surface and have no background of their own, so they are faint on a white page.

## Notes

- Each SVG carries its own CSS. Only `transform` and `opacity` are animated.
- With Reduce Motion on, nothing moves and each loader rests fully drawn.
- Sizes: Boxes and Eyes hold up at the app's inline size (14 px). Blink and Peek need about 24 px or more.
- `Loaders.dc.html` is the artboard as it is on the canvas. It loads a `support.js` that only exists there.
- Colours are the icon's: bone `#ecdcbd`, blush `#ffb3c1`, near-black `#1b1917`.

## Not done yet

- Picking one (or one per size) and building it into `Loader.tsx`.
- The motion was checked as paused frames in headless Chrome, not watched live.
