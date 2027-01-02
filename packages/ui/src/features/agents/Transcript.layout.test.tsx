import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatItem, PermissionItem } from "./chat";
import { Transcript } from "./Transcript";
import { formatDuration } from "./usage";

const user = (id: string, text = "go"): ChatItem => ({ id, at_ms: 0, type: "user", text });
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
const props = {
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

const scroller = () => document.querySelector(".ag-scroll") as HTMLElement;
let height = 1000;
let view = 200;

/** Calls every live observer, as the browser does when a watched box changes size. */
let watching: Set<() => void>;
class FakeResizeObserver {
  constructor(private readonly changed: () => void) {}
  observe() {
    watching.add(this.changed);
  }
  disconnect() {
    watching.delete(this.changed);
  }
}
const resized = () =>
  act(() => {
    for (const changed of [...watching]) changed();
  });
const scrollTo = (top: number) => {
  scroller().scrollTop = top;
  fireEvent.scroll(scroller());
};
const motion = (reduced: boolean) =>
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: reduced && query.includes("reduced-motion"),
    addEventListener: () => {},
    removeEventListener: () => {},
  }));

beforeEach(() => {
  height = 1000;
  view = 200;
  watching = new Set();
  vi.stubGlobal("ResizeObserver", FakeResizeObserver);
  vi.spyOn(Element.prototype, "scrollHeight", "get").mockImplementation(() => height);
  vi.spyOn(Element.prototype, "clientHeight", "get").mockImplementation(() => view);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(Element.prototype, "scrollTo");
});

describe("the end of the transcript", () => {
  it("stays in view when something in it grows, unless the reader has scrolled up", () => {
    render(<Transcript {...props} items={[user("u1")]} />);
    expect(scroller().scrollTop).toBe(1000);
    height = 1300; // an image loaded
    resized();
    expect(scroller().scrollTop).toBe(1300);
    scrollTo(400);
    height = 1600;
    resized();
    expect(scroller().scrollTop).toBe(400);
  });

  it("is reached without a scroll when the view gets taller, as a phone's keyboard closes", () => {
    render(<Transcript {...props} items={[user("u1")]} />);
    scrollTo(800);
    scrollTo(500);
    expect(screen.getByRole("button", { name: "Jump to latest" })).toBeInTheDocument();
    view = 0; // hidden: it says nothing about where the reader is
    resized();
    view = 300;
    resized();
    expect(screen.getByRole("button", { name: "Jump to latest" })).toBeInTheDocument();
    expect(scroller().scrollTop).toBe(500);

    view = 480;
    resized();
    expect(screen.queryByRole("button", { name: "Jump to latest" })).toBeNull();
    expect(scroller().scrollTop).toBe(1000);
  });

  it.each([
    ["alone", []],
    ["with a new row", [user("u2")]],
  ])("stays in view when an answered card folds, %s", (_, more) => {
    vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame", "performance"] });
    Element.prototype.scrollTo = vi.fn() as unknown as typeof Element.prototype.scrollTo;
    // Laid out small to start the fold, the transcript is shorter: the browser clamps the view.
    let answered = false;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(() => {
      if (answered) scroller().scrollTop = 700;
      return { height: answered ? 24 : 120, top: 0, bottom: 0 } as DOMRect;
    });
    const { rerender } = render(<Transcript {...props} items={[ask("pending")]} />);
    expect(scroller().scrollTop).toBe(1000);
    answered = true;
    rerender(<Transcript {...props} items={[ask("allowed"), ...more]} />);
    fireEvent.scroll(scroller());
    expect(screen.queryByRole("button", { name: "Jump to latest" })).toBeNull();
    height = 1300; // what the agent says next
    resized();
    // A new row glides into view: a few frames.
    for (let frames = 0; frames < 200; frames += 1) {
      act(() => {
        vi.advanceTimersToNextFrame();
        scroller().scrollTop = Math.min(scroller().scrollTop, height - view);
      });
    }
    expect(scroller().scrollTop).toBe(height - view);
  });

  it("is not watched any more once the transcript is gone", () => {
    const { unmount } = render(<Transcript {...props} items={[user("u1")]} />);
    expect(watching.size).toBe(1);
    unmount();
    expect(watching.size).toBe(0);
  });

  it("glides into view for a new row, and is there at once when motion is reduced", () => {
    vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame", "performance"] });
    Element.prototype.scrollTo = vi.fn() as unknown as typeof Element.prototype.scrollTo;
    // The browser keeps the position within what there is to scroll.
    const frame = () =>
      act(() => {
        vi.advanceTimersToNextFrame();
        scroller().scrollTop = Math.min(scroller().scrollTop, height - view);
      });
    motion(false);
    const { rerender } = render(<Transcript {...props} items={[user("u1")]} />);
    scroller().scrollTop = 800;
    height = 2000;
    rerender(<Transcript {...props} items={[user("u1"), user("u2")]} />);
    // Not there at once, and nearer with every frame.
    expect(scroller().scrollTop).toBe(800);
    frame();
    frame();
    const first = scroller().scrollTop;
    expect(first).toBeGreaterThan(800);
    expect(first).toBeLessThan(1800);
    // The agent writes on meanwhile: the glide is not cut short. It follows
    // what was written at once, and goes on to the new end.
    height = 2400;
    resized();
    expect(scroller().scrollTop).toBe(first + 400);
    for (let frames = 0; frames < 200; frames += 1) frame();
    expect(scroller().scrollTop).toBe(2200);

    motion(true);
    height = 2600;
    rerender(<Transcript {...props} items={[user("u1"), user("u2"), user("u3")]} />);
    expect(scroller().scrollTop).toBe(2600);
  });

  it("gives up a glide when the reader scrolls up", () => {
    vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame", "performance"] });
    Element.prototype.scrollTo = vi.fn() as unknown as typeof Element.prototype.scrollTo;
    motion(false);
    const { rerender } = render(<Transcript {...props} items={[user("u1")]} />);
    scroller().scrollTop = 800;
    height = 2000;
    rerender(<Transcript {...props} items={[user("u1"), user("u2")]} />);
    act(() => void vi.advanceTimersToNextFrame());
    act(() => void vi.advanceTimersToNextFrame());
    scrollTo(300);
    for (let frames = 0; frames < 20; frames += 1) act(() => void vi.advanceTimersToNextFrame());
    expect(scroller().scrollTop).toBe(300);
  });
});

describe("moved to another pane", () => {
  // The browser puts a scroller that is moved in the page back at its top.
  it("comes back to where the reader was", () => {
    const items = [user("u1")];
    const { rerender } = render(<Transcript {...props} paneId="a" items={items} />);
    scrollTo(900);
    scrollTo(300);
    scroller().scrollTop = 0;
    rerender(<Transcript {...props} paneId="b" items={items} />);
    expect(scroller().scrollTop).toBe(300);
  });

  it("comes back to the end when the reader was there", () => {
    const items = [user("u1")];
    const { rerender } = render(<Transcript {...props} paneId="a" items={items} />);
    scroller().scrollTop = 0;
    rerender(<Transcript {...props} paneId="b" items={items} />);
    expect(scroller().scrollTop).toBe(1000);
  });
});

describe("an answered request", () => {
  const card = () => document.querySelector(".ag-approval") as HTMLElement;
  beforeEach(() => {
    vi.useFakeTimers();
    // The card is 120 tall, the line it becomes 24.
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
      this: HTMLElement,
    ) {
      return { height: this.classList.contains("ag-done") ? 24 : 120 } as DOMRect;
    });
  });

  it("folds from the card's height to its one line, then takes the height it needs", () => {
    motion(false);
    const { rerender } = render(<Transcript {...props} items={[ask("pending")]} />);
    expect(card().style.height).toBe("");
    rerender(<Transcript {...props} items={[ask("allowed")]} />);
    expect(card().style.height).toBe("24px");
    expect(screen.getByText("Allowed")).toBeInTheDocument();
    act(() => void vi.runAllTimers());
    expect(card().style.height).toBe("");
  });

  it("does not move when motion is reduced, nor when it was answered before it was shown", () => {
    motion(true);
    const { rerender, unmount } = render(<Transcript {...props} items={[ask("pending")]} />);
    rerender(<Transcript {...props} items={[ask("denied")]} />);
    expect(card().style.height).toBe("");
    unmount();
    motion(false);
    render(<Transcript {...props} items={[ask("denied")]} />);
    expect(card().style.height).toBe("");
  });
});

describe("rows", () => {
  it("draws the rest when an item is of a kind this app does not know", () => {
    const unknown = { id: "x", at_ms: 0, type: "hologram" } as unknown as ChatItem;
    render(<Transcript {...props} items={[user("u1", "before"), unknown, user("u2", "after")]} />);
    expect(screen.getByText("before")).toBeInTheDocument();
    expect(screen.getByText("after")).toBeInTheDocument();
  });

  it("has a word for a call it does not know, and shows the tool when there is no target", () => {
    const strange = { ...ask("pending"), kind: "teleport", target: null } as unknown as ChatItem;
    render(<Transcript {...props} items={[strange]} />);
    const card = screen.getByRole("group", { name: "Claude wants to use a tool" });
    expect(card).toHaveTextContent("Bash");
  });

  it("says a turn failed when nothing says why", () => {
    const failed: ChatItem = {
      id: "r",
      at_ms: 0,
      type: "result",
      ok: false,
      interrupted: false,
      error: null,
      duration_ms: null,
    };
    render(<Transcript {...props} items={[user("u1"), failed]} />);
    expect(screen.getByRole("alert")).toHaveTextContent("The turn failed.");
  });

  it("writes how long a turn took", () => {
    expect([-5, 1400, 59_600, 3_599_000, 7_500_000].map(formatDuration)).toEqual([
      "0s",
      "1s",
      "1m 0s",
      "59m 59s",
      "2h 5m",
    ]);
  });
});
