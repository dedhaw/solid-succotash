import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { ChatItem, SubagentItem, ToolItem } from "./chat";

const openInEditor = vi.fn();
vi.mock("./files", () => ({ openInEditor: (...args: unknown[]) => openInEditor(...args) }));

const { runRows } = await import("./ToolRows");

import { blocks } from "./tools";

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
