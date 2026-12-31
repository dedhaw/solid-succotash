/**
 * The arithmetic behind the status pills: how many fit on the line, what the
 * circles say, and the order the user dragged them into. Pure functions, plus
 * the two that read and write localStorage.
 */
import type { Pill } from "./api";

/** Space between two pills, and between the last pill and the stack. */
export const GAP = 6;
/** A circle's width. */
export const CIRCLE = 24;
/** How far a circle sits over the one before it. */
export const CIRCLE_OVERLAP = 4;
/** The stack's own left margin. */
export const STACK_MARGIN = 4;
/** Hidden pills shown by name before the rest become "+N". */
export const NAMED_CIRCLES = 2;

/** How many circles stand for `hidden` pills: each by name up to two, then two names and "+N". */
export function circleCount(hidden: number): number {
  if (hidden <= 0) return 0;
  return hidden > NAMED_CIRCLES ? NAMED_CIRCLES + 1 : hidden;
}

/** The width the stack of circles takes for `hidden` pills, its margin included. */
export function stackWidth(hidden: number): number {
  const circles = circleCount(hidden);
  if (circles === 0) return 0;
  return STACK_MARGIN + CIRCLE + (circles - 1) * (CIRCLE - CIRCLE_OVERLAP);
}

/**
 * How many of the pills, taken from the front, fit in `available` pixels
 * next to the stack that stands for the rest. `widths` are the pills' own
 * widths in display order. Never less than one while there is a pill: the
 * first one is drawn (and cut short by the stylesheet) however narrow the
 * line is.
 */
export function fitCount(widths: readonly number[], available: number): number {
  const total = widths.length;
  if (total === 0) return 0;
  for (let shown = total; shown > 1; shown--) {
    let need = GAP * (shown - 1);
    for (let i = 0; i < shown; i++) need += widths[i] ?? 0;
    const hidden = total - shown;
    if (hidden > 0) need += GAP + stackWidth(hidden);
    // Half a pixel of slack for fractional widths.
    if (need <= available + 0.5) return shown;
  }
  return 1;
}

/** What the circles say: the short labels of the first hidden pills, and how many more. */
export function stackLabels<T>(hidden: readonly T[]): { named: T[]; more: number } {
  if (hidden.length > NAMED_CIRCLES) {
    return { named: hidden.slice(0, NAMED_CIRCLES), more: hidden.length - NAMED_CIRCLES };
  }
  return { named: [...hidden], more: 0 };
}

/**
 * A pill's name on a circle: the first word of its text, without leading
 * symbols, cut to three characters ("● ox" is "ox", "Fable 5.2 │ …" is "Fab").
 */
export function shortLabel(pill: Pick<Pill, "text">, fallback = "·"): string {
  const word = pill.text.replace(/^[^\p{L}\p{N}]+/u, "").split(/\s+/)[0] ?? "";
  return Array.from(word).slice(0, 3).join("") || fallback;
}

/** What is remembered about the pills between runs of the app. */
export interface PillPrefs {
  /**
   * Line numbers (0 is the first line the status line prints) in the order
   * the user wants them. Lines not listed follow in printed order.
   */
  order: number[];
  /** The most pills to draw before the rest stack; null draws as many as fit. */
  shown: number | null;
}

export const DEFAULT_PREFS: PillPrefs = { order: [], shown: null };

/**
 * The display order of `count` pills: the remembered order, limited to lines
 * that exist now, then every line it does not mention, in printed order.
 *
 * Pills are identified by **which line of the status line they are**, not by
 * what the line says: the text changes on every refresh (a percentage, a
 * cost, the model's name), while a script prints its lines in the same order
 * every time.
 */
export function applyOrder(count: number, order: readonly number[]): number[] {
  const out: number[] = [];
  const seen = new Set<number>();
  for (const line of order) {
    if (!Number.isInteger(line) || line < 0 || line >= count || seen.has(line)) continue;
    seen.add(line);
    out.push(line);
  }
  for (let line = 0; line < count; line++) if (!seen.has(line)) out.push(line);
  return out;
}

/**
 * The order to remember after moving the pill at display position `from` to
 * `to`. Lines the remembered order mentions that are not printed right now
 * stay remembered, after the current ones, so a line that comes back keeps
 * its place among them.
 */
export function moveInOrder(
  count: number,
  order: readonly number[],
  from: number,
  to: number,
): number[] {
  const current = applyOrder(count, order);
  if (from !== to && from >= 0 && to >= 0 && from < current.length && to < current.length) {
    const [line] = current.splice(from, 1);
    if (line !== undefined) current.splice(to, 0, line);
  }
  const absent = order.filter(
    (line, at) => Number.isInteger(line) && line >= count && order.indexOf(line) === at,
  );
  return [...current, ...absent];
}

/** The number of pills to draw: the user's limit, what fits, and at least one. */
export function shownCount(total: number, limit: number | null, fit: number): number {
  if (total === 0) return 0;
  const wanted = limit === null ? total : Math.max(1, Math.min(limit, total));
  return Math.max(1, Math.min(wanted, fit));
}

export const STORAGE_KEY = "workspace.statusPills.v1";

function storage(): Storage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

/** The remembered order and limit, or the defaults when nothing usable is stored. */
/** Sent on the window when the pills' order or count is saved; `detail` is the `PillPrefs`. */
export const PREFS_EVENT = "statusline:prefs";

export function loadPrefs(): PillPrefs {
  try {
    const stored = storage()?.getItem(STORAGE_KEY);
    if (!stored) return DEFAULT_PREFS;
    const value = JSON.parse(stored) as Partial<PillPrefs> | null;
    if (!value || typeof value !== "object") return DEFAULT_PREFS;
    const order = Array.isArray(value.order)
      ? value.order.filter((line): line is number => Number.isInteger(line) && line >= 0)
      : [];
    const shown =
      typeof value.shown === "number" && Number.isInteger(value.shown) && value.shown >= 1
        ? value.shown
        : null;
    return { order, shown };
  } catch {
    return DEFAULT_PREFS;
  }
}

export function savePrefs(prefs: PillPrefs): void {
  try {
    storage()?.setItem(STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // Private mode or a full disk: the order lasts until the window closes.
  }
  // Every line of pills in the window shows the same order: tell the others.
  // Later, not now: this is called while one of them renders.
  if (typeof window === "undefined") return;
  queueMicrotask(() => window.dispatchEvent(new CustomEvent(PREFS_EVENT, { detail: prefs })));
}
