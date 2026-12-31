import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CommandLayer,
  formatShortcut,
  isComposing,
  matchesShortcut,
  openPalette,
  useCommandStore,
  useCommands,
  usePaletteMode,
} from ".";
import { modeFor, score } from "./Palette";
import { leftToTerminal, leftToText } from "./shortcuts";
import type { Command, PaletteItem, PaletteMode } from "./types";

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
  useCommandStore.setState({ paletteOpen: false, failure: null });
});

afterEach(() => {
  vi.useRealTimers();
});

describe("a key of an input method", () => {
  it("is told by what Chrome says and by what Safari says", () => {
    expect(isComposing(key({ key: "Enter", isComposing: true }))).toBe(true);
    expect(isComposing(key({ key: "Enter", keyCode: 229 }))).toBe(true);
    expect(isComposing({ nativeEvent: key({ key: "Escape", keyCode: 229 }) })).toBe(true);
    expect(isComposing(key({ key: "Enter", keyCode: 13 }))).toBe(false);
  });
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

  it("outside a Mac is not a shortcut with the Windows key held too", () => {
    platform("Win32");
    const both = key({ key: "k", code: "KeyK", ctrlKey: true, metaKey: true });
    expect(matchesShortcut(both, "Mod+K")).toBe(false);
    expect(matchesShortcut(key({ key: "k", code: "KeyK", metaKey: true }), "Mod+K")).toBe(false);
  });

  it("can be the + key itself", () => {
    expect(formatShortcut("Mod++")).toBe("⌘+");
    expect(matchesShortcut(key({ key: "+", metaKey: true }), "Mod++")).toBe(true);
    expect(matchesShortcut(key({ key: "-", metaKey: true }), "Mod++")).toBe(false);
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

describe("keys that a focused terminal keeps", () => {
  const kept = (shortcut: string) => {
    const screen = document.createElement("div");
    screen.className = "xterm";
    const input = screen.appendChild(document.createElement("textarea"));
    expect(leftToTerminal(shortcut, document.createElement("textarea"))).toBe(false);
    return leftToTerminal(shortcut, input);
  };

  it("are the plain Control keys where the app's own key is Control", () => {
    platform("Linux x86_64");
    for (const key of ["K", "B", "T", "N", "O", "W", "R", "\\", "1", "9"]) {
      expect(kept(`Mod+${key}`), key).toBe(true);
    }
    // With Shift or Alt they are the app's, and so is the one a shell has no use for.
    for (const key of ["Mod+Shift+P", "Mod+Shift+T", "Mod+Alt+ArrowRight", "Mod+,"]) {
      expect(kept(key), key).toBe(false);
    }
  });

  it("are not the Command keys of a Mac", () => {
    for (const key of ["Mod+K", "Mod+T", "Mod+1", "Mod+Shift+P"])
      expect(kept(key), key).toBe(false);
    expect(kept("Ctrl+N")).toBe(true);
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

describe("choosing from the palette", () => {
  const runs = { one: vi.fn(), two: vi.fn(), three: vi.fn() };
  const three: Command[] = (["one", "two", "three"] as const).map((name) => ({
    id: name,
    title: `Command ${name}`,
    group: "A",
    run: runs[name],
  }));
  const selected = () => screen.getByRole("option", { selected: true });

  beforeEach(() => {
    for (const run of Object.values(runs)) run.mockReset();
  });

  async function openWith(commands: Command[]) {
    const view = render(<Harness commands={commands} />);
    act(() => useCommandStore.getState().setPaletteOpen(true));
    await screen.findByRole("dialog", { name: "Command palette" });
    return view;
  }

  it("steps with the arrow keys, round and round", async () => {
    await openWith(three);
    expect(selected()).toHaveTextContent("Command one");
    await userEvent.keyboard("{ArrowUp}");
    expect(selected()).toHaveTextContent("Command three");
    await userEvent.keyboard("{ArrowDown}{ArrowDown}");
    expect(selected()).toHaveTextContent("Command two");
    // What a screen reader is told is the active row.
    expect(screen.getByRole("combobox")).toHaveAttribute("aria-activedescendant", selected().id);
    await userEvent.keyboard("{Enter}");
    await waitFor(() => expect(runs.two).toHaveBeenCalledTimes(1));
  });

  it("follows the mouse, and a click runs that row with the input still focused", async () => {
    await openWith(three);
    const row = screen.getByRole("option", { name: /two/ });
    fireEvent.mouseMove(row);
    expect(selected()).toBe(row);
    // Not prevented, the press would take the focus out of the input.
    expect(fireEvent.mouseDown(row)).toBe(false);
    fireEvent.click(row);
    await waitFor(() => expect(runs.two).toHaveBeenCalledTimes(1));
    expect(useCommandStore.getState().paletteOpen).toBe(false);
  });

  it("closes on a press beside it, not on one inside", async () => {
    await openWith(three);
    const dialog = screen.getByRole("dialog");
    fireEvent.mouseDown(dialog);
    expect(useCommandStore.getState().paletteOpen).toBe(true);
    fireEvent.mouseDown(dialog.parentElement as HTMLElement);
    expect(useCommandStore.getState().paletteOpen).toBe(false);
  });

  it("stays open, running nothing, when nothing matches", async () => {
    await openWith(three);
    await userEvent.keyboard("zzz");
    expect(screen.getByText("No matching commands.")).toBeInTheDocument();
    await userEvent.keyboard("{ArrowDown}{ArrowUp}{Enter}");
    expect(useCommandStore.getState().paletteOpen).toBe(true);
    // The row that comes back is the first, ready to run.
    await userEvent.keyboard("{Backspace}{Backspace}{Backspace}{Enter}");
    await waitFor(() => expect(runs.one).toHaveBeenCalledTimes(1));
  });

  it("does not run a row with the Return that ends typing Japanese or Chinese", async () => {
    await openWith(three);
    const input = screen.getByRole("combobox");
    fireEvent.keyDown(input, { key: "Enter", isComposing: true });
    // Safari's, and so the Mac app's: composing is over, the key code says it was the input method's.
    fireEvent.keyDown(input, { key: "Enter", keyCode: 229 });
    await act(async () => {});
    expect(runs.one).not.toHaveBeenCalled();
    expect(useCommandStore.getState().paletteOpen).toBe(true);
  });

  it("gives the focus back when it closes, unless the command moved it", async () => {
    render(
      <>
        <input aria-label="editor" />
        <input aria-label="address" />
        <Harness
          commands={[
            {
              id: "address",
              title: "Focus the address bar",
              group: "A",
              run: () => screen.getByLabelText("address").focus(),
            },
          ]}
        />
      </>,
    );
    screen.getByLabelText("editor").focus();
    act(() => useCommandStore.getState().setPaletteOpen(true));
    await screen.findByRole("dialog");
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.getByLabelText("editor")).toHaveFocus());

    act(() => useCommandStore.getState().setPaletteOpen(true));
    await screen.findByRole("dialog");
    await userEvent.keyboard("{Enter}");
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(screen.getByLabelText("address")).toHaveFocus();
  });
});

describe("a shortcut held down, or already taken", () => {
  it("runs its command once, and not when something else used the key", async () => {
    const run = vi.fn();
    render(
      <Harness commands={[{ id: "a.new", title: "New", group: "A", shortcut: "Mod+N", run }]} />,
    );
    const press = { key: "n", code: "KeyN", metaKey: true };
    fireEvent.keyDown(document.body, press);
    fireEvent.keyDown(document.body, { ...press, repeat: true });
    const taken = key({ ...press, cancelable: true });
    taken.preventDefault();
    document.body.dispatchEvent(taken);
    await act(async () => {});
    expect(run).toHaveBeenCalledTimes(1);
  });
});

function WithMode({ mode }: { mode: PaletteMode }) {
  usePaletteMode(mode);
  return <CommandLayer />;
}

describe("what goes wrong in the palette", () => {
  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  /** A mode whose searches the test answers itself. */
  function byHand() {
    const asked: {
      query: string;
      signal: AbortSignal;
      answer: (items: PaletteItem[]) => void;
      fail: (reason: unknown) => void;
    }[] = [];
    const mode: PaletteMode = {
      id: "hand",
      prefix: "%",
      placeholder: "Search by hand",
      empty: "Nothing found.",
      search: (query, signal) =>
        new Promise((answer, fail) => asked.push({ query, signal, answer, fail })),
    };
    return { mode, asked };
  }
  const item = (title: string, run: PaletteItem["run"] = () => {}) => ({ id: title, title, run });
  const options = () => screen.queryAllByRole("option").map((option) => option.textContent);

  it("a search overtaken by a newer one is called off, and its late answer ignored", async () => {
    const { mode, asked } = byHand();
    render(<WithMode mode={mode} />);
    act(() => openPalette("%"));
    const input = await screen.findByRole("combobox", { name: "Search by hand" });
    await act(async () => asked[0]?.answer([item("first")]));
    fireEvent.change(input, { target: { value: "%ab" } });
    expect(asked.map((each) => each.query)).toEqual(["", "ab"]);
    // The rows stay while the next answer is on its way.
    expect(input).toHaveAttribute("aria-busy", "true");
    expect(options()).toEqual(["first"]);
    fireEvent.change(input, { target: { value: "%abc" } });
    expect(asked[1]?.signal.aborted).toBe(true);

    await act(async () => asked[2]?.answer([item("newest")]));
    await act(async () => asked[1]?.answer([item("late")]));
    expect(options()).toEqual(["newest"]);
    fireEvent.change(input, { target: { value: "%abcd" } });
    fireEvent.change(input, { target: { value: "%abcde" } });
    await act(async () => asked[4]?.answer([item("last")]));
    await act(async () => asked[3]?.fail(new Error("aborted")));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(options()).toEqual(["last"]);
  });

  it("says why a search failed, and recovers with the next one", async () => {
    const { mode, asked } = byHand();
    render(<WithMode mode={mode} />);
    act(() => openPalette("%"));
    const input = await screen.findByRole("combobox", { name: "Search by hand" });
    await act(async () => asked[0]?.fail(new Error("daemon unreachable")));
    expect(screen.getByRole("alert")).toHaveTextContent("daemon unreachable");
    expect(screen.queryByText("Nothing found.")).not.toBeInTheDocument();
    fireEvent.change(input, { target: { value: "%a" } });
    await act(async () => asked[1]?.answer([]));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByText("Nothing found.")).toBeInTheDocument();
  });

  it("a mode that throws at once says so in the palette, which stays usable", async () => {
    const broken: PaletteMode = {
      ...byHand().mode,
      search: () => {
        throw "bad pattern";
      },
    };
    render(<WithMode mode={broken} />);
    act(() => openPalette("%("));
    expect(await screen.findByRole("alert")).toHaveTextContent("bad pattern");
    fireEvent.change(screen.getByRole("combobox"), { target: { value: ">" } });
    expect(screen.getByText("No matching commands.")).toBeInTheDocument();
  });

  it("a row that fails says why under its own title, for a few seconds", async () => {
    const { mode, asked } = byHand();
    render(<WithMode mode={mode} />);
    act(() => openPalette("%"));
    await screen.findByRole("combobox", { name: "Search by hand" });
    await act(async () => asked[0]?.answer([item("notes.md", () => Promise.reject("not a file"))]));
    vi.useFakeTimers();
    await act(async () => void fireEvent.click(screen.getByRole("option")));
    expect(useCommandStore.getState().failure).toBe("notes.md: not a file");
    act(() => vi.advanceTimersByTime(5000));
    expect(useCommandStore.getState().failure).not.toBeNull();
    act(() => vi.advanceTimersByTime(1000));
    expect(useCommandStore.getState().failure).toBeNull();
  });
});
