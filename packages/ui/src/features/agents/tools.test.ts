import { describe, expect, it } from "vitest";
import type { ChatItem, PermissionItem, SubagentItem, ToolItem } from "./chat";
import {
  agentStats,
  blocks,
  fold,
  stripAnsi,
  stripCd,
  summarize,
  toolLabel,
  toolName,
  type Unit,
} from "./tools";

const tool = (id: string, more: Partial<ToolItem> = {}): ToolItem => ({
  id,
  at_ms: 0,
  type: "tool",
  tool: "Bash",
  kind: "command",
  target: "ls",
  status: "done",
  added: null,
  removed: null,
  subagent: null,
  ...more,
});

const agent = (id: string, status: SubagentItem["status"] = "done"): SubagentItem => ({
  id,
  at_ms: 0,
  type: "subagent",
  name: "Explore",
  description: "Find the callers",
  status,
});

const ask = (id: string, status: PermissionItem["status"]): PermissionItem => ({
  id,
  at_ms: 0,
  type: "permission",
  request_id: `r-${id}`,
  tool: "Bash",
  kind: "command",
  target: "ls",
  status,
});

const say = (id: string, text = "Hello"): ChatItem => ({
  id,
  at_ms: 0,
  type: "assistant",
  text,
  streaming: false,
});

const unit = (item: Unit["item"], children: Unit[] = []): Unit => ({ item, children });
const ids = (units: Unit[]) => units.map((each) => each.item.id);

describe("stripCd", () => {
  it("drops the directory change a command starts with", () => {
    expect(stripCd("cd /Users/x/repo && npm test 2>&1 | tail -20")).toBe(
      "npm test 2>&1 | tail -20",
    );
    expect(stripCd("cd apps/desktop; npm run build")).toBe("npm run build");
    expect(stripCd("cd /repo\nmake check")).toBe("make check");
  });

  it("reads quoted and escaped paths as one word", () => {
    expect(stripCd('cd "/Users/x/My Repo" && git status')).toBe("git status");
    expect(stripCd("cd '/tmp/a b' && ls")).toBe("ls");
    expect(stripCd("cd /tmp/a\\ b && ls -la")).toBe("ls -la");
    expect(stripCd('cd "$HOME"/code && ls')).toBe("ls");
  });

  it("drops every leading change of directory", () => {
    expect(stripCd("cd a && cd b && cargo test")).toBe("cargo test");
  });

  it("leaves a command that only changes directory", () => {
    expect(stripCd("cd dir")).toBe("cd dir");
    expect(stripCd("cd a && cd b")).toBe("cd b");
    expect(stripCd("cd a &&")).toBe("cd a &&");
  });

  it("leaves everything else alone", () => {
    expect(stripCd("npm test")).toBe("npm test");
    expect(stripCd("cdk deploy && ls")).toBe("cdk deploy && ls");
    expect(stripCd("cd a || exit 1")).toBe("cd a || exit 1");
    expect(stripCd("cd a & npm start")).toBe("cd a & npm start");
    expect(stripCd("(cd a && ls)")).toBe("(cd a && ls)");
    expect(stripCd("echo hi && cd a && ls")).toBe("echo hi && cd a && ls");
  });
});

describe("toolLabel", () => {
  it("says what a command is for, and keeps the command for on demand", () => {
    const label = toolLabel(
      tool("t", { target: "cd /repo && npm test", description: "Run the unit tests" }),
    );
    expect(label).toEqual({
      text: "Run the unit tests",
      described: true,
      command: "npm test",
      title: "cd /repo && npm test",
    });
  });

  it("shows a command without a description as one line, without its cd", () => {
    expect(toolLabel(tool("t", { target: "npm test" }))).toEqual({
      text: "npm test",
      described: false,
      command: null,
      title: "npm test",
    });
    expect(toolLabel(tool("t", { target: "cd /repo && npm test", description: " " }))).toEqual({
      text: "npm test",
      described: false,
      command: "npm test",
      title: "cd /repo && npm test",
    });
    const script = toolLabel(tool("t", { target: "cat <<EOF\nhello\nEOF" }));
    expect(script.text).toBe("cat <<EOF");
    expect(script.command).toBe("cat <<EOF\nhello\nEOF");
  });

  it("shows any other call by its target, or by the tool's name", () => {
    const read = tool("t", { tool: "Read", kind: "read", target: "cd.md", description: "x" });
    expect(toolLabel(read)).toEqual({
      text: "cd.md",
      described: false,
      command: null,
      title: "cd.md",
    });
    expect(toolLabel(tool("t", { tool: "Skill", kind: "other", target: null })).text).toBe("Skill");
  });

  it("says what a tool without a target was given", () => {
    const other = (name: string, summary?: string) =>
      toolLabel(tool("t", { tool: name, kind: "other", target: null, summary: summary ?? null }));
    expect(other("Skill", "review")).toMatchObject({
      text: "Skill · review",
      described: false,
      title: "Skill: review",
    });
    expect(other("mcp__github__create_issue")).toMatchObject({
      text: "github · create_issue",
      title: "mcp__github__create_issue",
    });
    expect(other("mcp__github__create_issue", "Fix it").text).toBe(
      "github · create_issue · Fix it",
    );
  });
});

describe("toolName", () => {
  it("makes an MCP tool's name readable and leaves others alone", () => {
    expect(toolName("mcp__claude_ai_Mail__send__now")).toBe("claude_ai_Mail · send__now");
    expect(toolName("mcp__broken")).toBe("mcp__broken");
    expect(toolName("TodoWrite")).toBe("TodoWrite");
  });
});

describe("stripAnsi", () => {
  it("takes out colours, cursor moves, titles and links", () => {
    expect(stripAnsi("\u001b[1;31mFAIL\u001b[0m a.test.ts\u001b[2K")).toBe("FAIL a.test.ts");
    expect(
      stripAnsi("\u001b]0;title\u0007ok \u001b]8;;http://x\u001b\\link\u001b]8;;\u001b\\"),
    ).toBe("ok link");
    expect(stripAnsi("\u001b(Bplain\u001b7")).toBe("plain");
  });

  it("leaves plain text, brackets included, and evens out line ends", () => {
    expect(stripAnsi("a[0m] = [31]\r\nb\rc\n")).toBe("a[0m] = [31]\nb\nc\n");
  });
});

describe("agentStats", () => {
  it("says what is known of a sub-agent's run", () => {
    expect(agentStats({ tool_uses: 12, tokens: 18_400, duration_ms: 62_000 })).toBe(
      "12 tool uses · 18.4k tokens · 1m 02s",
    );
    expect(agentStats({ tool_uses: 1, duration_ms: 3_900_000 })).toBe("1 tool use · 1h 05m");
    expect(agentStats({ tokens: 0, duration_ms: 900 })).toBe("0 tokens · 1s");
    expect(agentStats({})).toBeNull();
  });
});

describe("blocks", () => {
  it("gathers consecutive tool activity into a run", () => {
    const user: ChatItem = { id: "u", at_ms: 0, type: "user", text: "go" };
    const out = blocks([user, tool("a"), tool("b"), say("s"), tool("c")]);
    expect(out.map((block) => (block.type === "run" ? ids(block.units) : block.item.id))).toEqual([
      "u",
      ["a", "b"],
      "s",
      ["c"],
    ]);
    // Only the end of the transcript may still grow.
    expect(out.map((block) => block.type === "run" && block.active)).toEqual([
      false,
      false,
      false,
      true,
    ]);
  });

  it("does not let an answer that has no words yet split a run", () => {
    const out = blocks([tool("a"), say("s", ""), tool("b")]);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ type: "run", active: true });
  });

  it("keeps an allowed request with its call and any other request in sight", () => {
    const out = blocks([tool("a"), ask("p", "allowed"), tool("b"), ask("q", "denied"), tool("c")]);
    expect(out.map((block) => (block.type === "run" ? ids(block.units) : block.item.id))).toEqual([
      ["a", "p", "b"],
      "q",
      ["c"],
    ]);
  });

  it("puts a sub-agent's calls under the sub-agent", () => {
    const out = blocks([
      agent("g1", "running"),
      agent("g2", "running"),
      tool("a", { subagent: "g1" }),
      tool("b", { subagent: "g2" }),
      tool("mine"),
      ask("p", "allowed"),
      tool("c", { subagent: "g1" }),
      say("s"),
      // Its sub-agent is not in this run: it stays where it is.
      tool("late", { subagent: "g1" }),
    ]);
    const [first, , last] = out;
    if (first?.type !== "run" || last?.type !== "run") throw new Error("expected runs");
    expect(ids(first.units)).toEqual(["g1", "g2", "mine"]);
    expect(ids(first.units[0]?.children ?? [])).toEqual(["a", "p", "c"]);
    expect(ids(first.units[1]?.children ?? [])).toEqual(["b"]);
    expect(ids(last.units)).toEqual(["late"]);
  });
});

describe("blocks, with a sub-agent started by a sub-agent", () => {
  it("nests it under the one that started it, with its own calls", () => {
    const inner = { ...agent("g2", "running"), subagent: "g1" };
    const [run] = blocks([
      agent("g1", "running"),
      tool("a", { subagent: "g1" }),
      inner,
      tool("b", { subagent: "g2" }),
      tool("mine"),
    ]);
    if (run?.type !== "run") throw new Error("expected a run");
    expect(ids(run.units)).toEqual(["g1", "mine"]);
    expect(ids(run.units[0]?.children ?? [])).toEqual(["a", "g2"]);
    expect(ids(run.units[0]?.children[1]?.children ?? [])).toEqual(["b"]);
    // Folded, it counts as part of the one that started it.
    expect(summarize(run.units).text).toBe("Ran 1 agent, ran 1 command");
  });
});

describe("fold", () => {
  const split = (units: Unit[], active: boolean) => {
    const { folded, shown } = fold(units, active);
    return [ids(folded), ids(shown)];
  };
  const done = (id: string) => unit(tool(id));
  const running = (id: string) => unit(tool(id, { status: "running" }));

  it("folds a finished run whole", () => {
    expect(split([done("a"), done("b"), done("c")], false)).toEqual([["a", "b", "c"], []]);
  });

  it("leaves a single call as its row", () => {
    expect(split([done("a")], false)).toEqual([[], ["a"]]);
    expect(split([done("a"), running("b")], true)).toEqual([[], ["a", "b"]]);
    // A call and the request that allowed it are one call.
    expect(split([unit(ask("p", "allowed")), done("a")], false)).toEqual([[], ["p", "a"]]);
  });

  it("shows what is still running, and folds what came before it", () => {
    expect(split([done("a"), done("b"), running("c")], true)).toEqual([["a", "b"], ["c"]]);
    // Calls made side by side: all stay until the first of them is over.
    expect(split([done("a"), done("b"), running("c"), done("d"), running("e")], true)).toEqual([
      ["a", "b"],
      ["c", "d", "e"],
    ]);
    expect(split([unit(agent("g", "running")), done("a"), done("b")], true)).toEqual([
      [],
      ["g", "a", "b"],
    ]);
  });

  it("keeps the last call of a run that may still grow, so the next one takes its place", () => {
    expect(split([done("a"), done("b")], true)).toEqual([[], ["a", "b"]]);
    expect(split([done("a"), done("b"), done("c")], true)).toEqual([["a", "b"], ["c"]]);
    expect(split([done("a"), done("b"), unit(ask("p", "allowed")), done("c")], true)).toEqual([
      ["a", "b"],
      ["p", "c"],
    ]);
  });

  it("keeps the same number of rows as an agent works through its calls", () => {
    // Each step of a run of five calls made one after the other, from the third call on.
    const rows = [3, 4, 5].flatMap((count) => {
      const before = Array.from({ length: count - 1 }, (_, index) => done(`t${index}`));
      return [fold([...before, running("now")], true), fold([...before, done("now")], true)].map(
        ({ folded, shown }) => (folded.length > 0 ? 1 : 0) + shown.length,
      );
    });
    expect(new Set(rows)).toEqual(new Set([2]));
  });
});

describe("summarize", () => {
  it("does not call a deletion of Codex an edit", () => {
    const calls = [
      unit(tool("a", { kind: "edit", tool: "Edit" })),
      unit(tool("b", { kind: "edit", tool: "Delete" })),
    ];
    expect(summarize(calls).text).toBe("Edited 1 file, deleted 1 file");
  });

  it("counts calls by what they did, in the order they first came", () => {
    const summary = summarize([
      unit(tool("a")),
      unit(tool("b", { kind: "read" })),
      unit(tool("c")),
      unit(tool("d", { kind: "edit", added: 9, removed: 4 })),
      unit(tool("e", { kind: "read" })),
      unit(tool("f")),
      unit(tool("g", { kind: "write", added: 3, removed: null })),
    ]);
    expect(summary).toEqual({
      text: "Ran 3 commands, read 2 files, edited 1 file, wrote 1 file",
      failed: 0,
      denied: 0,
      added: 12,
      removed: 4,
    });
  });

  it("counts the calls that failed or were refused", () => {
    const summary = summarize([
      unit(tool("a", { status: "failed" })),
      unit(tool("b", { status: "denied" })),
      unit(tool("c", { kind: "search" })),
      unit(tool("d", { kind: "search", status: "failed" })),
    ]);
    expect(summary).toMatchObject({
      text: "Ran 2 commands, searched 2 times",
      failed: 2,
      denied: 1,
      added: null,
    });
  });

  it("does not count a call the user cut short as failed", () => {
    const summary = summarize([
      unit(tool("a", { status: "stopped" })),
      unit(tool("b", { status: "failed" })),
    ]);
    expect(summary).toMatchObject({ text: "Ran 2 commands", failed: 1, denied: 0 });
  });

  it("counts a sub-agent once, whatever it called, and no request", () => {
    const summary = summarize([
      unit(agent("g"), [unit(tool("a", { status: "failed" })), unit(tool("b"))]),
      unit(ask("p", "allowed")),
      unit(tool("c", { kind: "fetch" })),
      unit(tool("d", { kind: "other", target: null })),
    ]);
    expect(summary.text).toBe("Ran 1 agent, fetched 1 page, used 1 tool");
    // What went wrong inside the sub-agent still shows on the folded row.
    expect(summary.failed).toBe(1);
  });
});
