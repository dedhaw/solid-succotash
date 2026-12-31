import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Command, CommandLayer, useCommandStore, useCommands } from "../../app/commands";
import { ShellCommands } from "../../app/shell/commands";
import { findFeature } from "../registry";
import { ShortcutsPanel } from "./Panel";

const mocks = vi.hoisted(() => ({ isTauri: vi.fn(() => false) }));

vi.mock("../../lib/daemon", async (original) => ({
  ...(await original<typeof import("../../lib/daemon")>()),
  isTauri: mocks.isTauri,
}));

function Registers({ commands }: { commands: Command[] }) {
  useCommands(commands);
  return null;
}

const run = () => {};
const newTerminal: Command = {
  id: "terminal.new",
  title: "New terminal",
  group: "Terminal",
  shortcut: "Mod+T",
  run,
};
const palette: Command = {
  id: "palette.open",
  title: "Show all commands",
  group: "Workspace",
  shortcut: ["Mod+Shift+P", "Mod+K"],
  run,
};
const noKey: Command = { id: "shell.closeTab", title: "Close this tab", group: "Workspace", run };

/** The row for a command, by its title. */
function row(title: string): HTMLElement {
  const item = screen.getByText(title).closest("li");
  if (!item) throw new Error(`no row for ${title}`);
  return item;
}

function keysOf(title: string): string[] {
  return [...row(title).querySelectorAll("kbd")].map((key) => key.textContent ?? "");
}

beforeEach(() => {
  mocks.isTauri.mockReturnValue(false);
  // jsdom is not a Mac: keys read "Ctrl+T".
  vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Keyboard shortcuts page", () => {
  it("lists a registered command under its group, with its keys", () => {
    render(
      <>
        <Registers commands={[newTerminal]} />
        <ShortcutsPanel />
      </>,
    );
    const group = screen.getByRole("region", { name: "Terminal" });
    expect(within(group).getByText("New terminal")).toBeInTheDocument();
    expect(keysOf("New terminal")).toEqual(["Ctrl+T"]);
  });

  it("shows every key of a command that has several", () => {
    render(
      <>
        <Registers commands={[palette]} />
        <ShortcutsPanel />
      </>,
    );
    expect(keysOf("Show all commands")).toEqual(["Ctrl+Shift+P", "Ctrl+K"]);
  });

  it("filters by title, group and keys", async () => {
    render(
      <>
        <Registers commands={[newTerminal, palette]} />
        <ShortcutsPanel />
      </>,
    );
    const search = screen.getByRole("searchbox", { name: "Search keyboard shortcuts" });

    await userEvent.type(search, "all comm");
    expect(screen.getByText("Show all commands")).toBeInTheDocument();
    expect(screen.queryByText("New terminal")).not.toBeInTheDocument();

    await userEvent.clear(search);
    await userEvent.type(search, "terminal");
    expect(screen.getByText("New terminal")).toBeInTheDocument();
    expect(screen.queryByText("Show all commands")).not.toBeInTheDocument();

    // By a key, as shown and as spoken.
    for (const text of ["ctrl+k", "shift p", "control k"]) {
      await userEvent.clear(search);
      await userEvent.type(search, text);
      expect(screen.getByText("Show all commands")).toBeInTheDocument();
      expect(screen.queryByText("New terminal")).not.toBeInTheDocument();
    }

    await userEvent.clear(search);
    await userEvent.type(search, "zzz");
    expect(screen.getByRole("status")).toHaveTextContent("No matching shortcuts.");
  });

  it("updates when a command is added, changed or removed", () => {
    const view = (commands: Command[]) => (
      <>
        {commands.length > 0 ? <Registers commands={commands} /> : null}
        <ShortcutsPanel />
      </>
    );
    const { rerender } = render(view([]));
    expect(screen.queryByText("New terminal")).not.toBeInTheDocument();

    rerender(view([newTerminal]));
    expect(keysOf("New terminal")).toEqual(["Ctrl+T"]);

    rerender(view([{ ...newTerminal, shortcut: ["Mod+T", "Ctrl+`"] }]));
    expect(keysOf("New terminal")).toEqual(["Ctrl+T", "Ctrl+`"]);

    rerender(view([]));
    expect(screen.queryByText("New terminal")).not.toBeInTheDocument();
  });

  it("leaves out commands without a key until asked for them", async () => {
    render(
      <>
        <Registers commands={[newTerminal, noKey]} />
        <ShortcutsPanel />
      </>,
    );
    expect(screen.queryByText("Close this tab")).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("checkbox", { name: "Show commands without a key" }));
    expect(keysOf("Close this tab")).toEqual([]);
  });

  it("keeps a command that is turned off for now, and says so", () => {
    render(
      <>
        <Registers commands={[{ ...newTerminal, enabled: false }]} />
        <ShortcutsPanel />
      </>,
    );
    expect(keysOf("New terminal")).toEqual(["Ctrl+T"]);
    expect(row("New terminal")).toHaveTextContent("Not available right now");
  });

  it("lists one row for an id registered twice: the one that is enabled", () => {
    render(
      <>
        <Registers commands={[{ ...newTerminal, enabled: false }]} />
        <Registers commands={[{ ...newTerminal, title: "New terminal here" }]} />
        <ShortcutsPanel />
      </>,
    );
    expect(screen.queryByText("New terminal")).not.toBeInTheDocument();
    expect(row("New terminal here")).not.toHaveTextContent("Not available right now");
  });

  it("lists the keys that are not commands, the Mac menu's only in the Mac app", () => {
    const { unmount } = render(<ShortcutsPanel />);
    const also = screen.getByRole("region", { name: "Also" });
    expect(
      within(also).getByText("Close the dialog, menu or palette in front"),
    ).toBeInTheDocument();
    expect(keysOf("Close the dialog, menu or palette in front")).toEqual(["Escape"]);
    expect(screen.queryByText("Close window")).not.toBeInTheDocument();
    unmount();

    mocks.isTauri.mockReturnValue(true);
    vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
    render(<ShortcutsPanel />);
    expect(keysOf("Close window")).toEqual(["⇧⌘W"]);
    expect(keysOf("Enter or leave full screen")).toEqual(["⌃⌘F"]);
  });

  it("does not repeat a menu key that a command has taken", () => {
    mocks.isTauri.mockReturnValue(true);
    vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
    render(
      <>
        <Registers
          commands={[
            {
              id: "windows.close",
              title: "Close this window",
              group: "Windows",
              shortcut: "Mod+Shift+W",
              run,
            },
          ]}
        />
        <ShortcutsPanel />
      </>,
    );
    expect(keysOf("Close this window")).toEqual(["⇧⌘W"]);
    expect(screen.queryByText("Close window")).not.toBeInTheDocument();
  });
});

describe("opening the page", () => {
  it("is a settings section the palette finds by other names for it", async () => {
    expect(findFeature("shortcuts")).toMatchObject({
      area: "settings",
      title: "Keyboard shortcuts",
    });
    render(
      <>
        <ShellCommands />
        <CommandLayer />
      </>,
    );
    useCommandStore.getState().setPaletteOpen(true);
    await userEvent.type(await screen.findByRole("combobox"), "keybindings");
    const options = screen.getAllByRole("option");
    expect(options).toHaveLength(1);
    expect(options[0]).toHaveTextContent("Open Keyboard shortcuts settings");
  });
});
