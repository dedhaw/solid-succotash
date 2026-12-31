import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatItem, PermissionItem } from "./chat";
import { Transcript, type TranscriptProps } from "./Transcript";
import type { Block } from "./tools";
import { FIRST, STEP, startOf } from "./useEarlier";

const tray = vi.hoisted(() => ({ open: false }));
vi.mock("../../app/shell/useTray", () => ({
  useTray: () => ({ open: tray.open, place: "over", toggle: () => {} }),
}));

const user = (n: number): ChatItem => ({
  id: `u${n}`,
  at_ms: 0,
  type: "user",
  text: `message ${n}`,
});
/** Messages `from` to `to`, the last one left out. */
const chat = (from: number, to: number) =>
  Array.from({ length: to - from }, (_, index) => user(from + index));
const ran = (id: string): ChatItem => ({
  id,
  at_ms: 0,
  type: "tool",
  tool: "Bash",
  kind: "command",
  target: `run ${id}`,
  status: "done",
  added: null,
  removed: null,
  subagent: null,
});
const ask = (status: PermissionItem["status"]): PermissionItem => ({
  id: "p",
  at_ms: 0,
  type: "permission",
  request_id: "r1",
  tool: "Bash",
  kind: "command",
  target: "npm i",
  status,
});

const ROW = 40;
const VIEW = 400;
const log = () => screen.getByRole("log");
const scroller = () => document.querySelector(".ag-scroll") as HTMLElement;
const rows = () => [...log().querySelectorAll<HTMLElement>(":scope > .ag-msg")];
const messages = () => rows().map((row) => row.querySelector(".ag-user")?.textContent);
const earlier = () => screen.queryByRole("button", { name: "Show earlier messages" });
const row = (n: number) => screen.getByText(`message ${n}`);
const topOf = (n: number) => (row(n).closest(".ag-msg") as HTMLElement).getBoundingClientRect().top;
const scrollTo = (top: number) => {
  scroller().scrollTop = top;
  fireEvent.scroll(scroller());
};

const props: TranscriptProps = {
  items: [],
  loaded: true,
  pending: null,
  thinking: false,
  error: null,
  harness: "Claude",
  visible: true,
  sent: 0,
  entering: false,
  onAnswer: () => {},
};
const draw = (items: ChatItem[], more: Partial<TranscriptProps> = {}) => {
  const view = render(<Transcript {...props} items={items} {...more} />);
  return (next: ChatItem[], also: Partial<TranscriptProps> = {}) =>
    view.rerender(<Transcript {...props} items={next} {...more} {...also} />);
};

beforeEach(() => {
  tray.open = false;
  // jsdom lays nothing out: every child of the log is 40 tall, one under the other.
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
    this: HTMLElement,
  ) {
    const box = (top: number, height: number) =>
      ({ top, bottom: top + height, height, left: 0, right: 800, width: 800 }) as DOMRect;
    if (this.id === "tray") return { ...box(0, 600), left: 500, right: 780, width: 280 };
    const parent = this.parentElement;
    if (!parent?.classList.contains("ag-chat")) return box(0, VIEW);
    return box([...parent.children].indexOf(this) * ROW - scroller().scrollTop, ROW);
  });
  vi.spyOn(Element.prototype, "scrollHeight", "get").mockImplementation(
    () => (document.querySelector(".ag-chat")?.children.length ?? 0) * ROW,
  );
  vi.spyOn(Element.prototype, "clientHeight", "get").mockImplementation(() => VIEW);
});
afterEach(() => {
  vi.useRealTimers();
  document.getElementById("tray")?.remove();
});

describe("a long chat", () => {
  it("opens with its newest messages, and shows the earlier ones in steps", () => {
    draw(chat(0, 350));
    expect(rows()).toHaveLength(FIRST);
    expect(messages()[0]).toBe("message 150");
    expect(messages().at(-1)).toBe("message 349");

    fireEvent.click(earlier() as HTMLElement);
    expect(rows()).toHaveLength(FIRST + STEP);
    fireEvent.click(earlier() as HTMLElement);
    expect(messages()).toEqual(chat(0, 350).map((_, index) => `message ${index}`));
    // Nothing is left out: nothing to show.
    expect(earlier()).toBeNull();
  });

  it("is drawn whole when it is short, and stays whole as it grows", () => {
    const next = draw(chat(0, FIRST));
    expect(earlier()).toBeNull();
    next(chat(0, FIRST + 30));
    expect(rows()).toHaveLength(FIRST + 30);
    expect(earlier()).toBeNull();
  });

  it("opens the same way when it comes after the loader", () => {
    const next = draw([], { loaded: false, loading: true });
    next(chat(0, 300), { loaded: true, loading: false });
    expect(messages()[0]).toBe("message 100");
  });

  it("never takes away a row that is drawn when messages come in", () => {
    const next = draw(chat(0, 300));
    next(chat(0, 340));
    expect(messages()[0]).toBe("message 100");
    expect(rows()).toHaveLength(240);
  });

  it("keeps the reader's place when earlier messages come in above it", () => {
    draw(chat(0, 500));
    scrollTo(4000);
    const before = topOf(400);
    fireEvent.click(earlier() as HTMLElement);
    expect(rows()).toHaveLength(FIRST + STEP);
    expect(topOf(400)).toBe(before);
    expect(scroller().scrollTop).toBe(4000 + STEP * ROW);
  });

  it("brings earlier messages in as the reader nears the top, and only then", () => {
    draw(chat(0, 500));
    scrollTo(5000);
    scrollTo(2000);
    expect(rows()).toHaveLength(FIRST);
    scrollTo(1000);
    expect(rows()).toHaveLength(FIRST + STEP);
    // Where it was put is no scroll of the reader's, and down is not up.
    fireEvent.scroll(scroller());
    scrollTo(scroller().scrollTop + 10);
    expect(rows()).toHaveLength(FIRST + STEP);
  });

  it("does not have the messages above read out as new ones", () => {
    vi.useFakeTimers();
    draw(chat(0, 500));
    fireEvent.click(earlier() as HTMLElement);
    expect(log()).toHaveAttribute("aria-live", "off");
    act(() => void vi.runAllTimers());
    expect(log()).toHaveAttribute("aria-live", "polite");
  });
});

describe("what goes on working in a long chat", () => {
  it("follows the end, lets go when scrolled up, and jumps to the latest", () => {
    const next = draw(chat(0, 300));
    const end = () => (log().children.length as number) * ROW;
    expect(scroller().scrollTop).toBe(end());
    next(chat(0, 301));
    expect(scroller().scrollTop).toBe(end());

    // As a browser has it: the end is one view above the full height.
    scrollTo(end() - VIEW);
    scrollTo(3000);
    next(chat(0, 302));
    expect(scroller().scrollTop).toBe(3000);
    fireEvent.click(screen.getByRole("button", { name: "Jump to latest" }));
    expect(scroller().scrollTop).toBe(end());
  });

  it("keeps an opened run open, and a selection, when earlier messages come in", () => {
    const items = [...chat(0, 300), ran("a"), ran("b"), ran("c"), ...chat(300, 310)];
    const next = draw(items);
    fireEvent.click(screen.getByRole("button", { name: /Ran 3 commands/ }));
    expect(screen.getByText("run b")).toBeInTheDocument();
    const selection = window.getSelection() as Selection;
    selection.setBaseAndExtent(row(250).firstChild as Node, 0, row(251).firstChild as Node, 7);
    const selected = selection.toString();
    expect(selected).toContain("message 250");

    fireEvent.click(earlier() as HTMLElement);
    next([...items, user(310)]);
    expect(screen.getByRole("button", { name: /Ran 3 commands/ })).toHaveAttribute(
      "aria-expanded",
      "true",
    );
    expect(screen.getByText("run b")).toBeInTheDocument();
    expect(window.getSelection()?.toString()).toBe(selected);
  });

  it("always has a request that waits, however far up, and moves nothing once it is answered", () => {
    const with_ = (status: PermissionItem["status"]) => [
      ...chat(0, 50),
      ask(status),
      ...chat(50, 400),
    ];
    const next = draw(with_("allowed"));
    expect(messages()[0]).toBe("message 200");
    scrollTo(3000);
    const before = topOf(300);

    next(with_("pending"));
    expect(document.querySelector('[data-approval="pending"]')).toBeInTheDocument();
    expect(topOf(300)).toBe(before);
    const count = rows().length;
    next(with_("denied"));
    expect(rows()).toHaveLength(count);
    expect(topOf(300)).toBe(before);
  });

  it("has a shell command that runs in the page, however old, so that it can be stopped", () => {
    const command = (status: "running" | "stopped"): ChatItem => ({
      id: "sh",
      at_ms: 0,
      type: "shell",
      command: "npm run dev",
      cwd: "/w",
      status,
    });
    const items = (status: "running" | "stopped") => [
      ...chat(0, 100),
      command(status),
      ...chat(100, 500),
    ];
    const stop = vi.fn();
    const next = draw(items("running"), { onStopShell: stop });
    fireEvent.click(screen.getByRole("button", { name: "Stop npm run dev" }));
    expect(stop).toHaveBeenCalledWith("sh");
    expect(earlier()).toBeInTheDocument();
    expect(messages()).not.toContain("message 99");
    // Over, it goes nowhere until the chat is opened again.
    next(items("stopped"));
    expect(screen.getByText("stopped")).toBeInTheDocument();
  });

  it("has Retry on its last turn", () => {
    const failed: ChatItem = {
      id: "end",
      at_ms: 0,
      type: "result",
      ok: false,
      interrupted: false,
      error: "Overloaded",
      duration_ms: null,
    };
    const onRetry = vi.fn();
    draw([...chat(0, 300), failed], { onRetry });
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(onRetry).toHaveBeenCalledOnce();
  });

  it("has a sub-agent's heading above the button", () => {
    draw(chat(0, 300), { head: <div data-testid="head" />, label: "Explore sub-agent" });
    expect(log().children[0]).toBe(screen.getByTestId("head"));
    expect(log().children[1]).toBe(earlier());
    expect(messages()[0]).toBe("message 100");
  });

  it("wraps the same rows around the Environment tray as before the earlier ones came", () => {
    tray.open = true;
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(() => 180);
    document.body.insertAdjacentHTML(
      "beforeend",
      '<aside id="tray"><div class="env-tray"></div></aside>',
    );
    draw(chat(0, 500));
    scrollTo(4000);
    const free = () => document.querySelector("[data-tray-free]");
    const first = free();
    expect(first).not.toBeNull();
    // Every mark ever set: the rows must not step aside and back.
    const marked: Node[] = [];
    const seen = new MutationObserver((records) => marked.push(...records.map((r) => r.target)));
    seen.observe(log(), { subtree: true, attributeFilter: ["data-tray-free", "data-tray-wrap"] });
    fireEvent.click(earlier() as HTMLElement);
    expect(rows()).toHaveLength(FIRST + STEP);
    expect(free()).toBe(first);
    marked.push(...seen.takeRecords().map((record) => record.target));
    seen.disconnect();
    expect(marked).toEqual([]);
  });
});

describe("startOf", () => {
  const blocks = chat(0, 500).map<Block>((item) => ({ type: "item", item }));

  it("is the newest part until a first block is settled, then that block", () => {
    expect(startOf(blocks, null)).toBe(300);
    expect(startOf(blocks.slice(0, 5), null)).toBe(0);
    expect(startOf(blocks, { id: "u42", all: false })).toBe(42);
  });

  it("keeps a whole chat whole when the daemon lets go of its oldest messages", () => {
    expect(startOf(blocks, { id: "gone", all: true })).toBe(0);
    expect(startOf(blocks, { id: "gone", all: false })).toBe(300);
  });
});
