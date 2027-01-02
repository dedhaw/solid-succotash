/**
 * The Environment tray on the right: a row of tabs and their pages. It goes
 * over a single pane with an agent or a file in front, where the top bar's
 * Environment button (TopBar.tsx) brings it back once pushed away. With
 * anything else on the stage it is a menu instead: the same button drops it
 * down over the panes, and Escape or a press anywhere else closes it. From
 * one to the other it flies up into the button, or out of it (trayFlight.ts).
 * It stays mounted either way. The tabs are features/environment's.
 *
 * Motion (design/prototype/js/env.js): one indicator travels between the
 * tabs, the panel's height animates to the new page, and the pages slide past
 * each other. Every page stays mounted so it can leave.
 */

import { type CSSProperties, type KeyboardEvent, useEffect, useLayoutEffect, useRef } from "react";
import { trayTabs, useEnvFeed } from "../../features/environment";
import { useNarrow } from "../../features/mobile/drawer";
import { isComposing } from "../commands";
import { topCover, useCover } from "../covers";
import { useWorkspace } from "../workspace/store";
import { type Box, boxOf, flyTray, greetTray } from "./trayFlight";
import "./tray.css";

/** `--med`, plus a frame: when the height animation is over. */
const SIZE_MS = 360;

const reducedMotion = () =>
  typeof window.matchMedia === "function" &&
  window.matchMedia("(prefers-reduced-motion: reduce)").matches;

interface EnvTrayProps {
  /** The tray is open and on screen. */
  shown: boolean;
  /** Not over a single pane's agent or file: the tray is the menu of the top bar's Environment button. */
  menu?: boolean;
  onToggle?: () => void;
}

/** The top bar button that opens and closes the tray (TopBar.tsx). */
export const ENV_MENU_BUTTON = "env-menu-button";

/**
 * A press here leaves the menu open: the menu, its button (which closes it
 * itself), and whatever the menu put over the window (a menu, a confirmation, a toast).
 */
const MENU_KEEPS = `#tray, #${ENV_MENU_BUTTON}, [role="menu"], .ov-scrim, .ov-layer, .palette`;
/** Something over the window that takes Escape itself. */
const OVER_MENU = '[role="menu"]:not([inert]), [role="listbox"]:not(.palette *)';

export function EnvTray({ shown, menu = false, onToggle }: EnvTrayProps) {
  const trayTab = useWorkspace((state) => state.trayTab);
  const setTrayTab = useWorkspace((state) => state.setTrayTab);
  const index = Math.max(
    0,
    trayTabs.findIndex((tab) => tab.id === trayTab),
  );
  // A phone has no tray, but counts the changes in its top bar.
  const narrow = useNarrow();
  useEnvFeed(shown || narrow);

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

  // Between its place over an agent and the button it flies. Both boxes are
  // read here, before React draws: afterwards the card is hidden or moved, and
  // a button that is no longer needed is gone.
  const region = useRef<HTMLDivElement>(null);
  const card = useRef<HTMLElement>(null);
  const flight = useRef<Animation | null>(null);
  const was = useRef<{ menu: boolean; shown: boolean; from: Box | null }>({
    menu,
    shown,
    from: null,
  });
  if (was.current.menu !== menu) {
    const { shown: before } = was.current;
    // Turned round on the way: from where it is.
    const flying = flight.current?.playState === "running";
    const into = menu && before && !shown;
    const out = !menu && !before && shown;
    const start = into || flying ? card.current : document.getElementById(ENV_MENU_BUTTON);
    was.current = { menu, shown, from: into || out ? boxOf(start) : null };
  } else {
    was.current.shown = shown;
  }

  // biome-ignore lint/correctness/useExhaustiveDependencies: a flight starts when the tray changes place, never because it opened or closed there.
  useLayoutEffect(() => {
    const { from: start } = was.current;
    was.current.from = null;
    flight.current?.cancel();
    flight.current = null;
    if (!start || !region.current || !card.current) return;
    const button = document.getElementById(ENV_MENU_BUTTON);
    const target = menu ? boxOf(button) : null;
    if (menu && !target) return;
    flight.current = flyTray(region.current, card.current, start, target, menu);
    if (menu && button) greetTray(button);
  }, [menu]);

  // As a menu: Escape, or a press outside it, closes it. Inside, anything can
  // be clicked and it stays.
  const dropped = menu && shown;
  useCover("menu", dropped, card);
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
      if (event.key !== "Escape" || event.defaultPrevented || isComposing(event)) return;
      if (topCover() !== "menu" || document.querySelector(OVER_MENU)) return;
      close.current?.();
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
    <div ref={region} className="env-region" id="tray">
      <aside
        ref={card}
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
              data-command={`shell.tray.${tab.id}`}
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
