import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { stubViewport } from "../mobile/testing";
import type { ChatItem, SubagentItem, ToolItem } from "./chat";

const openInEditor = vi.fn();
vi.mock("./files", () => ({ openInEditor: (...args: unknown[]) => openInEditor(...args) }));

const { runRows } = await import("./ToolRows");

import { blocks } from "./tools";

afterEach(() => vi.unstubAllGlobals());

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

const agent = (id: string, status: SubagentItem["status"]): SubagentItem => ({
  id,
  at_ms: 0,
  type: "subagent",
  name: "Explore",
  description: "Find the callers",
  status,
});

/** Draws a transcript that is tool activity only. `over`: something came after it. */
function show(
  items: ChatItem[],
  over = false,
  onAgent?: (id: string) => void,
  root: string | null = null,
) {
  const block = blocks(items)[0];
  if (block?.type !== "run") throw new Error("expected a run");
  return render(
    <div>
      {runRows({
        units: block.units,
        active: !over,
        isFresh: () => false,
        permission: (item) => (
          <div key={item.id} className="ag-answered">
            Allowed {item.target}
          </div>
        ),
        onAgent,
        root,
      })}
    </div>,
  );
}

const rows = () => [...document.querySelectorAll(".ag-tool")].map((row) => row.textContent);

describe("a command's row", () => {
  it("says what the command is for and shows the command on demand", async () => {
    const user = userEvent.setup();
    show([tool("a", { target: "cd /repo && npm test | tail -20", description: "Run the tests" })]);

    expect(rows()).toEqual(["Run the tests..."]);
    const more = screen.getByRole("button", { name: "Run the tests" });
    expect(more).toHaveAttribute("title", "cd /repo && npm test | tail -20");
    expect(more).toHaveAttribute("aria-expanded", "false");
    expect(document.querySelector(".ag-cmd")).toBeNull();

    more.focus();
    await user.keyboard("{Enter}");
    expect(more).toHaveAttribute("aria-expanded", "true");
    expect(document.querySelector(".ag-cmd")).toHaveTextContent("npm test | tail -20");
    expect(document.querySelector(".ag-cmd")?.textContent).not.toContain("cd /repo");

    await user.keyboard(" ");
    expect(document.querySelector(".ag-cmd")).toBeNull();
  });

  it("shows a command that has no description without its cd", () => {
    show([tool("a", { target: "cd /repo && npm test", status: "running" })]);
    expect(rows()).toEqual(["Running...npm test"]);
    expect(document.querySelector(".ag-tool")).toHaveClass("ag-live");
  });

  it("is plain text when it already says the whole command", () => {
    show([tool("a", { target: "npm test" })]);
    expect(rows()).toEqual(["Ran...npm test"]);
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("says that Codex deleted a file, which comes as an edit", () => {
    show([tool("a", { tool: "Delete", kind: "edit", target: "old.ts" })]);
    expect(rows()[0]).toMatch(/^Deleted.*old\.ts/);
  });

  it("says that a described command was refused", () => {
    show([tool("a", { description: "Delete the build", status: "denied" })]);
    expect(rows()).toEqual(["Denied...Delete the build"]);
  });

  it("says that a command was cut short, which is not a failure", () => {
    show([tool("a", { target: "npm test", status: "stopped" })]);
    expect(rows()).toEqual(["Stopped...npm test"]);
    expect(document.querySelector(".ag-tool")).toHaveAttribute("data-status", "stopped");
    expect(document.querySelector(".ag-tool")).not.toHaveClass("ag-live");
  });
});

describe("a run of tool calls", () => {
  const five = [
    tool("a", { description: "Install" }),
    tool("b", { tool: "Read", kind: "read", target: "lib/auth.ts" }),
    tool("c", { tool: "Edit", kind: "edit", target: "lib/auth.ts", added: 9, removed: 4 }),
    tool("d", { target: "npm test", status: "failed" }),
    tool("e", { tool: "Read", kind: "read", target: "README.md" }),
  ];

  it("folds into one row that opens with a click or a key", async () => {
    const user = userEvent.setup();
    show(five, true);

    expect(rows()).toEqual(["Ran 2 commands, read 2 files, edited 1 file1 failed+9 −4"]);
    const fold = screen.getByRole("button");
    expect(fold).toHaveAttribute("aria-expanded", "false");
    // A call that failed is counted, and marks the row.
    expect(fold).toHaveAttribute("data-status", "failed");

    await user.click(fold);
    expect(fold).toHaveAttribute("aria-expanded", "true");
    expect(rows().slice(1)).toEqual([
      "Install...",
      "Read...lib/auth.ts",
      "Edited...lib/auth.ts+9 −4",
      "Ran...npm test",
      "Read...README.md",
    ]);
    expect(document.querySelector('.ag-group-rows [data-status="failed"]')).toHaveTextContent(
      "npm test",
    );
    // Opened rows do not rise in as new ones do.
    expect(document.querySelector(".ag-group-rows .ag-new")).toBeNull();

    fold.focus();
    await user.keyboard("{Enter}");
    expect(fold).toHaveAttribute("aria-expanded", "false");
    expect(rows()).toHaveLength(1);
  });

  it("keeps the call that runs now in sight", () => {
    show([...five, tool("f", { description: "Run the tests again", status: "running" })]);
    expect(rows()).toEqual([
      "Ran 2 commands, read 2 files, edited 1 file1 failed+9 −4",
      "Run the tests again...",
    ]);
    expect(document.querySelectorAll(".ag-live")).toHaveLength(1);
  });

  it("stays open as it grows", async () => {
    const user = userEvent.setup();
    const view = show([...five, tool("f", { status: "running" })]);
    await user.click(screen.getByRole("button", { name: /Ran 2 commands/ }));
    expect(rows()).toHaveLength(7);

    const next = blocks([...five, tool("f"), tool("g", { status: "running" })])[0];
    if (next?.type !== "run") throw new Error("expected a run");
    view.rerender(
      <div>
        {runRows({
          units: next.units,
          active: true,
          isFresh: () => false,
          permission: () => null,
        })}
      </div>,
    );
    const fold = screen.getByRole("button", { name: /Ran 3 commands/ });
    expect(fold).toHaveAttribute("aria-expanded", "true");
    expect(rows()).toHaveLength(8);
  });

  it("does not fold a single call", () => {
    show([tool("a", { target: "npm test" })], true);
    expect(rows()).toEqual(["Ran...npm test"]);
    expect(screen.queryByRole("button")).toBeNull();
  });
});

describe("a sub-agent", () => {
  const calls = [
    tool("a", { tool: "Grep", kind: "search", target: "redirect(", subagent: "g" }),
    tool("b", { tool: "Read", kind: "read", target: "lib/auth.ts", subagent: "g" }),
    tool("c", { tool: "Read", kind: "read", target: "lib/session.ts", subagent: "g" }),
  ];

  it("folds its own calls under its row while it works", () => {
    show([
      agent("g", "running"),
      ...calls,
      tool("d", {
        tool: "Grep",
        kind: "search",
        target: "login",
        status: "running",
        subagent: "g",
      }),
    ]);
    expect(rows()).toEqual([
      "Explore...Find the callers",
      "Searched 1 time, read 2 files",
      "Searching...login",
    ]);
    expect(document.querySelector(".ag-group")).toHaveClass("ag-sub");
    expect(document.querySelectorAll(".ag-tool.ag-live")).toHaveLength(2);
  });

  it("folds with the calls around it once it is over, and still opens to its calls", async () => {
    const user = userEvent.setup();
    show([tool("x", { target: "npm test" }), agent("g", "done"), ...calls], true);

    expect(rows()).toEqual(["Ran 1 command, ran 1 agent"]);
    await user.click(screen.getByRole("button"));
    expect(rows().slice(1)).toEqual([
      "Ran...npm test",
      "ExploreFind the callers",
      "Searched 1 time, read 2 files",
    ]);
    const group = document.querySelector(".ag-group-rows .ag-group") as HTMLElement;
    await user.click(within(group).getByRole("button"));
    expect(within(group).getByText("lib/session.ts")).toBeInTheDocument();
  });

  it("is a button that shows it, while it works and inside a fold", async () => {
    const user = userEvent.setup();
    const onAgent = vi.fn();
    const { unmount } = show([agent("g", "running"), ...calls], false, onAgent);
    await user.click(screen.getByRole("button", { name: "Show Explore: Find the callers" }));
    expect(onAgent).toHaveBeenLastCalledWith("g");
    unmount();

    show([tool("x", { target: "npm test" }), agent("h", "done"), ...calls], true, onAgent);
    await user.click(screen.getByRole("button", { name: /Ran 1 command, ran 1 agent/ }));
    await user.click(screen.getByRole("button", { name: "Show Explore: Find the callers" }));
    expect(onAgent).toHaveBeenLastCalledWith("h");
  });

  it("is a plain row when nothing can show it", () => {
    show([agent("g", "running")]);
    expect(screen.queryByRole("button")).toBeNull();
  });
});

describe("a row that names a file", () => {
  it("opens the file from a Read, Edited or Wrote row", async () => {
    const user = userEvent.setup();
    openInEditor.mockClear();
    show(
      [
        tool("a", { tool: "Read", kind: "read", target: "lib/auth.ts", status: "running" }),
        tool("b", { tool: "Edit", kind: "edit", target: "/repo/wt/src/a.rs", status: "running" }),
        tool("c", { tool: "Write", kind: "write", target: "/tmp/out.txt", status: "running" }),
        tool("d", { tool: "Grep", kind: "search", target: "lib/auth.ts", status: "running" }),
      ],
      false,
      undefined,
      "/repo/wt",
    );
    await user.click(screen.getByRole("button", { name: "lib/auth.ts" }));
    await user.click(screen.getByRole("button", { name: "/repo/wt/src/a.rs" }));
    await user.click(screen.getByRole("button", { name: "/tmp/out.txt" }));
    expect(openInEditor.mock.calls).toEqual([
      ["/repo/wt", "lib/auth.ts"],
      ["/repo/wt", "src/a.rs"],
      ["/tmp", "out.txt"],
    ]);
    // A search is not a file, whatever it searched for.
    expect(screen.getAllByRole("button")).toHaveLength(3);
  });

  it("is plain text when nothing says where a relative path is", () => {
    show([tool("a", { tool: "Read", kind: "read", target: "lib/auth.ts", status: "running" })]);
    expect(screen.queryByRole("button")).toBeNull();
    expect(rows()).toEqual(["Reading...lib/auth.ts"]);
  });
});

describe("an opened command", () => {
  it("can be copied as it is shown", async () => {
    const user = userEvent.setup();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    show([tool("a", { target: "cd /repo && npm test | tail -20", description: "Run the tests" })]);
    await user.click(screen.getByRole("button", { name: "Run the tests" }));
    await user.click(screen.getByRole("button", { name: "Copy command" }));
    expect(writeText).toHaveBeenCalledWith("npm test | tail -20");
    expect(await screen.findByText("Copied")).toBeInTheDocument();
  });
});

describe("a row that opens to what happened", () => {
  const RED = "\u001b[31m";
  const outputs = () => [...document.querySelectorAll(".ag-out-text")].map((e) => e.textContent);

  it("shows a command and, under it, what it printed", async () => {
    const user = userEvent.setup();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    show([tool("a", { target: "npm test", output: `${RED}2 passed\u001b[0m\n` })], true);
    expect(rows()).toEqual(["Ran...npm test"]);
    expect(outputs()).toEqual([]);

    const row = screen.getByRole("button", { name: "npm test" });
    expect(row).toHaveAttribute("aria-expanded", "false");
    await user.click(row);
    expect(row).toHaveAttribute("aria-expanded", "true");
    expect([...document.querySelectorAll(".ag-cmd-text")].map((e) => e.textContent)).toEqual([
      "npm test",
      "2 passed\n",
    ]);
    await user.click(screen.getByRole("button", { name: "Copy output" }));
    expect(writeText).toHaveBeenCalledWith("2 passed\n");
    await user.click(row);
    expect(document.querySelector(".ag-cmd")).toBeNull();
  });

  it("shows an edit's diff from its arrow; the path still opens the file", async () => {
    const user = userEvent.setup();
    openInEditor.mockClear();
    show(
      [
        tool("a", {
          tool: "Edit",
          kind: "edit",
          target: "lib/a.ts",
          added: 1,
          removed: 1,
          diff: [{ old_start: 3, new_start: 3, lines: ["-old", "+new"] }],
          diff_truncated: true,
        }),
      ],
      true,
      undefined,
      "/repo/wt",
    );
    expect(rows()).toEqual(["Edited...lib/a.ts+1 −1"]);
    const arrow = screen.getByRole("button", { name: "Changes to lib/a.ts" });
    await user.click(arrow);
    expect(arrow).toHaveAttribute("aria-expanded", "true");
    expect(document.querySelector(".ag-diff-add")).toHaveTextContent("+new");
    expect(document.querySelector(".ag-diff-more")).toBeInTheDocument();
    expect(openInEditor).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "lib/a.ts" }));
    expect(openInEditor).toHaveBeenCalledWith("/repo/wt", "lib/a.ts");
  });

  it("opens to the diff from its path on a phone, which has no editor", async () => {
    const user = userEvent.setup();
    openInEditor.mockClear();
    stubViewport(true);
    const edit = tool("a", {
      tool: "Edit",
      kind: "edit",
      target: "lib/a.ts",
      diff: [{ old_start: 3, new_start: 3, lines: ["-old", "+new"] }],
    });
    show([edit], true, undefined, "/repo/wt");
    await user.click(screen.getByRole("button"));
    expect(document.querySelector(".ag-diff-add")).toHaveTextContent("+new");
    expect(openInEditor).not.toHaveBeenCalled();
  });

  it("shows a search's hits, and says where it looked", async () => {
    const user = userEvent.setup();
    show(
      [tool("a", { kind: "search", target: "login", summary: "in src, *.ts", output: "src/a.ts" })],
      true,
    );
    expect(rows()).toEqual(["Searched...loginin src, *.ts"]);
    await user.click(screen.getByRole("button", { name: "login" }));
    expect(outputs()).toEqual(["src/a.ts"]);
  });

  it("says what a tool without a target did, and stays plain with nothing to show", () => {
    show([tool("a", { tool: "Skill", kind: "other", target: null, summary: "review" })], true);
    expect(rows()).toEqual(["Used...Skill · review"]);
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("says how far Codex's plan is, and opens to its steps", async () => {
    const user = userEvent.setup();
    const summary = "1 of 2 done: Run it";
    const output = "[x] Read\n[>] Run it";
    show([tool("a", { tool: "Plan", kind: "other", target: null, summary, output })], true);
    expect(rows()).toEqual([`Updated...Plan · ${summary}`]);
    await user.click(screen.getByRole("button", { name: `Plan · ${summary}` }));
    expect(outputs()).toEqual([output]);
  });
});

describe("a call that failed", () => {
  const failed = tool("a", { target: "npm test", status: "failed", output: "1 failed" });
  const peek = () => document.querySelector(".ag-peek");
  const draw = (items: ChatItem[]) => {
    const block = blocks(items)[0];
    if (block?.type !== "run") throw new Error("expected a run");
    return (
      <div>
        {runRows({
          units: block.units,
          active: true,
          isFresh: () => false,
          permission: () => null,
        })}
      </div>
    );
  };

  it("opens by itself to a few lines when it is the newest, and only once", async () => {
    const user = userEvent.setup();
    const view = render(draw([{ ...failed, status: "running", output: null }]));
    expect(peek()).toBeNull();
    view.rerender(draw([failed]));
    expect(peek()).toHaveTextContent("1 failed");
    // The reason alone: the row already says the command.
    expect(document.querySelectorAll(".ag-cmd")).toHaveLength(1);

    const row = screen.getByRole("button", { name: "npm test" });
    await user.click(row);
    expect(peek()).toBeNull();
    view.rerender(draw([{ ...failed }]));
    expect(document.querySelector(".ag-out")).toBeNull();
    // Opened by hand, it shows all.
    await user.click(row);
    expect(document.querySelectorAll(".ag-cmd")).toHaveLength(2);
    expect(peek()).toBeNull();
  });

  it("stays open when the next call starts, so nothing above moves back", () => {
    const view = render(draw([failed]));
    view.rerender(draw([failed, tool("b", { status: "running" })]));
    expect(peek()).toHaveTextContent("1 failed");
  });

  it("stays shut when it is not the newest or a sub-agent made it", () => {
    const { unmount } = show([failed, tool("b", { status: "running" })]);
    expect(peek()).toBeNull();
    unmount();
    show([agent("g", "running"), { ...failed, subagent: "g" }]);
    expect(peek()).toBeNull();
  });

  it("says why when the fold it is in is opened", async () => {
    const user = userEvent.setup();
    show([failed, tool("b", { output: "fine" })], true);
    expect(peek()).toBeNull();
    await user.click(screen.getByRole("button", { name: /Ran 2 commands/ }));
    expect(peek()).toHaveTextContent("1 failed");
    // What went well stays shut.
    expect(document.querySelectorAll(".ag-out")).toHaveLength(1);
  });
});

describe("a command in the background", () => {
  it("says so while it runs, without the look of a call the agent waits for", () => {
    show([tool("a", { target: "npm run dev", status: "running", background: true })], true);
    expect(rows()).toEqual(["Running in the background:...npm run dev"]);
    const row = document.querySelector(".ag-tool");
    expect(row).toHaveClass("ag-behind");
    expect(row).not.toHaveClass("ag-live");
  });

  it("says so for a described command too, and how it ended", () => {
    const dev = { target: "npm run dev", description: "Start the server", background: true };
    const { unmount } = show([tool("a", { ...dev, status: "running" })], true);
    expect(rows()).toEqual(["Running in the background:...Start the server"]);
    unmount();
    show([tool("a", { ...dev, output: "Completed (exit code 0)" })], true);
    expect(rows()).toEqual(["Start the serverCompleted (exit code 0)..."]);
  });
});

describe("a sub-agent's detail", () => {
  const detail = () => document.querySelector(".ag-detail");

  it("has the task and what it does now, then its numbers and its report", async () => {
    const user = userEvent.setup();
    const onAgent = vi.fn();
    const running: SubagentItem = {
      ...agent("g", "running"),
      prompt: "Find every caller",
      activity: "Running rg",
      tool_uses: 3,
    };
    const block = (item: SubagentItem) => {
      const run = blocks([item])[0];
      if (run?.type !== "run") throw new Error("expected a run");
      return (
        <div>
          {runRows({
            units: run.units,
            active: true,
            isFresh: () => false,
            permission: () => null,
            onAgent,
          })}
        </div>
      );
    };
    const view = render(block(running));
    const arrow = screen.getByRole("button", { name: "Details of Explore: Find the callers" });
    await user.click(arrow);
    expect(arrow).toHaveAttribute("aria-expanded", "true");
    expect(onAgent).not.toHaveBeenCalled();
    expect([...(detail()?.children ?? [])].map((e) => e.textContent)).toEqual([
      "Find every caller",
      "Running rg",
    ]);

    view.rerender(
      block({
        ...running,
        status: "done",
        tool_uses: 12,
        tokens: 18_400,
        duration_ms: 62_000,
        result: "**Two** callers.",
      }),
    );
    expect([...(detail()?.children ?? [])].map((e) => e.textContent)).toEqual([
      "Find every caller",
      "12 tool uses · 18.4k tokens · 1m 02s",
      "Two callers.",
    ]);
    expect(screen.getByText("Two").tagName).toBe("STRONG");

    await user.click(screen.getByRole("button", { name: "Show Explore: Find the callers" }));
    expect(onAgent).toHaveBeenCalledWith("g");
  });

  it("is marked when it runs in the background", () => {
    show([{ ...agent("g", "running"), background: true }]);
    expect(rows()).toEqual(["ExploreFind the callersin the background"]);
    expect(document.querySelector(".ag-tool")).not.toHaveClass("ag-live");
  });

  it("sits under the sub-agent that started it, one step further in", () => {
    show([
      agent("g", "running"),
      { ...agent("h", "running"), name: "Inner", subagent: "g" },
      tool("a", { status: "running", subagent: "h" }),
      tool("b", { target: "pwd", status: "running" }),
    ]);
    const depths = [...document.querySelectorAll<HTMLElement>(".ag-tool")].map((row) => [
      row.querySelector(".ag-what")?.previousElementSibling?.textContent,
      row.style.getPropertyValue("--ag-depth"),
    ]);
    expect(depths).toEqual([
      ["Explore...", "0"],
      ["Inner...", "1"],
      ["Running...", "2"],
      ["Running...", "0"],
    ]);
  });
});
