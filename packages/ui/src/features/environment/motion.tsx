/**
 * The tray's small motions, as the prototype has them: blocks that fold their
 * own height, rows that stay for the fold when they leave, and numbers that
 * tick when they change. The timing is in env.css.
 */
import {
  type HTMLAttributes,
  type ReactNode,
  useEffect,
  useLayoutEffect,
  useReducer,
  useRef,
  useState,
} from "react";

/** How long a fold takes (`--med`), plus a frame. */
export const FOLD_MS = 340;

interface FoldProps extends HTMLAttributes<HTMLDivElement> {
  open: boolean;
  /** Start closed and fold open once mounted: a row that has just arrived. */
  appear?: boolean;
  children?: ReactNode;
}

/** A block that animates its height between nothing and its content. */
export function Fold({ open, appear = false, className, children, ...rest }: FoldProps) {
  const element = useRef<HTMLDivElement>(null);
  const [entered, setEntered] = useState(!appear);

  useLayoutEffect(() => {
    if (entered) return;
    // Let the closed state be drawn once, so opening is a transition from it.
    void element.current?.offsetWidth;
    setEntered(true);
  }, [entered]);

  const shown = open && entered;
  return (
    <div
      {...rest}
      ref={element}
      className={`env-fold${shown ? " is-open" : ""}${className ? ` ${className}` : ""}`}
      inert={!shown}
    >
      <div>{children}</div>
    </div>
  );
}

export interface Lingering<T> {
  item: T;
  /** No longer in the list: drawn folded shut, then dropped. */
  gone: boolean;
  /** Arrived after the list was first shown: fold it open. */
  fresh: boolean;
}

interface Entry<T> extends Lingering<T> {
  until: number;
}

/**
 * `items`, plus the ones that just left (for as long as their fold takes), in
 * a stable order. A different `scope` (another worktree) or a list that is
 * not `ready` yet swaps the rows without any of that.
 */
export function useLingering<T>(
  items: T[],
  keyOf: (item: T) => string,
  scope: string,
  ready = true,
): Lingering<T>[] {
  const memory = useRef<{ scope: string | null; primed: boolean; list: Entry<T>[] }>({
    scope: null,
    primed: false,
    list: [],
  });
  const [, redraw] = useReducer((count: number) => count + 1, 0);

  const before = memory.current;
  const animate = before.scope === scope && before.primed;
  const now = Date.now();
  const known = new Map(before.list.map((entry) => [keyOf(entry.item), entry]));
  const keys = new Set(items.map(keyOf));

  const next: Entry<T>[] = items.map((item) => {
    const old = animate ? known.get(keyOf(item)) : undefined;
    return { item, gone: false, fresh: old ? old.fresh : animate, until: 0 };
  });
  if (animate) {
    before.list.forEach((entry, index) => {
      if (keys.has(keyOf(entry.item))) return;
      const until = entry.gone ? entry.until : now + FOLD_MS;
      if (until <= now) return;
      // Stays where it was: right after the row that was above it.
      const above = before.list[index - 1];
      const at = above ? next.findIndex((other) => keyOf(other.item) === keyOf(above.item)) + 1 : 0;
      next.splice(at, 0, { ...entry, gone: true, until });
    });
  }
  memory.current = { scope, primed: ready, list: next };

  const leaving = next.some((entry) => entry.gone);
  useEffect(() => {
    if (!leaving) return;
    const timer = setTimeout(redraw, FOLD_MS + 20);
    return () => clearTimeout(timer);
  });

  return next;
}

/**
 * Text that ticks (the `is-tick` animation of its class) when it changes. A
 * different `scope` swaps the text without the tick.
 */
export function Tick({
  className,
  scope = "",
  hidden = false,
  children,
}: {
  className: string;
  scope?: string;
  hidden?: boolean;
  children: string;
}) {
  const memory = useRef({ scope, text: children, turn: 0 });
  const before = memory.current;
  if (before.scope !== scope) {
    memory.current = { scope, text: children, turn: 0 };
  } else if (before.text !== children) {
    memory.current = { scope, text: children, turn: before.turn + 1 };
  }
  const { turn } = memory.current;
  // A new key restarts the animation.
  return (
    <span key={turn} className={turn > 0 ? `${className} is-tick` : className} hidden={hidden}>
      {children}
    </span>
  );
}
