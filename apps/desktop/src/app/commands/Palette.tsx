/** The command palette, and the window-wide listener that runs shortcuts. */
import { MagnifyingGlassIcon } from "@phosphor-icons/react";
import { AnimatePresence, MotionConfig, motion } from "motion/react";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { formatShortcut, matchesShortcut } from "./shortcuts";
import { execute, listCommands, useCommandStore } from "./store";
import type { Command } from "./types";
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

function search(commands: Command[], query: string): Command[] {
  if (!query.trim()) return commands;
  return commands
    .map((command) => {
      const texts = [
        command.title,
        `${command.group} ${command.title}`,
        ...(command.keywords ?? []),
      ];
      const best = Math.max(...texts.map((text) => score(query, text) ?? Number.NEGATIVE_INFINITY));
      return { command, best };
    })
    .filter((entry) => Number.isFinite(entry.best))
    .sort((a, b) => b.best - a.best)
    .map((entry) => entry.command);
}

/** Runs the command whose shortcut was pressed, wherever the focus is. */
export function useShortcuts(): void {
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.repeat) return;
      if (!event.metaKey && !event.ctrlKey) return;
      const command = listCommands().find(
        (candidate) => candidate.shortcut && matchesShortcut(event, candidate.shortcut),
      );
      if (!command) return;
      event.preventDefault();
      event.stopPropagation();
      execute(command);
    };
    // Capture: a terminal or editor with the focus must not swallow the keys.
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);
}

function PaletteDialog({ onClose }: { onClose: () => void }) {
  // Subscribing to the version redraws the list when commands come and go.
  useCommandStore((state) => state.version);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const listId = useId();
  const list = useRef<HTMLDivElement>(null);
  const returnTo = useRef(document.activeElement);

  const all = listCommands();
  // biome-ignore lint/correctness/useExhaustiveDependencies: `all` is rebuilt each render.
  const results = useMemo(() => search(all, query), [query, all.length]);
  const current = Math.min(active, Math.max(results.length - 1, 0));
  // With no search the list is grouped; a search ranks across groups.
  const grouped = !query.trim();

  useEffect(() => {
    const previous = returnTo.current;
    return () => {
      // A command that moved the focus itself (to the address bar, say) keeps it.
      const now = document.activeElement;
      const unclaimed = !now || now === document.body;
      if (unclaimed && previous instanceof HTMLElement && previous.isConnected) previous.focus();
    };
  }, []);

  useEffect(() => {
    list.current?.querySelector('[aria-selected="true"]')?.scrollIntoView?.({ block: "nearest" });
  });

  const run = (command: Command | undefined) => {
    if (!command) return;
    onClose();
    execute(command);
  };

  const onKeyDown = (event: React.KeyboardEvent) => {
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

  let lastGroup = "";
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
        role="dialog"
        aria-modal="true"
        aria-label="Command palette"
        initial={{ opacity: 0, y: -10, scale: 0.98 }}
        animate={{ opacity: 1, y: 0, scale: 1 }}
        exit={{ opacity: 0, y: -6, scale: 0.98 }}
        transition={{ type: "spring", stiffness: 520, damping: 36 }}
        onKeyDown={onKeyDown}
      >
        <div className="palette-search">
          <MagnifyingGlassIcon size={18} weight="bold" aria-hidden="true" />
          <input
            // biome-ignore lint/a11y/noAutofocus: a palette exists to be typed into.
            autoFocus
            role="combobox"
            aria-expanded="true"
            aria-controls={listId}
            aria-activedescendant={results[current] ? `${listId}-${current}` : undefined}
            aria-label="Search commands"
            placeholder="Search commands"
            value={query}
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
            onChange={(event) => {
              setQuery(event.target.value);
              setActive(0);
            }}
          />
          <kbd>esc</kbd>
        </div>
        <div className="palette-list" id={listId} role="listbox" aria-label="Commands" ref={list}>
          {results.length === 0 ? <p className="palette-empty">No matching commands.</p> : null}
          {results.map((command, index) => {
            const heading = grouped && command.group !== lastGroup ? command.group : null;
            lastGroup = command.group;
            return (
              <div key={command.id} role="presentation">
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
                  onClick={() => run(command)}
                >
                  <span className="palette-title">{command.title}</span>
                  {grouped ? null : <span className="palette-where">{command.group}</span>}
                  {command.shortcut ? <kbd>{formatShortcut(command.shortcut)}</kbd> : null}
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
  const open = useCommandStore((state) => state.paletteOpen);
  const setOpen = useCommandStore((state) => state.setPaletteOpen);
  return (
    <MotionConfig reducedMotion="user">
      <AnimatePresence>
        {open ? <PaletteDialog key="palette" onClose={() => setOpen(false)} /> : null}
      </AnimatePresence>
      <Failure />
    </MotionConfig>
  );
}
