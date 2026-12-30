import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CommandLayer, formatShortcut, matchesShortcut, useCommandStore, useCommands } from ".";
import { score } from "./Palette";
import type { Command } from "./types";

function platform(value: string) {
  vi.spyOn(navigator, "platform", "get").mockReturnValue(value);
}

function Harness({ commands }: { commands: Command[] }) {
  useCommands(commands);
  return <CommandLayer />;
}

const key = (init: KeyboardEventInit) => new KeyboardEvent("keydown", { bubbles: true, ...init });

beforeEach(() => {
  platform("MacIntel");
  useCommandStore.setState({ paletteOpen: false });
});

describe("shortcuts", () => {
  it("treats Mod as Command on a Mac and Control elsewhere", () => {
    expect(matchesShortcut(key({ key: "k", code: "KeyK", metaKey: true }), "Mod+K")).toBe(true);
    expect(matchesShortcut(key({ key: "k", code: "KeyK", ctrlKey: true }), "Mod+K")).toBe(false);
    platform("Win32");
    expect(matchesShortcut(key({ key: "k", code: "KeyK", ctrlKey: true }), "Mod+K")).toBe(true);
  });

  it("needs exactly the modifiers it names", () => {
    const plain = key({ key: "n", code: "KeyN", metaKey: true });
    const shifted = key({ key: "N", code: "KeyN", metaKey: true, shiftKey: true });
    expect(matchesShortcut(plain, "Mod+N")).toBe(true);
    expect(matchesShortcut(shifted, "Mod+N")).toBe(false);
    expect(matchesShortcut(shifted, "Mod+Shift+N")).toBe(true);
    expect(matchesShortcut(plain, "Mod+Shift+N")).toBe(false);
  });

  it("matches punctuation and named keys", () => {
    expect(matchesShortcut(key({ key: ",", metaKey: true }), "Mod+,")).toBe(true);
    expect(matchesShortcut(key({ key: "Enter", metaKey: true }), "Mod+Enter")).toBe(true);
  });

  it("formats for the platform", () => {
    expect(formatShortcut("Mod+Shift+N")).toBe("⇧⌘N");
    platform("Win32");
    expect(formatShortcut("Mod+Shift+N")).toBe("Ctrl+Shift+N");
  });
});

describe("palette search", () => {
  it("matches letters in order and prefers word starts", () => {
    expect(score("xyz", "New terminal")).toBeNull();
    const start = score("nt", "New terminal") ?? 0;
    const middle = score("nt", "Open settings") ?? 0;
    expect(start).toBeGreaterThan(middle);
  });
});

describe("command layer", () => {
  it("runs a command from its shortcut, even while typing in a field", async () => {
    const run = vi.fn();
    render(
      <>
        <input aria-label="field" />
        <Harness
          commands={[{ id: "a.new", title: "New thing", group: "A", shortcut: "Mod+N", run }]}
        />
      </>,
    );
    screen.getByLabelText("field").focus();
    await userEvent.keyboard("{Meta>}n{/Meta}");
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
  });

  it("leaves a disabled command's shortcut alone", async () => {
    const run = vi.fn();
    render(
      <Harness
        commands={[
          { id: "a.new", title: "New", group: "A", shortcut: "Mod+N", enabled: false, run },
        ]}
      />,
    );
    await userEvent.keyboard("{Meta>}n{/Meta}");
    await Promise.resolve();
    expect(run).not.toHaveBeenCalled();
  });

  it("lists commands by group, filters as you type and runs the choice", async () => {
    const first = vi.fn();
    const second = vi.fn();
    render(
      <Harness
        commands={[
          { id: "t.new", title: "New terminal", group: "Terminal", shortcut: "Mod+T", run: first },
          { id: "e.save", title: "Save file", group: "Editor", run: second },
        ]}
      />,
    );
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    useCommandStore.getState().setPaletteOpen(true);
    const dialog = await screen.findByRole("dialog", { name: "Command palette" });
    expect(within(dialog).getAllByRole("option")).toHaveLength(2);
    expect(within(dialog).getByText("⌘T")).toBeInTheDocument();

    await userEvent.type(within(dialog).getByRole("combobox"), "save");
    expect(within(dialog).getAllByRole("option")).toHaveLength(1);
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() => expect(second).toHaveBeenCalledTimes(1));
    expect(first).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  });

  it("says why a command failed", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    render(
      <Harness
        commands={[
          {
            id: "a.fail",
            title: "Disconnect",
            group: "A",
            shortcut: "Mod+D",
            run: () => Promise.reject(new Error("daemon unreachable")),
          },
        ]}
      />,
    );
    await userEvent.keyboard("{Meta>}d{/Meta}");
    expect(await screen.findByRole("alert")).toHaveTextContent("Disconnect: daemon unreachable");
  });

  it("closes on Escape and drops commands whose component unmounts", async () => {
    const { rerender } = render(
      <Harness commands={[{ id: "a", title: "Alpha", group: "A", run: () => {} }]} />,
    );
    useCommandStore.getState().setPaletteOpen(true);
    expect(await screen.findByRole("option", { name: /Alpha/ })).toBeInTheDocument();
    await userEvent.keyboard("{Escape}");
    await vi.waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    rerender(<CommandLayer />);
    useCommandStore.getState().setPaletteOpen(true);
    expect(await screen.findByText("No matching commands.")).toBeInTheDocument();
  });
});
