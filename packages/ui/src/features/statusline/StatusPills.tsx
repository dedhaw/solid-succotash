/**
 * The user's own Claude Code status line, drawn as floating pills on the
 * agent text bar's line. Self-contained: it fetches, lays out, and remembers
 * its order. Renders nothing when there is no status line to show.
 *
 * Behaviour and motion follow the prototype (design/prototype/js/agent.js,
 * "pills"): pills that do not fit stack as circles with a final "+N", the
 * stack opens to show them all, a pill is dragged by its grip to reorder or
 * onto the stack to hide it, and a circle is dragged out to show it again.
 */
import {
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { flushSync } from "react-dom";
import { cssColor, type Model, type Pill, type Span, type StatusLineContext } from "./api";
import {
  applyOrder,
  fitCount,
  loadPrefs,
  moveInOrder,
  type PillPrefs,
  PREFS_EVENT,
  savePrefs,
  shortLabel,
  shownCount,
  stackLabels,
} from "./layout";
import "./statuspills.css";
import { useStatusLine } from "./useStatusLine";

export interface StatusPillsProps {
  /** Absolute path of the worktree the agent runs in. */
  worktree: string;
  /** The Claude Code session, if known. */
  sessionId?: string;
  model?: Model;
  /** More of Claude Code's status line input: `cost`, `context_window`, … */
  extra?: Record<string, unknown>;
}

const FLIP_MS = 220;
const SETTLE_MS = 180;
const EASE = "cubic-bezier(0.2, 0.8, 0.2, 1)";
/** After two pills trade places, how long before the next trade (the prototype's 140ms). */
const SWAP_LOCK_MS = 140;
const STACK = "stack";

function reducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

function animate(node: HTMLElement, from: string, ms: number) {
  if (reducedMotion() || typeof node.animate !== "function") return;
  node.animate([{ transform: from }, { transform: "none" }], { duration: ms, easing: EASE });
}

/** Screen pixels per layout pixel, should an ancestor be scaled. */
function scaleOf(node: HTMLElement): number {
  const width = node.offsetWidth;
  return width > 0 ? node.getBoundingClientRect().width / width || 1 : 1;
}

function inRect(r: DOMRect, x: number, y: number, pad: number): boolean {
  return x >= r.left - pad && x <= r.right + pad && y >= r.top - pad && y <= r.bottom + pad;
}

function spanStyle(span: Span): CSSProperties | undefined {
  let color = cssColor(span.fg);
  let background = cssColor(span.bg);
  if (span.inverse) {
    [color, background] = [background ?? "var(--bg-sunken)", color ?? "currentColor"];
  }
  const decoration = [span.underline && "underline", span.strike && "line-through"]
    .filter(Boolean)
    .join(" ");
  const style: CSSProperties = {};
  if (color) style.color = color;
  if (background) style.background = background;
  if (span.bold) style.fontWeight = 700;
  if (span.dim) style.opacity = 0.6;
  if (span.italic) style.fontStyle = "italic";
  if (decoration) style.textDecoration = decoration;
  return Object.keys(style).length > 0 ? style : undefined;
}

/** Runs of separator and bar characters in text the script left uncoloured. */
const PLAIN_RUNS = /([|│┃¦]+|━+|─+)/;

function plainClass(run: string): string | undefined {
  if (run.startsWith("━")) return "sl-bar-on";
  if (run.startsWith("─")) return "sl-bar-off";
  if (/^[|│┃¦]/.test(run)) return "sl-sep";
  return undefined;
}

/** A pill's text, in the script's colours. The bars are its own ━ and ─ characters. */
function PillText({ spans }: { spans: Span[] }) {
  return (
    <span className="sl-text">
      {spans.map((span, at) => {
        const style = spanStyle(span);
        if (span.fg || span.inverse) {
          return (
            // biome-ignore lint/suspicious/noArrayIndexKey: spans have no identity but their place.
            <span key={at} style={style}>
              {span.text}
            </span>
          );
        }
        return (
          // biome-ignore lint/suspicious/noArrayIndexKey: spans have no identity but their place.
          <span key={at} style={style}>
            {span.text.split(PLAIN_RUNS).map((run, part) =>
              run ? (
                // biome-ignore lint/suspicious/noArrayIndexKey: as above.
                <span key={part} className={plainClass(run)}>
                  {run}
                </span>
              ) : null,
            )}
          </span>
        );
      })}
    </span>
  );
}

function circleColor(pill: Pill): string | undefined {
  for (const span of pill.spans) {
    const color = cssColor(span.fg);
    if (color) return color;
  }
  return undefined;
}

interface PillDrag {
  line: number;
  node: HTMLElement;
  grip: HTMLElement;
  pointer: number;
  offX: number;
  offY: number;
  tx: number;
  ty: number;
  /** The shown lines, in the order they stand right now. */
  order: number[];
  from: number;
  lockUntil: number;
  overStack: boolean;
  /** Takes the drag's listeners off the window. */
  stop: () => void;
  x: number;
  y: number;
}

interface CircleDrag {
  line: number;
  node: HTMLElement;
  pointer: number;
  x: number;
  y: number;
  dx: number;
  dy: number;
  on: boolean;
}

export function StatusPills({ worktree, sessionId, model, extra }: StatusPillsProps) {
  const context = useMemo<StatusLineContext>(() => {
    const value: StatusLineContext = {};
    if (sessionId) value.session_id = sessionId;
    if (model && (model.id || model.display_name)) value.model = model;
    if (extra) value.extra = extra;
    return value;
  }, [sessionId, model, extra]);
  const lines = useStatusLine(worktree, context);

  const [prefs, setPrefs] = useState<PillPrefs>(loadPrefs);
  const [expanded, setExpanded] = useState(false);
  /** The line's width and each pill's own width (by line number), as measured. */
  const [sizes, setSizes] = useState<{ width: number; pills: number[] }>({ width: 0, pills: [] });
  /** While a pill is dragged: the shown lines in their order of the moment. */
  const [dragOrder, setDragOrder] = useState<number[] | null>(null);

  const rootRef = useRef<HTMLDivElement | null>(null);
  const measureRef = useRef<HTMLDivElement | null>(null);
  const stackRef = useRef<HTMLButtonElement | null>(null);
  const pillNodes = useRef(new Map<number, HTMLElement>());
  const places = useRef(new Map<number | typeof STACK, { x: number; y: number }>());
  const drag = useRef<PillDrag | null>(null);
  const circleDrag = useRef<CircleDrag | null>(null);
  const suppressClick = useRef(false);
  const settled = useRef<number | null>(null);
  const refocus = useRef<number | null>(null);

  // Another line of pills (another agent tab) changed the order or the count.
  useEffect(() => {
    const onPrefs = (event: Event) => {
      const next = (event as CustomEvent<PillPrefs>).detail;
      if (next) setPrefs((current) => (current === next ? current : next));
    };
    window.addEventListener(PREFS_EVENT, onPrefs);
    return () => window.removeEventListener(PREFS_EVENT, onPrefs);
  }, []);

  const update = useCallback((change: (prefs: PillPrefs) => PillPrefs) => {
    setPrefs((current) => {
      const next = change(current);
      savePrefs(next);
      return next;
    });
  }, []);

  const total = lines.length;
  const order = useMemo(() => applyOrder(total, prefs.order), [total, prefs.order]);
  const measured = sizes.width > 0 && sizes.pills.length >= total;
  const fit = measured
    ? fitCount(
        order.map((line) => sizes.pills[line] ?? 0),
        sizes.width,
      )
    : total;
  const collapsedCount = shownCount(total, prefs.shown, fit);
  const open = expanded && collapsedCount < total;
  const count = open ? total : collapsedCount;
  const shown = dragOrder ?? order.slice(0, count);
  const hiddenLines = dragOrder
    ? order.filter((line) => !dragOrder.includes(line))
    : order.slice(count);
  const { named, more } = stackLabels(hiddenLines);

  // ----- measuring -----
  const measure = useCallback(() => {
    const root = rootRef.current;
    const box = measureRef.current;
    if (!root || !box) return;
    const width = root.clientWidth;
    const pills = Array.from(box.children, (child) => (child as HTMLElement).offsetWidth);
    setSizes((last) =>
      last.width === width &&
      last.pills.length === pills.length &&
      last.pills.every((value, at) => value === pills[at])
        ? last
        : { width, pills },
    );
  }, []);

  // Every commit: a refresh can change a pill's width without changing how many there are.
  useLayoutEffect(measure);

  useEffect(() => {
    if (total === 0 || typeof ResizeObserver !== "function") return;
    const root = rootRef.current;
    const box = measureRef.current;
    if (!root || !box) return;
    // The line's width follows the sidebar, the tray and the splits; the
    // pills' own widths follow the font once it has loaded.
    const observer = new ResizeObserver(() => {
      if (!drag.current) measure();
    });
    observer.observe(root);
    for (const child of Array.from(box.children)) observer.observe(child);
    return () => observer.disconnect();
  }, [measure, total]);

  // ----- motion: new pills pop in, the others slide to where they now stand -----
  useLayoutEffect(() => {
    const last = places.current;
    const next = new Map<number | typeof STACK, { x: number; y: number }>();
    const visit = (key: number | typeof STACK, node: HTMLElement) => {
      const at = { x: node.offsetLeft, y: node.offsetTop };
      const dragged = drag.current?.line === key;
      const before = last.get(key);
      // The dragged pill is placed by the pointer; keep where it started.
      next.set(key, dragged && before ? before : at);
      if (dragged || settled.current === key) return;
      if (!before) {
        if (key === STACK) return;
        node.classList.add("sl-new");
        node.addEventListener("animationend", () => node.classList.remove("sl-new"), {
          once: true,
        });
        return;
      }
      const dx = before.x - at.x;
      const dy = before.y - at.y;
      if (Math.abs(dx) > 0.5 || Math.abs(dy) > 0.5) {
        animate(node, `translate(${dx}px,${dy}px)`, FLIP_MS);
      }
    };
    for (const [line, node] of pillNodes.current) if (node.isConnected) visit(line, node);
    if (stackRef.current) visit(STACK, stackRef.current);
    places.current = next;
    settled.current = null;

    if (refocus.current !== null) {
      const node = pillNodes.current.get(refocus.current);
      refocus.current = null;
      node?.querySelector<HTMLElement>(".sl-grip")?.focus();
    }
  });

  // ----- dragging a pill by its grip -----
  const placeDragged = (d: PillDrag) => {
    const scale = scaleOf(d.node);
    const r = d.node.getBoundingClientRect();
    const baseLeft = r.left - d.tx * scale;
    const baseTop = r.top - d.ty * scale;
    d.tx = (d.x - d.offX - baseLeft) / scale;
    d.ty = Math.max(-40, Math.min(40, (d.y - d.offY - baseTop) / scale));
    // On one line a pill mostly slides along it.
    if (!open) d.ty *= 0.35;
    d.node.style.transform = `translate(${d.tx}px,${d.ty}px)`;
  };

  const onGripMove = (event: PointerEvent) => {
    const d = drag.current;
    if (!d || event.pointerId !== d.pointer) return;
    d.x = event.clientX;
    d.y = event.clientY;
    placeDragged(d);
    const stack = stackRef.current;
    const over =
      !open && !!stack && d.order.length > 1 && inRect(stack.getBoundingClientRect(), d.x, d.y, 6);
    if (over !== d.overStack) {
      d.overStack = over;
      stack?.classList.toggle("sl-drop", over);
    }
    if (over || performance.now() < d.lockUntil) return;
    const mine = d.order.indexOf(d.line);
    for (let other = 0; other < d.order.length; other++) {
      if (other === mine) continue;
      const node = pillNodes.current.get(d.order[other] as number);
      if (!node) continue;
      const r = node.getBoundingClientRect();
      if (!inRect(r, d.x, d.y, 4)) continue;
      const centre = (r.left + r.right) / 2;
      if ((other > mine && d.x > centre) || (other < mine && d.x < centre)) {
        d.order.splice(other, 0, d.order.splice(mine, 1)[0] as number);
        // Synchronously: the others slide (the effect above) before the next move event.
        flushSync(() => setDragOrder([...d.order]));
        placeDragged(d);
        d.lockUntil = performance.now() + (reducedMotion() ? 0 : SWAP_LOCK_MS);
      }
      break;
    }
  };

  const onGripUp = (event: PointerEvent) => {
    const d = drag.current;
    if (!d || event.pointerId !== d.pointer) return;
    d.stop();
    try {
      d.grip.releasePointerCapture(d.pointer);
    } catch {
      // Already released.
    }
    stackRef.current?.classList.remove("sl-drop");
    d.node.classList.remove("sl-dragging");
    drag.current = null;
    const to = d.order.indexOf(d.line);
    const size = d.order.length;
    d.node.style.transform = "";

    if (d.overStack && event.type === "pointerup") {
      // Onto the stack: one pill fewer, and this one is the first circle.
      update((current) => {
        let next = moveInOrder(total, current.order, d.from, to);
        next = moveInOrder(total, next, to, size - 1);
        return { order: next, shown: Math.max(1, size - 1) };
      });
      setDragOrder(null);
      return;
    }
    animate(d.node, `translate(${d.tx}px,${d.ty}px)`, SETTLE_MS);
    settled.current = d.line;
    if (to !== d.from && event.type === "pointerup") {
      update((current) => ({ ...current, order: moveInOrder(total, current.order, d.from, to) }));
    }
    setDragOrder(null);
  };

  const onGripDown = (event: ReactPointerEvent<HTMLButtonElement>, line: number) => {
    if (event.button || drag.current) return;
    const node = pillNodes.current.get(line);
    if (!node) return;
    event.preventDefault();
    const grip = event.currentTarget;
    const r = node.getBoundingClientRect();
    drag.current = {
      line,
      node,
      grip,
      pointer: event.pointerId,
      offX: event.clientX - r.left,
      offY: event.clientY - r.top,
      tx: 0,
      ty: 0,
      order: [...shown],
      from: shown.indexOf(line),
      lockUntil: 0,
      overStack: false,
      x: event.clientX,
      y: event.clientY,
      stop: () => {},
    };
    try {
      grip.setPointerCapture(event.pointerId);
    } catch {
      // No capture (a synthetic event): the window's listeners below get the moves anyway.
    }
    node.classList.add("sl-dragging");
    // On the window, not the grip: a swap moves the pill in the document, which
    // ends the grip's pointer capture, and the release would then be missed.
    window.addEventListener("pointermove", onGripMove);
    window.addEventListener("pointerup", onGripUp);
    window.addEventListener("pointercancel", onGripUp);
    drag.current.stop = () => {
      window.removeEventListener("pointermove", onGripMove);
      window.removeEventListener("pointerup", onGripUp);
      window.removeEventListener("pointercancel", onGripUp);
    };
    setDragOrder([...shown]);
  };

  // A drag that outlives the component leaves nothing behind.
  useEffect(
    () => () => {
      drag.current?.stop();
      drag.current = null;
      circleDrag.current = null;
    },
    [],
  );

  // ----- the keyboard's way to reorder -----
  const onGripKey = (event: ReactKeyboardEvent<HTMLButtonElement>, line: number) => {
    const step = event.key === "ArrowLeft" ? -1 : event.key === "ArrowRight" ? 1 : 0;
    if (!step || drag.current) return;
    const from = shown.indexOf(line);
    const to = from + step;
    if (from < 0 || to < 0 || to >= shown.length) return;
    event.preventDefault();
    refocus.current = line;
    update((current) => ({ ...current, order: moveInOrder(total, current.order, from, to) }));
  };

  // ----- the stack: click opens or closes it; a named circle is dragged out to the line -----
  const onStackClick = () => {
    if (suppressClick.current) {
      suppressClick.current = false;
      return;
    }
    setExpanded(!open);
  };

  const onStackDown = (event: ReactPointerEvent<HTMLButtonElement>) => {
    suppressClick.current = false;
    const target = event.target instanceof Element ? event.target : null;
    const circle = target?.closest<HTMLElement>(".sl-circle[data-line]");
    if (!circle || event.button || open) return;
    circleDrag.current = {
      line: Number(circle.dataset.line),
      node: circle,
      pointer: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      dx: 0,
      dy: 0,
      on: false,
    };
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // No capture: moves over the stack still arrive.
    }
  };

  const onStackMove = (event: ReactPointerEvent<HTMLButtonElement>) => {
    const d = circleDrag.current;
    if (!d) return;
    const scale = scaleOf(event.currentTarget);
    const dx = (event.clientX - d.x) / scale;
    const dy = (event.clientY - d.y) / scale;
    if (!d.on && Math.hypot(dx, dy) < 5) return;
    d.on = true;
    d.dx = dx;
    d.dy = dy;
    d.node.classList.add("sl-dragging");
    d.node.style.transform = `translate(${dx}px,${dy}px)`;
  };

  const onStackUp = (event: ReactPointerEvent<HTMLButtonElement>) => {
    const d = circleDrag.current;
    if (!d) return;
    circleDrag.current = null;
    try {
      event.currentTarget.releasePointerCapture(d.pointer);
    } catch {
      // Already released.
    }
    if (!d.on) return;
    // The click that follows a drag is not a request to open the stack.
    suppressClick.current = true;
    setTimeout(() => {
      suppressClick.current = false;
    }, 0);
    d.node.style.transform = "";
    d.node.classList.remove("sl-dragging");
    const outside =
      event.type === "pointerup" &&
      !inRect(event.currentTarget.getBoundingClientRect(), event.clientX, event.clientY, 2);
    if (!outside) {
      animate(d.node, `translate(${d.dx}px,${d.dy}px)`, SETTLE_MS);
      return;
    }
    // Out of the stack: one pill more, placed where it was dropped.
    let to = 0;
    for (const line of shown) {
      const r = pillNodes.current.get(line)?.getBoundingClientRect();
      if (r && (r.left + r.right) / 2 < event.clientX) to++;
    }
    const from = order.indexOf(d.line);
    update((current) => ({
      order: moveInOrder(total, current.order, from, to),
      shown: shown.length + 1,
    }));
  };

  if (total === 0) return null;

  const stackShown = hiddenLines.length > 0 || open;
  const stackLabel = open
    ? "Show fewer status items"
    : `${hiddenLines.length} more status item${hiddenLines.length === 1 ? "" : "s"}`;

  return (
    // biome-ignore lint/a11y/useSemanticElements: a fieldset would bring its own box and legend.
    <div
      ref={rootRef}
      className="sl-root"
      role="group"
      aria-label="Status"
      data-expanded={open}
      data-shown={shown.length}
    >
      {shown.map((line) => {
        const pill = lines[line];
        if (!pill) return null;
        return (
          <div
            key={line}
            className="sl-pill"
            data-line={line}
            ref={(node) => {
              if (node) pillNodes.current.set(line, node);
              else pillNodes.current.delete(line);
            }}
          >
            <button
              type="button"
              className="sl-grip"
              aria-label={`Move ${shortLabel(pill, "status item")}`}
              aria-keyshortcuts="ArrowLeft ArrowRight"
              title="Drag to reorder"
              onPointerDown={(event) => onGripDown(event, line)}
              onKeyDown={(event) => onGripKey(event, line)}
            >
              <i />
              <i />
              <i />
              <i />
              <i />
              <i />
            </button>
            <PillText spans={pill.spans} />
          </div>
        );
      })}
      {stackShown && (
        <button
          ref={stackRef}
          type="button"
          className="sl-stack"
          aria-expanded={open}
          aria-label={stackLabel}
          onClick={onStackClick}
          onPointerDown={onStackDown}
          onPointerMove={onStackMove}
          onPointerUp={onStackUp}
          onPointerCancel={onStackUp}
        >
          {open ? (
            <span className="sl-circle">
              <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
                <path
                  d="M7.5 2.5 4 6l3.5 3.5"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.4"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
            </span>
          ) : (
            <>
              {named.map((line) => {
                const pill = lines[line];
                if (!pill) return null;
                return (
                  <span
                    key={line}
                    className="sl-circle"
                    data-line={line}
                    title={pill.text}
                    style={{ color: circleColor(pill) }}
                  >
                    {shortLabel(pill)}
                  </span>
                );
              })}
              {more > 0 && <span className="sl-circle">+{more}</span>}
            </>
          )}
        </button>
      )}
      <div ref={measureRef} className="sl-measure" aria-hidden="true">
        {lines.map((pill, line) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: a pill is its line number.
          <div key={line} className="sl-pill">
            <span className="sl-grip" />
            <PillText spans={pill.spans} />
          </div>
        ))}
      </div>
    </div>
  );
}

export default StatusPills;
