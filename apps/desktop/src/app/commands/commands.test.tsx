import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  CommandLayer,
  formatShortcut,
  matchesShortcut,
  openPalette,
  useCommandStore,
  useCommands,
  usePaletteMode,
} from ".";
import { modeFor, score } from "./Palette";
import { leftToText } from "./shortcuts";
import type { Command, PaletteMode } from "./types";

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

  it("treats Ctrl as the Control key itself", () => {
    const control = key({ key: "n", code: "KeyN", ctrlKey: true });
    const command = key({ key: "n", code: "KeyN", metaKey: true });
    expect(matchesShortcut(control, "Ctrl+N")).toBe(true);
    expect(matchesShortcut(command, "Ctrl+N")).toBe(false);
    expect(matchesShortcut(control, "Mod+N")).toBe(false);
    expect(
      matchesShortcut(key({ key: "Tab", ctrlKey: true, shiftKey: true }), "Ctrl+Shift+Tab"),
    ).toBe(true);
    expect(formatShortcut("Ctrl+Shift+Tab")).toBe("⌃⇧⇥");
    platform("Win32");
    expect(matchesShortcut(control, "Ctrl+N")).toBe(true);
    expect(matchesShortcut(control, "Mod+N")).toBe(true);
    expect(formatShortcut("Ctrl+N")).toBe("Ctrl+N");
  });

  it("leaves a shortcut to the text that keeps it for itself", () => {
    const text = document.createElement("div");
    text.dataset.ownKeys = "Mod+B Mod+I";
    const inner = text.appendChild(document.createElement("span"));
    expect(leftToText("Mod+B", inner)).toBe(true);
    expect(leftToText("Mod+S", inner)).toBe(false);
    expect(leftToText("Mod+B", document.body)).toBe(false);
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

  it("runs a command from any of its shortcuts", async () => {
    const run = vi.fn();
    render(
      <Harness
        commands={[{ id: "a.new", title: "New", group: "A", shortcut: ["Mod+N", "Ctrl+N"], run }]}
      />,
    );
    await userEvent.keyboard("{Meta>}n{/Meta}");
    await userEvent.keyboard("{Control>}n{/Control}");
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(2));
  });

  it("leaves a Control shortcut to a terminal that has the focus", async () => {
    const run = vi.fn();
    render(
      <>
        <div className="xterm">
          <textarea aria-label="terminal input" />
        </div>
        <Harness
          commands={[{ id: "a.new", title: "New", group: "A", shortcut: ["Mod+N", "Ctrl+N"], run }]}
        />
      </>,
    );
    screen.getByLabelText("terminal input").focus();
    await userEvent.keyboard("{Control>}n{/Control}");
    await Promise.resolve();
    expect(run).not.toHaveBeenCalled();
    await userEvent.keyboard("{Meta>}n{/Meta}");
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
  });
});

const open = vi.fn();
const files: PaletteMode = {
  id: "files",
  prefix: "",
  placeholder: "Search files by name",
  empty: "No matching files.",
  search: async (query) =>
    ["src/main.ts", "README.md"]
      .filter((path) => path.toLowerCase().includes(query.toLowerCase()))
      .map((path) => ({ id: path, title: path, run: () => open(path) })),
};

function WithFiles({ commands }: { commands: Command[] }) {
  usePaletteMode(files);
  return <Harness commands={commands} />;
}

describe("palette modes", () => {
  it("picks the mode by the longest prefix, commands when none fits", () => {
    expect(modeFor(">save", [files]).mode.id).toBe("commands");
    expect(modeFor(">save", [files]).query).toBe("save");
    expect(modeFor("main", [files]).mode.id).toBe("files");
    expect(modeFor("main", []).mode.id).toBe("commands");
    expect(modeFor("main", []).query).toBe("main");
  });

  it("opens in a feature's mode, waits for its results and runs the choice", async () => {
    open.mockClear();
    render(<WithFiles commands={[{ id: "a", title: "Alpha", group: "A", run: () => {} }]} />);
    openPalette("");
    const dialog = await screen.findByRole("dialog", { name: "Command palette" });
    const input = within(dialog).getByRole("combobox", { name: "Search files by name" });
    expect(await within(dialog).findAllByRole("option")).toHaveLength(2);
    await userEvent.type(input, "read");
    await vi.waitFor(() => expect(within(dialog).getAllByRole("option")).toHaveLength(1));
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() => expect(open).toHaveBeenCalledWith("README.md"));
  });

  it("switches to the commands when the text starts with >", async () => {
    render(<WithFiles commands={[{ id: "a", title: "Alpha", group: "A", run: () => {} }]} />);
    openPalette("");
    const dialog = await screen.findByRole("dialog", { name: "Command palette" });
    await userEvent.type(within(dialog).getByRole("combobox"), ">al");
    expect(await within(dialog).findByRole("option", { name: /Alpha/ })).toBeInTheDocument();
    expect(within(dialog).getByRole("combobox", { name: "Search commands" })).toHaveValue(">al");
  });
});
