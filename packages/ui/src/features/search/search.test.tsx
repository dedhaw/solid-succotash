import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CommandLayer, listCommands, runCommand, useCommandStore } from "../../app/commands";
import { useShell } from "../../app/store";
import { resetWorkspace, useWorkspace } from "../../app/workspace/store";
import { resetDaemon } from "../../lib/daemon";
import { fileRef } from "../editor/open";
import { revealLine } from "../editor/reveal";
import { tabId } from "../editor/store";
import { features, featuresIn } from "../registry";
import type { SearchResults } from "./api";
import { SearchBackground } from "./Background";
import { SEARCH_DELAY_MS, searchMode } from "./mode";

// The real one moves a CodeMirror cursor; here only the request matters.
vi.mock("../editor/reveal", () => ({ revealLine: vi.fn() }));

type Reply = { status?: number; json: unknown };

const found: SearchResults = {
  matches: [
    { path: "src/main.rs", line: 2, column: 5, text: "greet();" },
    { path: "README.md", line: 1, column: 3, text: "# Greeter" },
  ],
  truncated: false,
};

/** A stand-in daemon that answers `/api/search`. Returns the queries it was sent. */
function daemon(reply: (query: Record<string, string>) => Reply = () => ({ json: found })) {
  const asked: Record<string, string>[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string, init?: RequestInit) => {
      const url = new URL(input);
      if (url.pathname !== "/api/search") return new Response("{}", { status: 404 });
      init?.signal?.throwIfAborted();
      const query = Object.fromEntries(url.searchParams);
      asked.push(query);
      const { status, json } = reply(query);
      return new Response(JSON.stringify(json), { status: status ?? 200 });
    }),
  );
  return asked;
}

const editorRefs = () =>
  useWorkspace
    .getState()
    .panes.flatMap((pane) => pane.tabs)
    .filter((tab) => tab.kind === "editor")
    .map((tab) => tab.ref);

beforeEach(async () => {
  await resetDaemon();
  resetWorkspace();
  useCommandStore.setState({ paletteOpen: false });
  vi.mocked(revealLine).mockClear();
  useShell.setState({ activeWorktree: "/repo", welcomeDismissed: true });
});

afterEach(() => {
  vi.useRealTimers();
});

describe("the search palette mode", () => {
  it("is the % mode", () => {
    expect(searchMode).toMatchObject({
      id: "search",
      prefix: "%",
      placeholder: "Search in files",
    });
  });

  it("finds nothing for fewer than two characters, without asking the daemon", () => {
    const asked = daemon();
    const signal = new AbortController().signal;
    expect(searchMode.search("", signal)).toEqual([]);
    expect(searchMode.search("a", signal)).toEqual([]);
    expect(searchMode.search("  a ", signal)).toEqual([]);
    expect(asked).toEqual([]);
  });

  it("finds nothing while no worktree is selected", () => {
    const asked = daemon();
    useShell.setState({ activeWorktree: null });
    expect(searchMode.search("greet", new AbortController().signal)).toEqual([]);
    expect(asked).toEqual([]);
  });

  it("waits a moment, then asks the daemon about the selected worktree", async () => {
    vi.useFakeTimers();
    const asked = daemon();
    const rows = searchMode.search(" greet", new AbortController().signal);

    await vi.advanceTimersByTimeAsync(SEARCH_DELAY_MS - 1);
    expect(asked).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    // Plain text, any case: neither flag is sent. The space after % is not part of it.
    expect(asked).toEqual([{ root: "/repo", q: "greet" }]);

    expect(await rows).toMatchObject([
      { id: "src/main.rs:2", title: "greet();", detail: "src/main.rs:2", group: undefined },
      { id: "README.md:1", title: "# Greeter", detail: "README.md:1", group: undefined },
    ]);
  });

  it("does not ask when the text changed during the wait", async () => {
    vi.useFakeTimers();
    const asked = daemon();
    const typing = new AbortController();
    const rows = searchMode.search("gre", typing.signal);

    await vi.advanceTimersByTimeAsync(SEARCH_DELAY_MS - 50);
    typing.abort();
    // Settles at once, not after the rest of the wait.
    expect(await rows).toEqual([]);
    await vi.advanceTimersByTimeAsync(SEARCH_DELAY_MS);
    expect(asked).toEqual([]);
  });

  it("does not wait at all for a search that is already over", async () => {
    // Nothing moves this clock on: a wait would never end.
    vi.useFakeTimers();
    const asked = daemon();
    expect(await searchMode.search("greet", AbortSignal.abort())).toEqual([]);
    expect(asked).toEqual([]);
  });

  it("drops an answer that is no longer wanted, and passes a real failure on", async () => {
    vi.useFakeTimers();
    const typing = new AbortController();
    daemon(() => {
      typing.abort();
      return { status: 500, json: { code: "internal", message: "too late to matter" } };
    });
    const dropped = searchMode.search("greet", typing.signal);
    await vi.advanceTimersByTimeAsync(SEARCH_DELAY_MS);
    expect(await dropped).toEqual([]);

    daemon(() => ({ status: 404, json: { code: "not_found", message: "/repo does not exist" } }));
    const failed = Promise.resolve(searchMode.search("greet", new AbortController().signal));
    const outcome = expect(failed).rejects.toThrow("/repo does not exist");
    await vi.advanceTimersByTimeAsync(SEARCH_DELAY_MS);
    await outcome;
  });

  it("says when there are more matches than it shows", async () => {
    vi.useFakeTimers();
    daemon(() => ({ json: { ...found, truncated: true } }));
    const rows = searchMode.search("greet", new AbortController().signal);
    await vi.advanceTimersByTimeAsync(SEARCH_DELAY_MS);
    expect((await rows).map((row) => row.group)).toEqual(["First 2 matches", "First 2 matches"]);
  });

  it("opens the file of the chosen row in an editor tab, at the match", async () => {
    vi.useFakeTimers();
    daemon();
    useShell.setState({ welcomeDismissed: false });
    const rows = searchMode.search("greet", new AbortController().signal);
    await vi.advanceTimersByTimeAsync(SEARCH_DELAY_MS);

    await (await rows)[0]?.run();
    expect(editorRefs()).toEqual([fileRef("/repo", "src/main.rs")]);
    expect(revealLine).toHaveBeenCalledExactlyOnceWith(tabId("/repo", "src/main.rs"), {
      line: 2,
      column: 5,
    });
    expect(useShell.getState().welcomeDismissed).toBe(true);
  });
});

describe("search in files", () => {
  it("is a feature with no panel in the main area or in Settings", () => {
    expect(features.map((feature) => feature.id)).toContain("search");
    for (const area of ["main", "settings"] as const) {
      expect(featuresIn(area).map((feature) => feature.id)).not.toContain("search");
    }
  });

  it("has a command only while a worktree is selected", () => {
    useShell.setState({ activeWorktree: null });
    render(<SearchBackground />);
    expect(listCommands().find((command) => command.id === "search.inFiles")).toBeUndefined();
  });

  it("opens the palette on %, lists matches as typed, and opens the chosen one", async () => {
    vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
    const asked = daemon();
    const user = userEvent.setup();
    render(
      <>
        <SearchBackground />
        <CommandLayer />
      </>,
    );
    expect(listCommands().find((command) => command.id === "search.inFiles")).toMatchObject({
      title: "Search in files",
      shortcut: "Mod+Shift+F",
    });

    await user.keyboard("{Meta>}{Shift>}f{/Shift}{/Meta}");
    const input = (await screen.findByRole("combobox", {
      name: "Search in files",
    })) as HTMLInputElement;
    expect(input.value).toBe("%");

    // At once: between keys, a busy machine may pause for longer than the
    // search waits for the typing to stop. That wait has tests of its own.
    await user.paste("greet");
    const list = screen.getByRole("listbox");
    const rows = await within(list).findAllByRole("option");
    expect(rows.map((row) => row.textContent)).toEqual([
      "greet();src/main.rs:2",
      "# GreeterREADME.md:1",
    ]);
    // One question, for the text the typing ended on.
    expect(asked).toEqual([{ root: "/repo", q: "greet" }]);

    await user.keyboard("{ArrowDown}{Enter}");
    await waitFor(() => expect(editorRefs()).toEqual([fileRef("/repo", "README.md")]));
    expect(revealLine).toHaveBeenCalledWith(tabId("/repo", "README.md"), { line: 1, column: 3 });
    await waitFor(() => expect(screen.queryByRole("combobox")).toBeNull());
  });

  it("runs from the command palette too", async () => {
    render(<SearchBackground />);
    expect(runCommand("search.inFiles")).toBe(true);
    await waitFor(() =>
      expect(useCommandStore.getState()).toMatchObject({ paletteOpen: true, paletteText: "%" }),
    );
  });
});
