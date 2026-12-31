import { describe, expect, it } from "vitest";
import type { ChatItem, PermissionItem, ToolItem } from "./chat";
import { arrange } from "./Transcript";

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
