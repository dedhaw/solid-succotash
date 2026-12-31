/** Motion shared by the cards of a transcript. */
import { type RefObject, useLayoutEffect, useRef } from "react";

export const reducedMotion = () =>
  typeof window.matchMedia === "function" &&
  window.matchMedia("(prefers-reduced-motion: reduce)").matches;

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
