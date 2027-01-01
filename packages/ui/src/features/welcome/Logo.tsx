/**
 * The app's mark under the welcome screen's prompt. A click plays one of a few
 * short animations, picked at random and never the same twice in a row. Only
 * for fun: nothing else happens, and with Reduce Motion on nothing moves.
 * The movements are in `welcome.css`, by `data-play`.
 */
import { useState } from "react";
import { AppMark } from "../../app/ui/AppMark";

export const PLAYS = ["blink", "look", "duck", "hop", "wiggle", "boxes"] as const;
export type Play = (typeof PLAYS)[number];

/** One of the others than `last`. `random` is from 0 up to 1. Pure. */
export function nextPlay(last: Play | null, random: number): Play {
  const others = PLAYS.filter((play) => play !== last);
  return others[Math.floor(random * others.length)] ?? others[0] ?? PLAYS[0];
}

export function Logo() {
  const [played, setPlayed] = useState<{ play: Play | null; count: number }>({
    play: null,
    count: 0,
  });
  return (
    <button
      type="button"
      className="wl-logo"
      aria-label="Animate the logo"
      data-play={played.play ?? undefined}
      onClick={() =>
        setPlayed(({ play, count }) => ({
          play: nextPlay(play, Math.random()),
          count: count + 1,
        }))
      }
    >
      {/* Drawn anew for each click, so one during an animation starts over. */}
      <AppMark key={played.count} />
    </button>
  );
}
