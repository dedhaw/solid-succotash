/**
 * A pane's row of tabs: browser-style, the active tab joined to the body by a
 * highlight that slides between tabs, a "+" that opens the new-tab menu.
 * Hidden (height 0) for a solo pane. Tabs are dragged with `tabDrag.ts`.
 */
import { FileDiff } from "lucide-react";
import {
  type KeyboardEvent,
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { newAgentTab } from "../../features/agents/show";
import { openReview } from "../../features/editor/open";
import { useTrayWorktree } from "../../features/environment/data";
import { isOffered } from "../../features/offered";
import { tabKind, tabKinds } from "../../features/tabKinds";
import { PlusIcon, XIcon } from "../icons/ws";
import { type Pane, type Tab, type TabKind, tabTitle } from "../workspace/model";
import { samePath, tabRoot, tabWorkspace, useWorkspace } from "../workspace/store";
import { RenameField, startRename, useIsRenaming } from "./rename";
import { type Kept, keepLeaving, menuPlace } from "./stageGeometry";
import { armTabDrag, growTab, motionOk, registerStrip, startTrack } from "./tabDrag";

/**
 * The list to draw for `items`: with motion, an item that was just removed
 * stays (marked `leaving`) until `gone(id)` is called for it.
 */
export function useLeaving<T extends { id: string }>(
  items: T[],
): [Kept<T>[], (id: string) => void] {
  const [seen, setSeen] = useState(items);
  const [kept, setKept] = useState<Kept<T>[]>(() =>
    items.map((item) => ({ item, leaving: false })),
  );
  let list = kept;
  if (seen !== items) {
    list = motionOk() ? keepLeaving(kept, items) : items.map((item) => ({ item, leaving: false }));
    setSeen(items);
    setKept(list);
  }
  const gone = useCallback((id: string) => {
    setKept((current) => current.filter((entry) => !(entry.leaving && entry.item.id === id)));
  }, []);
  return [list, gone];
}

/** The tab's title where its kind gives no `Label`: the user's name for it, the feature's, or an editor tab's file. */
function titleOf(tab: Tab, label: string): string {
  const own = tabTitle(tab);
  if (own) return own;
  if (tab.kind === "editor" && tab.ref) return tab.ref.split("/").pop() || label;
  return label;
}

/**
 * The branch of the worktree a tab works in (`tabRoot`), while its workspace
 * holds more than one: what the tab's worktree chip says. Null otherwise.
 */
export function useTabWorktree(tab: Tab): string | null {
  return useWorkspace((state) => {
    const workspace = tabWorkspace(state, tab);
    if (!workspace || workspace.draft || workspace.worktrees.length < 2) return null;
    const root = tabRoot(state, tab);
    if (root === null) return null;
    return workspace.worktrees.find((each) => samePath(each.path, root))?.branch ?? null;
  });
}

/** The chip's short form of a branch: its last part ("feat/login" → "login"). */
export function shortBranch(branch: string): string {
  return branch.split("/").filter(Boolean).pop() ?? branch;
}

/** Whichever is on closes the tab in front: the shell's, or the tab's own feature's. */
const CLOSE_COMMANDS = "shell.closeTab terminal.close editor.close browser.closeTab";

interface TabButtonProps {
  pane: Pane;
  tab: Tab;
  first: boolean;
  leaving: boolean;
  /** False until the strip has been drawn once: its first tabs do not grow in. */
  settled: RefObject<boolean>;
  solo: boolean;
  onGone: (id: string) => void;
}

function TabButton({ pane, tab, first, leaving, settled, solo, onGone }: TabButtonProps) {
  const activateTab = useWorkspace((state) => state.activateTab);
  const closeTab = useWorkspace((state) => state.closeTab);
  const element = useRef<HTMLDivElement>(null);
  const main = useRef<HTMLDivElement>(null);
  const renaming = useIsRenaming(tab.id, "strip") && !leaving && !solo;
  const active = !leaving && pane.active === tab.id;
  // The close key acts on the tab in front in the pane that has the focus.
  const closesByKey = useWorkspace((state) => active && state.focusedPane === pane.id);
  const { Icon, Label, label } = tabKind(tab.kind);
  const title = titleOf(tab, label);
  const worktree = useTabWorktree(tab);
  const classes = ["st-tab"];
  if (active) classes.push("st-active");
  if (first) classes.push("st-first");
  if (tab.dirty) classes.push("st-dirty");

  // A tab added to a strip that is already on screen grows in.
  // biome-ignore lint/correctness/useExhaustiveDependencies: on mount only
  useLayoutEffect(() => {
    if (!settled.current || solo || leaving || !element.current) return;
    const animation = growTab(element.current, true);
    return () => animation?.cancel();
  }, []);

  // A tab that left the strip closes up, then goes.
  useLayoutEffect(() => {
    if (!leaving || !element.current) return;
    const animation = growTab(element.current, false, () => onGone(tab.id));
    return () => animation?.cancel();
  }, [leaving, onGone, tab.id]);

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.target !== event.currentTarget) return;
    if (event.key === "F2") {
      event.preventDefault();
      startRename(tab.id, "strip");
      return;
    }
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      activateTab(pane.id, tab.id);
      return;
    }
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    const tabs = Array.from(
      event.currentTarget
        .closest(".st-tabs")
        ?.querySelectorAll<HTMLElement>(".st-tab:not([data-leaving]) > [role='tab']") ?? [],
    );
    const next = tabs[tabs.indexOf(event.currentTarget) + (event.key === "ArrowLeft" ? -1 : 1)];
    if (!next) return;
    event.preventDefault();
    next.focus();
  };

  return (
    <div
      ref={element}
      className={classes.join(" ")}
      data-tab={tab.id}
      data-kind={tab.kind}
      data-leaving={leaving ? "" : undefined}
      inert={leaving}
      aria-hidden={leaving || undefined}
      onPointerDown={(event) => {
        if (!leaving) armTabDrag(event.nativeEvent, event.currentTarget, pane.id, tab.id);
      }}
    >
      {/* Not a <button>: a kind's Label may hold a button of its own (the agent tab's model menu). */}
      <div
        role="tab"
        tabIndex={0}
        aria-selected={active}
        className="st-tab-main"
        // A kind's own label says its name in full itself.
        title={worktree !== null ? `${title} · ${worktree}` : Label ? undefined : title}
        ref={main}
        onClick={() => activateTab(pane.id, tab.id)}
        onDoubleClick={(event) => {
          // A button inside a kind's label (the agent tab's model menu) is not the name.
          if ((event.target as Element).closest("button, a, input, [role='menu']")) return;
          startRename(tab.id, "strip");
        }}
        onKeyDown={onKeyDown}
      >
        {renaming ? (
          // The strip draws the field itself, so no kind's label has to know about renaming.
          <>
            <span className="st-tab-icon">
              <Icon size={13} />
            </span>
            <RenameField
              tab={tab}
              className="st-tab-name"
              placeholder={tab.title ?? label}
              onDone={(byKey) => {
                if (byKey) main.current?.focus();
              }}
            />
          </>
        ) : Label ? (
          <Label tab={tab} active={active} worktree={worktree} />
        ) : (
          <>
            <span className="st-tab-icon">
              <Icon size={13} />
            </span>
            <span className="st-tab-title">{title}</span>
          </>
        )}
        {worktree !== null && !renaming ? (
          <span className="st-tab-wt">{shortBranch(worktree)}</span>
        ) : null}
      </div>
      <button
        type="button"
        className="st-tab-btn st-tab-x"
        aria-label={`Close ${tabTitle(tab) ?? label} tab${tab.dirty ? " (unsaved changes)" : ""}`}
        data-command={closesByKey ? CLOSE_COMMANDS : undefined}
        onClick={(event) => {
          event.stopPropagation();
          closeTab(pane.id, tab.id);
        }}
      >
        <XIcon size={10} />
        <span className="st-tab-dirty" aria-hidden="true" />
      </button>
    </div>
  );
}

/** The order the new-tab menu lists the kinds in, of those offered here; kinds not named follow. */
const MENU_ORDER: TabKind[] = ["agent", "term", "browser", "editor", "draw"];

function menuKinds() {
  const place = (kind: TabKind) => {
    const at = MENU_ORDER.indexOf(kind);
    return at < 0 ? MENU_ORDER.length : at;
  };
  return tabKinds
    .filter(({ kind }) => isOffered(kind))
    .sort((a, b) => place(a.kind) - place(b.kind));
}

/**
 * Kinds whose every tab is a thing of its own (one terminal, one file): the menu
 * always opens a new one. For the others it jumps to the tab already open,
 * because their panel is still one shared panel. An agent tab is a conversation
 * of its own too, opened by `newAgentTab`.
 */
const PER_TAB: TabKind[] = ["term", "editor", "browser"];

/** What the new-tab menu does for a kind. */
export function openNewTab(paneId: string, kind: TabKind): void {
  const state = useWorkspace.getState();
  state.focusPane(paneId);
  if (kind === "agent") newAgentTab(paneId);
  else state.openTab(kind, { paneId, fresh: PER_TAB.includes(kind) });
}

export function TabStrip({ pane, solo }: { pane: Pane; solo: boolean }) {
  const [tabs, gone] = useLeaving(pane.tabs);
  const [open, setOpen] = useState(false);
  const worktree = useTrayWorktree();
  const row = useRef<HTMLDivElement>(null);
  const highlight = useRef<HTMLSpanElement>(null);
  const add = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const settled = useRef(false);
  /** The active tab the row was last scrolled to, and the row's width then. */
  const revealed = useRef<string | undefined>(undefined);
  /** Where the active tab ended at the last look. */
  const ended = useRef(0);
  const firstId = pane.tabs[0]?.id;

  // The highlight is one element per strip that slides under the active tab;
  // the open menu hangs under the "+", wherever that is now.
  const sync = useCallback(() => {
    const tabsElement = row.current;
    const bar = highlight.current;
    if (!tabsElement || !bar) return;
    const active = tabsElement.querySelector<HTMLElement>(".st-tab.st-active");
    if (active) {
      const left = `${active.offsetLeft + Number(active.dataset.shift ?? 0)}px`;
      const width = `${active.offsetWidth}px`;
      if (bar.style.left !== left) bar.style.left = left;
      if (bar.style.width !== width) bar.style.width = width;
      // With more tabs than fit the row scrolls: a tab that was just made
      // active (or is still growing in) is brought into view. So is the active
      // tab when the pane changes width, and one in full view that grew: a
      // longer model name would push its close button out.
      const growing = "anim" in active.dataset && !("src" in active.dataset);
      const shown = `${active.dataset.tab} ${tabsElement.clientWidth}`;
      const overflows = tabsElement.scrollWidth > tabsElement.clientWidth;
      // The highlight's corner goes on past the tab.
      const room = tabsElement.clientWidth - 10;
      const end = active.offsetLeft + active.offsetWidth;
      const inView =
        active.offsetLeft >= tabsElement.scrollLeft &&
        ended.current <= tabsElement.scrollLeft + room;
      const grew = inView && end > ended.current;
      ended.current = end;
      if (overflows && (shown !== revealed.current || growing || grew)) {
        revealed.current = shown;
        if (active.offsetLeft < tabsElement.scrollLeft) tabsElement.scrollLeft = active.offsetLeft;
        else if (end > tabsElement.scrollLeft + room) tabsElement.scrollLeft = end - room;
      }
    }
    const paneElement = tabsElement.closest(".st-pane");
    if (menu.current && add.current && paneElement) {
      const place = menuPlace(
        paneElement.getBoundingClientRect(),
        add.current.getBoundingClientRect(),
      );
      menu.current.style.left = `${place.left}px`;
      menu.current.style.top = `${place.top}px`;
    }
  }, []);

  const observer = useRef<ResizeObserver | null>(null);

  useLayoutEffect(() => {
    const bar = highlight.current;
    if (!settled.current && bar) {
      // First paint: the highlight is placed, it does not slide in from the corner.
      bar.style.transition = "none";
      sync();
      void bar.offsetWidth;
      bar.style.transition = "";
      settled.current = true;
    }
    // A tab whose label changes width (a new title, another harness) takes the highlight with it.
    const watch = observer.current;
    if (watch && row.current) {
      watch.disconnect();
      watch.observe(row.current);
      for (const tab of row.current.querySelectorAll(".st-tab")) watch.observe(tab);
    }
    startTrack();
  });

  useEffect(() => {
    const unregister = registerStrip(sync);
    const tabsElement = row.current;
    if (!tabsElement || typeof ResizeObserver === "undefined") return unregister;
    const watch = new ResizeObserver(sync);
    observer.current = watch;
    watch.observe(tabsElement);
    for (const tab of tabsElement.querySelectorAll(".st-tab")) watch.observe(tab);
    return () => {
      unregister();
      watch.disconnect();
      observer.current = null;
    };
  }, [sync]);

  // The menu closes on Escape and on a press outside it and its button.
  useEffect(() => {
    if (!open) return;
    const away = (event: PointerEvent) => {
      const target = event.target as Node;
      if (menu.current?.contains(target) || add.current?.contains(target)) return;
      setOpen(false);
    };
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape") return;
      setOpen(false);
      add.current?.focus();
    };
    window.addEventListener("pointerdown", away, true);
    window.addEventListener("keydown", onKey);
    menu.current?.querySelector<HTMLElement>("[role='menuitem']")?.focus();
    return () => {
      window.removeEventListener("pointerdown", away, true);
      window.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const onMenuKey = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    const items = Array.from(
      event.currentTarget.querySelectorAll<HTMLElement>("[role='menuitem']"),
    );
    const at = items.indexOf(document.activeElement as HTMLElement);
    const next = items[(at + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length];
    event.preventDefault();
    next?.focus();
  };

  return (
    <>
      <div className="st-strip" inert={solo} aria-hidden={solo}>
        <div
          className="st-tabs"
          role="tablist"
          ref={row}
          // A mouse wheel turns up and down: here that moves the row sideways.
          onWheel={(event) => {
            if (Math.abs(event.deltaY) > Math.abs(event.deltaX)) {
              event.currentTarget.scrollLeft += event.deltaY;
            }
          }}
        >
          <span className="st-hl" aria-hidden="true" ref={highlight} />
          {tabs.map(({ item, leaving }) => (
            <TabButton
              key={item.id}
              pane={pane}
              tab={item}
              first={item.id === firstId}
              leaving={leaving}
              settled={settled}
              solo={solo}
              onGone={gone}
            />
          ))}
          <span className="st-mark" aria-hidden="true" />
        </div>
        <button
          type="button"
          ref={add}
          className={open ? "st-add st-open" : "st-add"}
          aria-label="New tab"
          aria-haspopup="menu"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
        >
          <PlusIcon size={13} />
        </button>
      </div>
      {open ? (
        <div
          className="ws-menu st-menu"
          role="menu"
          aria-label="New tab"
          ref={menu}
          onKeyDown={onMenuKey}
        >
          {menuKinds().map(({ kind, label, Icon }) => (
            <button
              key={kind}
              type="button"
              role="menuitem"
              className="ws-menu-item"
              onClick={() => {
                setOpen(false);
                openNewTab(pane.id, kind);
              }}
            >
              <Icon size={14} />
              {label}
            </button>
          ))}
          {/* A phone has no editor, but reads what changed. */}
          {worktree !== null && !isOffered("editor") ? (
            <button
              type="button"
              role="menuitem"
              className="ws-menu-item"
              onClick={() => {
                setOpen(false);
                useWorkspace.getState().focusPane(pane.id);
                openReview(worktree);
              }}
            >
              <FileDiff size={14} aria-hidden="true" />
              Changes
            </button>
          ) : null}
        </div>
      ) : null}
    </>
  );
}
