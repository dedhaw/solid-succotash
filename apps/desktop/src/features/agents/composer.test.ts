import { describe, expect, it } from "vitest";
import type { ChatItem, ToolStatus } from "./chat";
import { showsThinking, turnItems } from "./composer";

const user = (id: string): ChatItem => ({ id, at_ms: 1, type: "user", text: "Fix it" });
const tool = (id: string, status: ToolStatus): ChatItem => ({
  id,
  at_ms: 1,
  type: "tool",
  tool: "Bash",
  kind: "command",
  target: "npm test",
  status,
  added: null,
  removed: null,
  subagent: null,
});
const subagent = (id: string, status: ToolStatus): ChatItem => ({
  id,
  at_ms: 1,
  type: "subagent",
  name: "Explore",
  description: null,
  status,
});
const permission = (id: string): ChatItem => ({
  id,
  at_ms: 1,
  type: "permission",
  request_id: "r1",
  tool: "Bash",
  kind: "command",
  target: "npm test",
  status: "allowed",
});
const text = (id: string, said: string, streaming: boolean): ChatItem => ({
  id,
  at_ms: 1,
  type: "assistant",
  text: said,
  streaming,
});

describe("turnItems", () => {
  it("is the last message of the user and what follows it", () => {
    const items = [user("a"), tool("b", "done"), user("c"), tool("d", "running")];
    expect(turnItems(items).map((item) => item.id)).toEqual(["c", "d"]);
    expect(turnItems([tool("x", "done")]).map((item) => item.id)).toEqual(["x"]);
    expect(turnItems([])).toEqual([]);
  });
});

describe("showsThinking", () => {
  it("is for an agent that works with nothing on screen to show for it", () => {
    expect(showsThinking([user("a")], "working")).toBe(true);
    expect(showsThinking([user("a"), tool("b", "done")], "working")).toBe(true);
    expect(showsThinking([user("a"), text("b", "", true)], "working")).toBe(true);
    expect(showsThinking([user("a")], "idle")).toBe(false);
    expect(showsThinking([user("a")], "needs")).toBe(false);
    expect(showsThinking([user("a")], undefined)).toBe(false);
  });

  it("is not beside a tool or a sub-agent that runs, wherever it is in the turn", () => {
    // After Allow the last item is the permission, and the tool runs before it.
    expect(showsThinking([user("a"), tool("b", "running"), permission("c")], "working")).toBe(
      false,
    );
    expect(showsThinking([user("a"), subagent("b", "running"), tool("c", "done")], "working")).toBe(
      false,
    );
    expect(showsThinking([user("a"), text("b", "Looking", true)], "working")).toBe(false);
  });

  it("does not mind a tool left running by an earlier turn", () => {
    expect(showsThinking([user("a"), tool("b", "running"), user("c")], "working")).toBe(true);
  });
});
