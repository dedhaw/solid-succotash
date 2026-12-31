/**
 * The command registry. Commands live with the component that can carry them
 * out and are registered for as long as it is mounted:
 *
 *   useCommands([
 *     { id: "terminal.new", title: "New terminal", group: "Terminal",
 *       shortcut: "Mod+T", run: () => open() },
 *   ]);
 *
 * Panels stay mounted while hidden, so a panel's commands work from any tab.
 */
import { useEffect, useRef } from "react";
import { create } from "zustand";
import type { Command } from "./types";

/** One `useCommands` call: a box holding its latest commands. */
interface Source {
  current: Command[];
}

interface CommandState {
  sources: Source[];
  /** Bumped when the set of commands changes, so the palette redraws. */
  version: number;
  paletteOpen: boolean;
  setPaletteOpen: (open: boolean) => void;
  /** Why the last command failed, shown briefly by the command layer. */
  failure: string | null;
  setFailure: (failure: string | null) => void;
}

export const useCommandStore = create<CommandState>((set) => ({
  sources: [],
  version: 0,
  paletteOpen: false,
  setPaletteOpen: (paletteOpen) => set({ paletteOpen }),
  failure: null,
  setFailure: (failure) => set({ failure }),
}));

/**
 * Runs a command. A command has no place of its own to show an error (its
 * panel may be hidden), so a failure is reported by the command layer.
 */
export function execute(command: Command): void {
  void Promise.resolve()
    .then(() => command.run())
    .catch((error: unknown) => {
      const reason = error instanceof Error ? error.message : String(error);
      console.error(`command ${command.id} failed`, error);
      useCommandStore.getState().setFailure(`${command.title}: ${reason}`);
    });
}

/** Every enabled command, in registration order. A later duplicate id is dropped. */
export function listCommands(): Command[] {
  const seen = new Set<string>();
  const commands: Command[] = [];
  for (const source of useCommandStore.getState().sources) {
    for (const command of source.current) {
      if (command.enabled === false || seen.has(command.id)) continue;
      seen.add(command.id);
      commands.push(command);
    }
  }
  return commands;
}

/** Runs a command by id. False when there is no such enabled command. */
export function runCommand(id: string): boolean {
  const command = listCommands().find((candidate) => candidate.id === id);
  if (!command) return false;
  execute(command);
  return true;
}

/** What the palette shows of a command: a change here is worth a redraw. */
function signature(commands: Command[]): string {
  return commands
    .map((command) =>
      [command.id, command.title, command.group, command.shortcut, command.enabled !== false].join(
        "\u0001",
      ),
    )
    .join("\u0002");
}

/**
 * Registers commands while the calling component is mounted. Pass a fresh
 * array every render: `run` always sees the latest props and state.
 */
export function useCommands(commands: Command[]): void {
  const source = useRef<Source>({ current: commands });
  source.current.current = commands;

  useEffect(() => {
    const mine = source.current;
    useCommandStore.setState((state) => ({
      sources: [...state.sources, mine],
      version: state.version + 1,
    }));
    return () =>
      useCommandStore.setState((state) => ({
        sources: state.sources.filter((candidate) => candidate !== mine),
        version: state.version + 1,
      }));
  }, []);

  const shown = signature(commands);
  const first = useRef(true);
  // biome-ignore lint/correctness/useExhaustiveDependencies: `shown` is the trigger.
  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    useCommandStore.setState((state) => ({ version: state.version + 1 }));
  }, [shown]);
}
