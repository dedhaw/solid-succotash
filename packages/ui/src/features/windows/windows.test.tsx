import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { listCommands, runCommand } from "../../app/commands";
import { useShell } from "../../app/store";
import { FakeBroadcastChannel } from "../../test/fakeBroadcastChannel";
import type { WindowInfo } from "./api";
import { WindowsCommands } from "./Background";
import feature, { newWorkspaceWindow, popOut } from "./index";
import { startIntentBridge } from "./intents";
import { WindowsPanel as Panel } from "./Panel";
import { mountWidgetChrome, WidgetChrome } from "./WidgetChrome";

const tauri = vi.hoisted(() => ({
  invoke: vi.fn(),
  listen: vi.fn(),
  close: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: tauri.invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: tauri.listen }));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({ close: tauri.close }),
}));

// In place before the app's modules load, so the channel between windows that
// they open is this in-process one.
await vi.hoisted(async () => {
  const { FakeBroadcastChannel } = await import("../../test/fakeBroadcastChannel");
  vi.stubGlobal("BroadcastChannel", FakeBroadcastChannel);
});

const MAIN: WindowInfo = {
  label: "main",
  feature: null,
  kind: "main",
  title: "Workspace",
  focused: true,
};
const TERMINAL: WindowInfo = {
  label: "panel:terminal",
  feature: "terminal",
  kind: "panel",
  title: "Terminal — Workspace",
  focused: false,
};
const AGENTS: WindowInfo = {
  label: "widget:agents",
  feature: "agents",
  kind: "widget",
  title: "Agents — Workspace",
  focused: false,
};

/** Makes `isTauri()` true or false for the test. */
function inDesktopApp(on: boolean) {
  if (on) Object.assign(window, { __TAURI_INTERNALS__: {} });
  else Reflect.deleteProperty(window, "__TAURI_INTERNALS__");
}

/** A fake native side holding a list of open windows. */
function fakeNative(initial: WindowInfo[]) {
  let open = [...initial];
  tauri.invoke.mockImplementation(async (command: string, payload: unknown) => {
    expect(command).toBe("windows_cmd");
    const { action, args } = payload as { action: string; args: { [key: string]: string } };
    if (action === "list") return open;
    if (action === "close") {
      open = open.filter((item) => item.label !== args.label);
      return null;
    }
    if (action === "close_all") {
      const before = open.length;
      open = open.filter((item) => item.kind === "main");
      return { closed: before - open.length };
    }
    if (action === "open_main") {
      const taken = open.filter((item) => item.kind === "main").length;
      const info: WindowInfo = {
        label: taken === 0 ? "main" : `main:${taken + 1}`,
        feature: null,
        kind: "main",
        title: "Workspace",
        focused: true,
      };
      open = [...open, info];
      return info;
    }
    if (action === "open") {
      const info: WindowInfo = {
        label: `${args.kind}:${args.feature}`,
        feature: args.feature ?? null,
        kind: args.kind as WindowInfo["kind"],
        title: `${args.title} — Workspace`,
        focused: true,
      };
      open = [...open.filter((item) => item.label !== info.label), info];
      return info;
    }
    return null;
  });
}

function calls(action: string) {
  return tauri.invoke.mock.calls
    .map(([, payload]) => payload as { action: string; args: Record<string, unknown> })
    .filter((payload) => payload.action === action)
    .map((payload) => payload.args);
}

beforeEach(() => {
  tauri.invoke.mockReset();
  tauri.close.mockReset();
  tauri.listen.mockReset().mockResolvedValue(() => {});
  window.history.replaceState(null, "", "/");
});

afterEach(() => {
  inDesktopApp(false);
  document.getElementById("widget-chrome")?.remove();
});

describe("popOut in the desktop app", () => {
  beforeEach(() => inDesktopApp(true));

  it("asks the native side for a panel window titled after the feature", async () => {
    fakeNative([MAIN]);
    await popOut("terminal");
    expect(calls("open")).toEqual([
      {
        feature: "terminal",
        kind: "panel",
        new: false,
        title: "Terminal",
        width: undefined,
        height: undefined,
      },
    ]);
  });

  it("passes widget, new and size options through", async () => {
    fakeNative([MAIN]);
    await popOut("agents", { widget: true, new: true, width: 300, height: 200 });
    expect(calls("open")).toEqual([
      { feature: "agents", kind: "widget", new: true, title: "Agents", width: 300, height: 200 },
    ]);
  });

  it("rejects when the native side refuses", async () => {
    tauri.invoke.mockRejectedValue('windows: invalid feature id "Nope"');
    await expect(popOut("Nope")).rejects.toBe('windows: invalid feature id "Nope"');
  });
});

describe("popOut in a browser", () => {
  it("opens the single-panel URL in a named window", async () => {
    const opened = { focus: vi.fn() };
    const open = vi.spyOn(window, "open").mockReturnValue(opened as unknown as Window);
    await popOut("terminal");
    expect(open).toHaveBeenCalledWith("/?view=terminal", "workspace-panel-terminal", "");
    expect(opened.focus).toHaveBeenCalled();
    expect(tauri.invoke).not.toHaveBeenCalled();
  });

  it("opens widgets as a small popup with widget=1", async () => {
    const open = vi.spyOn(window, "open").mockReturnValue({} as Window);
    await popOut("agents", { widget: true });
    expect(open).toHaveBeenCalledWith(
      "/?view=agents&widget=1",
      "workspace-widget-agents",
      "popup,width=320,height=220",
    );
  });

  it("opens a separate window when asked for a new one", async () => {
    const open = vi.spyOn(window, "open").mockReturnValue({} as Window);
    await popOut("terminal", { new: true });
    expect(open).toHaveBeenCalledWith("/?view=terminal", "_blank", "");
  });

  it("explains a blocked pop-up", async () => {
    vi.spyOn(window, "open").mockReturnValue(null);
    await expect(popOut("terminal")).rejects.toThrow(/blocked the new window/);
  });
});

describe("newWorkspaceWindow", () => {
  it("asks the native side for another full workspace window", async () => {
    inDesktopApp(true);
    fakeNative([MAIN]);
    const open = vi.spyOn(window, "open");
    await newWorkspaceWindow();
    expect(tauri.invoke).toHaveBeenCalledWith("windows_cmd", { action: "open_main", args: {} });
    expect(open).not.toHaveBeenCalled();
  });

  it("rejects when the native side refuses", async () => {
    inDesktopApp(true);
    tauri.invoke.mockRejectedValue("windows: not available on this platform");
    await expect(newWorkspaceWindow()).rejects.toBe("windows: not available on this platform");
  });

  it("opens the bare app URL in a new tab in a browser", async () => {
    // From inside some view: the new tab must still get the whole shell.
    window.history.replaceState(null, "", "/?view=terminal");
    const opened = { focus: vi.fn() };
    const open = vi.spyOn(window, "open").mockReturnValue(opened as unknown as Window);
    await newWorkspaceWindow();
    expect(open).toHaveBeenCalledWith("/", "_blank");
    expect(opened.focus).toHaveBeenCalled();
    expect(tauri.invoke).not.toHaveBeenCalled();
  });

  it("explains a blocked pop-up", async () => {
    vi.spyOn(window, "open").mockReturnValue(null);
    await expect(newWorkspaceWindow()).rejects.toThrow(/blocked the new window/);
  });
});

describe("window commands", () => {
  /** Mounts the commands and waits for the per-feature ones, which load lazily. */
  async function mount() {
    const view = render(<WindowsCommands />);
    await waitFor(() => expect(ids()).toContain("windows.open.terminal"));
    return view;
  }
  const ids = () => listCommands().map((command) => command.id);
  const find = (id: string) => listCommands().find((command) => command.id === id);

  it("is the feature's Background, so the shell mounts it outside the settings page", () => {
    expect([feature].flat().map((def) => def.Background)).toEqual([WindowsCommands]);
  });

  it("registers New window on Mod+Shift+N and no other shortcut", async () => {
    inDesktopApp(true);
    await mount();
    expect(find("windows.new")).toMatchObject({
      title: "New window",
      group: "Windows",
      shortcut: "Mod+Shift+N",
    });
    const mine = listCommands().filter((command) => command.id.startsWith("windows."));
    expect(mine.every((command) => command.group === "Windows")).toBe(true);
    expect(mine.filter((command) => command.shortcut).map((command) => command.id)).toEqual([
      "windows.new",
    ]);
  });

  it("opens a new workspace window", async () => {
    inDesktopApp(true);
    fakeNative([MAIN]);
    await mount();
    expect(runCommand("windows.new")).toBe(true);
    await waitFor(() => expect(calls("open_main")).toHaveLength(1));
  });

  it("offers every main-area feature as a window and as a widget, and nothing else", async () => {
    inDesktopApp(true);
    fakeNative([MAIN]);
    await mount();
    const { featuresIn } = await import("../registry");
    const main = featuresIn("main");
    expect(main.length).toBeGreaterThan(0);
    for (const item of main) {
      expect(find(`windows.open.${item.id}`)?.title).toBe(`Open ${item.title} in a new window`);
      expect(find(`windows.widget.${item.id}`)?.title).toBe(`Open ${item.title} as a widget`);
    }
    // Settings pages are not offered.
    expect(ids()).not.toContain("windows.open.windows");
    expect(ids()).not.toContain("windows.open.worktrees");
    expect(ids().filter((id) => id.startsWith("windows.open."))).toHaveLength(main.length);

    runCommand("windows.open.terminal");
    runCommand("windows.widget.editor");
    await waitFor(() => expect(calls("open")).toHaveLength(2));
    expect(calls("open")).toMatchObject([
      { feature: "terminal", kind: "panel", new: false, title: "Terminal" },
      { feature: "editor", kind: "widget", new: false, title: "Editor" },
    ]);
  });

  it("closes all pop-out windows, in the desktop app only", async () => {
    inDesktopApp(true);
    fakeNative([MAIN, TERMINAL, AGENTS]);
    const { unmount } = await mount();
    expect(find("windows.closeAll")?.title).toBe("Close all pop-out windows");
    runCommand("windows.closeAll");
    await waitFor(() => expect(calls("close_all")).toEqual([{ kind: undefined }]));
    unmount();

    inDesktopApp(false);
    await mount();
    expect(ids()).not.toContain("windows.closeAll");
    expect(runCommand("windows.closeAll")).toBe(false);
  });

  it("closes the window it runs in", async () => {
    inDesktopApp(true);
    tauri.close.mockResolvedValue(undefined);
    await mount();
    expect(find("windows.close")?.title).toBe("Close this window");
    runCommand("windows.close");
    await waitFor(() => expect(tauri.close).toHaveBeenCalledTimes(1));
    expect(tauri.invoke).not.toHaveBeenCalled();
  });

  it("removes its commands when unmounted", async () => {
    const { unmount } = await mount();
    unmount();
    expect(ids().filter((id) => id.startsWith("windows."))).toEqual([]);
  });
});

describe("Windows settings panel", () => {
  it("lists open panel and widget windows, but not the main window", async () => {
    inDesktopApp(true);
    fakeNative([MAIN, TERMINAL, AGENTS]);
    render(<Panel />);

    const open = within(screen.getByRole("region", { name: "Open windows" }));
    expect(await open.findByText("Terminal — Workspace")).toBeInTheDocument();
    expect(open.getByText("Agents — Workspace")).toBeInTheDocument();
    expect(open.getByText("Widget")).toBeInTheDocument();
    expect(open.queryByText("Workspace")).not.toBeInTheDocument();
  });

  it("says so when nothing extra is open", async () => {
    inDesktopApp(true);
    fakeNative([MAIN]);
    render(<Panel />);
    expect(await screen.findByText(/No extra windows are open/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Close all" })).not.toBeInTheDocument();
  });

  it("focuses and closes a window", async () => {
    inDesktopApp(true);
    fakeNative([MAIN, TERMINAL, AGENTS]);
    render(<Panel />);

    await userEvent.click(
      await screen.findByRole("button", { name: "Focus Terminal — Workspace" }),
    );
    expect(calls("focus")).toEqual([{ label: "panel:terminal" }]);

    await userEvent.click(screen.getByRole("button", { name: "Close Terminal — Workspace" }));
    expect(calls("close")).toEqual([{ label: "panel:terminal" }]);
    await waitFor(() => expect(screen.queryByText("Terminal — Workspace")).not.toBeInTheDocument());
    expect(screen.getByText("Agents — Workspace")).toBeInTheDocument();
  });

  it("closes every extra window", async () => {
    inDesktopApp(true);
    fakeNative([MAIN, TERMINAL, AGENTS]);
    render(<Panel />);
    await userEvent.click(await screen.findByRole("button", { name: "Close all" }));
    expect(calls("close_all")).toHaveLength(1);
    expect(await screen.findByText(/No extra windows are open/)).toBeInTheDocument();
  });

  it("does not offer a feature that has no panel, such as Search", async () => {
    render(<Panel />);
    expect(await screen.findByRole("button", { name: "Open Terminal as a window" })).toBeVisible();
    expect(screen.queryByRole("button", { name: "Open Search as a window" })).toBeNull();
  });

  it("opens any registered feature as a window or a widget", async () => {
    inDesktopApp(true);
    fakeNative([MAIN]);
    render(<Panel />);

    await userEvent.click(await screen.findByRole("button", { name: "Open Editor as a window" }));
    await userEvent.click(screen.getByRole("button", { name: "Open Agents as a widget" }));
    expect(calls("open")).toMatchObject([
      { feature: "editor", kind: "panel" },
      { feature: "agents", kind: "widget" },
    ]);
    // The list is re-read, so the new windows show up.
    const open = within(screen.getByRole("region", { name: "Open windows" }));
    expect(await open.findByText("Agents — Workspace")).toBeInTheDocument();
    // This panel does not offer to pop itself out.
    expect(screen.queryByRole("button", { name: "Open Windows as a window" })).toBeNull();
  });

  it("refreshes when the native side reports a change", async () => {
    inDesktopApp(true);
    fakeNative([MAIN]);
    render(<Panel />);
    await screen.findByText(/No extra windows are open/);
    expect(tauri.listen).toHaveBeenCalledWith("windows:changed", expect.any(Function));

    fakeNative([MAIN, AGENTS]);
    const [, notify] = tauri.listen.mock.calls[0] as [string, () => void];
    notify();
    expect(await screen.findByText("Agents — Workspace")).toBeInTheDocument();
  });

  it("shows the error when an action fails", async () => {
    inDesktopApp(true);
    fakeNative([MAIN, TERMINAL]);
    render(<Panel />);
    const close = await screen.findByRole("button", { name: "Close Terminal — Workspace" });

    tauri.invoke.mockImplementation(async (_command: string, payload: { action: string }) => {
      if (payload.action === "close") throw 'windows: no window "panel:terminal"';
      return [MAIN, TERMINAL];
    });
    await userEvent.click(close);
    expect(await screen.findByRole("alert")).toHaveTextContent("no window");
  });

  it("shows the error when the list cannot be read", async () => {
    inDesktopApp(true);
    tauri.invoke.mockRejectedValue(new Error("command windows_cmd not found"));
    render(<Panel />);
    expect(await screen.findByRole("alert")).toHaveTextContent("windows_cmd not found");
  });

  it("still opens windows in a browser, where they cannot be listed", async () => {
    const open = vi.spyOn(window, "open").mockReturnValue({} as Window);
    render(<Panel />);
    expect(screen.getByText(/only be listed in the desktop app/)).toBeInTheDocument();
    await userEvent.click(await screen.findByRole("button", { name: "Open Agents as a widget" }));
    expect(open).toHaveBeenCalledWith(
      "/?view=agents&widget=1",
      "workspace-widget-agents",
      "popup,width=320,height=220",
    );
    expect(tauri.invoke).not.toHaveBeenCalled();
  });
});

describe("widget header", () => {
  it("shows the feature title and a drag region", async () => {
    const { container } = render(<WidgetChrome featureId="agents" />);
    expect(await screen.findByText("Agents")).toBeInTheDocument();
    // "deep", not bare: a bare attribute only drags from the header's own
    // background, and the title covers nearly all of it.
    const header = container.querySelector("header");
    expect(header).toHaveAttribute("data-tauri-drag-region", "deep");
    expect(header).toContainElement(screen.getByText("Agents"));
    // Tauri never drags from a button unless it is marked as a drag region.
    expect(screen.getByRole("button", { name: "Close widget" })).not.toHaveAttribute(
      "data-tauri-drag-region",
    );
  });

  it("closes its own window in the desktop app", async () => {
    inDesktopApp(true);
    tauri.close.mockResolvedValue(undefined);
    render(<WidgetChrome featureId="agents" />);
    await userEvent.click(screen.getByRole("button", { name: "Close widget" }));
    await waitFor(() => expect(tauri.close).toHaveBeenCalledTimes(1));
  });

  it("closes the browser window outside the desktop app", async () => {
    const close = vi.spyOn(window, "close").mockImplementation(() => {});
    render(<WidgetChrome featureId="agents" />);
    await userEvent.click(screen.getByRole("button", { name: "Close widget" }));
    await waitFor(() => expect(close).toHaveBeenCalledTimes(1));
  });

  it("mounts only in widget windows, and only once", async () => {
    expect(mountWidgetChrome()).toBe(false);
    window.history.replaceState(null, "", "/?view=agents");
    expect(mountWidgetChrome()).toBe(false);

    window.history.replaceState(null, "", "/?view=agents&widget=1");
    expect(mountWidgetChrome()).toBe(true);
    expect(mountWidgetChrome()).toBe(false);
    expect(await screen.findByRole("button", { name: "Close widget" })).toBeInTheDocument();
  });
});

describe("requests for a panel this window does not show", () => {
  /** Another window of the app, as seen from this one. */
  let other: FakeBroadcastChannel;
  let received: unknown[];

  beforeEach(() => {
    received = [];
    other = new FakeBroadcastChannel("workspace.windows");
    other.addEventListener("message", (event) => received.push((event as MessageEvent).data));
    useShell.setState({ activeMain: "editor", welcomeDismissed: false });
  });

  afterEach(() => other.close());

  function request(name: string, detail: unknown) {
    window.dispatchEvent(new CustomEvent(name, { detail }));
  }

  it("go from a widget to the main window, which comes to the front", async () => {
    inDesktopApp(true);
    fakeNative([MAIN, AGENTS]);
    window.history.replaceState(null, "", "/?view=agents&widget=1");

    request("workspace:focus-terminal", { id: "t1" });

    expect(received).toEqual([
      { type: "intent", event: "workspace:focus-terminal", detail: { id: "t1" } },
    ]);
    await waitFor(() => expect(calls("focus")).toEqual([{ label: "main" }]));
  });

  it("go from a pop-out in a browser too", () => {
    window.history.replaceState(null, "", "/?view=terminal");
    request("workspace:open-url", { url: "http://localhost:3000/" });
    request("workspace:open-file", { path: "/repo/README.md" });
    expect(received).toEqual([
      { type: "intent", event: "workspace:open-url", detail: { url: "http://localhost:3000/" } },
      { type: "intent", event: "workspace:open-file", detail: { path: "/repo/README.md" } },
    ]);
    expect(tauri.invoke).not.toHaveBeenCalled();
  });

  it("stay in a window that shows the wanted panel, and in the main window", () => {
    window.history.replaceState(null, "", "/?view=terminal");
    request("workspace:focus-terminal", { id: "t1" });
    window.history.replaceState(null, "", "/");
    request("workspace:focus-terminal", { id: "t1" });
    request("workspace:open-url", { url: "http://localhost:3000/" });
    expect(received).toEqual([]);
  });

  it("are shown by the main window when another window sends them", () => {
    const seen: unknown[] = [];
    const onFocus = (event: Event) => seen.push((event as CustomEvent).detail);
    window.addEventListener("workspace:focus-terminal", onFocus);

    other.postMessage({ type: "intent", event: "workspace:focus-terminal", detail: { id: "t1" } });

    window.removeEventListener("workspace:focus-terminal", onFocus);
    expect(seen).toEqual([{ id: "t1" }]);
    expect(useShell.getState().activeMain).toBe("terminal");
    // The panels are behind the welcome screen while no worktree is selected.
    expect(useShell.getState().welcomeDismissed).toBe(true);
    // Raised again for the panel here, not sent round to the other windows.
    expect(received).toEqual([]);
  });

  it("are left alone by other pop-outs, and unknown ones by everyone", () => {
    const onEvent = vi.fn();
    window.addEventListener("workspace:focus-terminal", onEvent);
    window.addEventListener("workspace:made-up", onEvent);

    other.postMessage({ type: "intent", event: "workspace:made-up", detail: null });
    other.postMessage({ type: "intent", detail: null });
    other.postMessage("intent");
    window.history.replaceState(null, "", "/?view=editor");
    other.postMessage({ type: "intent", event: "workspace:focus-terminal", detail: { id: "t1" } });

    window.removeEventListener("workspace:focus-terminal", onEvent);
    window.removeEventListener("workspace:made-up", onEvent);
    expect(onEvent).not.toHaveBeenCalled();
    expect(useShell.getState().activeMain).toBe("editor");
  });

  it("bring the window that opened this one to the front, when the browser lets them", () => {
    const opener = window.opener;
    window.history.replaceState(null, "", "/?view=terminal");
    try {
      const focus = vi.fn();
      window.opener = { focus };
      request("workspace:open-url", { url: "http://localhost:3000/" });
      expect(focus).toHaveBeenCalledTimes(1);

      // Refused, as for a window of another origin: the request goes all the same.
      window.opener = {
        focus: () => {
          throw new DOMException("cross-origin", "SecurityError");
        },
      };
      request("workspace:open-url", { url: "http://localhost:4000/" });
      expect(received).toHaveLength(2);
    } finally {
      window.opener = opener;
    }
  });

  it("are no longer carried once the bridge is stopped", () => {
    window.history.replaceState(null, "", "/?view=agents");
    const unsubscribe = vi.fn();
    const channel = { post: vi.fn(), subscribe: vi.fn(() => unsubscribe) };
    const stop = startIntentBridge(channel);
    request("workspace:open-file", { path: "/repo/a.ts" });
    expect(channel.post).toHaveBeenCalledTimes(1);
    stop();
    request("workspace:open-file", { path: "/repo/b.ts" });
    expect(channel.post).toHaveBeenCalledTimes(1);
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });
});
