import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { ChatItem, PermissionItem, ToolItem } from "./chat";

/** How many times each message's text was drawn. */
const drawn = new Map<string, number>();
// Not memoised, unlike the real one: it counts every time its row is drawn.
vi.mock("./Markdown", () => ({
  Markdown: ({ text }: { text: string }) => {
    drawn.set(text, (drawn.get(text) ?? 0) + 1);
    return <p>{text}</p>;
  },
}));

const { arrange, isLong, Transcript } = await import("./Transcript");

const tool = (id: string, target: string, status: ToolItem["status"] = "running"): ToolItem => ({
  id,
  at_ms: 0,
  type: "tool",
  tool: "Bash",
  kind: "command",
  target,
  status,
  added: null,
  removed: null,
  subagent: null,
});

const ask = (id: string, target: string, status: PermissionItem["status"]): PermissionItem => ({
  id,
  at_ms: 0,
  type: "permission",
  request_id: `r-${id}`,
  tool: "Bash",
  kind: "command",
  target,
  status,
});

const user = (id: string): ChatItem => ({ id, at_ms: 0, type: "user", text: "go" });
const ids = (items: ChatItem[]) => arrange(items).map((item) => item.id);

describe("arrange", () => {
  it("leaves a transcript without requests as it is", () => {
    const items = [user("u"), tool("t1", "ls", "done"), tool("t2", "pwd")];
    expect(arrange(items)).toEqual(items);
  });

  it("knows the calls a request names, whatever it says itself", () => {
    // Codex: the row leaves out the shell, and a change of files has a row for each.
    const about = (calls: string[], status: PermissionItem["status"]) => ({
      ...ask("p", "/bin/zsh -lc 'npm i'", status),
      calls,
    });
    const two = [user("u"), tool("t0", "ls", "done"), tool("t1", "npm i"), tool("t2", "npm i")];
    expect(ids([...two, about(["t2"], "pending")])).toEqual(["u", "t0", "t1", "p"]);
    expect(ids([...two, about(["t1", "t2"], "pending")])).toEqual(["u", "t0", "p"]);
    expect(ids([...two, about(["t1", "t2"], "denied")])).toEqual(["u", "t0", "p"]);
    expect(ids([...two, about(["t1", "t2"], "allowed")])).toEqual(["u", "t0", "p", "t1", "t2"]);
  });

  it("shows only the card while a call waits to be allowed", () => {
    expect(ids([user("u"), tool("t", "npm i"), ask("p", "npm i", "pending")])).toEqual(["u", "p"]);
  });

  it("puts an allowed request before the call it allowed", () => {
    expect(ids([user("u"), tool("t", "npm i", "done"), ask("p", "npm i", "allowed")])).toEqual([
      "u",
      "p",
      "t",
    ]);
  });

  it("says a denied or withdrawn call once", () => {
    expect(ids([tool("t", "npm i", "denied"), ask("p", "npm i", "denied")])).toEqual(["p"]);
    expect(ids([tool("t", "npm i", "failed"), ask("p", "npm i", "cancelled")])).toEqual(["p"]);
  });

  it("pairs a request with its own call only", () => {
    // Another command, and a call from an earlier turn, are not its call.
    expect(ids([tool("t", "ls", "done"), ask("p", "npm i", "pending")])).toEqual(["t", "p"]);
    expect(ids([tool("t", "npm i", "done"), user("u"), ask("p", "npm i", "denied")])).toEqual([
      "t",
      "u",
      "p",
    ]);
    // Two calls of the same command: each request takes the nearest one.
    expect(
      ids([
        tool("t1", "npm i", "denied"),
        ask("p1", "npm i", "denied"),
        tool("t2", "npm i"),
        ask("p2", "npm i", "pending"),
      ]),
    ).toEqual(["p1", "p2"]);
  });
});

describe("Transcript", () => {
  const say = (id: string, text: string): ChatItem => ({
    id,
    at_ms: 0,
    type: "assistant",
    text,
    streaming: true,
  });
  const props = {
    loaded: true,
    pending: null,
    thinking: false,
    error: null,
    harness: "Claude",
    visible: true,
    sent: 0,
    entering: false,
  };

  it("draws again only the row whose item changed", () => {
    drawn.clear();
    const first = say("a1", "First answer");
    const done = tool("t1", "ls", "done");
    const items = [user("u1"), first, done, user("u2"), say("a2", "Sec")];
    // A new function after every event, as the agent view gives.
    const { rerender } = render(<Transcript {...props} items={items} onAnswer={() => {}} />);
    rerender(
      <Transcript
        {...props}
        items={[...items.slice(0, 4), say("a2", "Second")]}
        onAnswer={() => {}}
      />,
    );
    expect(screen.getByText("Second")).toBeInTheDocument();
    expect(drawn.get("First answer")).toBe(1);
    expect(drawn.get("Sec")).toBe(1);
    expect(drawn.get("Second")).toBe(1);
  });

  it("answers with the newest onAnswer", () => {
    const old = vi.fn();
    const now = vi.fn();
    const request = ask("p", "npm i", "pending");
    const { rerender } = render(<Transcript {...props} items={[request]} onAnswer={old} />);
    rerender(<Transcript {...props} items={[request]} onAnswer={now} />);
    screen.getByRole("button", { name: "Allow" }).click();
    expect(old).not.toHaveBeenCalled();
    expect(now).toHaveBeenCalledWith(request, "allow");
  });

  it("shows the whole of a long command on the approval card", () => {
    const command = `cd /repo && ${"npm run build -- --flag ".repeat(30)}\necho done`;
    render(<Transcript {...props} items={[ask("p", command, "pending")]} onAnswer={() => {}} />);
    const shown = document.querySelector(".ag-approval-cmd");
    expect(shown?.textContent).toBe(command);
  });

  it("denies with what to do instead, from the keyboard too", async () => {
    const keys = userEvent.setup();
    const onAnswer = vi.fn();
    const request = ask("p", "npm i", "pending");
    render(<Transcript {...props} items={[request]} onAnswer={onAnswer} />);
    expect(screen.getByRole("group", { name: "Claude wants to run a command" })).toBeVisible();

    await keys.click(screen.getByRole("button", { name: "Deny" }));
    const field = screen.getByRole("textbox", { name: "Tell the agent what to do instead" });
    expect(field).toHaveFocus();
    expect(onAnswer).not.toHaveBeenCalled();
    // Escape goes back to the buttons, and Deny has the keyboard again.
    await keys.keyboard("{Escape}");
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.getByRole("button", { name: "Deny" })).toHaveFocus();

    // D opens the field from either button; letters typed in it are text.
    await keys.keyboard("d");
    await keys.keyboard("  use pnpm and ask  {Enter}");
    expect(onAnswer).toHaveBeenCalledTimes(1);
    expect(onAnswer).toHaveBeenLastCalledWith(request, "deny", "use pnpm and ask");

    // With nothing written the denial has no message.
    await keys.clear(screen.getByRole("textbox"));
    await keys.click(screen.getByRole("button", { name: "Deny" }));
    expect(onAnswer).toHaveBeenLastCalledWith(request, "deny", undefined);

    await keys.click(screen.getByRole("button", { name: "Back" }));
    // Tab goes from Deny to Allow, and Enter presses it.
    await keys.tab();
    expect(screen.getByRole("button", { name: "Allow" })).toHaveFocus();
    await keys.keyboard("{Enter}");
    expect(onAnswer).toHaveBeenLastCalledWith(request, "allow");
    await keys.keyboard("y");
    expect(onAnswer).toHaveBeenCalledTimes(4);
    // A shortcut of the app is not an answer.
    await keys.keyboard("{Control>}a{/Control}");
    expect(onAnswer).toHaveBeenCalledTimes(4);
  });

  it("sums a finished turn up, and says when a message was said", () => {
    const at = new Date(2026, 11, 31, 14, 32).getTime();
    const items: ChatItem[] = [
      { id: "u1", at_ms: at, type: "user", text: "Fix it" },
      { id: "a1", at_ms: at, type: "assistant", text: "Fixed.", streaming: false },
      {
        id: "r1",
        at_ms: at,
        type: "result",
        ok: true,
        interrupted: false,
        error: null,
        duration_ms: 72_000,
        output_tokens: 18_400,
        cost_usd: 0.0025,
      },
      // From an older daemon, which knew none of it.
      { ...user("u2"), at_ms: 0 },
      {
        id: "r2",
        at_ms: 0,
        type: "result",
        ok: true,
        interrupted: false,
        error: null,
        duration_ms: null,
      },
    ];
    render(<Transcript {...props} items={items} onAnswer={() => {}} />);
    const ends = [...document.querySelectorAll(".ag-result")].map((row) => row.textContent);
    expect(ends).toEqual(["Done· 1m 12s · 18.4k tokens · $0.0025", "Done"]);
    expect(screen.getByText("Fix it").closest(".ag-msg")?.getAttribute("title")).toMatch(/2:32/);
    expect(screen.getByText("Fixed.").closest(".ag-msg")?.getAttribute("title")).toMatch(/2:32/);
    expect(screen.getByText("go").closest(".ag-msg")).not.toHaveAttribute("title");
  });

  it("keeps the dots while the agent thinks, with its count, and says that it compacts in their place", () => {
    const at = { ...props, items: [user("u1")], onAnswer: () => {}, thinking: true };
    const { rerender } = render(<Transcript {...at} />);
    const line = document.querySelector(".ag-thinking") as HTMLElement;
    expect(line.querySelectorAll("i")).toHaveLength(3);
    rerender(<Transcript {...at} activity={{ kind: "thinking", tokens: 269 }} />);
    expect(line.querySelectorAll("i")).toHaveLength(3);
    expect(line.textContent).toBe("~269 tokens");
    rerender(<Transcript {...at} activity={{ kind: "compacting", tokens: null }} />);
    expect(line).toHaveTextContent("Compacting the conversation…");
    expect(line.querySelector("i")).toBeNull();
  });

  it("says what the turn has written beside the dots, and counts up to each new number", () => {
    vi.useFakeTimers();
    try {
      const at = { ...props, items: [user("u1")], onAnswer: () => {}, thinking: true };
      const { rerender } = render(<Transcript {...at} turnTokens={50} />);
      const line = document.querySelector(".ag-thinking") as HTMLElement;
      // The first number is there at once, and is no guess: no "~".
      expect(line.textContent).toBe("50 tokens");
      expect(line.querySelectorAll("i")).toHaveLength(3);

      // The thought's own count is a guess: the turn's is said in its place.
      rerender(
        <Transcript {...at} turnTokens={250} activity={{ kind: "thinking", tokens: 400 }} />,
      );
      act(() => void vi.advanceTimersByTime(500));
      const midway = Number.parseInt(line.textContent ?? "", 10);
      expect(midway).toBeGreaterThan(50);
      expect(midway).toBeLessThan(250);
      act(() => void vi.advanceTimersByTime(600));
      expect(line.textContent).toBe("250 tokens");

      // The answer is complete and the agent counted less than we did: said at once.
      rerender(<Transcript {...at} turnTokens={171} />);
      expect(line.textContent).toBe("171 tokens");

      // The agent's words arrive, or a call of its runs: they say that it works,
      // so the dots go. The count stays, and goes on.
      rerender(<Transcript {...at} thinking={false} turnTokens={171} />);
      expect(line).toHaveClass("ag-on");
      expect(line.querySelector("i")).toBeNull();
      expect(line.textContent).toBe("171 tokens");
      rerender(<Transcript {...at} thinking={false} turnTokens={371} />);
      act(() => void vi.advanceTimersByTime(1100));
      expect(line.textContent).toBe("371 tokens");

      // The turn is over: nothing to count, and no line.
      rerender(<Transcript {...at} thinking={false} />);
      expect(line.textContent).toBe("");
      expect(line).not.toHaveClass("ag-on");
    } finally {
      vi.useRealTimers();
    }
  });

  it("folds a very long message of the reader's, and opens it", async () => {
    const keys = userEvent.setup();
    const long = Array.from({ length: 40 }, (_, line) => `line ${line}`).join("\n");
    const items: ChatItem[] = [
      { id: "u1", at_ms: 0, type: "user", text: "short" },
      { id: "u2", at_ms: 0, type: "user", text: long },
    ];
    render(<Transcript {...props} items={items} onAnswer={() => {}} />);
    const bubbles = [...document.querySelectorAll(".ag-user")];
    expect(bubbles.map((bubble) => bubble.classList.contains("ag-clamp"))).toEqual([false, true]);
    // All of it is there to be found and copied: only its height is cut.
    expect(bubbles[1]?.textContent).toBe(long);
    const more = screen.getByRole("button", { name: "Show more" });
    expect(more).toHaveAttribute("aria-expanded", "false");
    await keys.click(more);
    expect(bubbles[1]).not.toHaveClass("ag-clamp");
    await keys.click(screen.getByRole("button", { name: "Show less" }));
    expect(bubbles[1]).toHaveClass("ag-clamp");

    expect(isLong("a\n".repeat(13))).toBe(false);
    expect(isLong("a\n".repeat(14))).toBe(true);
    expect(isLong("a".repeat(1400))).toBe(false);
    expect(isLong("a".repeat(1401))).toBe(true);
  });

  it("copies a message of the reader's as written, and has no button on an answer", async () => {
    const keys = userEvent.setup();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    const items: ChatItem[] = [
      { id: "u1", at_ms: 0, type: "user", text: "Fix  it" },
      { id: "a1", at_ms: 0, type: "assistant", text: "**Done** in `a.ts`", streaming: false },
    ];
    render(<Transcript {...props} items={items} onAnswer={() => {}} />);
    await keys.click(screen.getByRole("button", { name: "Copy message" }));
    expect(writeText.mock.calls).toEqual([["Fix  it"]]);
  });

  describe("away from the end", () => {
    /** Gives the scrolling element a size, and scrolls it to `top`. */
    function scrollTo(top: number) {
      const scroller = document.querySelector(".ag-scroll") as HTMLElement;
      Object.defineProperty(scroller, "scrollHeight", { value: 1000, configurable: true });
      Object.defineProperty(scroller, "clientHeight", { value: 200, configurable: true });
      scroller.scrollTop = top;
      fireEvent.scroll(scroller);
      return scroller;
    }
    const rect = (bottom: number) => () => ({ bottom, top: bottom - 100 }) as DOMRect;

    it("offers the way back to the latest once the reader has scrolled up", async () => {
      const keys = userEvent.setup();
      const items = [user("u1"), say("a1", "Answer")];
      render(<Transcript {...props} items={items} onAnswer={() => {}} />);
      expect(screen.queryByRole("button", { name: "Jump to latest" })).toBeNull();
      scrollTo(800);
      // Within 48px of the end is the end.
      scrollTo(760);
      expect(screen.queryByRole("button", { name: "Jump to latest" })).toBeNull();
      const scroller = scrollTo(300);
      await keys.click(screen.getByRole("button", { name: "Jump to latest" }));
      expect(scroller.scrollTop).toBe(1000);
      expect(screen.queryByRole("button", { name: "Jump to latest" })).toBeNull();
    });

    it("says so when a request waits further down", () => {
      const items = [user("u1"), say("a1", "Answer")];
      const { rerender } = render(<Transcript {...props} items={items} onAnswer={() => {}} />);
      scrollTo(800);
      scrollTo(300);
      expect(screen.getByRole("button", { name: "Jump to latest" })).not.toHaveAttribute(
        "data-asking",
      );

      // A request arrives under what is on screen (which ends at 200).
      const place = vi
        .spyOn(HTMLElement.prototype, "getBoundingClientRect")
        .mockImplementation(function (this: HTMLElement) {
          return rect(this.classList.contains("ag-scroll") ? 200 : 900)();
        });
      rerender(
        <Transcript
          {...props}
          items={[...items, ask("p", "npm i", "pending")]}
          onAnswer={() => {}}
        />,
      );
      expect(screen.getByRole("button", { name: "Needs your answer" })).toHaveAttribute(
        "data-asking",
      );
      // A question that waits counts as a request does.
      const question: ChatItem = {
        id: "q",
        at_ms: 0,
        type: "question",
        request_id: "ask-1",
        questions: [{ question: "Which?", header: null, options: [], multi_select: false }],
        answers: {},
        status: "pending",
      };
      rerender(<Transcript {...props} items={items} onAnswer={() => {}} />);
      expect(screen.getByRole("button", { name: "Jump to latest" })).toBeInTheDocument();
      rerender(<Transcript {...props} items={[...items, question]} onAnswer={() => {}} />);
      expect(screen.getByRole("button", { name: "Needs your answer" })).toBeInTheDocument();
      // Its card is on screen: nothing more to say than "latest".
      place.mockImplementation(function (this: HTMLElement) {
        return rect(this.classList.contains("ag-scroll") ? 200 : 150)();
      });
      scrollTo(290);
      expect(screen.getByRole("button", { name: "Jump to latest" })).toBeInTheDocument();
      place.mockRestore();
    });
  });
});
