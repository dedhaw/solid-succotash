import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DaemonEvent } from "../../lib/events";
import { CHANGED_EVENT } from "./Background";
import { Panel } from "./Panel";
import type { History, Notification, Settings } from "./types";

const mocks = vi.hoisted(() => ({
  handlers: [] as ((event: DaemonEvent) => void)[],
  daemonChanged: () => {},
  api: vi.fn(),
  isTauri: vi.fn(),
  isPermissionGranted: vi.fn(),
  requestPermission: vi.fn(),
}));

vi.mock("../../lib/events", () => ({
  subscribe: (handler: (event: DaemonEvent) => void, topic?: string) => {
    const wrapped = (event: DaemonEvent) => {
      if (!topic || event.topic === topic) handler(event);
    };
    mocks.handlers.push(wrapped);
    return () => mocks.handlers.splice(mocks.handlers.indexOf(wrapped), 1);
  },
}));

vi.mock("../../lib/daemon", async (original) => ({
  ...(await original<typeof import("../../lib/daemon")>()),
  api: mocks.api,
  isTauri: mocks.isTauri,
  onDaemonChange: (listener: () => void) => {
    mocks.daemonChanged = listener;
    return () => {};
  },
}));

vi.mock("@tauri-apps/plugin-notification", () => ({
  isPermissionGranted: mocks.isPermissionGranted,
  requestPermission: mocks.requestPermission,
  sendNotification: vi.fn(),
}));

function stubWebNotification(permission: NotificationPermission, afterRequest = permission) {
  const fake = {
    permission,
    requestPermission: vi.fn(async () => {
      fake.permission = afterRequest;
      return afterRequest;
    }),
  };
  vi.stubGlobal("Notification", fake);
  return fake.requestPermission;
}

const item = (over: Partial<Notification>): Notification => ({
  id: "n1",
  title: "claude finished in feat-login",
  body: "/repos/app/feat-login",
  level: "success",
  source: "agents",
  ts_ms: Date.now(),
  read: false,
  ...over,
});

/** A tiny stand-in for the daemon's `/api/notify`. */
let settings: Settings;
let history: Notification[];
let failing: Set<string>;

function fakeDaemon(path: string, options: { method?: string; body?: unknown } = {}) {
  const route = `${options.method ?? "GET"} ${path}`;
  if (failing.has(route)) return Promise.reject(new Error("daemon is offline"));
  const snapshot = (): History => ({
    notifications: history,
    unread: history.filter((n) => !n.read).length,
  });
  switch (route) {
    case "GET /api/notify":
      return Promise.resolve(snapshot());
    case "DELETE /api/notify":
      history = [];
      return Promise.resolve(undefined);
    case "POST /api/notify/read":
      history = history.map((n) => ({ ...n, read: true }));
      return Promise.resolve({ marked: history.length });
    case "GET /api/notify/settings":
      return Promise.resolve(settings);
    case "PATCH /api/notify/settings":
      settings = { ...settings, ...(options.body as Partial<Settings>) };
      return Promise.resolve(settings);
    case "POST /api/notify/test": {
      const sent = item({ id: "test", title: "Test notification", level: "info", source: "test" });
      history = [sent, ...history];
      return Promise.resolve(sent);
    }
    default:
      return Promise.reject(new Error(`unexpected call: ${route}`));
  }
}

/** Delivers an event the way the daemon's stream would. */
function emit(topic: string, kind: string, payload: unknown = {}) {
  act(() => {
    for (const handler of [...mocks.handlers]) handler({ topic, kind, payload, ts_ms: Date.now() });
  });
}

function called(method: string, path: string) {
  return mocks.api.mock.calls.filter(
    ([p, options]) => p === path && (options?.method ?? "GET") === method,
  );
}

beforeEach(() => {
  mocks.handlers.length = 0;
  vi.clearAllMocks();
  settings = { agents: true, terminals: "off", sound: true };
  history = [];
  failing = new Set();
  mocks.api.mockImplementation(fakeDaemon);
  mocks.isTauri.mockReturnValue(false);
  stubWebNotification("granted");
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("notification settings", () => {
  it("shows loading, then the saved settings and an empty history", async () => {
    settings = { agents: false, terminals: "failures", sound: true };
    render(<Panel />);
    expect(screen.getByText("Loading…")).toBeInTheDocument();

    expect(await screen.findByRole("checkbox", { name: "An agent finishes" })).not.toBeChecked();
    expect(screen.getByRole("combobox", { name: "A terminal command exits" })).toHaveValue(
      "failures",
    );
    expect(screen.getByRole("checkbox", { name: "Play a sound" })).toBeChecked();
    expect(screen.getByText(/Nothing yet/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Clear" })).not.toBeInTheDocument();
  });

  it("saves each change to the daemon", async () => {
    render(<Panel />);
    const agents = await screen.findByRole("checkbox", { name: "An agent finishes" });

    await userEvent.click(agents);
    expect(called("PATCH", "/api/notify/settings")[0]?.[1].body).toEqual({ agents: false });
    await waitFor(() => expect(agents).not.toBeChecked());

    await userEvent.selectOptions(
      screen.getByRole("combobox", { name: "A terminal command exits" }),
      "Only when it fails",
    );
    await userEvent.click(screen.getByRole("checkbox", { name: "Play a sound" }));
    await waitFor(() =>
      expect(settings).toEqual({ agents: false, terminals: "failures", sound: false }),
    );
    await waitFor(() =>
      expect(screen.getByRole("checkbox", { name: "Play a sound" })).not.toBeChecked(),
    );
  });

  it("says so when a change cannot be saved, and leaves the toggle as it was", async () => {
    render(<Panel />);
    const agents = await screen.findByRole("checkbox", { name: "An agent finishes" });
    failing.add("PATCH /api/notify/settings");

    await userEvent.click(agents);
    expect(await screen.findByRole("alert")).toHaveTextContent("daemon is offline");
    expect(agents).toBeChecked();
  });

  it("offers to try again when the daemon cannot be reached", async () => {
    failing.add("GET /api/notify/settings");
    render(<Panel />);
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Could not load notification settings: daemon is offline",
    );

    failing.clear();
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("checkbox", { name: "An agent finishes" })).toBeChecked();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("shows the other daemon's settings and history when the window moves to it", async () => {
    render(<Panel />);
    expect(await screen.findByRole("checkbox", { name: "Play a sound" })).toBeChecked();
    settings = { agents: false, terminals: "all", sound: false };
    history = [item({ title: "gemini finished in docs" })];
    act(() => mocks.daemonChanged());
    expect(await screen.findByText("gemini finished in docs")).toBeInTheDocument();
    expect(screen.getByRole("checkbox", { name: "Play a sound" })).not.toBeChecked();
  });

  it("follows settings changed on another device", async () => {
    render(<Panel />);
    const sound = await screen.findByRole("checkbox", { name: "Play a sound" });
    act(() => {
      for (const handler of mocks.handlers) {
        handler({
          topic: "notify",
          kind: "settings",
          payload: { agents: true, terminals: "all", sound: false },
          ts_ms: Date.now(),
        });
      }
    });
    expect(sound).not.toBeChecked();
    expect(screen.getByRole("combobox", { name: "A terminal command exits" })).toHaveValue("all");
  });
});

describe("an entry about an agent", () => {
  it("has the agent's mark, and only such an entry", async () => {
    history = [
      item({ id: "a", title: "claude finished in app", provider: "claude" }),
      item({ id: "b", title: "make test failed", source: "terminal" }),
    ];
    render(<Panel />);
    const [agent, terminal] = await screen.findAllByRole("listitem");
    expect(agent?.querySelector(".ag-logo")).toHaveAttribute("data-brand", "claude");
    expect(terminal?.querySelector(".ag-logo")).toBeNull();
  });
});

describe("sending a test", () => {
  it("asks the daemon to send one and confirms", async () => {
    render(<Panel />);
    await userEvent.click(await screen.findByRole("button", { name: "Send test notification" }));
    expect(await screen.findByText("Test sent.")).toBeInTheDocument();
    expect(called("POST", "/api/notify/test")).toHaveLength(1);
  });

  it("reports a failure", async () => {
    failing.add("POST /api/notify/test");
    render(<Panel />);
    await userEvent.click(await screen.findByRole("button", { name: "Send test notification" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("daemon is offline");
    expect(screen.queryByText("Test sent.")).not.toBeInTheDocument();
  });
});

describe("permission", () => {
  it("says when notifications are allowed and offers nothing to click", async () => {
    render(<Panel />);
    expect(await screen.findByText("Allowed on this device.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Allow notifications" })).not.toBeInTheDocument();
  });

  it("lets the user allow them from a browser", async () => {
    const request = stubWebNotification("default", "granted");
    render(<Panel />);
    await userEvent.click(await screen.findByRole("button", { name: "Allow notifications" }));
    expect(request).toHaveBeenCalledTimes(1);
    expect(await screen.findByText("Allowed on this device.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Allow notifications" })).not.toBeInTheDocument();
  });

  it("explains what to do when they were refused", async () => {
    const request = stubWebNotification("default", "denied");
    render(<Panel />);
    await userEvent.click(await screen.findByRole("button", { name: "Allow notifications" }));
    expect(request).toHaveBeenCalledTimes(1);
    expect(await screen.findByText(/Blocked on this device/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Allow notifications" })).not.toBeInTheDocument();
  });

  it("asks through the Tauri plugin inside the app", async () => {
    mocks.isTauri.mockReturnValue(true);
    stubWebNotification("default");
    mocks.isPermissionGranted.mockResolvedValue(false);
    mocks.requestPermission.mockResolvedValue("granted");
    render(<Panel />);
    await userEvent.click(await screen.findByRole("button", { name: "Allow notifications" }));
    expect(mocks.requestPermission).toHaveBeenCalledTimes(1);
    expect(await screen.findByText("Allowed on this device.")).toBeInTheDocument();
  });

  it("does not vouch for delivery in a development build on macOS", async () => {
    mocks.isTauri.mockReturnValue(true);
    mocks.isPermissionGranted.mockResolvedValue(true);
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Mozilla/5.0 (Macintosh)");
    render(<Panel />);
    expect(await screen.findByText(/banners appear under Terminal's name/)).toBeInTheDocument();
    expect(screen.queryByText("Allowed on this device.")).not.toBeInTheDocument();
  });

  it("says nothing of Terminal in a development build on an iPhone", async () => {
    mocks.isTauri.mockReturnValue(true);
    mocks.isPermissionGranted.mockResolvedValue(true);
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue(
      "Mozilla/5.0 (iPhone; CPU iPhone OS 27_3 like Mac OS X)",
    );
    render(<Panel />);
    expect(await screen.findByText("Allowed on this device.")).toBeInTheDocument();
  });

  it("trusts the answer in a released build on macOS", async () => {
    vi.stubEnv("DEV", false);
    mocks.isTauri.mockReturnValue(true);
    mocks.isPermissionGranted.mockResolvedValue(true);
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Mozilla/5.0 (Macintosh)");
    render(<Panel />);
    expect(await screen.findByText("Allowed on this device.")).toBeInTheDocument();
  });

  it("says when the device has no system notifications", async () => {
    vi.unstubAllGlobals();
    render(<Panel />);
    expect(await screen.findByText(/cannot show system notifications/)).toBeInTheDocument();
  });
});

describe("recent notifications", () => {
  beforeEach(() => {
    history = [
      item({ id: "n2", title: "codex failed in fix", body: "Exit code 2", level: "error" }),
      item({ id: "n1", read: true, ts_ms: Date.now() - 5 * 60_000 }),
    ];
  });

  it("lists them newest first with what happened and when", async () => {
    render(<Panel />);
    const rows = await screen.findAllByRole("listitem");
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveTextContent("Failed, unread: codex failed in fix");
    expect(rows[0]).toHaveTextContent("Exit code 2");
    expect(rows[0]).toHaveTextContent("Just now");
    expect(rows[1]).toHaveTextContent("Success: claude finished in feat-login");
    expect(rows[1]).toHaveTextContent("5 min ago");
    expect(screen.getByRole("heading", { name: "Recent (1 unread)" })).toBeInTheDocument();
  });

  it("gives the date of what happened more than an hour ago", async () => {
    history = [item({ ts_ms: new Date(2026, 2, 14, 15, 9).getTime() })];
    render(<Panel />);
    const row = await screen.findByRole("listitem");
    expect(row).toHaveTextContent(/14/);
    expect(row).toHaveTextContent(/09/);
    expect(row).not.toHaveTextContent(/ago|Just now/);
  });

  it("marks everything read", async () => {
    render(<Panel />);
    await userEvent.click(await screen.findByRole("button", { name: "Mark all read" }));
    expect(await screen.findByRole("heading", { name: "Recent" })).toBeInTheDocument();
    expect(called("POST", "/api/notify/read")).toHaveLength(1);
    expect(screen.queryByRole("button", { name: "Mark all read" })).not.toBeInTheDocument();
    expect(screen.getAllByRole("listitem")).toHaveLength(2);
  });

  it("clears the history", async () => {
    render(<Panel />);
    await userEvent.click(await screen.findByRole("button", { name: "Clear" }));
    expect(await screen.findByText(/Nothing yet/)).toBeInTheDocument();
    expect(called("DELETE", "/api/notify")).toHaveLength(1);
  });

  it("reads the history again after a command changed it from outside", async () => {
    render(<Panel />);
    await screen.findAllByRole("listitem");
    history = [];
    act(() => {
      window.dispatchEvent(new Event(CHANGED_EVENT));
    });
    expect(await screen.findByText(/Nothing yet/)).toBeInTheDocument();
  });

  it("adds a notification as it arrives", async () => {
    render(<Panel />);
    await screen.findAllByRole("listitem");
    history = [item({ id: "n3", title: "gemini finished in docs" }), ...history];
    emit("notify", "notification", history[0]);
    const list = await screen.findByRole("list");
    expect(await within(list).findByText("gemini finished in docs")).toBeInTheDocument();
    expect(screen.getAllByRole("listitem")).toHaveLength(3);
  });

  it("follows everything being marked read on another device", async () => {
    render(<Panel />);
    expect(await screen.findByRole("heading", { name: "Recent (1 unread)" })).toBeInTheDocument();
    history = history.map((n) => ({ ...n, read: true }));
    emit("notify", "history", { unread: 0 });
    expect(await screen.findByRole("heading", { name: "Recent" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Mark all read" })).not.toBeInTheDocument();
    expect(screen.getAllByRole("listitem")).toHaveLength(2);
  });

  it("follows the history being cleared on another device", async () => {
    render(<Panel />);
    await screen.findAllByRole("listitem");
    history = [];
    emit("notify", "history", { unread: 0 });
    expect(await screen.findByText(/Nothing yet/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Clear" })).not.toBeInTheDocument();
  });

  it("catches up on what it missed when the event stream reconnects", async () => {
    render(<Panel />);
    await screen.findAllByRole("listitem");
    // Both changed while the stream was down, so no event announced them.
    history = [item({ id: "n3", title: "gemini finished in docs" }), ...history];
    settings = { ...settings, sound: false };
    emit("connection", "open");
    expect(await screen.findByText("gemini finished in docs")).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Recent (2 unread)" })).toBeInTheDocument();
    await waitFor(() =>
      expect(screen.getByRole("checkbox", { name: "Play a sound" })).not.toBeChecked(),
    );
  });
});
