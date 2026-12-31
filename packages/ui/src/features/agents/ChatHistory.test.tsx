import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Workspace } from "../../app/workspace/store";
import { resetAgentData, useAgentData } from "./agentData";
import { ChatHistory, type ChatHistoryProps } from "./ChatHistory";
import type { ChatSession } from "./chat";
import tabKind from "./tab";

const chat = (id: string, title: string, updated_at_ms: number): ChatSession => ({
  id,
  provider: "claude",
  worktree: "/a",
  title,
  status: "idle",
  running: true,
  model: null,
  cost_usd: null,
  pending: [],
  subagents: [],
  started_at_ms: 1,
  updated_at_ms,
  seq: 1,
});
// Newest first in the list: Login, Tests, and one without a title.
const CHATS = [chat("c1", "Tests", 20), chat("c2", "Login", 30), chat("c3", "  ", 10)];

const on = { onOpen: vi.fn(), onRename: vi.fn(), onRemove: vi.fn(), onClose: vi.fn() };
const draw = (more: Partial<ChatHistoryProps> = {}) =>
  render(
    <ChatHistory
      id="history"
      tabId="t1"
      workspace={{ id: "/a", path: "/a" } as Workspace}
      current={undefined}
      filter=""
      {...on}
      {...more}
    />,
  );
const filter = () => screen.getByRole("combobox", { name: "Filter chats by title" });
const active = () =>
  screen
    .queryAllByRole("option")
    .find((row) => row.getAttribute("aria-selected") === "true")
    ?.querySelector(".ag-history-title")?.textContent;

beforeEach(() => {
  resetAgentData();
  useAgentData.setState({ chats: CHATS });
  on.onOpen.mockReset();
  on.onClose.mockReset();
  on.onRename.mockReset().mockResolvedValue(undefined);
  on.onRemove.mockReset().mockResolvedValue(undefined);
});
afterEach(() => {
  Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView");
});

describe("the chat history's rows", () => {
  it("go round with the arrow keys, and stay in view", async () => {
    const user = userEvent.setup();
    const scrolled: (string | null | undefined)[] = [];
    // jsdom has no scrollIntoView.
    HTMLElement.prototype.scrollIntoView = function (this: HTMLElement) {
      scrolled.push(this.querySelector(".ag-history-title")?.textContent);
    };
    draw();
    expect(active()).toBe("Login");
    await user.keyboard("{ArrowUp}");
    expect(active()).toBe("Untitled");
    await user.keyboard("{ArrowDown}{ArrowDown}");
    expect(active()).toBe("Tests");
    expect(scrolled).toEqual(["Login", "Untitled", "Login", "Tests"]);
    await user.keyboard("{Enter}");
    expect(on.onOpen).toHaveBeenCalledExactlyOnceWith(CHATS[0]);
  });

  it("follow the pointer", () => {
    draw();
    fireEvent.pointerMove(screen.getByText("Tests"));
    expect(active()).toBe("Tests");
  });

  it("leave the keys of an input method alone", () => {
    draw();
    fireEvent.keyDown(filter(), { key: "Enter", isComposing: true });
    fireEvent.keyDown(filter(), { key: "ArrowDown", keyCode: 229 });
    expect(on.onOpen).not.toHaveBeenCalled();
    expect(active()).toBe("Login");
  });

  it("are none, for a reason it gives, and then no key does anything", async () => {
    const user = userEvent.setup();
    draw({ filter: "nothing like it" });
    expect(screen.getByRole("status")).toHaveTextContent("No chat has that in its title");
    await user.keyboard("{ArrowDown}{Enter}");
    expect(on.onOpen).not.toHaveBeenCalled();
    await user.clear(filter());
    expect(active()).toBe("Login");
    act(() => useAgentData.setState({ chats: [] }));
    expect(screen.getByRole("status")).toHaveTextContent("No chats in this workspace yet");
    act(() => useAgentData.setState({ chats: null }));
    expect(screen.getByRole("status")).toHaveTextContent("Loading chats…");
  });
});

describe("renaming in the chat history", () => {
  const field = () => screen.getByRole("textbox", { name: "New title for Login" });

  it("saves with the button, as one clean line", async () => {
    const user = userEvent.setup();
    draw();
    await user.click(screen.getByRole("button", { name: "Rename Login" }));
    expect(field()).toHaveFocus();
    // The title in use is selected: typing replaces it.
    await user.keyboard("  Sign   in ");
    await user.click(screen.getByRole("button", { name: "Save title" }));
    expect(on.onRename).toHaveBeenCalledExactlyOnceWith(CHATS[1], "Sign in");
    expect(filter()).toHaveFocus();
  });

  it("changes nothing for an empty title or the same one", async () => {
    const user = userEvent.setup();
    draw();
    await user.click(screen.getByRole("button", { name: "Rename Login" }));
    await user.keyboard("{Enter}");
    await user.click(screen.getByRole("button", { name: "Rename Login" }));
    await user.clear(field());
    await user.keyboard("{Enter}");
    expect(on.onRename).not.toHaveBeenCalled();
    expect(screen.queryByRole("textbox")).toBeNull();
  });

  it("leaves the keys of an input method alone", async () => {
    draw();
    await userEvent.click(screen.getByRole("button", { name: "Rename Login" }));
    fireEvent.change(field(), { target: { value: "\u65e5\u672c" } });
    // Safari's, and so the Mac app's: the key code alone says so.
    fireEvent.keyDown(field(), { key: "Enter", keyCode: 229 });
    fireEvent.keyDown(field(), { key: "Escape", isComposing: true });
    expect(on.onRename).not.toHaveBeenCalled();
    expect(field()).toHaveValue("\u65e5\u672c");
  });

  it("gives up on Escape without closing the list, which the next Escape does", async () => {
    const user = userEvent.setup();
    draw();
    await user.click(screen.getByRole("button", { name: "Rename Login" }));
    await user.keyboard("Other{Escape}");
    expect(on.onClose).not.toHaveBeenCalled();
    expect(filter()).toHaveFocus();
    await user.keyboard("{Escape}");
    expect(on.onClose).toHaveBeenCalledExactlyOnceWith(false);
    expect(on.onRename).not.toHaveBeenCalled();
  });
});

describe("a press outside the chat history", () => {
  it("closes it, but not while it is asked whether to delete a chat", async () => {
    let settle: () => void = () => {};
    on.onRemove.mockReturnValue(
      new Promise<void>((resolve) => {
        settle = resolve;
      }),
    );
    draw();
    fireEvent.pointerDown(filter());
    fireEvent.click(screen.getByRole("button", { name: "Delete Login" }));
    fireEvent.pointerDown(document.body);
    expect(on.onClose).not.toHaveBeenCalled();
    await act(async () => settle());
    expect(filter()).toHaveFocus();
    fireEvent.pointerDown(document.body);
    expect(on.onClose).toHaveBeenCalledExactlyOnceWith(true);
  });
});

describe("the model button on the tab", () => {
  it("keeps its keys to itself: the tab around it is a control too", () => {
    const pressed = vi.fn();
    const Label = tabKind.Label;
    if (!Label) throw new Error("no label");
    render(
      // biome-ignore lint/a11y/noStaticElementInteractions: stands for the tab
      <div onKeyDown={pressed}>
        <Label tab={{ id: "t1", kind: "agent" }} active />
      </div>,
    );
    fireEvent.keyDown(screen.getByRole("button", { name: "Change model" }), { key: "Enter" });
    expect(pressed).not.toHaveBeenCalled();
  });
});
