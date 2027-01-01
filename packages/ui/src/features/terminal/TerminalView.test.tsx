import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { type Ref, useImperativeHandle } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useOverlays } from "../../app/overlays";
import { useShell } from "../../app/store";
import { setDaemon } from "../../lib/daemon";
import { dialAgain, onStreamClosed, subscribe } from "../../lib/events";
import { TOUCH_QUERY } from "../../lib/touch";
import { TerminalView } from "./TerminalView";
import type { XtermHandle, XtermProps } from "./Xterm";

/** What the mocked xterm was told to do, and the callbacks it was given. */
const xterm = vi.hoisted(() => ({
  calls: [] as string[],
  props: null as null | Pick<XtermProps, "onInput" | "onResize" | "onLink">,
  applicationCursor: false,
  /** What the terminal says its size is; null while it was never laid out. */
  size: { cols: 100, rows: 30 } as { cols: number; rows: number } | null,
}));

vi.mock("./Xterm", () => ({
  Xterm: ({ ref, label, onInput, onResize, onLink }: XtermProps) => {
    xterm.props = { onInput, onResize, onLink };
    useImperativeHandle(
      ref as Ref<XtermHandle>,
      () => ({
        write: (data) =>
          xterm.calls.push(
            `write:${typeof data === "string" ? data : new TextDecoder().decode(data)}`,
          ),
        replay: (data) => xterm.calls.push(`replay:${new TextDecoder().decode(data)}`),
        reset: () => xterm.calls.push("reset"),
        focus: () => xterm.calls.push("focus"),
        paste: (text) => xterm.calls.push(`paste:${text}`),
        type: (keys) => xterm.props?.onInput(new TextEncoder().encode(keys)),
        copy: async () => xterm.calls.push("copy") > 0,
        applicationCursor: () => xterm.applicationCursor,
        fit: () => xterm.calls.push("fit"),
        size: () => xterm.size,
      }),
      [],
    );
    return <textarea data-testid="xterm" aria-label={label} readOnly />;
  },
}));

/** The daemon keeping a dropped file: it answers with where the file is there. */
const kept = vi.hoisted(() => ({ fail: null as Error | null }));
vi.mock("../../lib/drops", async (original) => ({
  ...(await original<typeof import("../../lib/drops")>()),
  keepFiles: async (files: File[]) => {
    if (kept.fail) throw kept.fail;
    return files.map((file) => ({
      path: `/data/drops/1/${file.name}`,
      name: file.name,
      size: file.size,
    }));
  },
}));

/** What a browser hands over for dragged or pasted files. */
function transfer(files: File[], text = "") {
  return {
    files,
    types: files.length ? ["Files"] : ["text/plain"],
    items: [],
    getData: () => text,
  };
}

class FakeSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static instances: FakeSocket[] = [];
  readyState = 0;
  binaryType = "blob";
  sent: (string | Uint8Array)[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((message: { data: unknown }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;

  constructor(readonly url: string) {
    FakeSocket.instances.push(this);
  }

  send(data: string | Uint8Array) {
    this.sent.push(data);
  }

  close() {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.onclose?.();
  }

  // What the daemon does:
  accept() {
    this.readyState = FakeSocket.OPEN;
    act(() => this.onopen?.());
  }

  output(text: string) {
    act(() => this.onmessage?.({ data: new TextEncoder().encode(text).buffer }));
  }

  message(json: unknown) {
    act(() => this.onmessage?.({ data: JSON.stringify(json) }));
  }

  drop() {
    act(() => this.close());
  }
}

function socket(index = 0): FakeSocket {
  const found = FakeSocket.instances[index];
  if (!found) throw new Error(`no WebSocket #${index} was opened`);
  return found;
}

beforeEach(() => {
  localStorage.clear();
  FakeSocket.instances = [];
  xterm.calls = [];
  xterm.props = null;
  xterm.size = { cols: 100, rows: 30 };
  xterm.applicationCursor = false;
  vi.stubGlobal("WebSocket", FakeSocket);
  setDaemon({ url: "http://127.0.0.1:9", token: "tok" });
});

afterEach(() => {
  vi.useRealTimers();
});

describe("what is typed without a connection, on a phone", () => {
  const type = (text: string) => act(() => xterm.props?.onInput(new TextEncoder().encode(text)));
  const typedInto = (index: number) =>
    socket(index)
      .sent.filter((data) => typeof data !== "string")
      .map((data) => new TextDecoder().decode(data as Uint8Array));
  /** A terminal whose connection dropped, with `keys` typed since, and is open again. */
  const back = (keys: string[]) => {
    vi.useFakeTimers();
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: query === TOUCH_QUERY }));
    render(<TerminalView id="t1" title="zsh" active={false} />);
    socket().accept();
    socket().message({ type: "attached", process: "first" });
    socket().output("$ ");
    socket().drop();
    for (const key of keys) type(key);
    act(() => vi.advanceTimersByTime(2000));
    socket(1).accept();
  };
  const notSent = () =>
    useOverlays.getState().toasts.filter(({ text }) => /was not sent/.test(text));

  beforeEach(() => useOverlays.setState({ toasts: [] }));
  afterEach(() => vi.unstubAllGlobals());

  it("goes to the process it was typed for", () => {
    back(["l", "s", "\r"]);
    socket(1).message({ type: "attached", process: "first" });
    expect(typedInto(1)).toEqual(["l", "s", "\r"]);
    expect(notSent()).toHaveLength(0);
  });

  it("never goes to another process, however long the daemon takes to say so", () => {
    back(["rm x", "\r"]);
    act(() => vi.advanceTimersByTime(3000));
    expect(typedInto(1)).toEqual([]);
    socket(1).message({ type: "attached", process: "second" });
    socket(1).output("$ ");
    expect(typedInto(1)).toEqual([]);
    expect(notSent()).toHaveLength(1);
    type("a");
    expect(typedInto(1)).toEqual(["a"]);
  });

  it("is thrown away, and said to be, with a daemon that does not name the process", () => {
    back(["rm x", "\r"]);
    socket(1).output("$ ");
    act(() => vi.advanceTimersByTime(5000));
    expect(typedInto(1)).toEqual([]);
    expect(notSent()).toHaveLength(1);
    type("a");
    expect(typedInto(1)).toEqual(["a"]);
  });

  it("does not count the focus xterm reports as typing", () => {
    back(["\x1b[O", "\x1b[I"]);
    socket(1).message({ type: "attached", process: "second" });
    expect(typedInto(1)).toEqual([]);
    expect(notSent()).toHaveLength(0);
  });
});

describe("the key row", () => {
  const touch = () =>
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: query === TOUCH_QUERY }));
  const type = (text: string) => act(() => xterm.props?.onInput(new TextEncoder().encode(text)));
  const press = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
  /** What reached the process, without the size sent on connect. */
  const sent = () =>
    socket()
      .sent.filter((data) => typeof data !== "string")
      .map((data) => new TextDecoder().decode(data as Uint8Array));

  afterEach(() => vi.unstubAllGlobals());

  it("is only there on a touch screen", () => {
    render(<TerminalView id="t1" title="zsh" active={false} />);
    expect(screen.queryByRole("button", { name: "Esc" })).toBeNull();
  });

  it("holds Ctrl for one key, typed or in the row", () => {
    touch();
    render(<TerminalView id="t1" title="zsh" active={false} />);
    socket().accept();

    press("Ctrl");
    expect(screen.getByRole("button", { name: "Ctrl" })).toHaveAttribute("aria-pressed", "true");
    type("c");
    type("c");
    expect(sent()).toEqual(["\x03", "c"]);
    expect(screen.getByRole("button", { name: "Ctrl" })).toHaveAttribute("aria-pressed", "false");

    press("Ctrl");
    press("Left");
    press("Left");
    expect(sent().slice(2)).toEqual(["\x1b[1;5D", "\x1b[D"]);
  });

  it("asks the terminal which arrow keys the program wants", () => {
    touch();
    xterm.applicationCursor = true;
    render(<TerminalView id="t1" title="zsh" active={false} />);
    socket().accept();
    press("Up");
    press("Esc");
    expect(sent()).toEqual(["\x1bOA", "\x1b"]);
  });

  it("keeps what is typed without a connection, in order, for a minute", () => {
    vi.useFakeTimers();
    touch();
    render(<TerminalView id="t1" title="zsh" active={false} />);
    socket().accept();
    const attached = { type: "attached", process: "one" };
    socket().message(attached);
    socket().output("$ ");
    /** The connection drops, "ls" and Return are typed, and it is back after `ms`. */
    const typeThrough = (next: number, ms: number) => {
      socket(next - 1).drop();
      type("ls");
      type("\r");
      act(() => vi.advanceTimersByTime(ms));
      socket(next).accept();
      type("after");
      socket(next).message(attached);
      socket(next).output("$ ");
      return socket(next)
        .sent.filter((data) => typeof data !== "string")
        .map((data) => new TextDecoder().decode(data as Uint8Array));
    };
    expect(typeThrough(1, 2000)).toEqual(["ls", "\r", "after"]);
    useOverlays.setState({ toasts: [] });
    expect(typeThrough(2, 61_000)).toEqual([]);
    expect(useOverlays.getState().toasts.map((toast) => toast.text)).toEqual([
      "What you typed without a connection was not sent",
    ]);
  });

  it("does not wait for a replay of a program that has printed nothing", () => {
    vi.useFakeTimers();
    touch();
    render(<TerminalView id="t1" title="cat" active={false} />);
    type("a");
    socket().accept();
    socket().message({ type: "attached", process: "one" });
    type("b");
    expect(sent()).toEqual(["a", "b"]);
  });

  it("leaves the focus in the terminal, so the keyboard stays", () => {
    touch();
    render(<TerminalView id="t1" title="zsh" active={false} />);
    expect(fireEvent.mouseDown(screen.getByRole("button", { name: "Up" }))).toBe(false);
  });
});

describe("TerminalView", () => {
  it("keeps nothing typed without a connection where there is a real keyboard", () => {
    render(<TerminalView id="t1" title="zsh" active={false} />);
    act(() => xterm.props?.onInput(new TextEncoder().encode("ls\r")));
    socket().accept();
    socket().output("$ ");
    expect(socket().sent.filter((data) => typeof data !== "string")).toEqual([]);
  });

  it("attaches to its terminal with the token and replays what the daemon sends", () => {
    render(<TerminalView id="t 1" title="zsh" active={false} />);
    expect(screen.getByLabelText("Terminal: zsh")).toBeInTheDocument();
    expect(socket().url).toBe("ws://127.0.0.1:9/api/terminal/t%201/ws?token=tok");
    expect(socket().binaryType).toBe("arraybuffer");

    socket().accept();
    socket().output("hello ");
    socket().output("world");
    // Reset first: a connection always starts with a full replay.
    expect(xterm.calls).toEqual(["reset", "write:hello ", "write:world"]);
  });

  it("tells the daemon its size on connect and whenever it changes", () => {
    render(<TerminalView id="t1" title="zsh" active={false} />);
    // Not connected yet: nothing to send to.
    act(() => xterm.props?.onResize(80, 24));
    expect(socket().sent).toEqual([]);

    socket().accept();
    act(() => xterm.props?.onResize(132, 50));
    act(() => xterm.props?.onResize(0, 0));
    expect(socket().sent).toEqual([
      JSON.stringify({ type: "resize", cols: 100, rows: 30 }),
      JSON.stringify({ type: "resize", cols: 132, rows: 50 }),
    ]);
  });

  it("sends no size for a terminal that has never been laid out, then its real one", () => {
    // A tab in the background, mounted but hidden: it has no size of its own.
    xterm.size = null;
    render(<TerminalView id="t1" title="zsh" active={false} />);
    socket().accept();
    // Nothing made up (xterm's 80 x 24 placeholder) is forced on the process,
    // which another window may be showing at its real size.
    expect(socket().sent).toEqual([]);

    // The tab is shown: the terminal reports the size it really has.
    act(() => xterm.props?.onResize(118, 37));
    expect(socket().sent).toEqual([JSON.stringify({ type: "resize", cols: 118, rows: 37 })]);
  });

  it("starts the screen over when the daemon says it fell behind", () => {
    render(<TerminalView id="t1" title="zsh" active={false} />);
    socket().accept();
    socket().output("line 1\r\nline 2\r\n");
    // Too much was printed for this client to be sent all of it. The daemon
    // sends the scrollback again rather than leave a hole in the output.
    socket().message({ type: "reset" });
    socket().output("line 9\r\nline 10\r\n");
    expect(xterm.calls).toEqual([
      "reset",
      "write:line 1\r\nline 2\r\n",
      "reset",
      "replay:line 9\r\nline 10\r\n",
    ]);

    // Still the same connection, still taking input.
    const typed = new TextEncoder().encode("q");
    act(() => xterm.props?.onInput(typed));
    expect(socket().sent.at(-1)).toEqual(typed);
  });

  it("does not show the exit code of the user's own shell", () => {
    render(<TerminalView id="t1" title="zsh" active={false} shell />);
    socket().accept();
    // A plain `exit` in a fresh macOS shell reports status 1.
    socket().message({ type: "exit", exit_code: 1 });
    expect(xterm.calls.at(-1)).toContain("[Shell ended.]");
    expect(xterm.calls.at(-1)).not.toContain("code 1");
  });

  it("sends what the user types as bytes, until the process has ended", () => {
    render(<TerminalView id="t1" title="zsh" active={false} />);
    socket().accept();
    const typed = new TextEncoder().encode("ls\r");
    act(() => xterm.props?.onInput(typed));
    expect(socket().sent.slice(1)).toEqual([typed]);

    socket().message({ type: "exit", exit_code: 3 });
    expect(xterm.calls.at(-1)).toContain("Process exited with code 3.");
    act(() => xterm.props?.onInput(typed));
    expect(socket().sent).toHaveLength(2);
  });

  it("says a killed process ended, and ignores messages it does not understand", () => {
    render(<TerminalView id="t1" title="zsh" active={false} />);
    socket().accept();
    socket().message({ type: "something-new" });
    socket().message(null);
    act(() => socket().onmessage?.({ data: "not json" }));
    expect(xterm.calls).toEqual(["reset"]);

    socket().message({ type: "exit", exit_code: null });
    expect(xterm.calls.at(-1)).toContain("Process ended.");
  });

  it("reconnects after the connection drops and asks for the list to be refreshed", () => {
    vi.useFakeTimers();
    const onDisconnect = vi.fn();
    render(<TerminalView id="t1" title="zsh" active={false} onDisconnect={onDisconnect} />);
    socket().accept();
    socket().output("before");
    expect(screen.queryByRole("status")).not.toBeInTheDocument();

    socket().drop();
    expect(screen.getByRole("status")).toHaveTextContent("Connection lost. Reconnecting…");
    expect(onDisconnect).toHaveBeenCalledTimes(1);
    expect(FakeSocket.instances).toHaveLength(1);

    act(() => vi.advanceTimersByTime(1500));
    expect(FakeSocket.instances).toHaveLength(2);
    socket(1).accept();
    socket(1).output("before");
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    // The replay replaces what was on screen rather than repeating it.
    expect(xterm.calls).toEqual(["reset", "write:before", "reset", "replay:before"]);
  });

  it("does not dial a daemon that is away, and goes at once when it is back", () => {
    vi.useFakeTimers();
    const stop = subscribe(() => {});
    const stopWatching = onStreamClosed(() => {});
    render(<TerminalView id="t1" title="zsh" active={false} />);
    const terminals = () => FakeSocket.instances.filter((one) => one.url.includes("/terminal/"));
    const events = () => FakeSocket.instances.filter((one) => one.url.includes("/api/events"));
    act(() => events()[0]?.accept());
    act(() => terminals()[0]?.accept());

    act(() => terminals()[0]?.drop());
    act(() => events()[0]?.drop());
    act(() => vi.advanceTimersByTime(20_000));
    expect(terminals()).toHaveLength(1);
    act(() => dialAgain());
    expect(terminals()).toHaveLength(2);
    act(() => dialAgain());
    expect(terminals()).toHaveLength(2);
    stopWatching();
    stop();
  });

  it("leaves a connection that died in silence when the daemon is back and reads were missed", () => {
    vi.useFakeTimers();
    const stop = subscribe(() => {});
    const stopWatching = onStreamClosed(() => {});
    render(<TerminalView id="t1" title="zsh" active={false} />);
    const terminals = () => FakeSocket.instances.filter((one) => one.url.includes("/terminal/"));
    const events = () => FakeSocket.instances.filter((one) => one.url.includes("/api/events"));
    act(() => events()[0]?.accept());
    act(() => terminals()[0]?.accept());

    // Both still look open. The stream is replaced, so its silence tells nobody.
    act(() => dialAgain(true));
    expect(events()).toHaveLength(2);
    expect(terminals()).toHaveLength(2);
    expect(terminals()[0]?.readyState).toBe(3);
    act(() => vi.advanceTimersByTime(4000));
    expect(terminals()).toHaveLength(2);
    stopWatching();
    stop();
  });

  it("gives up on a dial that is never answered", () => {
    vi.useFakeTimers();
    render(<TerminalView id="t1" title="zsh" active={false} />);
    act(() => vi.advanceTimersByTime(6500));
    expect(FakeSocket.instances).toHaveLength(2);
  });

  it("leaves a connection that went silent for a new one, without a word to the user", () => {
    vi.useFakeTimers();
    const onDisconnect = vi.fn();
    const stop = subscribe(() => {});
    render(<TerminalView id="t1" title="zsh" active={false} onDisconnect={onDisconnect} />);
    const events = () => FakeSocket.instances.filter((one) => one.url.includes("/api/events"));
    const terminals = () => FakeSocket.instances.filter((one) => one.url.includes("/terminal/"));
    events()[0]?.accept();
    events()[0]?.message({ topic: "heartbeat", kind: "beat", payload: {}, ts_ms: 1 });
    terminals()[0]?.accept();
    xterm.calls = [];

    act(() => vi.advanceTimersByTime(15_000));
    expect(terminals()).toHaveLength(2);
    expect(terminals()[0]?.readyState).toBe(3);
    // Its end is not a dropped connection, so nothing dials a third time.
    act(() => vi.advanceTimersByTime(4000));
    expect(terminals()).toHaveLength(2);
    expect(onDisconnect).not.toHaveBeenCalled();

    terminals()[1]?.accept();
    terminals()[1]?.output("$ ");
    expect(xterm.calls).toEqual(["reset", "write:$ "]);
    act(() => xterm.props?.onInput(new Uint8Array([97])));
    expect(terminals()[1]?.sent.at(-1)).toEqual(new Uint8Array([97]));
    stop();
  });

  it("closes its connection and stops reconnecting when removed", () => {
    vi.useFakeTimers();
    const onDisconnect = vi.fn();
    const view = render(
      <TerminalView id="t1" title="zsh" active={false} onDisconnect={onDisconnect} />,
    );
    socket().accept();
    view.unmount();
    expect(socket().readyState).toBe(3);
    vi.advanceTimersByTime(5000);
    expect(FakeSocket.instances).toHaveLength(1);
    expect(onDisconnect).not.toHaveBeenCalled();
  });

  it("focuses the terminal when it becomes the selected one", () => {
    const view = render(<TerminalView id="t1" title="zsh" active={false} />);
    expect(xterm.calls).not.toContain("focus");
    view.rerender(<TerminalView id="t1" title="zsh" active={true} />);
    expect(xterm.calls).toContain("focus");
  });

  it("leaves the keyboard with someone typing elsewhere", () => {
    const field = document.createElement("input");
    document.body.append(field);
    field.focus();
    render(<TerminalView id="t1" title="zsh" active={true} />);
    expect(xterm.calls).not.toContain("focus");
    field.remove();
  });

  it("fits again each time it comes back to the front", () => {
    const view = render(<TerminalView id="t1" title="zsh" active={false} visible={false} />);
    expect(xterm.calls).not.toContain("fit");
    view.rerender(<TerminalView id="t1" title="zsh" active={false} visible={true} />);
    expect(xterm.calls.filter((call) => call === "fit")).toHaveLength(1);
    view.rerender(<TerminalView id="t1" title="zsh" active={false} visible={false} />);
    view.rerender(<TerminalView id="t1" title="zsh" active={false} visible={true} />);
    expect(xterm.calls.filter((call) => call === "fit")).toHaveLength(2);
  });

  it("hands links to the browser feature", () => {
    const opened: unknown[] = [];
    const listener = (event: Event) => opened.push((event as CustomEvent).detail);
    window.addEventListener("workspace:open-url", listener);
    render(<TerminalView id="t1" title="zsh" active={false} />);
    act(() => xterm.props?.onLink?.("http://localhost:3000"));
    window.removeEventListener("workspace:open-url", listener);

    expect(opened).toEqual([{ url: "http://localhost:3000" }]);
    expect(useShell.getState().activeMain).toBe("browser");
    useShell.setState({ activeMain: "terminal" });
  });

  describe("files", () => {
    const shot = new File(["png"], "shot.png", { type: "image/png" });
    const spaced = new File(["png"], "Screen Shot 1.png", { type: "image/png" });
    const pane = () => screen.getByLabelText("Terminal: zsh").closest(".tl-term") as HTMLElement;

    beforeEach(() => {
      kept.fail = null;
      useOverlays.setState({ toasts: [] });
    });

    it("types the path of each dropped file at the prompt, quoted for the shell", async () => {
      render(<TerminalView id="t1" title="zsh" active={false} />);
      socket().accept();

      const over = fireEvent.dragOver(pane(), { dataTransfer: transfer([shot]) });
      // Prevented: that is what tells the browser a drop is welcome.
      expect(over).toBe(false);
      fireEvent.dragEnter(pane(), { dataTransfer: transfer([shot]) });
      expect(pane()).toHaveAttribute("data-dropping");

      fireEvent.drop(pane(), { dataTransfer: transfer([shot, spaced]) });
      expect(pane()).not.toHaveAttribute("data-dropping");
      await waitFor(() =>
        expect(xterm.calls).toContain(
          "paste:/data/drops/1/shot.png '/data/drops/1/Screen Shot 1.png' ",
        ),
      );
    });

    it("stops offering the drop once the files leave the terminal, not one of its parts", () => {
      render(<TerminalView id="t1" title="zsh" active={false} />);
      const files = { dataTransfer: transfer([shot]) };
      const inner = screen.getByLabelText("Terminal: zsh");
      fireEvent.dragEnter(pane(), files);
      // Over the text inside: the browser says entered there, then left the outside.
      fireEvent.dragEnter(inner, files);
      fireEvent.dragLeave(pane(), files);
      expect(pane()).toHaveAttribute("data-dropping");
      fireEvent.dragLeave(inner, files);
      expect(pane()).not.toHaveAttribute("data-dropping");
    });

    it("types nothing for files dropped on a terminal whose process has ended", async () => {
      render(<TerminalView id="t1" title="zsh" active={false} />);
      socket().accept();
      socket().message({ type: "exit", exit_code: 0 });
      fireEvent.drop(pane(), { dataTransfer: transfer([shot]) });
      await act(async () => {});
      expect(xterm.calls.filter((call) => call.startsWith("paste:"))).toEqual([]);
    });

    it("leaves a drag that carries no files alone", () => {
      render(<TerminalView id="t1" title="zsh" active={false} />);
      expect(fireEvent.dragOver(pane(), { dataTransfer: transfer([]) })).toBe(true);
      expect(pane()).not.toHaveAttribute("data-dropping");
    });

    it("types the path of a pasted picture, and leaves pasted text to the terminal", async () => {
      render(<TerminalView id="t1" title="zsh" active={false} />);
      socket().accept();
      const input = screen.getByLabelText("Terminal: zsh");

      expect(fireEvent.paste(input, { clipboardData: transfer([shot], "some text") })).toBe(true);
      expect(fireEvent.paste(input, { clipboardData: transfer([], "some text") })).toBe(true);
      expect(xterm.calls.filter((call) => call.startsWith("paste:"))).toEqual([]);

      expect(fireEvent.paste(input, { clipboardData: transfer([shot]) })).toBe(false);
      await waitFor(() => expect(xterm.calls).toContain("paste:/data/drops/1/shot.png "));
    });

    it("says so when the file could not be kept, and types nothing", async () => {
      kept.fail = new Error("the file is too large: the limit is 25 MB");
      render(<TerminalView id="t1" title="zsh" active={false} />);
      socket().accept();
      fireEvent.drop(pane(), { dataTransfer: transfer([shot]) });
      await waitFor(() =>
        expect(useOverlays.getState().toasts.map((toast) => toast.text)).toEqual([
          "Could not add the file: the file is too large: the limit is 25 MB",
        ]),
      );
      expect(xterm.calls.filter((call) => call.startsWith("paste:"))).toEqual([]);
    });
  });
});
