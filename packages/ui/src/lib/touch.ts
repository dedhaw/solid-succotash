/**
 * Phones and tablets: a finger, and a keyboard that takes up the screen.
 */
import { useSyncExternalStore } from "react";
import { isTauri } from "./daemon";

/** Must match the "touch" media query in `app/mobile.css`. */
export const TOUCH_QUERY = "(hover: none) and (pointer: coarse)";

/** True when the only way to point is a finger, so typing needs the on-screen keyboard. */
export function isTouchOnly(): boolean {
  return typeof window.matchMedia === "function" && window.matchMedia(TOUCH_QUERY).matches;
}

function subscribeTouch(onChange: () => void): () => void {
  const query = typeof window.matchMedia === "function" ? window.matchMedia(TOUCH_QUERY) : null;
  query?.addEventListener?.("change", onChange);
  return () => query?.removeEventListener?.("change", onChange);
}

/** `isTouchOnly`, kept current while drawing: a tablet can be given a mouse. */
export function useTouchOnly(): boolean {
  return useSyncExternalStore(subscribeTouch, isTouchOnly, () => false);
}

/**
 * True on a phone or tablet, also one with a mouse. It is a remote for a
 * computer: it lists the repositories open there and opens none itself. Not
 * about width: a narrow window on a computer is not one.
 */
export function isHandheld(): boolean {
  return isTouchOnly() || (isTauri() && navigator.maxTouchPoints > 0);
}

/** `isHandheld`, kept current while drawing. */
export function useHandheld(): boolean {
  return useSyncExternalStore(subscribeTouch, isHandheld, () => false);
}

/**
 * Puts the cursor in a text field the person did not tap: when its tab comes
 * to the front, after an answer, and so on. Does nothing on a touch screen,
 * where that would bring up the keyboard over what they came to read. A field
 * that is already being typed in keeps the keyboard, since nothing changes.
 */
export function focusForTyping(field: { focus(options?: FocusOptions): void } | null | undefined) {
  if (!isTouchOnly()) field?.focus({ preventScroll: true });
}

/**
 * For `FeatureDef.available`: a section of Settings about a keyboard or about
 * windows, which a phone or tablet does not have.
 */
export const notOnTouch = {
  get: () => !isTouchOnly(),
  subscribe: (changed: () => void): (() => void) => {
    const query = typeof window.matchMedia === "function" ? window.matchMedia(TOUCH_QUERY) : null;
    query?.addEventListener?.("change", changed);
    return () => query?.removeEventListener?.("change", changed);
  },
};

/** For `FeatureDef.available`: a section of Settings for what only a computer does. */
export const notOnHandheld = { get: () => !isHandheld(), subscribe: subscribeTouch };

/**
 * The same for the filter of a list that has just opened. On a touch screen the
 * keyboard goes away instead, if it was up: it would cover half of the list.
 */
export function focusList(filter: HTMLElement | null | undefined) {
  if (!isTouchOnly()) filter?.focus({ preventScroll: true });
  else if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
}
