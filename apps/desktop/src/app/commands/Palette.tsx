/** The command palette, and the window-wide listener that runs shortcuts. */
import { MagnifyingGlassIcon } from "@phosphor-icons/react";
import { AnimatePresence, MotionConfig, motion, useIsPresent } from "motion/react";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { useCover, useCovers, useKeyboardReturn } from "../covers";
import {
  formatShortcut,
  leftToTerminal,
  leftToText,
  matchesShortcut,
  shortcutsOf,
} from "./shortcuts";
import { COMMANDS_PREFIX, execute, listCommands, useCommandStore } from "./store";
import type { Command, PaletteItem, PaletteMode } from "./types";
import "./palette.css";

/**
 * How well `query` matches `text`: null for no match, higher is better. Every
 * letter of the query must appear in order; runs and word starts score more.
 */
export function score(query: string, text: string): number | null {
  const needle = query.toLowerCase().replace(/\s+/g, "");
  if (!needle) return 0;
  const hay = text.toLowerCase();
  let total = 0;
  let at = -1;
  let run = 0;
  for (const letter of needle) {
    const next = hay.indexOf(letter, at + 1);
    if (next === -1) return null;
    run = next === at + 1 ? run + 1 : 0;
    const wordStart = next === 0 || /[\s./:-]/.test(hay[next - 1] ?? "");
    total += 1 + run * 2 + (wordStart ? 3 : 0);
    at = next;
  }
  return total - hay.length * 0.01;
}

/**
 * `items` that match `query`, best first. `texts` gives what an item is
 * matched on (its title, a path, keywords); the best of them counts.
 */
export function rank<T>(items: T[], query: string, texts: (item: T) => string[]): T[] {
  if (!query.trim()) return items;
  return items
    .map((item) => ({
      item,
      best: Math.max(...texts(item).map((text) => score(query, text) ?? Number.NEGATIVE_INFINITY)),
    }))
    .filter((entry) => Number.isFinite(entry.best))
    .sort((a, b) => b.best - a.best)
    .map((entry) => entry.item);
}

/** The built-in mode: every enabled command. Grouped with no search, ranked across groups with one. */
const commandsMode: PaletteMode = {
  id: "commands",
  prefix: COMMANDS_PREFIX,
  placeholder: "Search commands",
  empty: "No matching commands.",
  search: (query) => {
    const searching = query.trim() !== "";
    return rank(listCommands(), query, (command) => [
      command.title,
      `${command.group} ${command.title}`,
      ...(command.keywords ?? []),
    ]).map((command) => ({
      id: command.id,
      title: command.title,
      group: searching ? undefined : command.group,
      detail: searching ? command.group : undefined,
      shortcut: shortcutsOf(command)[0],
      run: () => execute(command),
    }));
  },
};

/**
 * The mode for the input's text, and the query left once its prefix is off.
 * The longest prefix wins; text that starts with none is searched as commands.
 */
export function modeFor(text: string, modes: PaletteMode[]): { mode: PaletteMode; query: string } {
  let mode: PaletteMode | null = null;
  for (const candidate of [commandsMode, ...modes]) {
    if (!text.startsWith(candidate.prefix)) continue;
    if (!mode || candidate.prefix.length > mode.prefix.length) mode = candidate;
  }
  if (!mode) return { mode: commandsMode, query: text };
  return { mode, query: text.slice(mode.prefix.length) };
}

/** False for a command that would act on something a cover hides. */
function inReach(command: Command): boolean {
  return useCovers.getState().covers.every(({ kind }) => {
    if (kind === "dialog") return false;
    if (kind === "settings" || kind === "palette") return command.over?.includes(kind) ?? false;
    return true;
  });
}

/** Runs the command whose shortcut was pressed, wherever the focus is. */
export function useShortcuts(): void {
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.repeat) return;
      if (!event.metaKey && !event.ctrlKey) return;
      const pressed = listCommands().filter((candidate) =>
        shortcutsOf(candidate).some(
          (shortcut) =>
            matchesShortcut(event, shortcut) &&
            !leftToTerminal(shortcut, event.target) &&
            !leftToText(shortcut, event.target),
        ),
      );
      if (pressed.length === 0) return;
      // Ours even when it does nothing here: in a browser Mod+W would close the page.
      event.preventDefault();
      event.stopPropagation();
      const command = pressed.find(inReach);
      if (command) execute(command);
    };
    // Capture: a terminal or editor with the focus must not swallow the keys.
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);
}

/** What a mode found: at once, or once its promise settles. Rows stay while the next answer loads. */
function useResults(mode: PaletteMode, query: string, version: number) {
  // biome-ignore lint/correctness/useExhaustiveDependencies: `version` says the commands changed.
  const asked = useMemo(() => {
    const controller = new AbortController();
    let out: PaletteItem[] | Promise<PaletteItem[]>;
    try {
      out = mode.search(query, controller.signal);
    } catch (error) {
      out = Promise.reject(error);
    }
    return { out, controller, mode };
  }, [mode, query, version]);
  const [loaded, setLoaded] = useState<{
    mode: PaletteMode;
    items: PaletteItem[];
    error: string | null;
    settled: object;
  } | null>(null);

  useEffect(() => {
    const { out, controller } = asked;
    if (Array.isArray(out)) return;
    let wanted = true;
    out.then(
      (items) => {
        if (wanted) setLoaded({ mode: asked.mode, items, error: null, settled: asked });
      },
      (error: unknown) => {
        if (!wanted) return;
        const reason = error instanceof Error ? error.message : String(error);
        setLoaded({ mode: asked.mode, items: [], error: reason, settled: asked });
      },
    );
    return () => {
      wanted = false;
      controller.abort();
    };
  }, [asked]);

  if (Array.isArray(asked.out)) return { items: asked.out, loading: false, error: null };
  const mine = loaded?.mode === mode ? loaded : null;
  return {
    items: mine?.items ?? [],
    loading: mine?.settled !== asked,
    error: mine?.settled === asked ? mine.error : null,
  };
}

function PaletteDialog({ initial, onClose }: { initial: string; onClose: () => void }) {
  // Subscribing to the version redraws the list when commands come and go.
  const version = useCommandStore((state) => state.version);
  const modes = useCommandStore((state) => state.modes);
  const [text, setText] = useState(initial);
  const [active, setActive] = useState(0);
  const listId = useId();
  const list = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const dialog = useRef<HTMLDivElement>(null);
  // Fading out it is no longer in the way.
  useCover("palette", useIsPresent(), dialog);

  const { mode, query } = modeFor(text, modes);
  const { items: results, loading, error } = useResults(mode, query, version);
  const current = Math.min(active, Math.max(results.length - 1, 0));

  useEffect(() => {
    // The caret goes after the prefix the palette opened with.
    input.current?.setSelectionRange(initial.length, initial.length);
  }, [initial]);

  useEffect(() => {
    list.current?.querySelector('[aria-selected="true"]')?.scrollIntoView?.({ block: "nearest" });
  });

  const run = (item: PaletteItem | undefined) => {
    if (!item) return;
    onClose();
    void Promise.resolve()
      .then(() => item.run())
      .catch((failure: unknown) => {
        const reason = failure instanceof Error ? failure.message : String(failure);
        console.error(`palette item ${item.id} failed`, failure);
        useCommandStore.getState().setFailure(`${item.title}: ${reason}`);
      });
  };

  const onKeyDown = (event: React.KeyboardEvent) => {
    // The keys that pick a word while typing Japanese or Chinese are the input method's.
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setActive(results.length ? (current + 1) % results.length : 0);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      setActive(results.length ? (current - 1 + results.length) % results.length : 0);
    } else if (event.key === "Enter") {
      event.preventDefault();
      run(results[current]);
    } else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      onClose();
    }
  };

  let lastGroup: string | undefined;
  return (
    <motion.div
      className="palette-scrim"
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      transition={{ duration: 0.12 }}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <motion.div
        className="palette"
        ref={dialog}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-label="Command palette"
        data-mode={mode.id}
        initial={{ opacity: 0, y: -10, scale: 0.98 }}
        animate={{ opacity: 1, y: 0, scale: 1 }}
        exit={{ opacity: 0, y: -6, scale: 0.98 }}
        transition={{ type: "spring", stiffness: 520, damping: 36 }}
        onKeyDown={onKeyDown}
      >
        <div className="palette-search">
          <MagnifyingGlassIcon size={18} weight="bold" aria-hidden="true" />
          <input
            ref={input}
            // biome-ignore lint/a11y/noAutofocus: a palette exists to be typed into.
            autoFocus
            role="combobox"
            aria-expanded="true"
            aria-controls={listId}
            aria-activedescendant={results[current] ? `${listId}-${current}` : undefined}
            aria-label={mode.placeholder}
            aria-busy={loading || undefined}
            placeholder={mode.placeholder}
            value={text}
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
            onChange={(event) => {
              setText(event.target.value);
              setActive(0);
            }}
          />
          <kbd>esc</kbd>
        </div>
        <div className="palette-list" id={listId} role="listbox" aria-label="Results" ref={list}>
          {error ? (
            <p className="palette-empty" role="alert">
              {error}
            </p>
          ) : results.length === 0 && !loading ? (
            <p className="palette-empty">{mode.empty}</p>
          ) : null}
          {results.map((item, index) => {
            const heading = item.group && item.group !== lastGroup ? item.group : null;
            lastGroup = item.group;
            return (
              <div key={item.id} role="presentation">
                {heading ? <div className="palette-group">{heading}</div> : null}
                {/* biome-ignore lint/a11y/useKeyWithClickEvents: the dialog's key handler runs the active option. */}
                <div
                  id={`${listId}-${index}`}
                  className="palette-item"
                  role="option"
                  tabIndex={-1}
                  aria-selected={index === current}
                  onMouseMove={() => setActive(index)}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => run(item)}
                >
                  <span className="palette-title">{item.title}</span>
                  {item.detail ? <span className="palette-where">{item.detail}</span> : null}
                  {item.shortcut ? <kbd>{formatShortcut(item.shortcut)}</kbd> : null}
                </div>
              </div>
            );
          })}
        </div>
      </motion.div>
    </motion.div>
  );
}

/** Says why a command failed, then goes away without being asked. */
function Failure() {
  const failure = useCommandStore((state) => state.failure);
  const setFailure = useCommandStore((state) => state.setFailure);
  useEffect(() => {
    if (!failure) return;
    const timer = setTimeout(() => setFailure(null), 6000);
    return () => clearTimeout(timer);
  }, [failure, setFailure]);
  return (
    <AnimatePresence>
      {failure ? (
        <motion.div
          key={failure}
          className="command-failure"
          role="alert"
          initial={{ opacity: 0, y: 12 }}
          animate={{ opacity: 1, y: 0 }}
          exit={{ opacity: 0, y: 12 }}
        >
          {failure}
        </motion.div>
      ) : null}
    </AnimatePresence>
  );
}

/** Mount once per window: listens for shortcuts and shows the palette when asked. */
export function CommandLayer() {
  useShortcuts();
  useKeyboardReturn();
  const open = useCommandStore((state) => state.paletteOpen);
  const setOpen = useCommandStore((state) => state.setPaletteOpen);
  const text = useCommandStore((state) => state.paletteText);
  const opened = useCommandStore((state) => state.paletteOpened);
  return (
    <MotionConfig reducedMotion="user">
      <AnimatePresence>
        {open ? (
          <PaletteDialog key={`palette-${opened}`} initial={text} onClose={() => setOpen(false)} />
        ) : null}
      </AnimatePresence>
      <Failure />
    </MotionConfig>
  );
}
