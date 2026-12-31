import { render, screen } from "@testing-library/react";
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

const { arrange, Transcript } = await import("./Transcript");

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
});
