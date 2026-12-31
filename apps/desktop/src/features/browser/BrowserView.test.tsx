import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CommandLayer, listCommands, runCommand, useCommandStore } from "../../app/commands";
import { useShell } from "../../app/store";
import { Browser } from "./Browser";
import { BrowserView, type BrowserViewProps } from "./BrowserView";
import { watch } from "./follow";
import feature from "./index";

const tauri = vi.hoisted(() => ({
  invoke: vi.fn(),
  listen: vi.fn(),
  handlers: new Map<string, (event: { payload: unknown }) => void>(),
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: tauri.invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: tauri.listen }));
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => ({ label: "main" }) }));

const RECT = { x: 260, y: 110, width: 1020, height: 700 };
const ID = "t1";

/** Every element reports this rectangle: the frame the webview is laid over, too. */
function place(rect: typeof RECT) {
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(() => ({
    ...rect,
    top: rect.y,
    left: rect.x,
    right: rect.x + rect.width,
    bottom: rect.y + rect.height,
    toJSON: () => rect,
  }));
}

/** Calls made to `browser_cmd`, as `[action, args]`. */
function calls(action?: string): [string, Record<string, unknown>][] {
  return tauri.invoke.mock.calls
    .filter(([command]) => command === "browser_cmd")
    .map(([, payload]) => [payload.action, payload.args] as [string, Record<string, unknown>])
    .filter(([name]) => action === undefined || name === action);
}

function emit(event: string, payload: unknown) {
  act(() => tauri.handlers.get(event)?.({ payload }));
}

function address(): HTMLInputElement {
  return screen.getByRole("textbox", { name: "Address" });
}

async function visit(text: string) {
  await userEvent.clear(address());
  await userEvent.type(address(), `${text}{Enter}`);
}

function frames(): HTMLIFrameElement[] {
  return Array.from(document.querySelectorAll("iframe"));
}

function loader(): HTMLElement {
  return document.querySelector(".tl-load") as HTMLElement;
}

/** One page, in front, as a pane tab shows it. */
function View(props: Partial<BrowserViewProps>) {
  return <BrowserView id={ID} initialUrl="" visible focused {...props} />;
}

/** Two pages side by side, as in two panes. */
function Two({ second }: { second: boolean }) {
  return (
    <>
      <BrowserView id="a" initialUrl="http://localhost:5173/" visible focused />
      {second ? (
        <BrowserView id="b" initialUrl="http://localhost:8080/" visible focused={false} />
      ) : null}
    </>
  );
}

beforeEach(() => {
  tauri.handlers.clear();
  tauri.invoke.mockReset().mockResolvedValue(null);
  tauri.listen.mockReset().mockImplementation((event, handler) => {
    tauri.handlers.set(event, handler);
    return Promise.resolve(() => tauri.handlers.delete(event));
  });
  useShell.setState({
    settings: null,
    activeMain: "browser",
    activeWorktree: null,
    welcomeDismissed: true,
  });
  useCommandStore.setState({ paletteOpen: false });
});

const commandIds = () => listCommands().map((command) => command.id);
const command = (id: string) => listCommands().find((candidate) => candidate.id === id);

/** Runs a command the way the palette does, and waits for what it sets off. */
async function run(id: string) {
  let found = false;
  await act(async () => {
    found = runCommand(id);
  });
  expect(found, `command ${id} is not available`).toBe(true);
}

afterEach(() => {
  vi.restoreAllMocks();
  delete (window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
  delete (document as { elementFromPoint?: unknown }).elementFromPoint;
  for (const stray of document.querySelectorAll(".ws-menu")) stray.remove();
});

describe("Browser view outside the desktop app (iframe fallback)", () => {
  it("registers as a main-area feature with the pop-out panel", () => {
    expect(feature).toMatchObject({ id: "browser", area: "main", Panel: Browser });
  });

  it("starts empty, with the caret in the address row and nowhere to go", async () => {
    render(<View />);
    for (const name of ["Back", "Forward", "Reload"]) {
      expect(screen.getByRole("button", { name })).toBeDisabled();
    }
    expect(frames()).toHaveLength(0);
    expect(address()).toHaveAttribute("placeholder", "Search Google or enter a URL");
    expect(document.querySelector(".tl-frame")).toHaveAttribute("data-blank", "true");
    await waitFor(() => expect(address()).toHaveFocus());
  });

  it("does not take the caret while it is not the focused view", async () => {
    render(<View focused={false} />);
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(address()).not.toHaveFocus();
  });

  it("loads a bare local address in a sandboxed frame", async () => {
    const onUrl = vi.fn();
    render(<View onUrl={onUrl} />);
    await visit("localhost:5173/cart?x=1");

    const [frame] = frames();
    expect(frame).toHaveAttribute("src", "http://localhost:5173/cart?x=1");
    const sandbox = frame?.getAttribute("sandbox") ?? "";
    expect(sandbox).toContain("allow-scripts");
    expect(sandbox).not.toContain("allow-top-navigation");
    expect(address()).toHaveValue("http://localhost:5173/cart?x=1");
    expect(address()).not.toHaveFocus();
    // Out of focus the row reads as the host, then the rest dimmed.
    const shown = document.querySelector(".tl-addr-show");
    expect(shown).toHaveTextContent("localhost:5173/cart?x=1");
    expect(shown?.querySelector("i")).toHaveTextContent("/cart?x=1");
    expect(onUrl).toHaveBeenLastCalledWith("http://localhost:5173/cart?x=1");
    expect(document.querySelector(".tl-frame")).toHaveAttribute("data-blank", "false");
    expect(tauri.invoke).not.toHaveBeenCalled();
  });

  it("starts on the page it is given", () => {
    const onUrl = vi.fn();
    render(<View initialUrl="http://localhost:3000/" onUrl={onUrl} />);
    expect(frames()[0]).toHaveAttribute("src", "http://localhost:3000/");
    expect(address()).toHaveValue("http://localhost:3000/");
    expect(document.querySelector(".tl-addr-show")).toHaveTextContent("localhost:3000");
    expect(document.querySelector(".tl-addr-show i")).toBeNull();
    expect(screen.getByRole("button", { name: "Reload" })).toBeEnabled();
    // Nothing changed: there is nothing to report.
    expect(onUrl).not.toHaveBeenCalled();
  });

  it("runs the loading bar until the frame has loaded", async () => {
    render(<View />);
    expect(loader()).toHaveAttribute("data-phase", "idle");
    await visit("localhost:5173");
    const form = address().closest("form");
    expect(form).toHaveAttribute("aria-busy", "true");
    expect(loader()).toHaveAttribute("data-phase", "run");
    expect(document.querySelector(".tl-frame")).toHaveAttribute("data-loading", "true");
    // The new page rises in.
    expect(frames()[0]).toHaveClass("tl-pg-in");

    fireEvent.load(frames()[0] as HTMLIFrameElement);
    expect(form).not.toHaveAttribute("aria-busy");
    expect(loader()).toHaveAttribute("data-phase", "done");
    await waitFor(() => expect(loader()).toHaveAttribute("data-phase", "idle"));
  });

  it("refuses unsafe addresses and keeps what was typed", async () => {
    render(<View />);
    for (const bad of ["javascript:alert(1)", "file:///etc/passwd", "tauri://localhost"]) {
      await visit(bad);
      expect(screen.getByRole("alert")).toHaveTextContent("Only http and https");
      expect(address()).toHaveValue(bad);
      expect(address()).toHaveAttribute("aria-invalid", "true");
    }
    expect(frames()).toHaveLength(0);

    // Typing again clears the message.
    await userEvent.type(address(), "x");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("goes back to the page's own address when the row is left", async () => {
    render(<View initialUrl="http://localhost:3000/" />);
    await userEvent.click(address());
    await userEvent.keyboard("nonsense://x{Enter}");
    expect(screen.getByRole("alert")).toBeInTheDocument();
    await userEvent.keyboard("{Escape}");
    expect(address()).not.toHaveFocus();
    expect(address()).toHaveValue("http://localhost:3000/");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("searches Google for what is typed that is not an address", async () => {
    render(<View />);
    await visit("tauri webview");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(frames()[0]).toHaveAttribute("src", "https://www.google.com/search?q=tauri%20webview");
  });

  it("refuses the app's own address", async () => {
    render(<View />);
    await visit(window.location.origin);
    expect(screen.getByRole("alert")).toHaveTextContent("Workspace app itself");
    expect(frames()).toHaveLength(0);
  });

  it("goes back and forward through addresses entered in it", async () => {
    render(<View />);
    await visit("localhost:5173");
    await visit("example.com/docs");
    expect(frames()[0]).toHaveAttribute("src", "https://example.com/docs");
    expect(screen.getByRole("button", { name: "Forward" })).toBeDisabled();

    await userEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(frames()[0]).toHaveAttribute("src", "http://localhost:5173/");
    expect(address()).toHaveValue("http://localhost:5173/");
    expect(screen.getByRole("button", { name: "Back" })).toBeDisabled();

    await userEvent.click(screen.getByRole("button", { name: "Forward" }));
    expect(frames()[0]).toHaveAttribute("src", "https://example.com/docs");
  });

  it("reload replaces the frame and turns the button's icon", async () => {
    render(<View />);
    await visit("localhost:5173");
    const before = frames()[0];
    expect(document.querySelector(".tl-spin")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Reload" }));
    expect(frames()[0]).not.toBe(before);
    expect(frames()[0]).toHaveAttribute("src", "http://localhost:5173/");
    expect(document.querySelector(".tl-spin")).not.toBeNull();
  });
});

describe("Browser pop-out window", () => {
  it("shows one empty page and opens workspace:open-url requests in it", async () => {
    render(<Browser />);
    expect(frames()).toHaveLength(0);
    act(() => {
      window.dispatchEvent(new CustomEvent("workspace:open-url", { detail: {} }));
      window.dispatchEvent(new CustomEvent("workspace:open-url"));
    });
    expect(frames()).toHaveLength(0);

    act(() => {
      window.dispatchEvent(
        new CustomEvent("workspace:open-url", { detail: { url: "http://localhost:4000/preview" } }),
      );
    });
    expect(frames().map((frame) => frame.getAttribute("src"))).toEqual([
      "http://localhost:4000/preview",
    ]);
    await waitFor(() => expect(address()).toHaveValue("http://localhost:4000/preview"));
  });

  it("explains a request it cannot honour", () => {
    render(<Browser />);
    act(() => {
      window.dispatchEvent(
        new CustomEvent("workspace:open-url", { detail: { url: "file:///etc/passwd" } }),
      );
    });
    expect(screen.getByRole("alert")).toHaveTextContent("Only http and https");
    expect(address()).toHaveValue("file:///etc/passwd");
    expect(frames()).toHaveLength(0);
  });

  it("has no tab of its own to close", async () => {
    render(<Browser />);
    await visit("localhost:5173");
    expect(commandIds()).toContain("browser.reload");
    expect(commandIds()).not.toContain("browser.closeTab");
  });
});

describe("Browser view in the desktop app (native webviews)", () => {
  beforeEach(() => {
    (window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = {};
    place(RECT);
  });

  it("clears leftover webviews on start and opens one at the frame's rectangle", async () => {
    render(<View />);
    await waitFor(() => expect(calls("close_all")).toEqual([["close_all", { window: "main" }]]));
    expect(calls("open")).toHaveLength(0);

    await visit("localhost:5173");
    await waitFor(() => expect(calls("open")).toHaveLength(1));
    expect(calls("open")[0]?.[1]).toEqual({
      id: ID,
      url: "http://localhost:5173/",
      bounds: RECT,
      window: "main",
      visible: true,
    });
    // Leftovers are cleared before the view opens its own.
    expect(calls().map(([action]) => action)).toEqual(["close_all", "open"]);
    expect(frames()).toHaveLength(0);
    // The webview covers the frame, so the loading bar runs outside it.
    expect(loader().closest(".tl-frame")).toBeNull();
    expect(loader()).toHaveAttribute("data-phase", "run");
  });

  it("opens the page it is given, once it is on screen", async () => {
    const { rerender } = render(<View initialUrl="http://localhost:3000/" visible={false} />);
    await waitFor(() => expect(calls("close_all")).toHaveLength(1));
    expect(calls("open")).toHaveLength(0);

    rerender(<View initialUrl="http://localhost:3000/" />);
    await waitFor(() => expect(calls("open")).toHaveLength(1));
    expect(calls("open")[0]?.[1]).toMatchObject({ id: ID, url: "http://localhost:3000/" });
  });

  it("never sends an unsafe address to the native side", async () => {
    render(<View />);
    await visit("javascript:alert(1)");
    expect(screen.getByRole("alert")).toHaveTextContent("Only http and https");
    await waitFor(() => expect(calls("close_all")).toHaveLength(1));
    expect(calls("open")).toHaveLength(0);
    expect(calls("navigate")).toHaveLength(0);
  });

  it("navigates, goes back and forward, and reloads the open webview", async () => {
    render(<View />);
    await visit("localhost:5173");
    await waitFor(() => expect(calls("open")).toHaveLength(1));

    await visit("example.com");
    await waitFor(() =>
      expect(calls("navigate")).toEqual([["navigate", { id: ID, url: "https://example.com/" }]]),
    );
    await userEvent.click(screen.getByRole("button", { name: "Back" }));
    await userEvent.click(screen.getByRole("button", { name: "Forward" }));
    await userEvent.click(screen.getByRole("button", { name: "Reload" }));
    await waitFor(() => expect(calls("reload")).toEqual([["reload", { id: ID }]]));
    expect(calls("back")).toEqual([["back", { id: ID }]]);
    expect(calls("forward")).toEqual([["forward", { id: ID }]]);
    expect(calls("open")).toHaveLength(1);
  });

  it("hides the webview while settings are open and shows it again after", async () => {
    render(<View initialUrl="http://localhost:5173/" />);
    await waitFor(() => expect(calls("open")).toHaveLength(1));

    act(() => useShell.getState().openSettings());
    await waitFor(() => expect(calls("hide")).toEqual([["hide", { id: ID }]]));

    act(() => useShell.getState().closeSettings());
    await waitFor(() => expect(calls("show")).toEqual([["show", { id: ID, bounds: RECT }]]));
  });

  it("hides the webview while the command palette is open", async () => {
    render(<View initialUrl="http://localhost:5173/" />);
    await waitFor(() => expect(calls("open")).toHaveLength(1));

    act(() => useCommandStore.getState().setPaletteOpen(true));
    await waitFor(() => expect(calls("hide")).toHaveLength(1));
    act(() => useCommandStore.getState().setPaletteOpen(false));
    await waitFor(() => expect(calls("show")).toHaveLength(1));
  });

  it("hides the webview while its tab is behind another", async () => {
    const { rerender } = render(<View initialUrl="http://localhost:5173/" />);
    await waitFor(() => expect(calls("open")).toHaveLength(1));

    rerender(<View initialUrl="http://localhost:5173/" visible={false} focused={false} />);
    await waitFor(() => expect(calls("hide")).toHaveLength(1));

    rerender(<View initialUrl="http://localhost:5173/" />);
    await waitFor(() => expect(calls("show")).toHaveLength(1));
  });

  it("hides the webview while a menu is drawn over it", async () => {
    render(<View initialUrl="http://localhost:5173/" />);
    await waitFor(() => expect(calls("open")).toHaveLength(1));

    // Nothing re-renders the view: it has to notice by itself.
    const menu = document.createElement("div");
    menu.className = "ws-menu";
    document.body.append(menu);
    act(() => {
      window.dispatchEvent(new Event("pointerup"));
    });
    await waitFor(() => expect(calls("hide")).toEqual([["hide", { id: ID }]]));

    menu.remove();
    await waitFor(() => expect(calls("show")).toEqual([["show", { id: ID, bounds: RECT }]]));
  });

  it("hides the webview while anything else is on top of where it sits", async () => {
    render(<View initialUrl="http://localhost:5173/" />);
    await waitFor(() => expect(calls("open")).toHaveLength(1));
    const frame = document.querySelector(".tl-frame") as HTMLElement;

    const above = document.createElement("div");
    document.body.append(above);
    const topmost = vi.fn((): Element | null => above);
    (document as { elementFromPoint?: unknown }).elementFromPoint = topmost;
    await waitFor(() => expect(calls("hide")).toHaveLength(1));
    // Sampled inside the frame's rectangle.
    const [x, y] = topmost.mock.calls[0] as unknown as [number, number];
    expect(x).toBeGreaterThan(RECT.x);
    expect(x).toBeLessThan(RECT.x + RECT.width);
    expect(y).toBeGreaterThan(RECT.y);
    expect(y).toBeLessThan(RECT.y + RECT.height);

    // The frame itself, or an ancestor of it, on top hides nothing.
    topmost.mockImplementation(() => frame.parentElement);
    await waitFor(() => expect(calls("show")).toHaveLength(1));
    above.remove();
  });

  it("moves the webview when the window is resized", async () => {
    render(<View initialUrl="http://localhost:5173/" />);
    await waitFor(() => expect(calls("open")).toHaveLength(1));

    const moved = { x: 300, y: 110, width: 800, height: 500 };
    place(moved);
    act(() => {
      window.dispatchEvent(new Event("resize"));
      window.dispatchEvent(new Event("resize"));
    });
    await waitFor(() =>
      expect(calls("set_bounds")).toEqual([["set_bounds", { id: ID, bounds: moved }]]),
    );
  });

  it("follows its pane while the layout animates, sending only the newest place", async () => {
    render(<View initialUrl="http://localhost:5173/" />);
    await waitFor(() => expect(calls("open")).toHaveLength(1));

    // The native side is slow to answer the first move.
    let release: (value: null) => void = () => {};
    tauri.invoke.mockImplementation((_command, payload) =>
      payload.action === "set_bounds" && calls("set_bounds").length === 1
        ? new Promise((resolve) => {
            release = resolve;
          })
        : Promise.resolve(null),
    );
    const steps = [300, 340, 380, 420].map((x) => ({ ...RECT, x }));
    place(steps[0] as typeof RECT);
    // A transition starting anywhere is the cue: a position change fires no resize.
    act(() => {
      document.dispatchEvent(new Event("transitionrun"));
    });
    await waitFor(() => expect(calls("set_bounds")).toHaveLength(1));
    for (const step of steps.slice(1)) {
      place(step);
      await new Promise((resolve) => requestAnimationFrame(() => resolve(null)));
      await new Promise((resolve) => requestAnimationFrame(() => resolve(null)));
    }
    expect(calls("set_bounds")).toHaveLength(1);
    await act(async () => release(null));
    await waitFor(() => expect(calls("set_bounds")).toHaveLength(2));
    expect(calls("set_bounds")[1]?.[1]).toEqual({ id: ID, bounds: steps[3] });
  });

  it("follows the page: address, title and links that ask for a new window", async () => {
    const onUrl = vi.fn();
    const onTitle = vi.fn();
    const onOpen = vi.fn();
    render(
      <View initialUrl="http://localhost:5173/" onUrl={onUrl} onTitle={onTitle} onOpen={onOpen} />,
    );
    await waitFor(() => expect(calls("open")).toHaveLength(1));

    emit("browser:page", { id: ID, url: "http://localhost:5173/login", loading: true });
    expect(address()).toHaveValue("http://localhost:5173/login");
    expect(onUrl).toHaveBeenLastCalledWith("http://localhost:5173/login");
    expect(address().closest("form")).toHaveAttribute("aria-busy", "true");
    emit("browser:page", { id: ID, url: "http://localhost:5173/login", loading: false });
    expect(address().closest("form")).not.toHaveAttribute("aria-busy");
    expect(loader()).toHaveAttribute("data-phase", "done");

    emit("browser:title", { id: ID, title: "Sign in" });
    expect(onTitle).toHaveBeenLastCalledWith("Sign in");

    // Events for other views' webviews are ignored, and so are unsafe addresses.
    emit("browser:new-tab", { id: "someone-else", url: "https://example.com/" });
    emit("browser:title", { id: "someone-else", title: "Not mine" });
    emit("browser:new-tab", { id: ID, url: "javascript:alert(1)" });
    expect(onOpen).not.toHaveBeenCalled();
    expect(onTitle).toHaveBeenLastCalledWith("Sign in");

    emit("browser:new-tab", { id: ID, url: "https://example.com/docs" });
    expect(onOpen).toHaveBeenCalledWith("https://example.com/docs");
  });

  it("shows the native error when a page cannot be opened, and retries on reload", async () => {
    tauri.invoke.mockImplementation((_command, payload) =>
      payload.action === "open"
        ? Promise.reject('browser: no window "main"')
        : Promise.resolve(null),
    );
    render(<View />);
    await visit("localhost:5173");
    expect(await screen.findByText("This page could not be opened")).toBeInTheDocument();
    expect(screen.getByText('no window "main"')).toBeInTheDocument();
    expect(calls("open")).toHaveLength(1);

    tauri.invoke.mockResolvedValue(null);
    await userEvent.click(screen.getByRole("button", { name: "Reload" }));
    await waitFor(() => expect(calls("open")).toHaveLength(2));
    expect(screen.queryByText("This page could not be opened")).not.toBeInTheDocument();
  });

  it("does not open a page again between its failure and the next render", async () => {
    let fail: (reason: string) => void = () => {};
    tauri.invoke.mockImplementation((_command, payload) =>
      payload.action === "open"
        ? new Promise((_resolve, reject) => {
            fail = reject;
          })
        : Promise.resolve(null),
    );
    // Frames come when this test says so.
    const nextFrame: FrameRequestCallback[] = [];
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((run) => nextFrame.push(run));
    const drawFrame = () => {
      for (const run of nextFrame.splice(0)) run(performance.now());
    };
    render(<View />);
    await visit("localhost:5173");
    await waitFor(() => expect(calls("open")).toHaveLength(1));

    await act(async () => {
      fail('browser: no window "main"');
      // The failure arrives, but nothing is drawn yet: `act` holds that back.
      for (let i = 0; i < 20; i += 1) await Promise.resolve();
      watch();
      expect(nextFrame).not.toHaveLength(0);
      drawFrame();
    });
    expect(screen.getByText("This page could not be opened")).toBeInTheDocument();
    expect(calls("open")).toHaveLength(1);
  });

  it("falls back to a frame where native webviews are not available", async () => {
    tauri.invoke.mockImplementation((_command, payload) =>
      payload.action === "open"
        ? Promise.reject("browser: embedded pages are not available on this platform")
        : Promise.resolve(null),
    );
    render(<View />);
    await visit("localhost:5173");
    await waitFor(() => expect(frames()).toHaveLength(1));
    expect(frames()[0]).toHaveAttribute("src", "http://localhost:5173/");
    expect(loader().closest(".tl-frame")).not.toBeNull();
  });

  it("gives each view its own webview, and closes it with the view", async () => {
    const { rerender, unmount } = render(<Two second />);
    await waitFor(() => expect(calls("open")).toHaveLength(2));
    expect(calls("open").map(([, args]) => [args.id, args.url])).toEqual([
      ["a", "http://localhost:5173/"],
      ["b", "http://localhost:8080/"],
    ]);
    // One sweep for the window, not one per view: the second would close the first.
    expect(calls("close_all")).toHaveLength(1);
    expect(calls()[0]?.[0]).toBe("close_all");

    // Each hears only its own page.
    emit("browser:page", { id: "b", url: "http://localhost:8080/admin", loading: false });
    const rows = screen.getAllByRole("textbox", { name: "Address" });
    expect(rows.map((row) => (row as HTMLInputElement).value)).toEqual([
      "http://localhost:5173/",
      "http://localhost:8080/admin",
    ]);

    rerender(<Two second={false} />);
    await waitFor(() => expect(calls("close")).toEqual([["close", { id: "b" }]]));
    expect(tauri.handlers.size).toBe(3);

    unmount();
    await waitFor(() => expect(calls("close")).toHaveLength(2));
    await waitFor(() => expect(tauri.handlers.size).toBe(0));
    expect(calls("close_all")).toHaveLength(1);
  });
});

describe("Browser view commands", () => {
  it("offers what the focused view can do", async () => {
    const onClose = vi.fn();
    const { rerender } = render(<View onClose={onClose} />);
    // An empty page: nothing to reload or step through.
    expect(commandIds()).toEqual(["browser.closeTab", "browser.focusAddress"]);
    expect(command("browser.closeTab")).toMatchObject({ shortcut: "Mod+W" });

    await visit("localhost:5173");
    expect(commandIds()).toContain("browser.reload");
    expect(commandIds()).not.toContain("browser.back");
    await run("browser.closeTab");
    expect(onClose).toHaveBeenCalledTimes(1);

    // Behind another tab, or in a pane that is not the focused one: none of them.
    rerender(<View onClose={onClose} focused={false} />);
    expect(commandIds()).toEqual([]);
  });

  it("goes back, forward and reloads, when there is somewhere to go", async () => {
    render(<View />);
    await visit("localhost:5173");
    await visit("example.com/docs");
    expect(commandIds()).not.toContain("browser.forward");

    await run("browser.back");
    expect(frames()[0]).toHaveAttribute("src", "http://localhost:5173/");
    expect(commandIds()).not.toContain("browser.back");
    await run("browser.forward");
    expect(frames()[0]).toHaveAttribute("src", "https://example.com/docs");

    const before = frames()[0];
    await run("browser.reload");
    expect(frames()[0]).not.toBe(before);
    expect(frames()[0]).toHaveAttribute("src", "https://example.com/docs");
  });

  it("drives the native webview", async () => {
    (window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = {};
    place(RECT);
    render(<View initialUrl="http://localhost:5173/" />);
    await waitFor(() => expect(calls("open")).toHaveLength(1));

    await run("browser.back");
    await run("browser.forward");
    await run("browser.reload");
    await waitFor(() => expect(calls("reload")).toEqual([["reload", { id: ID }]]));
    expect(calls("back")).toEqual([["back", { id: ID }]]);
    expect(calls("forward")).toEqual([["forward", { id: ID }]]);
  });

  it("answers its shortcuts, for the focused view only", async () => {
    render(
      <>
        <BrowserView id="a" initialUrl="http://localhost:5173/" visible focused />
        <BrowserView id="b" initialUrl="http://localhost:8080/" visible focused={false} />
        <CommandLayer />
      </>,
    );
    const [first, second] = screen.getAllByRole("textbox", { name: "Address" });
    await userEvent.keyboard("{Control>}l{/Control}");
    await waitFor(() => expect(first).toHaveFocus());
    expect(second).not.toHaveFocus();

    const before = frames();
    await userEvent.keyboard("{Control>}r{/Control}");
    await waitFor(() => expect(frames()[0]).not.toBe(before[0]));
    expect(frames()[1]).toBe(before[1]);
  });
});
