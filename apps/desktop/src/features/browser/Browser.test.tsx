import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CommandLayer, listCommands, runCommand } from "../../app/commands";
import { useShell } from "../../app/store";
import { Browser } from "./Browser";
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

function tabList() {
  return within(screen.getByRole("list", { name: "Browser tabs" }));
}

/** Stands in for the shell's `<div class="panel" hidden>` wrapper. */
function Host({ hidden }: { hidden: boolean }) {
  return (
    <div hidden={hidden}>
      <Browser />
    </div>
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
});

describe("Browser panel outside the desktop app (iframe fallback)", () => {
  it("registers as a main-area feature", () => {
    expect(feature).toMatchObject({ id: "browser", area: "main", Panel: Browser });
  });

  it("starts with an empty tab and nothing to go back to", () => {
    render(<Browser />);
    expect(screen.getByText(/Enter an address above/)).toBeInTheDocument();
    expect(tabList().getByRole("button", { name: "New tab" })).toHaveAttribute(
      "aria-current",
      "page",
    );
    for (const name of ["Back", "Forward", "Reload"]) {
      expect(screen.getByRole("button", { name })).toBeDisabled();
    }
    expect(frames()).toHaveLength(0);
  });

  it("loads a bare local address in a sandboxed frame and says so", async () => {
    render(<Browser />);
    await visit("localhost:5173");

    const [frame] = frames();
    expect(frame).toHaveAttribute("src", "http://localhost:5173/");
    const sandbox = frame?.getAttribute("sandbox") ?? "";
    expect(sandbox).toContain("allow-scripts");
    expect(sandbox).not.toContain("allow-top-navigation");
    expect(address()).toHaveValue("http://localhost:5173/");
    expect(screen.getByText(/Some sites refuse to be framed/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Open in a new browser tab" })).toHaveAttribute(
      "href",
      "http://localhost:5173/",
    );
    expect(tabList().getByRole("button", { name: "localhost:5173" })).toBeInTheDocument();
    expect(tauri.invoke).not.toHaveBeenCalled();
  });

  it("refuses unsafe addresses and keeps what was typed", async () => {
    render(<Browser />);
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

  it("refuses the app's own address", async () => {
    render(<Browser />);
    await visit(window.location.origin);
    expect(screen.getByRole("alert")).toHaveTextContent("Workspace app itself");
    expect(frames()).toHaveLength(0);
  });

  it("goes back and forward through addresses entered in a tab", async () => {
    render(<Browser />);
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

  it("reload replaces the frame", async () => {
    render(<Browser />);
    await visit("localhost:5173");
    const before = frames()[0];
    await userEvent.click(screen.getByRole("button", { name: "Reload" }));
    expect(frames()[0]).not.toBe(before);
    expect(frames()[0]).toHaveAttribute("src", "http://localhost:5173/");
  });

  it("keeps tabs separate, switches between them and closes them", async () => {
    render(<Browser />);
    await visit("localhost:5173");
    await userEvent.click(screen.getByRole("button", { name: "New browser tab" }));
    expect(address()).toHaveValue("");
    await visit("localhost:8080/admin");

    expect(frames()).toHaveLength(2);
    expect(screen.getByTitle("localhost:5173")).not.toBeVisible();
    expect(screen.getByTitle("localhost:8080/admin")).toBeVisible();

    await userEvent.click(tabList().getByRole("button", { name: "localhost:5173" }));
    expect(address()).toHaveValue("http://localhost:5173/");
    expect(screen.getByTitle("localhost:5173")).toBeVisible();

    await userEvent.click(screen.getByRole("button", { name: "Close localhost:5173" }));
    expect(frames()).toHaveLength(1);
    expect(address()).toHaveValue("http://localhost:8080/admin");

    // Closing the last tab leaves a fresh empty one.
    await userEvent.click(screen.getByRole("button", { name: "Close localhost:8080/admin" }));
    expect(frames()).toHaveLength(0);
    expect(tabList().getByRole("button", { name: "New tab" })).toBeInTheDocument();
    expect(screen.getByText(/Enter an address above/)).toBeInTheDocument();
  });

  it("opens workspace:open-url requests in a new tab", async () => {
    render(<Browser />);
    await visit("localhost:5173");
    act(() => {
      window.dispatchEvent(
        new CustomEvent("workspace:open-url", { detail: { url: "http://localhost:4000/preview" } }),
      );
    });
    expect(frames().map((frame) => frame.getAttribute("src"))).toEqual([
      "http://localhost:5173/",
      "http://localhost:4000/preview",
    ]);
    expect(screen.getByTitle("localhost:4000/preview")).toBeVisible();
    expect(address()).toHaveValue("http://localhost:4000/preview");
  });

  it("explains a workspace:open-url request it cannot honour, and ignores malformed ones", () => {
    render(<Browser />);
    act(() => {
      window.dispatchEvent(new CustomEvent("workspace:open-url", { detail: {} }));
      window.dispatchEvent(new CustomEvent("workspace:open-url"));
    });
    expect(tabList().getAllByRole("button", { name: "New tab" })).toHaveLength(1);

    act(() => {
      window.dispatchEvent(
        new CustomEvent("workspace:open-url", { detail: { url: "file:///etc/passwd" } }),
      );
    });
    expect(screen.getByRole("alert")).toHaveTextContent("Only http and https");
    expect(address()).toHaveValue("file:///etc/passwd");
    expect(frames()).toHaveLength(0);
  });
});

describe("Browser panel in the desktop app (native webviews)", () => {
  beforeEach(() => {
    (window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = {};
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(() => ({
      ...RECT,
      top: RECT.y,
      left: RECT.x,
      right: 0,
      bottom: 0,
      toJSON: () => RECT,
    }));
  });

  it("clears leftover webviews on start and opens one at the panel's rectangle", async () => {
    render(<Browser />);
    await waitFor(() => expect(calls("close_all")).toEqual([["close_all", { window: "main" }]]));
    expect(calls("open")).toHaveLength(0);

    await visit("localhost:5173");
    await waitFor(() => expect(calls("open")).toHaveLength(1));
    const [, args] = calls("open")[0] ?? [];
    expect(args).toMatchObject({
      url: "http://localhost:5173/",
      bounds: RECT,
      window: "main",
      visible: true,
    });
    expect(args?.id).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
    expect(frames()).toHaveLength(0);
    expect(screen.queryByText(/refuse to be framed/)).not.toBeInTheDocument();
  });

  it("never sends an unsafe address to the native side", async () => {
    render(<Browser />);
    await visit("javascript:alert(1)");
    expect(screen.getByRole("alert")).toHaveTextContent("Only http and https");
    await waitFor(() => expect(calls("close_all")).toHaveLength(1));
    expect(calls("open")).toHaveLength(0);
    expect(calls("navigate")).toHaveLength(0);
  });

  it("navigates, goes back and forward, and reloads the open webview", async () => {
    render(<Browser />);
    await visit("localhost:5173");
    await waitFor(() => expect(calls("open")).toHaveLength(1));
    const id = calls("open")[0]?.[1].id;

    await visit("example.com");
    await waitFor(() =>
      expect(calls("navigate")).toEqual([["navigate", { id, url: "https://example.com/" }]]),
    );
    await userEvent.click(screen.getByRole("button", { name: "Back" }));
    await userEvent.click(screen.getByRole("button", { name: "Forward" }));
    await userEvent.click(screen.getByRole("button", { name: "Reload" }));
    await waitFor(() => expect(calls("reload")).toEqual([["reload", { id }]]));
    expect(calls("back")).toEqual([["back", { id }]]);
    expect(calls("forward")).toEqual([["forward", { id }]]);
    expect(calls("open")).toHaveLength(1);
  });

  it("hides the webview while settings are open and shows it again after", async () => {
    render(<Browser />);
    await visit("localhost:5173");
    await waitFor(() => expect(calls("open")).toHaveLength(1));
    const id = calls("open")[0]?.[1].id;

    act(() => useShell.getState().openSettings());
    await waitFor(() => expect(calls("hide")).toEqual([["hide", { id }]]));

    act(() => useShell.getState().closeSettings());
    await waitFor(() => expect(calls("show")).toEqual([["show", { id, bounds: RECT }]]));
  });

  it("hides the webview when its panel is hidden by the shell", async () => {
    const { rerender } = render(<Host hidden={false} />);
    await visit("localhost:5173");
    await waitFor(() => expect(calls("open")).toHaveLength(1));

    rerender(<Host hidden />);
    act(() => useShell.getState().setActiveMain("terminal"));
    await waitFor(() => expect(calls("hide")).toHaveLength(1));

    rerender(<Host hidden={false} />);
    act(() => useShell.getState().setActiveMain("browser"));
    await waitFor(() => expect(calls("show")).toHaveLength(1));
  });

  it("does not open a webview while the panel is hidden", async () => {
    render(
      <div hidden>
        <Browser />
      </div>,
    );
    act(() => {
      window.dispatchEvent(
        new CustomEvent("workspace:open-url", { detail: { url: "http://localhost:5173/" } }),
      );
    });
    await waitFor(() => expect(calls("close_all")).toHaveLength(1));
    expect(calls("open")).toHaveLength(0);
  });

  it("moves the webview when the window is resized", async () => {
    render(<Browser />);
    await visit("localhost:5173");
    await waitFor(() => expect(calls("open")).toHaveLength(1));
    const id = calls("open")[0]?.[1].id;

    const moved = { x: 300, y: 110, width: 800, height: 500 };
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(() => ({
      ...moved,
      top: 0,
      left: 0,
      right: 0,
      bottom: 0,
      toJSON: () => moved,
    }));
    act(() => {
      window.dispatchEvent(new Event("resize"));
      window.dispatchEvent(new Event("resize"));
    });
    await waitFor(() =>
      expect(calls("set_bounds")).toEqual([["set_bounds", { id, bounds: moved }]]),
    );
  });

  it("follows the page: address, title and links that ask for a new window", async () => {
    render(<Browser />);
    await visit("localhost:5173");
    await waitFor(() => expect(calls("open")).toHaveLength(1));
    const id = calls("open")[0]?.[1].id;

    emit("browser:page", { id, url: "http://localhost:5173/login", loading: true });
    expect(address()).toHaveValue("http://localhost:5173/login");
    expect(address().closest("form")).toHaveAttribute("aria-busy", "true");
    emit("browser:page", { id, url: "http://localhost:5173/login", loading: false });
    expect(address().closest("form")).not.toHaveAttribute("aria-busy");

    emit("browser:title", { id, title: "Sign in" });
    expect(tabList().getByRole("button", { name: "Sign in" })).toBeInTheDocument();

    // Events for tabs this panel does not own are ignored.
    emit("browser:new-tab", { id: "someone-else", url: "https://example.com/" });
    emit("browser:new-tab", { id, url: "javascript:alert(1)" });
    expect(tabList().getAllByRole("listitem")).toHaveLength(1);

    emit("browser:new-tab", { id, url: "https://example.com/docs" });
    expect(tabList().getAllByRole("listitem")).toHaveLength(2);
    await waitFor(() => expect(calls("open")).toHaveLength(2));
    expect(calls("open")[1]?.[1]).toMatchObject({ url: "https://example.com/docs" });
    expect(calls("hide")).toEqual([["hide", { id }]]);
  });

  it("shows the native error when a page cannot be opened, and retries on reload", async () => {
    tauri.invoke.mockImplementation((_command, payload) =>
      payload.action === "open"
        ? Promise.reject('browser: no window "main"')
        : Promise.resolve(null),
    );
    render(<Browser />);
    await visit("localhost:5173");
    expect(await screen.findByText("This page could not be opened.")).toBeInTheDocument();
    expect(screen.getByText('no window "main"')).toBeInTheDocument();
    expect(calls("open")).toHaveLength(1);

    tauri.invoke.mockResolvedValue(null);
    await userEvent.click(screen.getByRole("button", { name: "Reload" }));
    await waitFor(() => expect(calls("open")).toHaveLength(2));
    expect(screen.queryByText("This page could not be opened.")).not.toBeInTheDocument();
  });

  it("falls back to a frame where native webviews are not available", async () => {
    tauri.invoke.mockImplementation((_command, payload) =>
      payload.action === "open"
        ? Promise.reject("browser: embedded pages are not available on this platform")
        : Promise.resolve(null),
    );
    render(<Browser />);
    await visit("localhost:5173");
    await waitFor(() => expect(frames()).toHaveLength(1));
    expect(frames()[0]).toHaveAttribute("src", "http://localhost:5173/");
    expect(screen.getByText(/Some sites refuse to be framed/)).toBeInTheDocument();
    // Inside the app there is no other browser tab to offer.
    expect(screen.queryByRole("link")).not.toBeInTheDocument();
  });

  it("closes a tab's webview with the tab, and all of them when the panel goes away", async () => {
    const { unmount } = render(<Browser />);
    await visit("localhost:5173");
    await waitFor(() => expect(calls("open")).toHaveLength(1));
    const id = calls("open")[0]?.[1].id;

    await userEvent.click(screen.getByRole("button", { name: "Close localhost:5173" }));
    await waitFor(() => expect(calls("close")).toEqual([["close", { id }]]));

    unmount();
    await waitFor(() => expect(calls("close_all")).toHaveLength(2));
    expect(tauri.handlers.size).toBe(0);
  });
});

describe("Browser commands", () => {
  it("opens, switches between and closes tabs", async () => {
    render(<Browser />);
    // One blank tab: nothing to close or step to.
    expect(commandIds()).toEqual(["browser.newTab", "browser.focusAddress"]);

    await visit("localhost:5173");
    expect(commandIds()).toContain("browser.closeTab");
    expect(commandIds()).not.toContain("browser.nextTab");

    await run("browser.newTab");
    expect(tabList().getAllByRole("button", { name: /^(?!Close)/ })).toHaveLength(2);
    expect(address()).toHaveValue("");
    await visit("localhost:8080/admin");

    await run("browser.nextTab");
    expect(address()).toHaveValue("http://localhost:5173/");
    await run("browser.previousTab");
    expect(address()).toHaveValue("http://localhost:8080/admin");

    expect(command("browser.closeTab")).toMatchObject({ shortcut: "Mod+W" });
    await run("browser.closeTab");
    expect(frames()).toHaveLength(1);
    expect(address()).toHaveValue("http://localhost:5173/");
  });

  it("offers each tab with a page and shows it from another main tab", async () => {
    render(<Browser />);
    await visit("localhost:5173");
    await run("browser.newTab");
    const shows = () => listCommands().filter((item) => item.id.startsWith("browser.show."));
    // The blank tab is not offered.
    expect(shows().map((item) => item.title)).toEqual(["Switch to browser tab: localhost:5173"]);

    act(() => useShell.setState({ activeMain: "terminal", welcomeDismissed: false }));
    await run(shows()[0]?.id ?? "");
    expect(address()).toHaveValue("http://localhost:5173/");
    expect(useShell.getState()).toMatchObject({ activeMain: "browser", welcomeDismissed: true });
  });

  it("goes back, forward and reloads, when there is somewhere to go", async () => {
    render(<Browser />);
    await visit("localhost:5173");
    expect(commandIds()).toContain("browser.reload");
    expect(commandIds()).not.toContain("browser.back");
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
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(() => ({
      ...RECT,
      top: RECT.y,
      left: RECT.x,
      right: 0,
      bottom: 0,
      toJSON: () => RECT,
    }));
    render(<Browser />);
    await visit("localhost:5173");
    await waitFor(() => expect(calls("open")).toHaveLength(1));
    const id = calls("open")[0]?.[1].id;

    await run("browser.back");
    await run("browser.forward");
    await run("browser.reload");
    await waitFor(() => expect(calls("reload")).toEqual([["reload", { id }]]));
    expect(calls("back")).toEqual([["back", { id }]]);
    expect(calls("forward")).toEqual([["forward", { id }]]);

    await run("browser.closeTab");
    await waitFor(() => expect(calls("close")).toEqual([["close", { id }]]));
  });

  it("answers its shortcuts only while the Browser tab is showing", async () => {
    render(
      <>
        <Browser />
        <CommandLayer />
      </>,
    );
    await visit("localhost:5173");
    await visit("example.com/docs");
    expect(address()).not.toHaveFocus();

    await userEvent.keyboard("{Control>}l{/Control}");
    await waitFor(() => expect(address()).toHaveFocus());
    // "[[" is how the keyboard helper spells a literal "[".
    await userEvent.keyboard("{Control>}[[{/Control}");
    await waitFor(() => expect(frames()[0]).toHaveAttribute("src", "http://localhost:5173/"));
    await userEvent.keyboard("{Control>}]{/Control}");
    await waitFor(() => expect(frames()[0]).toHaveAttribute("src", "https://example.com/docs"));

    const gated = ["browser.closeTab", "browser.reload", "browser.back", "browser.focusAddress"];
    expect(commandIds()).toEqual(expect.arrayContaining(gated));
    for (const hidden of [
      { activeMain: "editor" },
      // The welcome screen covers the panel while no worktree is selected.
      { activeMain: "browser", welcomeDismissed: false },
    ]) {
      act(() => useShell.setState(hidden));
      for (const id of gated) expect(commandIds()).not.toContain(id);
      expect(commandIds()).toContain("browser.newTab");
    }
    act(() => useShell.setState({ activeWorktree: "/repo" }));
    expect(commandIds()).toEqual(expect.arrayContaining(gated));
  });
});
