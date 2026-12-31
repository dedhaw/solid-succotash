import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DaemonError } from "../../lib/daemon";
import { ApprovalRow, type LoadWhole } from "./Approval";
import type { PermissionDetail, PermissionItem } from "./chat";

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

function draw(item: PermissionItem, onAnswer = vi.fn(), onWhole?: LoadWhole) {
  const row = (next: PermissionItem) => (
    <ApprovalRow
      item={next}
      fresh={false}
      harness="Claude"
      root="/code/app"
      onAnswer={onAnswer}
      onWhole={onWhole}
    />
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

  it("does not play down what Codex asks for", () => {
    const title = (more: Partial<PermissionItem>) => {
      const { container, unmount } = render(
        <ApprovalRow item={ask(more)} fresh={false} harness="Codex" root="/w" onAnswer={vi.fn()} />,
      );
      const name = container.querySelector(".ag-approval-title")?.textContent;
      unmount();
      return name;
    };
    expect(title({ tool: "Delete", kind: "edit", target: "a.ts" })).toBe(
      "Codex wants to delete a file",
    );
    expect(title({ tool: "Network", kind: "fetch", target: "https://example.com" })).toBe(
      "Codex wants to let a command use the network",
    );
    expect(title({ tool: "Edit", kind: "edit", target: "3 files", calls: ["1", "2", "3"] })).toBe(
      "Codex wants to change files",
    );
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
    expect(screen.getByText(/There is more than is shown here\./)).toBeInTheDocument();
  });

  it("says above it what else the call has, a warning as one", () => {
    const outside = "Runs outside the sandbox: its limits on files and the network do not apply.";
    const notes = [
      { text: outside, warning: true },
      { text: '`cwd`: "\u202e/"', warning: true },
      { text: "May run for 600 seconds." },
    ];
    draw(ask({ detail: { type: "command", text: "npm i", notes } }));
    const said = within(card()).getAllByRole("listitem");
    expect(said.map((note) => note.textContent)).toEqual([
      outside,
      '`cwd`: "‹U+202E›/"',
      "May run for 600 seconds.",
    ]);
    expect(said.map((note) => note.dataset.warning)).toEqual(["true", "true", undefined]);
    const command = screen.getByText("npm i");
    expect(said[0]?.compareDocumentPosition(command)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(screen.getByRole("button", { name: "Allow" })).toBeInTheDocument();
  });

  it("says it of an edit and a plan too", () => {
    const notes = [{ text: "Changes every place in the file that has this text.", warning: true }];
    const hunks = [{ old_start: 0, new_start: 0, lines: ["-old", "+new"] }];
    const { redraw } = draw(
      ask({ kind: "edit", detail: { type: "diff", path: "a.ts", hunks, notes } }),
    );
    expect(screen.getByText(/^Changes every place/)).toBeInTheDocument();
    redraw(ask({ detail: { type: "plan", text: "# Plan", notes: [{ text: "`mode`: 1" }] } }));
    expect(screen.getByText("`mode`: 1")).toBeInTheDocument();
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

describe("a request the daemon sent only the start of", () => {
  const cutItem = ask({
    detail: { type: "command", text: "echo start", truncated: true },
    suggestions: [{ id: "s0", label: "Always allow `echo *` in this chat" }],
  });
  const all: PermissionDetail = { type: "command", text: "echo start\nrm -rf build" };
  const allowing = () => screen.queryAllByRole("button", { name: /allow/i });
  /** Gives the box with the command a size, as a browser would. */
  function sized(scrollHeight: number, clientHeight: number) {
    const of = (value: number) =>
      function (this: Element) {
        return this.classList.contains("ag-approval-cmd") ? value : 0;
      };
    vi.spyOn(Element.prototype, "scrollHeight", "get").mockImplementation(of(scrollHeight));
    vi.spyOn(Element.prototype, "clientHeight", "get").mockImplementation(of(clientHeight));
  }
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("can only be denied until all of it was loaded and scrolled through", async () => {
    sized(900, 100);
    const load = vi.fn().mockResolvedValue(all);
    const { onAnswer } = draw(cutItem, vi.fn(), load);
    expect(allowing()).toEqual([]);
    screen.getByRole("button", { name: "Deny" }).focus();
    await userEvent.keyboard("a");
    await userEvent.keyboard("y");
    expect(onAnswer).not.toHaveBeenCalled();

    await userEvent.click(screen.getByRole("button", { name: "Show all of it" }));
    expect(load).toHaveBeenCalledWith("r1");
    const box = await screen.findByRole("region", { name: "The command" });
    await waitFor(() => expect(box.textContent).toBe(all.text));
    expect(box).toHaveFocus();
    expect(allowing()).toEqual([]);
    expect(screen.getByText(/scroll to its end/)).toBeInTheDocument();

    box.scrollTop = 400;
    fireEvent.scroll(box);
    expect(allowing()).toEqual([]);
    box.scrollTop = 800;
    fireEvent.scroll(box);
    expect(allowing()).toHaveLength(2);
    // What was read stays read.
    box.scrollTop = 0;
    fireEvent.scroll(box);
    await userEvent.click(screen.getByRole("button", { name: "Allow" }));
    expect(onAnswer).toHaveBeenCalledWith(cutItem, "allow");
  });

  it("can be allowed at once when all of it is in sight", async () => {
    const long = { ...cutItem, detail: { ...cutItem.detail, text: "a\nb\nc" } as PermissionDetail };
    draw(long, vi.fn(), async () => all);
    // The number of lines of a part would read as that of the whole.
    expect(screen.queryByText(/lines\./)).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Show all of it" }));
    await waitFor(() => expect(allowing()).toHaveLength(2));
    expect(screen.getByText("2 lines.")).toBeInTheDocument();
    expect(screen.queryByText(/There is more than is shown here/)).toBeNull();
  });

  it("does not count as seen in a tab that is not on screen", async () => {
    const seen = vi.fn(() => false);
    Object.assign(Element.prototype, { checkVisibility: seen });
    try {
      draw(cutItem, vi.fn(), async () => all);
      await userEvent.click(screen.getByRole("button", { name: "Show all of it" }));
      await screen.findByText(/scroll to its end/);
      expect(allowing()).toEqual([]);
    } finally {
      Reflect.deleteProperty(Element.prototype, "checkVisibility");
    }
  });

  it.each([
    ["the daemon no longer has it", new DaemonError(404, "not_found", "gone"), /no longer has/],
    ["the daemon is too old to ask", new DaemonError(405, "", "no such method"), /no longer has/],
    ["it is too long to show", new DaemonError(400, "invalid", "too long"), /too much for the app/],
  ])("can only be denied, and says why, when %s", async (_, error, why) => {
    const { onAnswer } = draw(cutItem, vi.fn(), () => Promise.reject(error));
    await userEvent.click(screen.getByRole("button", { name: "Show all of it" }));
    expect(await screen.findByText(why)).toBeInTheDocument();
    expect(allowing()).toEqual([]);
    expect(screen.queryByRole("button", { name: /Show all|Try again/ })).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Deny" }));
    await userEvent.keyboard("{Enter}");
    expect(onAnswer).toHaveBeenCalledWith(cutItem, "deny", undefined);
  });

  it("can be loaded again after the connection failed", async () => {
    const load = vi.fn().mockRejectedValueOnce(new TypeError("offline")).mockResolvedValue(all);
    draw(cutItem, vi.fn(), load);
    await userEvent.click(screen.getByRole("button", { name: "Show all of it" }));
    await userEvent.click(await screen.findByRole("button", { name: "Try again" }));
    await waitFor(() => expect(allowing()).toHaveLength(2));
  });

  it.each<PermissionDetail>([
    { type: "diff", path: "a.ts", hunks: [], truncated: true },
    { type: "content", path: "a.ts", text: "a", truncated: true },
    { type: "plan", text: "a", truncated: true },
    { type: "json", text: "{", truncated: true },
  ])("is held back for a $type too", (detail) => {
    draw(ask({ detail }));
    expect(screen.queryByRole("button", { name: /allow|approve/i })).toBeNull();
    expect(screen.getByRole("button", { name: "Show all of it" })).toBeInTheDocument();
  });
});
