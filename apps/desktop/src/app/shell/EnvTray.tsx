/**
 * The Environment tray on the right: a row of tabs and their pages. It goes
 * over a single pane whose visible tab is an agent or an editor, where the
 * arrow tab at the window's edge pushes it away and brings it back. In a
 * split layout it is a menu instead: the top bar's Environment button
 * (TopBar.tsx) drops it down over the panes, and Escape or a press anywhere
 * else closes it. It stays mounted either way. The tabs are
 * features/environment's.
 *
 * Motion (design/prototype/js/env.js): one indicator travels between the
 * tabs, the panel's height animates to the new page, and the pages slide past
 * each other. Every page stays mounted so it can leave.
 */
import { ChevronLeft, ChevronRight } from "lucide-react";
import { type CSSProperties, type KeyboardEvent, useEffect, useLayoutEffect, useRef } from "react";
import { trayTabs, useEnvFeed } from "../../features/environment";
import { useWorkspace } from "../workspace/store";
import "./tray.css";

/** `--med`, plus a frame: when the height animation is over. */
const SIZE_MS = 360;

const reducedMotion = () =>
  typeof window.matchMedia === "function" &&
  window.matchMedia("(prefers-reduced-motion: reduce)").matches;

interface EnvTrayProps {
  /** The tray is open and on screen. */
  shown: boolean;
  /** This layout has a tray over its pane, open or pushed away: the arrow tab shows. Unset: while it is open. */
  available?: boolean;
  /** A split layout: the tray is the menu of the top bar's Environment button. */
  menu?: boolean;
  onToggle?: () => void;
}

/** The top bar button that drops the menu down (TopBar.tsx). */
export const ENV_MENU_BUTTON = "env-menu-button";

/**
 * A press here leaves the menu open: the menu, its button (which closes it
 * itself), and whatever the menu put over the window (a menu, a confirmation, a toast).
 */
const MENU_KEEPS = `#tray, #${ENV_MENU_BUTTON}, [role="menu"], .ov-scrim, .ov-layer, .palette`;
/** Something over the window that takes Escape itself. */
const OVER_MENU = '.palette, .ov-scrim.ov-open, [role="menu"]:not([inert]), [role="listbox"]';

export function EnvTray({ shown, available = shown, menu = false, onToggle }: EnvTrayProps) {
  const trayTab = useWorkspace((state) => state.trayTab);
  const setTrayTab = useWorkspace((state) => state.setTrayTab);
  const index = Math.max(
    0,
    trayTabs.findIndex((tab) => tab.id === trayTab),
  );
  useEnvFeed(shown);

  const tabsRow = useRef<HTMLDivElement>(null);
  const indicator = useRef<HTMLSpanElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const sizeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  // The tab shown before this one, and the panel's height while it still showed.
  const turn = useRef<{ index: number; from: number | null; height: number }>({
    index,
    from: null,
    height: 0,
  });
  if (turn.current.index !== index) {
    // Read before React draws the new page: this is where the height starts from.
    turn.current = {
      index,
      from: turn.current.index,
      height: panel.current?.offsetHeight ?? 0,
    };
  }
  const { from } = turn.current;
  const direction = from === null ? 0 : index > from ? 1 : -1;

  /** Puts the indicator under the selected tab. `live`: travel there (unset: as it was). */
  const placeIndicator = (live?: boolean) => {
    const mark = indicator.current;
    const button = tabsRow.current?.querySelector<HTMLElement>(
      '[role="tab"][aria-selected="true"]',
    );
    if (!mark || !button) return;
    if (live !== undefined) mark.classList.toggle("is-live", live);
    mark.style.width = `${button.offsetWidth}px`;
    mark.style.transform = `translateX(${button.offsetLeft}px)`;
  };
  const placeNow = useRef(placeIndicator);
  placeNow.current = placeIndicator;

  // biome-ignore lint/correctness/useExhaustiveDependencies: runs when the tab changes; it reads the DOM, not values.
  useLayoutEffect(() => {
    const first = turn.current.from === null;
    placeNow.current(!first);
    const box = panel.current;
    if (first || !box) return;
    if (scroll.current) scroll.current.scrollTop = 0;
    // The panel's height: from what it was to what the new page needs.
    if (sizeTimer.current) clearTimeout(sizeTimer.current);
    box.classList.remove("is-sizing");
    box.style.height = "";
    const before = turn.current.height;
    const after = box.offsetHeight;
    if (before === after || reducedMotion()) return;
    box.style.height = `${before}px`;
    box.classList.add("is-sizing");
    void box.offsetWidth;
    box.style.height = `${after}px`;
    sizeTimer.current = setTimeout(() => {
      box.classList.remove("is-sizing");
      box.style.height = "";
    }, SIZE_MS);
  }, [index]);

  // Tab widths change with the webfont, the window's scale and the Agents count.
  useEffect(() => {
    const row = tabsRow.current;
    if (!row || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => placeNow.current());
    for (const button of row.querySelectorAll('[role="tab"]')) observer.observe(button);
    return () => observer.disconnect();
  }, []);

  useEffect(
    () => () => {
      if (sizeTimer.current) clearTimeout(sizeTimer.current);
    },
    [],
  );

  // As a menu: Escape, or a press outside it, closes it. Inside, anything can
  // be clicked and it stays.
  const dropped = menu && shown;
  const close = useRef(onToggle);
  close.current = onToggle;
  useEffect(() => {
    if (!dropped) return;
    const away = (event: PointerEvent) => {
      const target = event.target;
      if (target instanceof Element && target.closest(MENU_KEEPS)) return;
      close.current?.();
    };
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (document.querySelector(OVER_MENU)) return;
      // The keyboard goes back to the button when it was in the menu.
      const within = document.getElementById("tray")?.contains(document.activeElement);
      close.current?.();
      if (within) document.getElementById(ENV_MENU_BUTTON)?.focus();
    };
    window.addEventListener("pointerdown", away, true);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("pointerdown", away, true);
      window.removeEventListener("keydown", onKey);
    };
  }, [dropped]);

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "ArrowRight" && event.key !== "ArrowLeft") return;
    event.preventDefault();
    const step = event.key === "ArrowRight" ? 1 : trayTabs.length - 1;
    const next = trayTabs[(index + step) % trayTabs.length];
    if (!next) return;
    setTrayTab(next.id);
    document.getElementById(`env-tab-${next.id}`)?.focus();
  };

  return (
    <div className="env-region" id="tray">
      <button
        type="button"
        className="env-toggle"
        hidden={!available}
        aria-label={shown ? "Hide environment" : "Show environment"}
        aria-expanded={shown}
        aria-controls="env-tray"
        title={shown ? "Hide environment" : "Show environment"}
        onClick={onToggle}
      >
        {shown ? (
          <ChevronRight size={12} aria-hidden="true" />
        ) : (
          <ChevronLeft size={12} aria-hidden="true" />
        )}
      </button>
      <aside
        id="env-tray"
        className="env-tray"
        aria-label="Environment"
        inert={!shown}
        aria-hidden={!shown}
      >
        <div
          ref={tabsRow}
          className="env-tabs"
          role="tablist"
          aria-label="Environment"
          onKeyDown={onKeyDown}
        >
          <span ref={indicator} className="env-ind" aria-hidden="true" />
          {trayTabs.map((tab, at) => (
            <button
              key={tab.id}
              type="button"
              role="tab"
              id={`env-tab-${tab.id}`}
              className="env-tab"
              aria-selected={at === index}
              aria-controls={`env-page-${tab.id}`}
              tabIndex={at === index ? 0 : -1}
              onClick={() => setTrayTab(tab.id)}
            >
              {tab.label}
              {tab.Badge ? <tab.Badge /> : null}
            </button>
          ))}
        </div>
        <div ref={panel} className="env-panel">
          <div ref={scroll} className="env-scroll">
            <div className="env-pages">
              {trayTabs.map((tab, at) => {
                const on = at === index;
                // The new page comes from its own side; the old one leaves the other way.
                const shift = on ? 10 * direction : at === from ? -10 * direction : 0;
                return (
                  <div
                    key={tab.id}
                    role="tabpanel"
                    id={`env-page-${tab.id}`}
                    aria-labelledby={`env-tab-${tab.id}`}
                    aria-hidden={!on}
                    inert={!on}
                    className={on ? "env-page is-on" : "env-page"}
                    data-page={tab.id}
                    data-enter={on && from !== null ? "" : undefined}
                    style={{ "--env-shift": `${shift}px` } as CSSProperties}
                  >
                    <tab.Body active={on && shown} />
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      </aside>
    </div>
  );
}
