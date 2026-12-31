import { act, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatCommand } from "./chat";
import type { Choice } from "./choices";
import { MentionMenu, useWorktreeFiles } from "./MentionMenu";
import { ChoiceMenu, SlashMenu, useChatCommands } from "./SlashMenu";

const { listFiles, fetchChatCommands } = vi.hoisted(() => ({
  listFiles: vi.fn(),
  fetchChatCommands: vi.fn(),
}));
vi.mock("../editor/api", async (original) => ({
  ...(await original<typeof import("../editor/api")>()),
  listFiles,
}));
vi.mock("./chat", async (original) => ({
  ...(await original<typeof import("./chat")>()),
  fetchChatCommands,
}));

const command = (name: string): ChatCommand => ({
  name,
  description: `Does ${name}`,
  argument_hint: null,
  aliases: [],
});
const COMMANDS = [command("review"), command("test")];
const CHOICES: Choice[] = [
  { value: "ask", current: true },
  { value: "plan", note: "Changes nothing" },
];
const FILES = ["src/lib/auth.ts", "README.md"];

const onHover = vi.fn();
const onPick = vi.fn();
const common = { id: "menu", onHover, onPick };

/** Each list over the text bar, with its second row's value. */
const MENUS: [string, (active: number) => React.JSX.Element, unknown][] = [
  ["commands", (at) => <SlashMenu {...common} commands={COMMANDS} active={at} />, COMMANDS[1]],
  [
    "choices",
    (at) => <ChoiceMenu {...common} command="mode" choices={CHOICES} active={at} />,
    CHOICES[1],
  ],
  ["files", (at) => <MentionMenu {...common} files={FILES} active={at} />, FILES[1]],
];

beforeEach(() => {
  for (const mock of [onHover, onPick, listFiles, fetchChatCommands]) mock.mockReset();
});

describe.each(MENUS)("the list of %s", (_name, menu, second) => {
  const scrolled: Element[] = [];
  beforeEach(() => {
    scrolled.length = 0;
    // jsdom has no layout, and no scrollIntoView.
    HTMLElement.prototype.scrollIntoView = function (this: HTMLElement) {
      scrolled.push(this);
    };
  });
  afterEach(() => {
    Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView");
  });

  it("moves the highlight with the pointer, and reports a press", () => {
    render(menu(0));
    const [first, other] = screen.getAllByRole("option") as [HTMLElement, HTMLElement];
    // Already highlighted: nothing to say.
    fireEvent.pointerMove(first);
    expect(onHover).not.toHaveBeenCalled();
    fireEvent.pointerMove(other);
    expect(onHover).toHaveBeenCalledExactlyOnceWith(1);
    fireEvent.click(other);
    expect(onPick).toHaveBeenCalledExactlyOnceWith(second);
  });

  it("does not take the focus from the text bar on a press", () => {
    render(menu(0));
    const [row] = screen.getAllByRole("option") as [HTMLElement];
    // False: the default, taking the focus, was prevented.
    expect(fireEvent.pointerDown(row)).toBe(false);
    expect(fireEvent.mouseDown(row)).toBe(false);
  });

  it("keeps the highlighted row in view", () => {
    const { rerender } = render(menu(0));
    rerender(menu(1));
    const [first, other] = screen.getAllByRole("option");
    expect(scrolled).toEqual([first, other]);
    expect(other).toHaveAttribute("aria-selected", "true");
    // No row is highlighted: nothing moves.
    rerender(menu(-1));
    expect(scrolled).toHaveLength(2);
  });
});

describe("the worktree's files", () => {
  it("are asked for when they are wanted, and only shown for the worktree they are of", async () => {
    listFiles.mockImplementation(async (root: string) => ({ files: [`${root}.txt`] }));
    const { result, rerender } = renderHook(
      ({ root, wanted }: { root: string | null; wanted: boolean }) =>
        useWorktreeFiles(root, wanted),
      { initialProps: { root: "/a" as string | null, wanted: false } },
    );
    expect(listFiles).not.toHaveBeenCalled();
    rerender({ root: "/a", wanted: true });
    await waitFor(() => expect(result.current).toEqual(["/a.txt"]));
    // Closed: the last answer stays for the next time.
    rerender({ root: "/a", wanted: false });
    expect(result.current).toEqual(["/a.txt"]);
    rerender({ root: "/b", wanted: true });
    expect(result.current).toBeNull();
    await waitFor(() => expect(result.current).toEqual(["/b.txt"]));
    rerender({ root: null, wanted: true });
    expect(result.current).toBeNull();
    expect(listFiles).toHaveBeenCalledTimes(2);
  });

  it("are none when the daemon cannot list them or answers something else", async () => {
    listFiles.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce({ code: "?" });
    const { result, rerender } = renderHook(({ root }) => useWorktreeFiles(root, true), {
      initialProps: { root: "/a" },
    });
    await act(async () => {});
    expect(result.current).toBeNull();
    rerender({ root: "/b" });
    await act(async () => {});
    expect(result.current).toBeNull();
  });

  it("drops a request that is no longer wanted, and its late answer", async () => {
    let answer: (list: { files: string[] }) => void = () => {};
    listFiles.mockReturnValue(
      new Promise((resolve) => {
        answer = resolve;
      }),
    );
    const { result, rerender } = renderHook(({ wanted }) => useWorktreeFiles("/a", wanted), {
      initialProps: { wanted: true },
    });
    const signal = listFiles.mock.calls[0]?.[1] as AbortSignal;
    rerender({ wanted: false });
    expect(signal.aborted).toBe(true);
    await act(async () => answer({ files: ["late.txt"] }));
    expect(result.current).toBeNull();
  });
});

describe("the provider's commands", () => {
  it("are those of the provider and the worktree on show, and none until they are known", async () => {
    fetchChatCommands.mockImplementation(async (provider: string) => [command(`of-${provider}`)]);
    const { result, rerender } = renderHook(
      ({ provider, worktree }: { provider: string; worktree: string | null }) =>
        useChatCommands(provider, worktree, true),
      { initialProps: { provider: "claude", worktree: null as string | null } },
    );
    expect(fetchChatCommands).not.toHaveBeenCalled();
    rerender({ provider: "claude", worktree: "/a" });
    await waitFor(() => expect(result.current.map((each) => each.name)).toEqual(["of-claude"]));
    rerender({ provider: "codex", worktree: "/a" });
    // Not the other provider's meanwhile.
    expect(result.current).toEqual([]);
    await waitFor(() => expect(result.current.map((each) => each.name)).toEqual(["of-codex"]));
  });
});
