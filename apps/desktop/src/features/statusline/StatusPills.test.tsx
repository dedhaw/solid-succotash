import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setDaemon } from "../../lib/daemon";
import { FakeSocket } from "../../test/sockets";
import type { Line, Reason, StatusLine } from "./api";
import { STORAGE_KEY } from "./layout";
import { StatusPills } from "./StatusPills";

const fetchMock = vi.fn();

function line(text: string, fg?: string): Line {
  const spans = [fg ? { text, fg } : { text }];
  return { text, spans, segments: [{ text, spans }] };
}

function status(texts: string[], more: Partial<StatusLine> = {}): StatusLine {
  return {
    reason: null,
    message: null,
    source: "user",
    text: texts.join("\n"),
    raw: texts.join("\n"),
    lines: texts.map((text) => line(text)),
    truncated: false,
    refresh_interval: null,
    ...more,
  };
}

const THREE = ["● ox", "Fable 5.2 │ ━━━━────── 42% │ $3.20", "Usage ━━──────── 18%"];

/** Every request gets `body` (a fresh Response each time: a body is read once). */
function answerWith(body: () => StatusLine) {
  fetchMock.mockImplementation(() => Promise.resolve(new Response(JSON.stringify(body()))));
}

/** A request the test settles by hand. */
function pending() {
  let settle: (value: Response) => void = () => {};
  fetchMock.mockImplementationOnce(
    () =>
      new Promise<Response>((resolve) => {
        settle = resolve;
      }),
  );
  return (body: StatusLine) => settle(new Response(JSON.stringify(body)));
}

async function tick(ms = 0) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

function bodies(): Record<string, unknown>[] {
  return fetchMock.mock.calls.map(
    (call) => JSON.parse((call[1] as RequestInit).body as string) as Record<string, unknown>,
  );
}

function pillTexts(): string[] {
  return Array.from(document.querySelectorAll(".sl-root > .sl-pill"), (pill) =>
    (pill.textContent ?? "").trim(),
  );
}

function setHidden(hidden: boolean) {
  Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });
  act(() => {
    document.dispatchEvent(new Event("visibilitychange"));
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal("WebSocket", FakeSocket);
  FakeSocket.opened = [];
  fetchMock.mockReset();
  setDaemon({ url: "http://host:1", token: "secret" });
});

afterEach(() => {
  Reflect.deleteProperty(document, "hidden");
  vi.useRealTimers();
});

describe("StatusPills: what is drawn", () => {
  it("draws one pill per line of the status line, each with a grip", async () => {
    answerWith(() => status(THREE));
    render(<StatusPills worktree="/w" />);
    expect(document.querySelector(".sl-root")).toBeNull();

    await tick();

    expect(pillTexts()).toEqual(THREE);
    expect(screen.getByRole("group", { name: "Status" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Move ox" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Move Fab" })).toBeInTheDocument();
    expect(document.querySelectorAll(".sl-root > .sl-pill .sl-grip i")).toHaveLength(18);
    expect(screen.queryByRole("button", { name: /more status/ })).toBeNull();
  });

  it("uses the script's colours and its own bar characters", async () => {
    const lines: Line[] = [
      {
        text: "● ox",
        spans: [
          { text: "●", fg: "green" },
          { text: " ox", fg: "#87af87", bold: true },
        ],
        segments: [],
      },
      line("Usage ━━──────── 18% │ $1"),
      { text: "x", spans: [{ text: "x", fg: "url(evil)" }], segments: [] },
    ];
    answerWith(() => status([], { lines }));
    render(<StatusPills worktree="/w" />);
    await tick();

    const [ox, usage, bad] = Array.from(
      document.querySelectorAll<HTMLElement>(".sl-root > .sl-pill .sl-text"),
    );
    const dot = ox?.children[0] as HTMLElement;
    expect(dot.style.color).toBe("var(--ansi-green, #3fa35a)");
    const name = ox?.children[1] as HTMLElement;
    expect(name.style.color).toBe("rgb(135, 175, 135)");
    expect(name.style.fontWeight).toBe("700");
    // Uncoloured bars and separators are drawn the prototype's way, from the printed characters.
    expect(usage?.querySelector(".sl-bar-on")?.textContent).toBe("━━");
    expect(usage?.querySelector(".sl-bar-off")?.textContent).toBe("────────");
    expect(usage?.querySelector(".sl-sep")?.textContent).toBe("│");
    expect(usage?.textContent).toBe("Usage ━━──────── 18% │ $1");
    // A colour that is not one is never used as CSS.
    expect(bad?.children[0]?.getAttribute("style") ?? null).toBeNull();
    expect(bad?.textContent).toBe("x");
  });

  it("draws the script's text styles, and swaps the colours of inverse text", async () => {
    const styled = (more: Partial<Line["spans"][number]>): Line => ({
      text: "x",
      spans: [{ text: "x", ...more }],
      segments: [],
    });
    answerWith(() =>
      status([], {
        lines: [
          styled({ dim: true, italic: true }),
          styled({ underline: true, strike: true }),
          styled({ fg: "#ff0000", bg: "#0000ff", inverse: true }),
          styled({ inverse: true }),
        ],
      }),
    );
    render(<StatusPills worktree="/w" />);
    await tick();

    const [faint, struck, swapped, plain] = Array.from(
      document.querySelectorAll<HTMLElement>(".sl-root > .sl-pill .sl-text > span"),
    ).map((span) => span.style);
    expect(faint).toMatchObject({ opacity: "0.6", fontStyle: "italic" });
    expect(struck?.textDecoration).toBe("underline line-through");
    expect(swapped?.color).toBe("rgb(0, 0, 255)");
    expect(swapped?.background).toBe("rgb(255, 0, 0)");
    // Inverse without colours of its own still stands out from the pill.
    expect(plain?.color).toBe("var(--bg-sunken)");
    expect(plain?.background.toLowerCase()).toBe("currentcolor");
  });

  it.each<Reason>(["not_configured", "disabled", "untrusted", "failed", "empty"])(
    "draws nothing at all for %s",
    async (reason) => {
      answerWith(() => status(reason === "failed" ? ["partial"] : [], { reason, message: "why" }));
      const { container } = render(<StatusPills worktree="/w" />);
      await tick();
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(container).toBeEmptyDOMElement();
    },
  );

  it("draws nothing when the daemon refuses the worktree", async () => {
    fetchMock.mockImplementation(() =>
      Promise.resolve(new Response(JSON.stringify({ code: "not_found" }), { status: 404 })),
    );
    const { container } = render(<StatusPills worktree="/nope" />);
    await tick();
    expect(container).toBeEmptyDOMElement();
  });
});

describe("StatusPills: fetching", () => {
  it("sends what it was given about the session", async () => {
    answerWith(() => status(THREE));
    render(
      <StatusPills
        worktree="/w"
        sessionId="ses-1"
        model={{ id: "claude-fable-5-2", display_name: "Fable 5.2" }}
        extra={{ cost: { total_cost_usd: 3.2 } }}
      />,
    );
    await tick();
    expect(bodies()).toEqual([
      {
        worktree: "/w",
        session_id: "ses-1",
        model: { id: "claude-fable-5-2", display_name: "Fable 5.2" },
        extra: { cost: { total_cost_usd: 3.2 } },
      },
    ]);
  });

  it("asks once without a refresh interval, and again every interval with one", async () => {
    answerWith(() => status(THREE));
    const { unmount } = render(<StatusPills worktree="/w" />);
    await tick();
    await tick(60_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    unmount();

    fetchMock.mockClear();
    let percent = 42;
    answerWith(() => status([`ctx ${percent}%`], { refresh_interval: 15 }));
    render(<StatusPills worktree="/w" />);
    await tick();
    expect(pillTexts()).toEqual(["ctx 42%"]);

    percent = 43;
    await tick(14_999);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await tick(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(pillTexts()).toEqual(["ctx 43%"]);
    await tick(15_000);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("updates a pill in place: the same element, new text", async () => {
    let percent = 42;
    answerWith(() => status(["● ox", `ctx ${percent}%`], { refresh_interval: 5 }));
    render(<StatusPills worktree="/w" />);
    await tick();
    const before = Array.from(document.querySelectorAll(".sl-root > .sl-pill"));

    percent = 57;
    await tick(5000);

    const after = Array.from(document.querySelectorAll(".sl-root > .sl-pill"));
    expect(pillTexts()).toEqual(["● ox", "ctx 57%"]);
    expect(after[0]).toBe(before[0]);
    expect(after[1]).toBe(before[1]);
  });

  it("never has two requests running, and keeps the old pills until the new answer", async () => {
    answerWith(() => status(["old"], { refresh_interval: 2 }));
    render(<StatusPills worktree="/w" />);
    await tick();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const settle = pending();
    await tick(2000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    // Slow command: focus and more time do not start another.
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await tick(10_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(pillTexts()).toEqual(["old"]);

    settle(status(["new"], { refresh_interval: 2 }));
    await tick();
    expect(pillTexts()).toEqual(["new"]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await tick(2000);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("refetches when the window is focused again, at most once a second", async () => {
    answerWith(() => status(THREE));
    render(<StatusPills worktree="/w" />);
    await tick();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    act(() => {
      window.dispatchEvent(new Event("focus"));
      window.dispatchEvent(new Event("focus"));
    });
    await tick(999);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await tick(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    await tick(5000);
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await tick();
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("does not run the command while the document is hidden, and catches up when shown", async () => {
    answerWith(() => status(["a"], { refresh_interval: 3 }));
    render(<StatusPills worktree="/w" />);
    await tick();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    setHidden(true);
    await tick(30_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    setHidden(false);
    await tick();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    // And the interval goes on from there.
    await tick(3000);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("does not fetch at all when mounted hidden, until shown", async () => {
    answerWith(() => status(THREE));
    setHidden(true);
    render(<StatusPills worktree="/w" />);
    await tick(5000);
    expect(fetchMock).not.toHaveBeenCalled();
    setHidden(false);
    await tick();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(pillTexts()).toEqual(THREE);
  });

  it("refetches when the session, model or extra data changes", async () => {
    answerWith(() => status(THREE));
    const { rerender } = render(<StatusPills worktree="/w" extra={{ cost: 1 }} />);
    await tick();
    // The same values in a new object are not a change.
    rerender(<StatusPills worktree="/w" extra={{ cost: 1 }} />);
    await tick(5000);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    rerender(<StatusPills worktree="/w" extra={{ cost: 2 }} sessionId="s2" />);
    await tick();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(bodies()[1]).toEqual({ worktree: "/w", session_id: "s2", extra: { cost: 2 } });
  });

  it("asks again with the newest data when it changes during a request", async () => {
    const settle = pending();
    answerWith(() => status(["second"]));
    const { rerender } = render(<StatusPills worktree="/w" extra={{ n: 1 }} />);
    await tick();
    rerender(<StatusPills worktree="/w" extra={{ n: 2 }} />);
    rerender(<StatusPills worktree="/w" extra={{ n: 3 }} />);
    await tick(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    settle(status(["first"]));
    await tick();
    expect(pillTexts()).toEqual(["first"]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await tick(800);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(bodies()[1]).toEqual({ worktree: "/w", extra: { n: 3 } });
    expect(pillTexts()).toEqual(["second"]);
  });

  it("switches worktree: cancels the old request, keeps the old pills until the answer", async () => {
    answerWith(() => status(["main"]));
    const { rerender } = render(<StatusPills worktree="/a" />);
    await tick();

    const settle = pending();
    rerender(<StatusPills worktree="/b" />);
    await tick();
    expect(bodies().map((body) => body.worktree)).toEqual(["/a", "/b"]);
    expect(pillTexts()).toEqual(["main"]);

    const signal = (fetchMock.mock.calls[1] as [string, RequestInit])[1].signal as AbortSignal;
    rerender(<StatusPills worktree="/c" />);
    expect(signal.aborted).toBe(true);
    settle(status(["late answer for b"]));
    await tick();
    expect(bodies().map((body) => body.worktree)).toEqual(["/a", "/b", "/c"]);
    expect(pillTexts()).toEqual(["main"]);
  });

  it("keeps the last good pills when the command times out, and drops them when it fails", async () => {
    let next = status(["good"], { refresh_interval: 2 });
    answerWith(() => next);
    const { container } = render(<StatusPills worktree="/w" />);
    await tick();
    expect(pillTexts()).toEqual(["good"]);

    next = status(["half"], { reason: "timed_out", refresh_interval: 2 });
    await tick(2000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(pillTexts()).toEqual(["good"]);

    next = status([], { reason: "failed", message: "exit 1", refresh_interval: 2 });
    await tick(2000);
    expect(container).toBeEmptyDOMElement();

    // It keeps asking, and comes back when the command works again.
    next = status(["back"], { refresh_interval: 2 });
    await tick(2000);
    expect(pillTexts()).toEqual(["back"]);
  });

  it("keeps the pills when the daemon cannot be reached", async () => {
    answerWith(() => status(["good"], { refresh_interval: 2 }));
    render(<StatusPills worktree="/w" />);
    await tick();
    fetchMock.mockImplementation(() => Promise.reject(new TypeError("network")));
    await tick(2000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(pillTexts()).toEqual(["good"]);
    await tick(2000);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("refetches when an agent in this worktree starts or finishes", async () => {
    answerWith(() => status(THREE));
    render(<StatusPills worktree="/w" />);
    await tick();
    const socket = FakeSocket.last;
    act(() => socket.accept());
    await tick(2000);
    const base = fetchMock.mock.calls.length;

    act(() => {
      socket.receive({ topic: "agents", kind: "item", payload: { worktree: "/w" }, ts_ms: 0 });
      socket.receive({ topic: "agents", kind: "finished", payload: { worktree: "/x" }, ts_ms: 0 });
    });
    await tick(2000);
    expect(fetchMock).toHaveBeenCalledTimes(base);

    act(() => {
      socket.receive({ topic: "agents", kind: "finished", payload: { worktree: "/w" }, ts_ms: 0 });
    });
    await tick();
    expect(fetchMock).toHaveBeenCalledTimes(base + 1);
  });

  it("knows its worktree with a slash at the end of the path", async () => {
    answerWith(() => status(THREE));
    render(<StatusPills worktree="/w" />);
    await tick();
    const socket = FakeSocket.last;
    act(() => socket.accept());
    await tick(2000);
    const base = fetchMock.mock.calls.length;

    act(() => {
      socket.receive({ topic: "agents", kind: "started", payload: { worktree: "/w/" }, ts_ms: 0 });
    });
    await tick();
    expect(fetchMock).toHaveBeenCalledTimes(base + 1);
  });

  it("stops when unmounted", async () => {
    answerWith(() => status(["a"], { refresh_interval: 1 }));
    const { unmount } = render(<StatusPills worktree="/w" />);
    await tick();
    unmount();
    await tick(10_000);
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await tick(2000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("StatusPills: overflow", () => {
  const SIX = ["● ox", "Fable 5.2 │ 42%", "Usage 18%", "git main", "ci passing", "node 22"];
  let lineWidth = 0;

  /** jsdom lays nothing out: every pill is 100px wide and the line is `lineWidth`. */
  beforeEach(() => {
    lineWidth = 0;
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(function (
      this: HTMLElement,
    ) {
      return this.classList.contains("sl-pill") ? 100 : 0;
    });
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (
      this: HTMLElement,
    ) {
      return this.classList.contains("sl-root") ? lineWidth : 0;
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function circles(): string[] {
    return Array.from(
      document.querySelectorAll(".sl-stack .sl-circle"),
      (c) => c.textContent ?? "",
    );
  }

  it("stacks what does not fit as circles with a final +N", async () => {
    // Three pills (300 + 2 gaps) + gap + three circles (68) = 386.
    lineWidth = 386;
    answerWith(() => status(SIX));
    render(<StatusPills worktree="/w" />);
    await tick();

    expect(pillTexts()).toEqual(SIX.slice(0, 3));
    expect(circles()).toEqual(["git", "ci", "+1"]);
    expect(screen.getByRole("button", { name: "3 more status items" })).toHaveAttribute(
      "aria-expanded",
      "false",
    );
    expect(document.querySelector('.sl-circle[data-line="3"]')).toHaveAttribute(
      "title",
      "git main",
    );
  });

  it("shows everything when it fits and one pill however narrow the line", async () => {
    lineWidth = 2000;
    answerWith(() => status(SIX));
    const { unmount } = render(<StatusPills worktree="/w" />);
    await tick();
    expect(pillTexts()).toEqual(SIX);
    expect(document.querySelector(".sl-stack")).toBeNull();
    unmount();

    lineWidth = 40;
    render(<StatusPills worktree="/w" />);
    await tick();
    expect(pillTexts()).toEqual(SIX.slice(0, 1));
    expect(circles()).toEqual(["Fab", "Usa", "+3"]);
  });

  it("opens the stack to show every pill, and closes it again", async () => {
    lineWidth = 386;
    answerWith(() => status(SIX));
    render(<StatusPills worktree="/w" />);
    await tick();

    fireEvent.click(screen.getByRole("button", { name: "3 more status items" }));
    expect(pillTexts()).toEqual(SIX);
    expect(document.querySelector(".sl-root")).toHaveAttribute("data-expanded", "true");
    const less = screen.getByRole("button", { name: "Show fewer status items" });
    expect(less).toHaveAttribute("aria-expanded", "true");

    fireEvent.click(less);
    expect(pillTexts()).toEqual(SIX.slice(0, 3));
    expect(document.querySelector(".sl-root")).toHaveAttribute("data-expanded", "false");
  });

  it("uses the remembered limit when it is lower than what fits", async () => {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ order: [], shown: 2 }));
    lineWidth = 2000;
    answerWith(() => status(SIX));
    render(<StatusPills worktree="/w" />);
    await tick();
    expect(pillTexts()).toEqual(SIX.slice(0, 2));
    expect(circles()).toEqual(["Usa", "git", "+2"]);
  });

  describe("when the line changes width", () => {
    let resized: () => void;

    beforeEach(() => {
      vi.stubGlobal(
        "ResizeObserver",
        class {
          constructor(callback: () => void) {
            resized = callback;
          }
          observe() {}
          disconnect() {}
        },
      );
    });

    it("fits the pills to it again", async () => {
      lineWidth = 2000;
      answerWith(() => status(SIX));
      render(<StatusPills worktree="/w" />);
      await tick();
      expect(pillTexts()).toEqual(SIX);

      lineWidth = 386;
      act(() => resized());
      expect(pillTexts()).toEqual(SIX.slice(0, 3));
      expect(circles()).toEqual(["git", "ci", "+1"]);
    });

    it("waits for the end of a drag to do so", async () => {
      lineWidth = 2000;
      answerWith(() => status(SIX));
      render(<StatusPills worktree="/w" />);
      await tick();
      const grip = screen.getByRole("button", { name: "Move ox" });
      fireEvent.pointerDown(grip, { button: 0, pointerId: 1, clientX: 8, clientY: 12 });

      lineWidth = 386;
      act(() => resized());
      expect(pillTexts()).toEqual(SIX);

      fireEvent.pointerUp(grip, { pointerId: 1, clientX: 8, clientY: 12 });
      expect(pillTexts()).toEqual(SIX.slice(0, 3));
    });
  });

  describe("dragging onto and out of the stack", () => {
    const stack = () => document.querySelector(".sl-stack") as HTMLElement;
    const circle = (line: number) =>
      document.querySelector(`.sl-circle[data-line="${line}"]`) as HTMLElement;
    const saved = () => JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "null");

    /** The pills side by side, 100px each with a 6px gap, then the stack, 24px high. */
    beforeEach(() => {
      vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
        this: HTMLElement,
      ) {
        const shown = Array.from(document.querySelectorAll(".sl-root > .sl-pill"));
        const at = shown.indexOf(this);
        const isStack = this.classList.contains("sl-stack");
        const left = isStack ? shown.length * 106 : Math.max(0, at) * 106;
        const width = isStack ? 68 : at < 0 ? 0 : 100;
        return { left, right: left + width, top: 0, bottom: 24, width, height: 24 } as DOMRect;
      });
      lineWidth = 2000;
    });

    async function show(shown: number) {
      localStorage.setItem(STORAGE_KEY, JSON.stringify({ order: [], shown }));
      answerWith(() => status(SIX));
      render(<StatusPills worktree="/w" />);
      await tick();
      expect(pillTexts()).toEqual(SIX.slice(0, shown));
    }

    it("hides a pill dropped on the stack, as its first circle, and remembers", async () => {
      await show(3);
      const grip = screen.getByRole("button", { name: "Move ox" });
      fireEvent.pointerDown(grip, { button: 0, pointerId: 1, clientX: 8, clientY: 12 });
      fireEvent.pointerMove(grip, { pointerId: 1, clientX: 330, clientY: 12 });
      expect(stack()).toHaveClass("sl-drop");
      fireEvent.pointerUp(grip, { pointerId: 1, clientX: 330, clientY: 12 });

      expect(stack()).not.toHaveClass("sl-drop");
      expect(pillTexts()).toEqual([SIX[1], SIX[2]]);
      expect(circles()).toEqual(["ox", "git", "+2"]);
      expect(saved()).toEqual({ order: [1, 2, 0, 3, 4, 5], shown: 2 });
    });

    it("keeps a pill that only passed over the stack, or whose drag was cancelled there", async () => {
      await show(3);
      const grip = screen.getByRole("button", { name: "Move Usa" });
      fireEvent.pointerDown(grip, { button: 0, pointerId: 1, clientX: 220, clientY: 12 });
      fireEvent.pointerMove(grip, { pointerId: 1, clientX: 330, clientY: 12 });
      expect(stack()).toHaveClass("sl-drop");
      fireEvent.pointerMove(grip, { pointerId: 1, clientX: 270, clientY: 12 });
      expect(stack()).not.toHaveClass("sl-drop");
      fireEvent.pointerUp(grip, { pointerId: 1, clientX: 270, clientY: 12 });
      expect(pillTexts()).toEqual(SIX.slice(0, 3));

      fireEvent.pointerDown(grip, { button: 0, pointerId: 2, clientX: 220, clientY: 12 });
      fireEvent.pointerMove(grip, { pointerId: 2, clientX: 330, clientY: 12 });
      fireEvent.pointerCancel(grip, { pointerId: 2 });
      expect(pillTexts()).toEqual(SIX.slice(0, 3));
      expect(stack()).not.toHaveClass("sl-drop");
      expect(saved()).toEqual({ order: [], shown: 3 });
    });

    it("never hides the last pill", async () => {
      await show(1);
      const grip = screen.getByRole("button", { name: "Move ox" });
      fireEvent.pointerDown(grip, { button: 0, pointerId: 1, clientX: 8, clientY: 12 });
      fireEvent.pointerMove(grip, { pointerId: 1, clientX: 120, clientY: 12 });
      expect(stack()).not.toHaveClass("sl-drop");
      fireEvent.pointerUp(grip, { pointerId: 1, clientX: 120, clientY: 12 });
      expect(pillTexts()).toEqual([SIX[0]]);
    });

    it("shows a circle dragged out of the stack where it was dropped", async () => {
      await show(2);
      const git = circle(3);
      fireEvent.pointerDown(git, { button: 0, pointerId: 1, clientX: 240, clientY: 12 });
      // Within a click's wobble it is not a drag yet.
      fireEvent.pointerMove(git, { pointerId: 1, clientX: 238, clientY: 12 });
      expect(git).not.toHaveClass("sl-dragging");
      fireEvent.pointerMove(git, { pointerId: 1, clientX: 110, clientY: 14 });
      expect(git).toHaveClass("sl-dragging");
      expect(git.style.transform).toBe("translate(-130px, 2px)");
      fireEvent.pointerUp(git, { pointerId: 1, clientX: 110, clientY: 14 });

      // Past the middle of the first pill, short of the second's: between the two.
      expect(pillTexts()).toEqual([SIX[0], SIX[3], SIX[1]]);
      expect(circles()).toEqual(["Usa", "ci", "+1"]);
      expect(saved()).toEqual({ order: [0, 3, 1, 2, 4, 5], shown: 3 });

      // The click the browser sends after the release does not open the stack; the next does.
      fireEvent.click(stack());
      expect(stack()).toHaveAttribute("aria-expanded", "false");
      fireEvent.click(stack());
      expect(stack()).toHaveAttribute("aria-expanded", "true");
    });

    it("puts a circle back that is dropped in the stack or whose drag is cancelled", async () => {
      await show(2);
      const git = circle(3);
      for (const end of [
        () => fireEvent.pointerUp(git, { pointerId: 1, clientX: 250, clientY: 12 }),
        () => fireEvent.pointerCancel(git, { pointerId: 1, clientX: 10, clientY: 12 }),
      ]) {
        fireEvent.pointerDown(git, { button: 0, pointerId: 1, clientX: 240, clientY: 12 });
        fireEvent.pointerMove(git, { pointerId: 1, clientX: 250, clientY: 12 });
        expect(git).toHaveClass("sl-dragging");
        end();
        expect(git).not.toHaveClass("sl-dragging");
        expect(git.style.transform).toBe("");
        expect(pillTexts()).toEqual(SIX.slice(0, 2));
      }
      expect(saved()).toEqual({ order: [], shown: 2 });
      // No click came after the cancelled drag: a later one opens the stack as usual.
      await tick();
      fireEvent.click(stack());
      expect(stack()).toHaveAttribute("aria-expanded", "true");
    });

    it("drags neither the +N circle nor with another mouse button", async () => {
      await show(2);
      const more = stack().querySelector(".sl-circle:last-child") as HTMLElement;
      expect(more).toHaveTextContent("+2");
      for (const [target, button] of [
        [more, 0],
        [circle(3), 2],
      ] as const) {
        fireEvent.pointerDown(target, { button, pointerId: 1, clientX: 240, clientY: 12 });
        fireEvent.pointerMove(target, { pointerId: 1, clientX: 20, clientY: 12 });
        fireEvent.pointerUp(target, { pointerId: 1, clientX: 20, clientY: 12 });
        expect(target.style.transform).toBe("");
      }
      expect(pillTexts()).toEqual(SIX.slice(0, 2));
    });
  });
});

describe("StatusPills: reordering", () => {
  it("shows the new order on every line of pills in the window", async () => {
    answerWith(() => status(THREE));
    render(
      <>
        <StatusPills worktree="/w" />
        <StatusPills worktree="/w" />
      </>,
    );
    await tick();
    const [first, second] = screen.getAllByRole("group", { name: "Status" });
    const texts = (group?: HTMLElement) =>
      Array.from(group?.querySelectorAll(":scope > .sl-pill") ?? [], (pill) => pill.textContent);

    const grip = within(first as HTMLElement).getByRole("button", { name: "Move ox" });
    fireEvent.keyDown(grip, { key: "ArrowRight" });
    await tick();
    expect(texts(first)).toEqual([THREE[1], THREE[0], THREE[2]]);
    expect(texts(second)).toEqual([THREE[1], THREE[0], THREE[2]]);
  });

  describe("the slide to the new place", () => {
    const slide = vi.fn();

    beforeEach(() => {
      slide.mockReset();
      // jsdom has no animations and lays nothing out: 106px from one pill to the next.
      Object.defineProperty(HTMLElement.prototype, "animate", {
        configurable: true,
        value: function (this: HTMLElement, frames: Keyframe[]) {
          slide(this.textContent?.trim(), frames[0]?.transform);
        },
      });
      vi.spyOn(HTMLElement.prototype, "offsetLeft", "get").mockImplementation(function (
        this: HTMLElement,
      ) {
        const pills = Array.from(document.querySelectorAll(".sl-root > .sl-pill"));
        return Math.max(0, pills.indexOf(this)) * 106;
      });
    });

    afterEach(() => {
      Reflect.deleteProperty(HTMLElement.prototype, "animate");
    });

    async function moveFirstRight() {
      answerWith(() => status(THREE));
      render(<StatusPills worktree="/w" />);
      await tick();
      fireEvent.keyDown(screen.getByRole("button", { name: "Move ox" }), { key: "ArrowRight" });
      expect(pillTexts()).toEqual([THREE[1], THREE[0], THREE[2]]);
    }

    it("starts each pill that moved from where it stood", async () => {
      await moveFirstRight();
      expect(Object.fromEntries(slide.mock.calls)).toEqual({
        [THREE[0] as string]: "translate(-106px,0px)",
        [THREE[1] as string]: "translate(106px,0px)",
      });
    });

    it("is left out when the system asks for less motion", async () => {
      vi.stubGlobal("matchMedia", () => ({ matches: true }));
      await moveFirstRight();
      expect(slide).not.toHaveBeenCalled();
    });
  });

  it("forgets a drag whose pills went away", async () => {
    answerWith(() => status(THREE));
    const { unmount } = render(<StatusPills worktree="/w" />);
    await tick();
    const grip = screen.getByRole("button", { name: "Move ox" });
    fireEvent.pointerDown(grip, { button: 0, pointerId: 1, clientX: 8, clientY: 12 });
    const pill = grip.parentElement as HTMLElement;
    unmount();
    fireEvent.pointerMove(document.body, { pointerId: 1, clientX: 170, clientY: 12 });
    fireEvent.pointerUp(document.body, { pointerId: 1, clientX: 170, clientY: 12 });
    expect(pill.style.transform).toBe("");
    expect(localStorage.getItem(STORAGE_KEY)).toBeNull();
  });

  it("moves a pill with the arrow keys on its grip, keeps focus, and remembers", async () => {
    answerWith(() => status(THREE));
    const { unmount } = render(<StatusPills worktree="/w" />);
    await tick();

    const grip = screen.getByRole("button", { name: "Move ox" });
    grip.focus();
    fireEvent.keyDown(grip, { key: "ArrowRight" });
    expect(pillTexts()).toEqual([THREE[1], THREE[0], THREE[2]]);
    expect(screen.getByRole("button", { name: "Move ox" })).toHaveFocus();
    fireEvent.keyDown(screen.getByRole("button", { name: "Move ox" }), { key: "ArrowRight" });
    expect(pillTexts()).toEqual([THREE[1], THREE[2], THREE[0]]);
    // The end of the line: nothing further.
    fireEvent.keyDown(screen.getByRole("button", { name: "Move ox" }), { key: "ArrowRight" });
    expect(pillTexts()).toEqual([THREE[1], THREE[2], THREE[0]]);
    fireEvent.keyDown(screen.getByRole("button", { name: "Move Usa" }), { key: "ArrowLeft" });
    expect(pillTexts()).toEqual([THREE[2], THREE[1], THREE[0]]);

    expect(JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "")).toEqual({
      order: [2, 1, 0],
      shown: null,
    });

    // A new view, and different text on every line: the order is by line.
    unmount();
    answerWith(() => status(["● ox rec", "Opus 5.5 │ 7%", "Usage 90%"]));
    render(<StatusPills worktree="/other" />);
    await tick();
    expect(pillTexts()).toEqual(["Usage 90%", "Opus 5.5 │ 7%", "● ox rec"]);
  });

  it("reorders by dragging a grip past the middle of its neighbour", async () => {
    answerWith(() => status(THREE));
    render(<StatusPills worktree="/w" />);
    await tick();

    // Lay the three pills out side by side, 100px each with a 6px gap.
    const rect = (left: number): DOMRect =>
      ({ left, right: left + 100, top: 0, bottom: 24, width: 100, height: 24 }) as DOMRect;
    const place = () => {
      Array.from(document.querySelectorAll<HTMLElement>(".sl-root > .sl-pill")).forEach(
        (pill, at) => {
          pill.getBoundingClientRect = () => rect(at * 106);
        },
      );
    };
    place();

    const grip = screen.getByRole("button", { name: "Move ox" });
    const pill = grip.parentElement as HTMLElement;
    fireEvent.pointerDown(grip, { button: 0, pointerId: 1, clientX: 8, clientY: 12 });
    expect(pill).toHaveClass("sl-dragging");

    // Into the neighbour but short of its middle: nothing trades places yet.
    fireEvent.pointerMove(grip, { pointerId: 1, clientX: 130, clientY: 12 });
    expect(pillTexts()).toEqual(THREE);
    expect(pill.style.transform).toContain("translate(");
    // Past the middle: they trade.
    fireEvent.pointerMove(grip, { pointerId: 1, clientX: 170, clientY: 12 });
    expect(pillTexts()).toEqual([THREE[1], THREE[0], THREE[2]]);
    expect(localStorage.getItem(STORAGE_KEY)).toBeNull();

    fireEvent.pointerUp(grip, { pointerId: 1, clientX: 170, clientY: 12 });
    expect(pill).not.toHaveClass("sl-dragging");
    expect(pill.style.transform).toBe("");
    expect(pillTexts()).toEqual([THREE[1], THREE[0], THREE[2]]);
    expect(JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "")).toEqual({
      order: [1, 0, 2],
      shown: null,
    });
  });

  it("ends the drag when the release lands somewhere else", async () => {
    // Trading places moves the pill in the document, which ends the grip's
    // pointer capture: the browser then sends the release to whatever is there.
    answerWith(() => status(THREE));
    render(<StatusPills worktree="/w" />);
    await tick();
    const rect = (left: number): DOMRect =>
      ({ left, right: left + 100, top: 0, bottom: 24, width: 100, height: 24 }) as DOMRect;
    Array.from(document.querySelectorAll<HTMLElement>(".sl-root > .sl-pill")).forEach(
      (pill, at) => {
        pill.getBoundingClientRect = () => rect(at * 106);
      },
    );

    const grip = screen.getByRole("button", { name: "Move ox" });
    const pill = grip.parentElement as HTMLElement;
    fireEvent.pointerDown(grip, { button: 0, pointerId: 1, clientX: 8, clientY: 12 });
    fireEvent.pointerMove(document.body, { pointerId: 1, clientX: 170, clientY: 12 });
    expect(pillTexts()).toEqual([THREE[1], THREE[0], THREE[2]]);
    fireEvent.pointerUp(document.body, { pointerId: 1, clientX: 170, clientY: 12 });

    expect(pill).not.toHaveClass("sl-dragging");
    expect(JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "")).toEqual({
      order: [1, 0, 2],
      shown: null,
    });
    // Nothing is left listening: a later move does not drag it again.
    fireEvent.pointerMove(document.body, { pointerId: 1, clientX: 8, clientY: 12 });
    expect(pill.style.transform).toBe("");
  });

  it("puts a cancelled drag back where it started", async () => {
    answerWith(() => status(THREE));
    render(<StatusPills worktree="/w" />);
    await tick();
    const rect = (left: number): DOMRect =>
      ({ left, right: left + 100, top: 0, bottom: 24, width: 100, height: 24 }) as DOMRect;
    Array.from(document.querySelectorAll<HTMLElement>(".sl-root > .sl-pill")).forEach(
      (pill, at) => {
        pill.getBoundingClientRect = () => rect(at * 106);
      },
    );

    const grip = screen.getByRole("button", { name: "Move ox" });
    fireEvent.pointerDown(grip, { button: 0, pointerId: 1, clientX: 8, clientY: 12 });
    fireEvent.pointerMove(grip, { pointerId: 1, clientX: 170, clientY: 12 });
    expect(pillTexts()).toEqual([THREE[1], THREE[0], THREE[2]]);
    fireEvent.pointerCancel(grip, { pointerId: 1 });

    expect(pillTexts()).toEqual(THREE);
    expect(localStorage.getItem(STORAGE_KEY)).toBeNull();
  });
});
