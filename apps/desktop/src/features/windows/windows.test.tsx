import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WindowInfo } from "./api";
import { popOut } from "./index";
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
    expect(container.querySelector("header[data-tauri-drag-region]")).not.toBeNull();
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
