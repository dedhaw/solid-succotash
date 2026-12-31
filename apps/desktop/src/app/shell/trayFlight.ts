/**
 * The Environment tray going up into the top bar's Environment button, and
 * coming back out of it.
 *
 * Over an agent or a file the tray is simply there. When something else takes
 * the stage, or part of it, the tray becomes that button's menu: so that it
 * is seen where it went, the card shrinks into the button. Back on the full
 * agent view it grows out of the button into its place. EnvTray.tsx runs it.
 */
import { motionOk } from "./tabDrag";

export interface Box {
  left: number;
  top: number;
  width: number;
  height: number;
}

/** `--slow`, less a little: the card is all but gone well before the end. */
const FLIGHT_MS = 440;
/** `--ease-in-out`: it gathers speed, and lands. */
const EASING = "cubic-bezier(0.65, 0, 0.35, 1)";

/** An element's box on screen now; null when it is not drawn (a narrow screen). */
export function boxOf(element: Element | null): Box | null {
  const box = element?.getBoundingClientRect();
  if (!box || box.width === 0 || box.height === 0) return null;
  return { left: box.left, top: box.top, width: box.width, height: box.height };
}

/** The transform (from the top left corner) that draws a card laid out at `home` over `at`. */
export function onto(home: Box, at: Box): string {
  const move = `translate(${at.left - home.left}px, ${at.top - home.top}px)`;
  return `${move} scale(${at.width / home.width}, ${at.height / home.height})`;
}

/**
 * Flies the tray's card between two boxes. `into`: it ends in the button and
 * fades there; otherwise it starts there. Null without motion, or when the
 * card has no layout.
 */
export function flyTray(
  region: HTMLElement,
  card: HTMLElement,
  from: Box,
  to: Box | null,
  into: boolean,
): Animation | null {
  if (!motionOk()) return null;
  // Where the card is laid out, whatever transform it has at the moment.
  const corner = region.getBoundingClientRect();
  const home: Box = {
    left: corner.left,
    top: corner.top,
    width: card.offsetWidth,
    height: card.offsetHeight,
  };
  if (home.width === 0 || home.height === 0) return null;
  // Said in every frame: the card's own state (hidden, moved from another
  // corner) has already changed underneath.
  const held = { transformOrigin: "0 0", visibility: "visible" };
  const start = { ...held, transform: onto(home, from) };
  const end = { ...held, transform: onto(home, to ?? home) };
  return card.animate(
    into
      ? [
          { ...start, opacity: 1 },
          { opacity: 1, offset: 0.55 },
          { ...end, opacity: 0 },
        ]
      : [
          { ...start, opacity: 0 },
          { opacity: 1, offset: 0.45 },
          { ...end, opacity: 1 },
        ],
    { duration: FLIGHT_MS, easing: EASING },
  );
}

/** The button takes the tray in: it lights up for a moment as the card arrives. */
export function greetTray(button: HTMLElement): void {
  if (!motionOk()) return;
  button.animate(
    [
      { transform: "none", backgroundColor: "transparent" },
      { transform: "scale(1.06)", backgroundColor: "var(--bg-active)", offset: 0.4 },
      { transform: "none", backgroundColor: "transparent" },
    ],
    { duration: 380, delay: FLIGHT_MS * 0.6, easing: "ease-out" },
  );
}
