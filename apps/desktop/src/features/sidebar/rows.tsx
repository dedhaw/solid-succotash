/**
 * Keyed sidebar rows that move as the prototype's do: a row just added grows
 * from nothing, a row taken away collapses and fades before it leaves the
 * page (`.sb-entering` / `.sb-leaving` in sidebar.css).
 */
import {
  type CSSProperties,
  type ReactNode,
  useEffect,
  useLayoutEffect,
  useReducer,
  useRef,
} from "react";

/** How long a row takes to collapse or grow: `--med`, and a frame. */
export const ROW_MS = 340;

export function reducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

export interface Presence<T> {
  item: T;
  /** Added after the list was first shown: it grows in. */
  entering: boolean;
  /** No longer in the list: it is collapsing and goes after `ROW_MS`. */
  leaving: boolean;
  /** Swapped in with a new scope: it is simply there, with no rise of its own. */
  instant?: boolean;
}

/**
 * `items` plus the ones that were just removed, which stay where they were
 * until they have collapsed. The items a list starts with do not animate.
 *
 * `scope` says whose items these are (the selected workspace, for its tabs).
 * When it changes the list is another list: its rows are swapped at once,
 * none collapsing and none growing in.
 */
export function usePresence<T extends { id: string }>(
  items: T[],
  scope?: string | null,
): Presence<T>[] {
  const [, rerender] = useReducer((count: number) => count + 1, 0);
  const shown = useRef<Presence<T>[] | null>(null);
  const timers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const scoped = useRef(scope);

  const previous = shown.current;
  let next: Presence<T>[];
  if (previous === null) {
    next = items.map((item) => ({ item, entering: false, leaving: false }));
  } else if (scoped.current !== scope) {
    for (const timer of timers.current.values()) clearTimeout(timer);
    timers.current.clear();
    const before = new Set(previous.map((row) => row.item.id));
    next = items.map((item) => ({
      item,
      entering: false,
      leaving: false,
      instant: !before.has(item.id),
    }));
  } else {
    const before = new Map(previous.map((row) => [row.item.id, row]));
    const present = new Set(items.map((item) => item.id));
    next = items.map((item) => {
      const was = before.get(item.id);
      return {
        item,
        entering: was ? was.entering : true,
        leaving: false,
        instant: was?.instant,
      };
    });
    if (!reducedMotion()) {
      // Each removed row stays just after the row that used to precede it.
      let anchor: string | null = null;
      for (const row of previous) {
        if (present.has(row.item.id)) {
          anchor = row.item.id;
          continue;
        }
        const at = anchor === null ? 0 : next.findIndex((other) => other.item.id === anchor) + 1;
        next.splice(at, 0, { item: row.item, entering: false, leaving: true });
        anchor = row.item.id;
      }
    }
    if (
      next.length === previous.length &&
      next.every((row, index) => {
        const old = previous[index];
        return (
          old !== undefined &&
          old.item === row.item &&
          old.entering === row.entering &&
          old.leaving === row.leaving
        );
      })
    ) {
      next = previous;
    }
  }
  shown.current = next;
  scoped.current = scope;

  useEffect(() => {
    const pending = timers.current;
    for (const row of next) {
      const id = row.item.id;
      if (row.leaving && !pending.has(id)) {
        pending.set(
          id,
          setTimeout(() => {
            pending.delete(id);
            shown.current = (shown.current ?? []).filter(
              (other) => !(other.leaving && other.item.id === id),
            );
            rerender();
          }, ROW_MS),
        );
      } else if (!row.leaving && pending.has(id)) {
        clearTimeout(pending.get(id));
        pending.delete(id);
      }
    }
  }, [next]);

  useEffect(() => {
    const pending = timers.current;
    return () => {
      for (const timer of pending.values()) clearTimeout(timer);
      pending.clear();
    };
  }, []);

  return next;
}

/** Whether rows were added or removed between two renders of a list. */
export function sameRows<T extends { id: string }>(a: Presence<T>[], b: Presence<T>[]): boolean {
  return (
    a.length === b.length &&
    a.every((row, index) => row.item.id === b[index]?.item.id && row.leaving === b[index]?.leaving)
  );
}

/**
 * One list row (`li.sb-item`). The height animation is driven here, on the
 * element, because it needs the row's measured height on both ends.
 */
export function Row({
  entering,
  leaving,
  instant = false,
  order,
  className,
  rowRef,
  children,
}: {
  entering: boolean;
  leaving: boolean;
  /** Drawn in place at once: no rise as it mounts (a list swapped for another). */
  instant?: boolean;
  /** Place in the tray's top-to-bottom stagger (`--i`). */
  order: number;
  className?: string;
  rowRef?: (element: HTMLLIElement | null) => void;
  children: ReactNode;
}) {
  const element = useRef<HTMLLIElement | null>(null);

  // A row mounted while the tray is open would rise in (`@starting-style`):
  // not one that only replaces another workspace's row.
  // biome-ignore lint/correctness/useExhaustiveDependencies: on mount only
  useLayoutEffect(() => {
    const row = element.current;
    if (!row || !instant) return;
    row.classList.add("sb-instant");
    const timer = setTimeout(() => row.classList.remove("sb-instant"), 60);
    return () => {
      clearTimeout(timer);
      row.classList.remove("sb-instant");
    };
  }, []);

  useLayoutEffect(() => {
    const row = element.current;
    if (!row || !entering || reducedMotion()) return;
    const target = row.offsetHeight;
    row.classList.add("sb-entering");
    row.style.height = "0px";
    void row.offsetHeight;
    row.style.height = `${target}px`;
    const timer = setTimeout(() => {
      row.classList.remove("sb-entering");
      row.style.height = "";
    }, ROW_MS);
    return () => {
      clearTimeout(timer);
      row.classList.remove("sb-entering");
      row.style.height = "";
    };
  }, [entering]);

  useLayoutEffect(() => {
    const row = element.current;
    if (!row || !leaving) return;
    row.inert = true;
    row.classList.remove("sb-entering");
    row.style.height = `${row.offsetHeight}px`;
    void row.offsetHeight;
    row.classList.add("sb-leaving");
    row.style.height = "0px";
    return () => {
      row.inert = false;
      row.classList.remove("sb-leaving");
      row.style.height = "";
    };
  }, [leaving]);

  return (
    <li
      ref={(node) => {
        element.current = node;
        rowRef?.(node);
      }}
      className={className ? `sb-item ${className}` : "sb-item"}
      style={{ "--i": order } as CSSProperties}
      aria-hidden={leaving ? true : undefined}
    >
      {children}
    </li>
  );
}
