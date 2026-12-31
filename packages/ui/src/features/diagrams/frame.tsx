/**
 * The frame around the canvas, shared by a worktree's diagrams and the scratch
 * diagram: the header (name, save status, Export), the notice that slides
 * down under it, and the zoom strip. Nothing here imports Excalidraw; the
 * canvas is driven through the `CanvasHandle` it hands over.
 */
import { Code, Download, Image as ImageIcon, PanelLeft } from "lucide-react";
import {
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { toast } from "../../app/overlays";
import { useDismiss } from "../../app/shell/useDismiss";
import { keepInPane } from "../../app/shell/withinPane";
import type { CanvasHandle, ExportKind } from "./DiagramCanvas";

export type SaveState = "saved" | "unsaved" | "saving" | "error" | "conflict" | "updated";

const WORDS: Record<SaveState, string> = {
  saved: "Saved",
  unsaved: "Edited",
  saving: "Saving…",
  error: "Not saved",
  conflict: "Not saved",
  updated: "Updated from disk",
};

/** How long the old word takes to fade before the new one is put in. */
const WORD_SWAP_MS = 130;
/** One step of the zoom buttons. */
const ZOOM_STEP = 1.25;
/** A pane narrower than this hides the list behind the header's button. */
export const NARROW_PX = 560;

function reducedMotion(): boolean {
  return (
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

/** The save status beside the name. A change of word fades out and back in. */
export function SaveStatus({ state, savedLabel }: { state: SaveState; savedLabel?: string }) {
  const text = state === "saved" && savedLabel ? savedLabel : WORDS[state];
  const [shown, setShown] = useState({ text, state });
  const [fading, setFading] = useState(false);

  useEffect(() => {
    if (shown.text === text && shown.state === state) {
      setFading(false);
      return;
    }
    if (reducedMotion()) {
      setShown({ text, state });
      return;
    }
    setFading(true);
    const timer = setTimeout(() => {
      setShown({ text, state });
      setFading(false);
    }, WORD_SWAP_MS);
    return () => clearTimeout(timer);
  }, [text, state, shown]);

  return (
    <span
      className="dg-status"
      role="status"
      data-state={shown.state}
      style={{ opacity: fading ? 0 : 1 }}
    >
      {shown.text}
    </span>
  );
}

/** The canvas's handle and zoom, as state the frame can render from. */
export function useCanvasControl() {
  const [handle, setHandle] = useState<CanvasHandle | null>(null);
  const [zoom, setZoom] = useState(100);
  return { handle, zoom, onReady: setHandle, onZoom: setZoom };
}

/**
 * Whether the element is too narrow for the list. It is the pane that counts,
 * not the window: a diagram beside an agent is narrow in a wide window.
 */
export function useNarrow(target: RefObject<HTMLElement | null>): boolean {
  const [narrow, setNarrow] = useState(false);
  useEffect(() => {
    const element = target.current;
    if (!element || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver((entries) => {
      const width = entries[0]?.contentRect.width ?? 0;
      // No width: the element is not laid out (a hidden window), which says nothing.
      if (width > 0) setNarrow(width < NARROW_PX);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [target]);
  return narrow;
}

function saveBlob(blob: Blob, fileName: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = fileName;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

const EXPORTS: { kind: ExportKind; label: string; Icon: typeof Code }[] = [
  { kind: "png", label: "Export as PNG", Icon: ImageIcon },
  { kind: "svg", label: "Export as SVG", Icon: Code },
];

function ExportMenu({ name, handle }: { name: string; handle: CanvasHandle | null }) {
  const [open, setOpen] = useState(false);
  const wrap = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const close = useCallback(() => setOpen(false), []);
  useDismiss(open, close, wrap);

  // Before it is drawn: the button can stand in a split pane narrower than the menu.
  useLayoutEffect(() => {
    if (open && wrap.current && menu.current) keepInPane(wrap.current, menu.current);
  }, [open]);

  useEffect(() => {
    if (open) menu.current?.querySelector<HTMLElement>("[role=menuitem]")?.focus();
  }, [open]);

  const run = async (kind: ExportKind) => {
    setOpen(false);
    button.current?.focus();
    if (!handle) return;
    try {
      const blob = await handle.exportAs(kind);
      if (!blob) {
        toast("Nothing to export");
        return;
      }
      saveBlob(blob, `${name}.${kind}`);
      toast(`Exported ${name}.${kind}`);
    } catch (error) {
      toast(`Not exported: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    event.preventDefault();
    const items = [...(menu.current?.querySelectorAll<HTMLElement>("[role=menuitem]") ?? [])];
    const at = items.indexOf(document.activeElement as HTMLElement);
    const step = event.key === "ArrowDown" ? 1 : -1;
    items[(at + step + items.length) % items.length]?.focus();
  };

  return (
    <div className="dg-export-wrap" ref={wrap}>
      <button
        type="button"
        className="dg-export"
        ref={button}
        aria-haspopup="menu"
        aria-expanded={open}
        disabled={!handle}
        onClick={() => setOpen((value) => !value)}
      >
        <Download size={13} strokeWidth={1.6} aria-hidden="true" />
        Export
      </button>
      {open ? (
        <div className="ws-menu dg-menu" role="menu" ref={menu} onKeyDown={onKeyDown}>
          {EXPORTS.map(({ kind, label, Icon }) => (
            <button
              key={kind}
              type="button"
              className="ws-menu-item"
              role="menuitem"
              onClick={() => void run(kind)}
            >
              <Icon size={14} strokeWidth={1.6} aria-hidden="true" />
              {label}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}

export interface HeaderProps {
  /** The diagram's name; null when none is open (the header then keeps its height, empty). */
  name: string | null;
  /** Hover text for the name: where the file is. */
  title?: string;
  status: ReactNode;
  handle: CanvasHandle | null;
  /** The name and status fade while another diagram is being opened. */
  switching?: boolean;
  /** The button that shows the list while the pane is narrow. */
  list?: { open: boolean; toggle: () => void };
}

export function Header({ name, title, status, handle, switching, list }: HeaderProps) {
  return (
    <div className="dg-head">
      {list ? (
        <button
          type="button"
          className="ws-iconbtn dg-toggle"
          aria-label="Show diagrams"
          aria-expanded={list.open}
          onClick={list.toggle}
        >
          <PanelLeft size={14} strokeWidth={1.6} aria-hidden="true" />
        </button>
      ) : null}
      <div className="dg-title" style={switching ? { opacity: 0 } : undefined}>
        {name !== null ? (
          <>
            <span className="dg-name" title={title}>
              {name}
            </span>
            {status}
          </>
        ) : null}
      </div>
      <div className="dg-head-acts">
        {name !== null ? <ExportMenu name={name} handle={handle} /> : null}
      </div>
    </div>
  );
}

/**
 * A notice under the header. It is always in the page so it can slide: closed
 * it has no height and cannot be reached; it keeps its last words while it
 * slides away.
 */
export function Banner({
  open,
  tone = "warn",
  children,
}: {
  open: boolean;
  tone?: "warn" | "danger";
  children: ReactNode;
}) {
  const last = useRef<{ tone: string; children: ReactNode }>({ tone, children });
  if (open) last.current = { tone, children };
  return (
    <div className="dg-banner-wrap" data-open={open} inert={!open}>
      <div className="dg-banner-clip">
        <div className="dg-banner" data-tone={last.current.tone} role={open ? "alert" : undefined}>
          {last.current.children}
        </div>
      </div>
    </div>
  );
}

/** − 100% + at the canvas's bottom left. The percentage fits the drawing to the view. */
export function ZoomStrip({ handle, zoom }: { handle: CanvasHandle | null; zoom: number }) {
  return (
    <div className="dg-zoom" data-ready={handle !== null}>
      <button type="button" aria-label="Zoom out" onClick={() => handle?.zoomBy(1 / ZOOM_STEP)}>
        −
      </button>
      <button
        type="button"
        className="dg-zoom-pct"
        aria-label="Fit to view"
        title="Fit to view"
        onClick={() => handle?.fit()}
      >
        {zoom}%
      </button>
      <button type="button" aria-label="Zoom in" onClick={() => handle?.zoomBy(ZOOM_STEP)}>
        +
      </button>
    </div>
  );
}
