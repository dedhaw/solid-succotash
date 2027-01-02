/**
 * One browser page: the address row (back, forward, reload, address) over the
 * page itself. A pane tab of kind `browser` shows one of these (tab.tsx), and
 * so does the pop-out window (Browser.tsx).
 *
 * In the desktop app the page is a native webview that floats above this
 * component's empty `.tl-frame`, so the view keeps the webview's rectangle in
 * step with that element and hides it whenever the element is not what the
 * user sees there: the tab is behind another, settings or the command palette
 * are open, or the app drew something over it (follow.ts). Anywhere else a
 * sandboxed iframe stands in.
 */
import {
  type FormEvent,
  type ReactNode,
  type Ref,
  useCallback,
  useEffect,
  useId,
  useImperativeHandle,
  useRef,
  useState,
} from "react";
import { type Command, isComposing, useCommandStore, useCommands } from "../../app/commands";
import { useShell } from "../../app/store";
import { isTauri } from "../../lib/daemon";
import { follow, isCovered } from "./follow";
import { attachView, type Bounds, currentWindowLabel, errorText, runBrowser } from "./native";
import { normalizeUrl, resolveTyped, shortLabel, urlParts } from "./url";
import "./browser.css";

interface Page {
  /** Addresses visited from the address row; `history[index]` is the current one. */
  history: string[];
  index: number;
  title: string;
  loading: boolean;
  error: string | null;
  /** Bumped to replace the iframe: a new page, a step in history, a reload. */
  reloads: number;
}

type Mode = "native" | "iframe";

/** The loading bar: growing, finishing (full, fading out), or not there. */
type Phase = "idle" | "run" | "done";

const LOADING_TIMEOUT_MS = 20_000;
/** How long the loading bar takes to fill and fade once the page is in (see `.tl-load`). */
const LOAD_DONE_MS = 280;
/** While following an animation, how often to re-check whether something covers the page. */
const COVER_MS = 80;

export interface BrowserViewHandle {
  /** Goes to an address, as if it had been typed. A refused one shows why in the address row. */
  open: (address: string) => void;
}

export interface BrowserViewProps {
  /** Names the native webview: 1-64 of `A-Z a-z 0-9 - _`, unique in the app. */
  id: string;
  /** The page to start on; "" for an empty view. Read once. */
  initialUrl: string;
  /** False while something else is shown in this view's place. The view stays mounted. */
  visible: boolean;
  /** Visible, and the view keyboard commands act on. */
  focused: boolean;
  /** The view is on another page ("" never happens after the first page). */
  onUrl?: (url: string) => void;
  /** The page's document title changed ("" while it is not known). */
  onTitle?: (title: string) => void;
  /** The page asked for a new window (`target="_blank"`, `window.open`). */
  onOpen?: (url: string) => void;
  /** Closes this view. Without it there is no "Close browser tab" command. */
  onClose?: () => void;
  ref?: Ref<BrowserViewHandle>;
}

function urlOf(page: Page): string {
  return (page.index >= 0 ? page.history[page.index] : undefined) ?? "";
}

function sameBounds(a: Bounds | null, b: Bounds): boolean {
  return a !== null && a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
}

function clock(): number {
  return typeof performance === "undefined" ? Date.now() : performance.now();
}

/** The prototype's icons (design/prototype/js/icons.js). */
function Icon({ size, children }: { size: number; children: ReactNode }) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {children}
    </svg>
  );
}

export function BrowserView({
  id,
  initialUrl,
  visible,
  focused,
  onUrl,
  onTitle,
  onOpen,
  onClose,
  ref,
}: BrowserViewProps) {
  const [mode, setMode] = useState<Mode>(() => (isTauri() ? "native" : "iframe"));
  const [page, setPage] = useState<Page>(() => ({
    history: initialUrl ? [initialUrl] : [],
    index: initialUrl ? 0 : -1,
    title: "",
    // A frame starts loading as soon as it is drawn; a webview once it is opened.
    loading: initialUrl !== "" && !isTauri(),
    error: null,
    reloads: 0,
  }));
  const [draft, setDraft] = useState(initialUrl);
  const [inputError, setInputError] = useState<string | null>(null);
  const [phase, setPhase] = useState<Phase>("idle");
  const [spins, setSpins] = useState(0);
  const errorId = useId();
  // Both cover the stage: re-check what should be showing when either opens or closes.
  const settings = useShell((state) => state.settings);
  const paletteOpen = useCommandStore((state) => state.paletteOpen);

  const url = urlOf(page);
  const hasPage = url !== "";

  const frameRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const state = useRef({ page, mode, visible });
  state.current = { page, mode, visible };
  const callbacks = useRef({ onUrl, onTitle, onOpen });
  callbacks.current = { onUrl, onTitle, onOpen };

  // Native bookkeeping: is there a webview, is it showing, and where.
  const opened = useRef(false);
  const shown = useRef(false);
  const lastBounds = useRef<Bounds | null>(null);
  const cover = useRef({ at: Number.NEGATIVE_INFINITY, value: false });
  const move = useRef<{ busy: boolean; next: Bounds | null }>({ busy: false, next: null });

  const patch = useCallback((change: Partial<Page> | ((page: Page) => Partial<Page>)) => {
    setPage((current) => ({
      ...current,
      ...(typeof change === "function" ? change(current) : change),
    }));
  }, []);

  const openFailed = useCallback(
    (error: unknown) => {
      opened.current = false;
      shown.current = false;
      const text = errorText(error);
      // Noted at once as well: the check on the next frame can come before the
      // render, and would open the page again.
      if (text.includes("not available on this platform")) {
        state.current = { ...state.current, mode: "iframe" };
        setMode("iframe");
      } else {
        const { page: failed } = state.current;
        state.current = { ...state.current, page: { ...failed, loading: false, error: text } };
        patch({ loading: false, error: text });
      }
    },
    [patch],
  );

  /**
   * Moves the webview, at most one `set_bounds` in flight: while a pane
   * glides, frames arrive faster than the native side answers, and only the
   * newest rectangle is worth sending.
   */
  const moveTo = useCallback(
    (bounds: Bounds) => {
      move.current.next = bounds;
      if (move.current.busy) return;
      move.current.busy = true;
      const step = (): void => {
        const next = move.current.next;
        if (!next) {
          move.current.busy = false;
          return;
        }
        move.current.next = null;
        runBrowser("set_bounds", { id, bounds: next })
          .catch(() => {})
          .then(step);
      };
      step();
    },
    [id],
  );

  /**
   * Puts the webview over the frame, or hides it when the frame is not what
   * the user sees there. `fresh: false` (the per-frame follower) may reuse a
   * recent answer to "is something drawn over it".
   * True when the webview had to be opened, shown, hidden or moved.
   */
  const sync = useCallback(
    (fresh = true): boolean => {
      const { page: current, mode: currentMode, visible: isVisible } = state.current;
      if (currentMode !== "native") return false;
      const frame = frameRef.current;
      const rect = frame?.getBoundingClientRect();
      const target = urlOf(current);
      let want =
        !!frame &&
        !!rect &&
        isVisible &&
        rect.width > 0 &&
        rect.height > 0 &&
        frame.closest("[hidden]") === null &&
        useShell.getState().settings === null &&
        !useCommandStore.getState().paletteOpen &&
        target !== "" &&
        !current.error;
      const bounds = rect ? { x: rect.x, y: rect.y, width: rect.width, height: rect.height } : null;
      if (want && frame && bounds) {
        const at = clock();
        if (fresh || at - cover.current.at > COVER_MS) {
          cover.current = { at, value: isCovered(frame, bounds) };
        }
        want = !cover.current.value;
      }

      if (!want || !bounds) {
        if (!shown.current) return false;
        shown.current = false;
        move.current.next = null;
        if (opened.current) runBrowser("hide", { id }).catch(() => {});
        return true;
      }
      if (!opened.current) {
        opened.current = true;
        shown.current = true;
        lastBounds.current = bounds;
        patch({ loading: true });
        runBrowser("open", {
          id,
          url: target,
          bounds,
          window: currentWindowLabel(),
          visible: true,
        }).catch(openFailed);
        return true;
      }
      if (!shown.current) {
        shown.current = true;
        lastBounds.current = bounds;
        move.current.next = null;
        runBrowser("show", { id, bounds }).catch(() => {});
        return true;
      }
      if (!sameBounds(lastBounds.current, bounds)) {
        lastBounds.current = bounds;
        moveTo(bounds);
        return true;
      }
      return false;
    },
    [id, patch, openFailed, moveTo],
  );

  // The webview's events, and its rectangle when that changes without a render.
  // Declared before the effect below: attaching clears leftover webviews, which
  // must be asked for before this view opens its own.
  useEffect(() => {
    if (mode !== "native") return;
    const detach = attachView(id, {
      onPage: ({ url: next, loading }) =>
        patch((current) => {
          if (current.index < 0 || current.history[current.index] === next) return { loading };
          const history = [...current.history];
          history[current.index] = next;
          return { loading, history, title: "" };
        }),
      onTitle: ({ title }) => patch({ title }),
      onNewTab: ({ url: asked }) => {
        const checked = normalizeUrl(asked);
        if (checked.ok) callbacks.current.onOpen?.(checked.url);
      },
    });
    const unfollow = follow(() => sync(false));
    const frame = frameRef.current;
    const observer =
      typeof ResizeObserver === "undefined" || !frame ? null : new ResizeObserver(() => sync());
    if (frame) observer?.observe(frame);
    return () => {
      observer?.disconnect();
      unfollow();
      detach();
      move.current.next = null;
      shown.current = false;
      if (opened.current) {
        opened.current = false;
        runBrowser("close", { id }).catch(() => {});
      }
    };
  }, [mode, id, patch, sync]);

  // Any render may have changed what should be showing (page, visibility, shell state).
  // biome-ignore lint/correctness/useExhaustiveDependencies: the listed values are triggers; sync reads the DOM and refs
  useEffect(() => {
    sync();
  }, [sync, page, mode, visible, settings, paletteOpen]);

  // Tell the owner where the view is, so it can be found and restored.
  const reported = useRef(initialUrl);
  useEffect(() => {
    if (reported.current === url) return;
    reported.current = url;
    callbacks.current.onUrl?.(url);
  }, [url]);
  const title = page.title;
  const reportedTitle = useRef("");
  useEffect(() => {
    if (reportedTitle.current === title) return;
    reportedTitle.current = title;
    callbacks.current.onTitle?.(title);
  }, [title]);

  // The address row follows the page unless the user is typing in it.
  useEffect(() => {
    if (document.activeElement !== inputRef.current) setDraft(url);
  }, [url]);

  // An empty view is waiting for an address: put the caret there.
  useEffect(() => {
    if (!focused || hasPage) return;
    const frame = requestAnimationFrame(() => inputRef.current?.focus({ preventScroll: true }));
    return () => cancelAnimationFrame(frame);
  }, [focused, hasPage]);

  // Failed loads report no "finished" event, so never leave the indicator on for good.
  const loading = page.loading;
  useEffect(() => {
    if (!loading) return;
    const timer = setTimeout(() => patch({ loading: false }), LOADING_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [loading, patch]);

  // The loading bar grows while the page loads, then fills and fades.
  useEffect(() => {
    setPhase((current) => (loading ? "run" : current === "run" ? "done" : current));
  }, [loading]);
  useEffect(() => {
    if (phase !== "done") return;
    const timer = setTimeout(() => setPhase("idle"), LOAD_DONE_MS);
    return () => clearTimeout(timer);
  }, [phase]);

  const open = useCallback(
    (address: string, typed = false) => {
      // Only what the user typed may turn into a search.
      const checked = typed ? resolveTyped(address) : normalizeUrl(address);
      if (!checked.ok) {
        // Keep what was asked for in the row, where the reason next to it makes sense.
        setDraft(address);
        setInputError(checked.error);
        inputRef.current?.focus({ preventScroll: true });
        return;
      }
      const target = checked.url;
      setInputError(null);
      setDraft(target);
      inputRef.current?.blur();
      patch((current) => ({
        history: [...current.history.slice(0, current.index + 1), target],
        index: current.index + 1,
        title: "",
        error: null,
        loading: true,
        reloads: current.reloads + 1,
      }));
      if (state.current.mode === "native" && opened.current) {
        runBrowser("navigate", { id, url: target }).catch((error) =>
          patch({ loading: false, error: errorText(error) }),
        );
      }
    },
    [id, patch],
  );
  useImperativeHandle(ref, () => ({ open: (address: string) => open(address) }), [open]);

  const go = (event: FormEvent) => {
    event.preventDefault();
    open(draft, true);
  };

  const step = (delta: -1 | 1) => {
    if (mode === "native") {
      if (opened.current) runBrowser(delta < 0 ? "back" : "forward", { id }).catch(() => {});
      return;
    }
    patch((current) => {
      const index = current.index + delta;
      return index >= 0 && index < current.history.length
        ? { index, title: "", loading: true, reloads: current.reloads + 1 }
        : {};
    });
  };

  const reload = () => {
    if (!hasPage) return;
    setSpins((count) => count + 1);
    if (mode === "iframe") {
      patch((current) => ({ loading: true, reloads: current.reloads + 1 }));
    } else if (page.error) {
      // The effect above shows the webview again, or opens one if there was none.
      patch({ error: null, loading: true });
      if (opened.current) runBrowser("navigate", { id, url }).catch(openFailed);
    } else if (opened.current) {
      runBrowser("reload", { id }).catch(() => {});
    }
  };

  const canBack = hasPage && (mode === "native" || page.index > 0);
  const canForward = hasPage && (mode === "native" || page.index < page.history.length - 1);

  // Every browser view offers these; the one the user is in answers.
  const commands: Command[] = [
    {
      id: "browser.closeTab",
      title: "Close browser tab",
      group: "Browser",
      shortcut: "Mod+W",
      enabled: focused && onClose !== undefined,
      run: () => onClose?.(),
    },
    {
      id: "browser.reload",
      title: "Reload page",
      group: "Browser",
      shortcut: "Mod+R",
      keywords: ["refresh"],
      enabled: focused && hasPage,
      run: reload,
    },
    {
      id: "browser.back",
      title: "Back",
      group: "Browser",
      shortcut: "Mod+[",
      keywords: ["history", "previous page"],
      enabled: focused && canBack,
      run: () => step(-1),
    },
    {
      id: "browser.forward",
      title: "Forward",
      group: "Browser",
      shortcut: "Mod+]",
      keywords: ["history", "next page"],
      enabled: focused && canForward,
      run: () => step(1),
    },
    {
      id: "browser.focusAddress",
      title: "Focus address bar",
      group: "Browser",
      shortcut: "Mod+L",
      keywords: ["url", "location", "go to"],
      enabled: focused,
      run: () => inputRef.current?.focus(),
    },
  ];
  useCommands(commands);

  const parts = urlParts(url);
  const loader = <div className="tl-load" data-phase={phase} />;

  return (
    <div className="tl-web" data-mode={mode}>
      <form className="tl-bar" onSubmit={go} aria-busy={page.loading || undefined}>
        <button
          type="button"
          className="tl-nb"
          aria-label="Back"
          title="Back"
          data-command={focused ? "browser.back" : undefined}
          disabled={!canBack}
          onClick={() => step(-1)}
        >
          <Icon size={14}>
            <path d="M19 12H5M11 6l-6 6 6 6" />
          </Icon>
        </button>
        <button
          type="button"
          className="tl-nb"
          aria-label="Forward"
          title="Forward"
          data-command={focused ? "browser.forward" : undefined}
          disabled={!canForward}
          onClick={() => step(1)}
        >
          <Icon size={14}>
            <path d="M5 12h14M13 6l6 6-6 6" />
          </Icon>
        </button>
        <button
          type="button"
          className="tl-nb"
          aria-label="Reload"
          title="Reload"
          data-command={focused ? "browser.reload" : undefined}
          disabled={!hasPage}
          onClick={reload}
        >
          {/* A new element each time, so the turn plays again. */}
          <span key={spins} className={spins > 0 ? "tl-spin" : undefined}>
            <Icon size={14}>
              <path d="M20 11a8 8 0 1 0-2.3 6.3" />
              <path d="M20 4v7h-7" />
            </Icon>
          </span>
        </button>
        <div className="tl-addr" data-invalid={inputError ? "true" : undefined}>
          <Icon size={12}>
            <circle cx="12" cy="12" r="8.5" />
            <path d="M3.5 12h17" />
            <path d="M12 3.5c2.6 2.4 3.8 5.2 3.8 8.5s-1.2 6.1-3.8 8.5c-2.6-2.4-3.8-5.2-3.8-8.5s1.2-6.1 3.8-8.5z" />
          </Icon>
          <div className="tl-addr-field">
            <input
              ref={inputRef}
              className="tl-addr-input"
              type="text"
              inputMode="url"
              autoComplete="off"
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
              aria-label="Address"
              data-command={focused ? "browser.focusAddress" : undefined}
              aria-invalid={inputError ? true : undefined}
              aria-describedby={inputError ? errorId : undefined}
              placeholder="Search Google or enter a URL"
              value={draft}
              onChange={(event) => {
                setDraft(event.target.value);
                setInputError(null);
              }}
              onFocus={(event) => event.target.select()}
              onBlur={(event) => {
                // Back to the page's own address, shown from its start.
                setDraft(urlOf(state.current.page));
                setInputError(null);
                event.target.scrollLeft = 0;
              }}
              onKeyDown={(event) => {
                if (event.key === "Escape" && !isComposing(event)) event.currentTarget.blur();
              }}
            />
            {/* What the row shows while it is not being edited: the host, then the rest dimmed. */}
            <div className="tl-addr-show" aria-hidden="true">
              {parts.host}
              {parts.rest ? <i>{parts.rest}</i> : null}
            </div>
          </div>
        </div>
      </form>

      {inputError ? (
        <p id={errorId} className="tl-msg" role="alert">
          {inputError}
        </p>
      ) : null}

      {/* The webview covers the frame, so there the bar runs along its top edge instead. */}
      {mode === "native" ? <div className="tl-load-rail">{loader}</div> : null}
      <div
        ref={frameRef}
        className="tl-frame"
        data-blank={!hasPage || page.error !== null}
        data-loading={page.loading}
      >
        {mode === "iframe" ? loader : null}
        {page.error ? (
          <div className="tl-404" role="alert">
            <div className="tl-404-title">This page could not be opened</div>
            <div className="tl-404-url">{page.error}</div>
          </div>
        ) : null}
        {mode === "iframe" && hasPage ? (
          <div className="tl-view">
            <iframe
              key={page.reloads}
              className="tl-pg-in"
              src={url}
              title={page.title || shortLabel(url)}
              // No allow-top-navigation: a framed page cannot replace the app.
              sandbox="allow-scripts allow-same-origin allow-forms allow-popups"
              referrerPolicy="no-referrer"
              onLoad={() => patch({ loading: false })}
            />
          </div>
        ) : null}
      </div>
    </div>
  );
}
