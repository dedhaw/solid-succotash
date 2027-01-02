/** Motion shared by the cards of a transcript. */
import { type RefObject, useEffect, useLayoutEffect, useRef, useState } from "react";

export const reducedMotion = () =>
  typeof window.matchMedia === "function" &&
  window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/** How long a count takes to reach a new number: as long as the daemon waits to say the next. */
export const COUNT_MS = 1000;

/**
 * A count that comes about once a second, shown going up: from the number on
 * screen to the new one, evenly, in the time the next takes to come. A lower
 * number, the first one and its going away are shown at once.
 */
export function useCountUp(target: number | undefined): number | undefined {
  const [shown, setShown] = useState(target);
  /** The number on screen: where the next rise starts. */
  const at = useRef(target);

  useEffect(() => {
    const from = at.current;
    const still =
      target === undefined ||
      from === undefined ||
      target <= from ||
      reducedMotion() ||
      typeof requestAnimationFrame !== "function";
    if (still) {
      at.current = target;
      setShown(target);
      return;
    }
    const began = performance.now();
    let frame = requestAnimationFrame(function step(now: number) {
      const part = Math.min(1, Math.max(0, now - began) / COUNT_MS);
      const value = Math.round(from + (target - from) * part);
      at.current = value;
      setShown(value);
      if (part < 1) frame = requestAnimationFrame(step);
    });
    return () => cancelAnimationFrame(frame);
  }, [target]);

  return shown;
}

/**
 * A card that waits for the person, and is one quiet line once it was
 * answered: its height goes from the one to the other. `element` is the
 * card's outer element; `status` is `pending` until it is answered.
 */
export function useCollapse(element: RefObject<HTMLElement | null>, status: string): void {
  /** The card's height as last drawn: where the collapse starts from. */
  const measured = useRef(0);
  const shown = useRef(status);

  useLayoutEffect(() => {
    const node = element.current;
    if (!node) return;
    const changed = shown.current !== status;
    shown.current = status;
    const from = measured.current;
    if (!changed || from === 0 || reducedMotion()) return;
    const height = node.getBoundingClientRect().height;
    node.style.height = `${from}px`;
    void node.offsetHeight;
    node.style.height = `${height}px`;
    const timer = setTimeout(() => {
      node.style.height = "";
    }, 360);
    return () => {
      clearTimeout(timer);
      node.style.height = "";
    };
  }, [element, status]);

  // After every draw of the card: its height changes when a field opens in it.
  useLayoutEffect(() => {
    const node = element.current;
    if (node && status === "pending" && node.style.height === "") {
      measured.current = node.getBoundingClientRect().height;
    }
  });
}
