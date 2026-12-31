import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { ApprovalRow } from "./Approval";
import type { PermissionItem } from "./chat";

const ask = (more: Partial<PermissionItem> = {}): PermissionItem => ({
  id: "p",
  at_ms: 0,
  type: "permission",
  request_id: "r1",
  tool: "Bash",
  kind: "command",
  target: "npm i",
  status: "pending",
  ...more,
});

function draw(item: PermissionItem, onAnswer = vi.fn()) {
  const row = (next: PermissionItem) => (
    <ApprovalRow item={next} fresh={false} harness="Claude" root="/code/app" onAnswer={onAnswer} />
  );
  const { rerender } = render(row(item));
  return { onAnswer, redraw: (next: PermissionItem) => rerender(row(next)) };
}

const card = () => document.querySelector(".ag-approval") as HTMLElement;

describe("what a request asks", () => {
  it("is the target when there is nothing more to show", () => {
    draw(ask());
    expect(screen.getByRole("group", { name: "Claude wants to run a command" })).toBeVisible();
    expect(document.querySelector(".ag-approval-cmd")).toHaveTextContent("npm i");
    expect(card().querySelector(".ag-approval-wide")).toBeNull();
  });

  it("is the whole of a command too long for the target, with what it is for", () => {
    const text = `${"echo a\n".repeat(600)}rm -rf build`;
    draw(
      ask({
        target: "echo a",
        description: "Clean the build",
        detail: { type: "command", text, truncated: true },
      }),
    );
    expect(screen.getByText("Clean the build")).toBeInTheDocument();
    const block = screen.getByRole("region", { name: "The command" });
    expect(block.textContent).toBe(text);
    // It scrolls, so the keyboard can get to it.
    expect(block).toHaveAttribute("tabindex", "0");
    expect(screen.getByText("There is more than is shown here.")).toBeInTheDocument();
  });

  it("is the change to a file, under its path", () => {
    draw(
      ask({
        tool: "Edit",
        kind: "edit",
        target: "lib/auth.ts",
        // Says only what the path does.
        description: "auth.ts",
        detail: {
          type: "diff",
          path: "lib/auth.ts",
          hunks: [{ old_start: 0, new_start: 0, lines: [" a", "-old", "+new"] }],
        },
      }),
    );
    const diff = screen.getByRole("group", { name: "Changes to lib/auth.ts" });
    expect(diff).toHaveTextContent("old");
    expect(diff).toHaveTextContent("new");
    expect(screen.getAllByText("lib/auth.ts")).toHaveLength(1);
    expect(screen.queryByText("auth.ts")).toBeNull();
  });

  it("is a new file's text, and any other tool's input", () => {
    const { redraw } = draw(
      ask({
        tool: "Write",
        kind: "write",
        target: "a.txt",
        detail: { type: "content", path: "a.txt", text: "one\ntwo" },
      }),
    );
    expect(screen.getByText("a.txt")).toBeInTheDocument();
    expect(screen.getByRole("region", { name: "What a.txt will say" }).textContent).toBe(
      "one\ntwo",
    );
    redraw(
      ask({
        tool: "mcp__db__drop",
        kind: "other",
        target: null,
        detail: { type: "json", text: '{\n  "table": "users"\n}' },
      }),
    );
    expect(screen.getByText("mcp__db__drop")).toBeInTheDocument();
    expect(screen.getByRole("region", { name: "What the tool is given" })).toHaveTextContent(
      '"table": "users"',
    );
  });

  it("is the target for a kind of detail this app does not know", () => {
    draw(ask({ detail: { type: "hologram" } as never }));
    expect(document.querySelector(".ag-approval-cmd")).toHaveTextContent("npm i");
  });
});

describe("what is out of sight", () => {
  const command = () => document.querySelector(".ag-approval-cmd") as HTMLElement;

  it("is told by the number of lines, for a command that empty lines push down", () => {
    const { redraw } = draw(ask({ target: `ls${"\n".repeat(12)}rm -rf x` }));
    expect(screen.getByText("13 lines.")).toBeInTheDocument();
    expect(screen.getByRole("region", { name: "What is asked for" })).toBe(command());
    redraw(ask({ target: "ls" }));
    expect(screen.queryByText(/lines/)).toBeNull();
  });

  it("is told when a box scrolls", () => {
    const height = vi.spyOn(Element.prototype, "scrollHeight", "get").mockReturnValue(400);
    draw(ask({ target: "x".repeat(1500) }));
    expect(screen.getByText("Scroll to see all of it.")).toBeInTheDocument();
    height.mockRestore();
  });

  it("is told of a file, a tool's input and a long command too", () => {
    const text = "a\nb\nc";
    const { redraw } = draw(ask({ detail: { type: "command", text } }));
    expect(screen.getByText("3 lines.")).toBeInTheDocument();
    redraw(ask({ kind: "write", detail: { type: "content", path: "a.sh", text } }));
    expect(screen.getByText("3 lines.")).toBeInTheDocument();
    redraw(ask({ kind: "other", detail: { type: "json", text } }));
    expect(screen.getByText("3 lines.")).toBeInTheDocument();
  });

  it("is a character that does not show, or turns the text around", () => {
    const text = "echo \u202e\u3164x";
    const shown = "echo ‹U+202E›‹U+3164›x";
    const { redraw } = draw(
      ask({
        target: text,
        description: "\u202eabc",
        suggestions: [{ id: "s0", label: `Always allow \`${text}\` in this chat` }],
      }),
    );
    expect(command().textContent).toBe(shown);
    expect(screen.getByText("‹U+202E›abc")).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: `Always allow ${shown} in this chat` }),
    ).toBeInTheDocument();
    for (const type of ["command", "json"] as const) {
      redraw(ask({ detail: { type, text } }));
      expect(screen.getByRole("region").textContent).toBe(shown);
    }
    redraw(ask({ detail: { type: "content", path: text, text } }));
    expect(screen.getByRole("region", { name: `What ${shown} will say` }).textContent).toBe(shown);
    const hunks = [{ old_start: 0, new_start: 0, lines: [`+${text}\r`] }];
    redraw(ask({ detail: { type: "diff", path: text, hunks } }));
    expect(document.querySelector(".ag-diff-line")?.textContent).toBe(`+${shown}`);
    expect(document.querySelector(".ag-diff-path")?.textContent).toBe(shown);
  });
});

describe("always allow", () => {
  const suggestions = [
    { id: "s0", label: "Always allow `npm install *` in this chat" },
    { id: "s2", label: "Always allow edits in this chat" },
  ];

  it("allows the call and sends the way chosen", async () => {
    const keys = userEvent.setup();
    const item = ask({ suggestions });
    const { onAnswer } = draw(item);
    const always = screen.getByRole("button", { name: "Always allow npm install * in this chat" });
    expect(within(always).getByText("npm install *").tagName).toBe("CODE");
    // By keyboard: after Deny and Allow.
    screen.getByRole("button", { name: "Allow" }).focus();
    await keys.tab();
    expect(always).toHaveFocus();
    await keys.keyboard("{Enter}");
    expect(onAnswer).toHaveBeenLastCalledWith(item, "allow", undefined, "s0");
    // Allow itself is still this once.
    await keys.click(screen.getByRole("button", { name: "Allow" }));
    expect(onAnswer).toHaveBeenLastCalledWith(item, "allow");
  });

  it("leaves a label with backticks of its own as it is", () => {
    const label = "Always allow `echo `date`` in this chat";
    draw(ask({ suggestions: [{ id: "s0", label }] }));
    expect(screen.getByRole("button", { name: label })).toBeInTheDocument();
  });
});

describe("a plan", () => {
  const plan = (more: Partial<PermissionItem> = {}) =>
    ask({
      tool: "ExitPlanMode",
      kind: "other",
      target: null,
      detail: { type: "plan", text: "# Steps\n\n1. Read `lib/auth.ts`\n2. **Fix** it" },
      ...more,
    });

  it("is drawn as the plan, to approve", async () => {
    const keys = userEvent.setup();
    const { onAnswer } = draw(plan());
    expect(
      screen.getByRole("group", { name: "Claude wants to carry out this plan" }),
    ).toBeVisible();
    expect(screen.getByRole("heading", { name: "Steps" })).toBeInTheDocument();
    expect(screen.getByText("Fix").tagName).toBe("STRONG");
    expect(screen.queryByText("ExitPlanMode")).toBeNull();

    // A file named in the plan is a button, and typing on it is no answer.
    screen.getByRole("button", { name: /lib\/auth\.ts/ }).focus();
    await keys.keyboard("ayd");
    expect(onAnswer).not.toHaveBeenCalled();

    await keys.click(screen.getByRole("button", { name: "Approve" }));
    expect(onAnswer).toHaveBeenLastCalledWith(plan(), "allow");
  });

  it("can be sent back with what to change", async () => {
    const keys = userEvent.setup();
    const { onAnswer } = draw(plan());
    await keys.click(screen.getByRole("button", { name: "Keep planning" }));
    await keys.type(
      screen.getByRole("textbox", { name: "Tell the agent what to change in the plan" }),
      "Tests first{Enter}",
    );
    expect(onAnswer).toHaveBeenLastCalledWith(plan(), "deny", "Tests first");
  });

  it("can be approved together with a mode, when that is offered", async () => {
    const keys = userEvent.setup();
    const item = plan({ suggestions: [{ id: "s1", label: "Switch this chat to auto mode" }] });
    const { onAnswer } = draw(item);
    await keys.click(
      screen.getByRole("button", { name: "Approve and switch this chat to auto mode" }),
    );
    expect(onAnswer).toHaveBeenLastCalledWith(item, "allow", undefined, "s1");
  });

  it("is one line once answered, which opens to the plan again", async () => {
    const keys = userEvent.setup();
    const { redraw } = draw(plan());
    redraw(plan({ status: "allowed" }));
    expect(screen.getByText("Approved")).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Steps" })).toBeNull();
    await keys.click(screen.getByRole("button", { name: "Show the plan" }));
    expect(screen.getByRole("heading", { name: "Steps" })).toBeInTheDocument();
    redraw(plan({ status: "denied" }));
    expect(screen.getByText("Kept planning")).toBeInTheDocument();
  });
});
