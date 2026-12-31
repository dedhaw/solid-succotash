import { ArrowLeft, ArrowRight, Plus, RotateCw, X } from "lucide-react";
import { type FormEvent, useCallback, useEffect, useRef, useState } from "react";
import { type Command, useCommands } from "../../app/commands";
import { useIsFront, useShell } from "../../app/store";
import { isTauri } from "../../lib/daemon";
import { type Bounds, browserCmd, currentWindowLabel, errorText, listenBrowser } from "./native";
import { normalizeUrl, shortLabel } from "./url";
import "./browser.css";

interface Tab {
  id: string;
  /** Addresses visited from the address bar; `history[index]` is the current one. */
  history: string[];
  index: number;
  title: string;
  loading: boolean;
  error: string | null;
  /** Bumped to reload the iframe. */
  reloads: number;
}

type Mode = "native" | "iframe";

const LOADING_TIMEOUT_MS = 20_000;

let counter = 0;
function newTab(url?: string): Tab {
  counter += 1;
  const random = Math.random().toString(36).slice(2, 10);
  return {
    id: `t${Date.now().toString(36)}${counter}${random}`,
    history: url ? [url] : [],
    index: url ? 0 : -1,
    title: "",
    loading: false,
    error: null,
    reloads: 0,
  };
}

function urlOf(tab: Tab | undefined): string {
  return (tab && tab.index >= 0 ? tab.history[tab.index] : undefined) ?? "";
}

function labelOf(tab: Tab): string {
  const url = urlOf(tab);
  return tab.title || (url ? shortLabel(url) : "New tab");
}

function sameBounds(a: Bounds | null, b: Bounds): boolean {
  return a !== null && a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
}

/** Brings the Browser tab to the front, past the welcome screen. */
function showPanel() {
  const shell = useShell.getState();
  shell.dismissWelcome();
  shell.setActiveMain("browser");
}

/**
 * The Browser panel. In the desktop app each tab is a native webview that
 * floats above this component's empty `.browser-view`, so the panel keeps the
 * webview's rectangle in step with the DOM and hides it whenever the panel is
 * not on screen. Anywhere else a sandboxed iframe stands in.
 */
export function Browser() {
  const [mode, setMode] = useState<Mode>(() => (isTauri() ? "native" : "iframe"));
  const [inApp] = useState(isTauri);
  const [tabs, setTabs] = useState<Tab[]>(() => [newTab()]);
  const [activeId, setActiveId] = useState(() => tabs[0]?.id ?? "");
  const [draft, setDraft] = useState("");
  const [inputError, setInputError] = useState<string | null>(null);
  // Re-render when the shell shows another tab or opens settings.
  const settings = useShell((state) => state.settings);
  const activeMain = useShell((state) => state.activeMain);
  // The tab shortcuts are shared with the terminal and the editor: whichever
  // panel is on screen answers them. The welcome screen covers all three.
  const front = useIsFront("browser");

  // There is always at least one tab: closing the last one opens a blank one.
  const active = (tabs.find((tab) => tab.id === activeId) ?? tabs[0]) as Tab;
  const activeUrl = urlOf(active);

  const viewRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const rejected = useRef<string | null>(null);
  const state = useRef({ tabs, activeId: active.id, mode });
  state.current = { tabs, activeId: active.id, mode };

  // Native bookkeeping: which tabs have a webview, which one is showing, where.
  const opened = useRef(new Set<string>());
  const shown = useRef<string | null>(null);
  const lastBounds = useRef<Bounds | null>(null);
  const queue = useRef<Promise<unknown>>(Promise.resolve());

  /** Runs native commands one at a time, in the order they were requested. */
  const run = useCallback(<T,>(action: Parameters<typeof browserCmd>[0], args = {}) => {
    const result = queue.current.then(() => browserCmd<T>(action, args));
    queue.current = result.catch(() => {});
    return result;
  }, []);

  const patch = useCallback((id: string, change: Partial<Tab> | ((tab: Tab) => Partial<Tab>)) => {
    setTabs((current) =>
      current.map((tab) =>
        tab.id === id ? { ...tab, ...(typeof change === "function" ? change(tab) : change) } : tab,
      ),
    );
  }, []);

  const openFailed = useCallback(
    (id: string, error: unknown) => {
      opened.current.delete(id);
      if (shown.current === id) shown.current = null;
      const text = errorText(error);
      if (text.includes("not available on this platform")) {
        setMode("iframe");
        patch(id, { loading: false });
      } else {
        patch(id, { loading: false, error: text });
      }
    },
    [patch],
  );

  /** Puts the active tab's webview over the panel, or hides it if the panel is not visible. */
  const sync = useCallback(() => {
    const { tabs: all, activeId: current, mode: currentMode } = state.current;
    if (currentMode !== "native") return;
    const view = viewRef.current;
    const rect = view?.getBoundingClientRect();
    const visible =
      !!view &&
      !!rect &&
      rect.width > 0 &&
      rect.height > 0 &&
      view.closest("[hidden]") === null &&
      useShell.getState().settings === null;
    const tab = all.find((candidate) => candidate.id === current);
    const url = urlOf(tab);
    const want = visible && tab && url && !tab.error ? tab : null;

    if (shown.current && shown.current !== want?.id) {
      if (opened.current.has(shown.current)) run("hide", { id: shown.current }).catch(() => {});
      shown.current = null;
    }
    if (!want || !rect) return;

    const bounds = { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
    const id = want.id;
    if (!opened.current.has(id)) {
      opened.current.add(id);
      shown.current = id;
      lastBounds.current = bounds;
      run("open", { id, url, bounds, window: currentWindowLabel(), visible: true }).catch((error) =>
        openFailed(id, error),
      );
    } else if (shown.current !== id) {
      shown.current = id;
      lastBounds.current = bounds;
      run("show", { id, bounds }).catch(() => {});
    } else if (!sameBounds(lastBounds.current, bounds)) {
      lastBounds.current = bounds;
      run("set_bounds", { id, bounds }).catch(() => {});
    }
  }, [run, openFailed]);

  // Any render may have changed what should be showing (tab, address, shell state).
  // biome-ignore lint/correctness/useExhaustiveDependencies: the listed values are triggers; sync reads the DOM and refs
  useEffect(() => {
    sync();
  }, [sync, tabs, activeId, mode, settings, activeMain]);

  // The panel's rectangle changes without a render when the window or sidebar resizes.
  useEffect(() => {
    if (mode !== "native") return;
    const view = viewRef.current;
    const observer =
      typeof ResizeObserver === "undefined" || !view ? null : new ResizeObserver(() => sync());
    if (view) observer?.observe(view);
    window.addEventListener("resize", sync);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", sync);
    };
  }, [mode, sync]);

  const addTab = useCallback((url?: string) => {
    const tab = newTab(url);
    if (url && state.current.mode === "native") tab.loading = true;
    setTabs((current) => [...current, tab]);
    setActiveId(tab.id);
    setInputError(null);
    return tab;
  }, []);

  // Native webviews outlive a page reload, so clear leftovers first and on the way out.
  useEffect(() => {
    if (mode !== "native") return;
    const window_ = currentWindowLabel();
    const known = opened.current;
    known.clear();
    shown.current = null;
    run("close_all", { window: window_ }).catch(() => {});
    const stop = listenBrowser({
      onPage: ({ id, url, loading }) =>
        patch(id, (tab) => {
          if (tab.index < 0 || tab.history[tab.index] === url) return { loading };
          const history = [...tab.history];
          history[tab.index] = url;
          return { loading, history, title: "" };
        }),
      onTitle: ({ id, title }) => patch(id, { title }),
      onNewTab: ({ id, url }) => {
        const checked = normalizeUrl(url);
        if (checked.ok && known.has(id)) addTab(checked.url);
      },
    });
    return () => {
      stop();
      known.clear();
      shown.current = null;
      run("close_all", { window: window_ }).catch(() => {});
    };
  }, [mode, run, patch, addTab]);

  // Other features ask for a page with `workspace:open-url`.
  useEffect(() => {
    const onOpen = (event: Event) => {
      const url = (event as CustomEvent<{ url?: unknown }>).detail?.url;
      if (typeof url !== "string") return;
      const checked = normalizeUrl(url);
      if (checked.ok) {
        addTab(checked.url);
      } else {
        addTab();
        rejected.current = url;
        setInputError(checked.error);
      }
    };
    window.addEventListener("workspace:open-url", onOpen);
    return () => window.removeEventListener("workspace:open-url", onOpen);
  }, [addTab]);

  // The address bar follows the active tab unless the user is typing in it.
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset on tab switch too
  useEffect(() => {
    if (rejected.current !== null) {
      // Keep a refused address in the bar so the message next to it makes sense.
      setDraft(rejected.current);
      rejected.current = null;
    } else if (document.activeElement !== inputRef.current) {
      setDraft(activeUrl);
    }
  }, [activeUrl, active.id]);

  // Failed loads report no "finished" event, so never leave the indicator on for good.
  const activeLoading = active.loading;
  const activeTabId = active.id;
  useEffect(() => {
    if (!activeLoading) return;
    const timer = setTimeout(() => patch(activeTabId, { loading: false }), LOADING_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [activeLoading, activeTabId, patch]);

  const go = (event: FormEvent) => {
    event.preventDefault();
    const checked = normalizeUrl(draft);
    if (!checked.ok) {
      setInputError(checked.error);
      return;
    }
    const { id } = active;
    const url = checked.url;
    setInputError(null);
    setDraft(url);
    inputRef.current?.blur();
    patch(id, (tab) => ({
      history: [...tab.history.slice(0, tab.index + 1), url],
      index: tab.index + 1,
      title: "",
      error: null,
      loading: mode === "native",
      reloads: tab.reloads + 1,
    }));
    if (mode === "native" && opened.current.has(id)) {
      run("navigate", { id, url }).catch((error) =>
        patch(id, { loading: false, error: errorText(error) }),
      );
    }
  };

  const step = (delta: -1 | 1) => {
    if (mode === "native") {
      if (opened.current.has(active.id)) {
        run(delta < 0 ? "back" : "forward", { id: active.id }).catch(() => {});
      }
      return;
    }
    patch(active.id, (tab) => {
      const index = tab.index + delta;
      return index >= 0 && index < tab.history.length ? { index, title: "" } : {};
    });
  };

  const reload = () => {
    if (mode === "native") {
      if (active.error) patch(active.id, { error: null, loading: true });
      else if (opened.current.has(active.id)) run("reload", { id: active.id }).catch(() => {});
    } else {
      patch(active.id, (tab) => ({ reloads: tab.reloads + 1 }));
    }
  };

  const closeTab = (id: string) => {
    if (opened.current.delete(id)) run("close", { id }).catch(() => {});
    if (shown.current === id) shown.current = null;
    const at = tabs.findIndex((tab) => tab.id === id);
    const rest = tabs.filter((tab) => tab.id !== id);
    const next = rest.length ? rest : [newTab()];
    setTabs(next);
    const neighbour = next[Math.min(at, next.length - 1)];
    if (id === active.id && neighbour) setActiveId(neighbour.id);
    setInputError(null);
  };

  const hasPage = activeUrl !== "";
  const canBack = hasPage && (mode === "native" || active.index > 0);
  const canForward = hasPage && (mode === "native" || active.index < active.history.length - 1);

  const select = (id: string) => {
    setActiveId(id);
    setInputError(null);
  };

  const cycle = (delta: -1 | 1) => {
    const index = tabs.findIndex((tab) => tab.id === active.id);
    const next = tabs[(index + delta + tabs.length) % tabs.length];
    if (next) select(next.id);
  };

  const commands: Command[] = [
    {
      id: "browser.newTab",
      title: "New browser tab",
      group: "Browser",
      keywords: ["open", "page"],
      run: () => {
        showPanel();
        addTab();
      },
    },
    {
      id: "browser.closeTab",
      title: "Close browser tab",
      group: "Browser",
      shortcut: "Mod+W",
      // Closing the only tab leaves a blank one: nothing to close once it is blank.
      enabled: front && (tabs.length > 1 || hasPage),
      run: () => closeTab(active.id),
    },
    {
      id: "browser.nextTab",
      title: "Next browser tab",
      group: "Browser",
      // With Shift held the key arrives as "}", not "]".
      shortcut: "Mod+Shift+]",
      keywords: ["switch"],
      enabled: front && tabs.length > 1,
      run: () => cycle(1),
    },
    {
      id: "browser.previousTab",
      title: "Previous browser tab",
      group: "Browser",
      shortcut: "Mod+Shift+[",
      keywords: ["switch"],
      enabled: front && tabs.length > 1,
      run: () => cycle(-1),
    },
    {
      id: "browser.reload",
      title: "Reload page",
      group: "Browser",
      shortcut: "Mod+R",
      keywords: ["refresh"],
      enabled: front && hasPage,
      run: reload,
    },
    {
      id: "browser.back",
      title: "Back",
      group: "Browser",
      shortcut: "Mod+[",
      keywords: ["history", "previous page"],
      enabled: front && canBack,
      run: () => step(-1),
    },
    {
      id: "browser.forward",
      title: "Forward",
      group: "Browser",
      shortcut: "Mod+]",
      keywords: ["history", "next page"],
      enabled: front && canForward,
      run: () => step(1),
    },
    {
      id: "browser.focusAddress",
      title: "Focus address bar",
      group: "Browser",
      shortcut: "Mod+L",
      keywords: ["url", "location", "go to"],
      enabled: front,
      run: () => inputRef.current?.focus(),
    },
    ...tabs
      // A blank tab has nothing to tell it apart by.
      .filter((tab) => urlOf(tab) !== "")
      .map(
        (tab): Command => ({
          id: `browser.show.${tab.id}`,
          title: `Switch to browser tab: ${labelOf(tab)}`,
          group: "Browser",
          keywords: [urlOf(tab)],
          run: () => {
            showPanel();
            select(tab.id);
          },
        }),
      ),
  ];
  useCommands(commands);

  return (
    <div className="browser">
      {/* Not a tablist: the shell's main tabs are the only tablist on screen. */}
      <div className="browser-tabs">
        <ul aria-label="Browser tabs">
          {tabs.map((tab) => (
            <li key={tab.id} className={tab.id === active.id ? "active" : undefined}>
              <button
                type="button"
                className="browser-tab"
                aria-current={tab.id === active.id ? "page" : undefined}
                title={urlOf(tab) || undefined}
                onClick={() => select(tab.id)}
              >
                {labelOf(tab)}
              </button>
              <button type="button" className="icon-button" onClick={() => closeTab(tab.id)}>
                <X size={13} aria-hidden="true" />
                <span className="sr-only">Close {labelOf(tab)}</span>
              </button>
            </li>
          ))}
        </ul>
        <button type="button" className="icon-button" onClick={() => addTab()}>
          <Plus size={15} aria-hidden="true" />
          <span className="sr-only">New browser tab</span>
        </button>
      </div>

      <form
        className="browser-bar"
        onSubmit={go}
        aria-busy={active.loading || undefined}
        data-loading={active.loading || undefined}
      >
        <button type="button" className="icon-button" disabled={!canBack} onClick={() => step(-1)}>
          <ArrowLeft size={15} aria-hidden="true" />
          <span className="sr-only">Back</span>
        </button>
        <button
          type="button"
          className="icon-button"
          disabled={!canForward}
          onClick={() => step(1)}
        >
          <ArrowRight size={15} aria-hidden="true" />
          <span className="sr-only">Forward</span>
        </button>
        <button type="button" className="icon-button" disabled={!hasPage} onClick={reload}>
          <RotateCw size={14} aria-hidden="true" />
          <span className="sr-only">Reload</span>
        </button>
        <input
          ref={inputRef}
          className="browser-address"
          type="text"
          inputMode="url"
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
          aria-label="Address"
          aria-invalid={inputError ? true : undefined}
          aria-describedby={inputError ? "browser-address-error" : undefined}
          placeholder="localhost:3000"
          value={draft}
          onChange={(event) => {
            setDraft(event.target.value);
            setInputError(null);
          }}
          onFocus={(event) => event.target.select()}
        />
        <button type="submit" className="browser-go">
          Go
        </button>
      </form>

      {inputError ? (
        <p id="browser-address-error" className="browser-message browser-error" role="alert">
          {inputError}
        </p>
      ) : null}
      {mode === "iframe" && hasPage ? (
        <p className="browser-message">
          Shown in a frame. Some sites refuse to be framed and will appear blank.
          {inApp ? null : (
            <>
              {" "}
              <a href={activeUrl} target="_blank" rel="noopener noreferrer">
                Open in a new browser tab
              </a>
            </>
          )}
        </p>
      ) : null}

      <div ref={viewRef} className="browser-view">
        {!hasPage ? (
          <p className="browser-empty">
            Enter an address above to preview a page, for example <code>localhost:3000</code>.
          </p>
        ) : active.error ? (
          <div className="browser-empty" role="alert">
            <p>This page could not be opened.</p>
            <p className="browser-error">{active.error}</p>
          </div>
        ) : null}
        {mode === "iframe"
          ? tabs.map((tab) => {
              const url = urlOf(tab);
              return url ? (
                <iframe
                  key={`${tab.id}:${tab.reloads}`}
                  src={url}
                  title={labelOf(tab)}
                  hidden={tab.id !== active.id}
                  // No allow-top-navigation: a framed page cannot replace the app.
                  sandbox="allow-scripts allow-same-origin allow-forms allow-popups"
                  referrerPolicy="no-referrer"
                />
              ) : null;
            })
          : null}
      </div>
    </div>
  );
}
