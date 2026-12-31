import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { listCommands, runCommand } from "../../app/commands";
import type { DaemonEvent } from "../../lib/events";
import { Background, CHANGED_EVENT, ERROR_TOAST_MS, STALE_AFTER_MS, TOAST_MS } from "./Background";

const mocks = vi.hoisted(() => ({
  handlers: [] as { handler: (event: unknown) => void; topic?: string }[],
  unsubscribe: vi.fn(),
  api: vi.fn(),
  isTauri: vi.fn(),
  isPermissionGranted: vi.fn(),
  requestPermission: vi.fn(),
  sendNotification: vi.fn(),
}));

vi.mock("../../lib/events", () => ({
  subscribe: (handler: (event: unknown) => void, topic?: string) => {
    const entry = { handler, topic };
    mocks.handlers.push(entry);
    return () => {
      mocks.handlers.splice(mocks.handlers.indexOf(entry), 1);
      mocks.unsubscribe();
    };
  },
}));

vi.mock("../../lib/daemon", () => ({
  api: mocks.api,
  isTauri: mocks.isTauri,
  onDaemonChange: () => () => {},
}));

vi.mock("@tauri-apps/plugin-notification", () => ({
  isPermissionGranted: mocks.isPermissionGranted,
  requestPermission: mocks.requestPermission,
  sendNotification: mocks.sendNotification,
}));

/** Stands in for the browser's Notification API, which jsdom does not have. */
const webShown = vi.fn();
function stubWebNotification(permission: NotificationPermission) {
  const requestPermission = vi.fn().mockResolvedValue(permission);
  class FakeNotification {
    static permission = permission;
    static requestPermission = requestPermission;
    constructor(title: string, options?: NotificationOptions) {
      webShown(title, options);
    }
  }
  vi.stubGlobal("Notification", FakeNotification);
  return requestPermission;
}

function emit(payload: unknown, overrides: Partial<DaemonEvent> = {}) {
  const event = { topic: "notify", kind: "notification", payload, ts_ms: Date.now(), ...overrides };
  act(() => {
    for (const { handler, topic } of [...mocks.handlers]) {
      if (!topic || topic === event.topic) handler(event);
    }
  });
}

const done = {
  id: "n1",
  title: "claude finished in feat-login",
  body: "/repos/app/feat-login",
  level: "success",
  source: "agents",
};

beforeEach(() => {
  mocks.handlers.length = 0;
  vi.clearAllMocks();
  webShown.mockReset();
  mocks.api.mockResolvedValue({ agents: true, terminals: "off", sound: true });
  mocks.isTauri.mockReturnValue(false);
  mocks.isPermissionGranted.mockResolvedValue(true);
  mocks.requestPermission.mockResolvedValue("granted");
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("notification toasts", () => {
  it("listens to the notify topic and shows nothing until something happens", () => {
    render(<Background />);
    expect(mocks.handlers.map((entry) => entry.topic)).toEqual(["notify", "connection"]);
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });

  it("shows a toast that dismisses itself", () => {
    vi.useFakeTimers();
    render(<Background />);
    emit(done);

    const toast = screen.getByRole("status");
    expect(toast).toHaveTextContent("claude finished in feat-login");
    expect(toast).toHaveTextContent("/repos/app/feat-login");

    act(() => {
      vi.advanceTimersByTime(TOAST_MS - 1);
    });
    expect(screen.getByRole("status")).toBeInTheDocument();
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });

  it("keeps a failure on screen longer, as an alert", () => {
    vi.useFakeTimers();
    render(<Background />);
    emit({ ...done, level: "error", title: "codex failed in fix", body: "Exit code 2" });

    act(() => {
      vi.advanceTimersByTime(TOAST_MS);
    });
    expect(screen.getByRole("alert")).toHaveTextContent("codex failed in fix");
    act(() => {
      vi.advanceTimersByTime(ERROR_TOAST_MS - TOAST_MS);
    });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("can be dismissed by hand, leaving the others", async () => {
    render(<Background />);
    emit(done);
    emit({ ...done, id: "n2", title: "gemini finished in docs" });
    expect(screen.getAllByRole("status")).toHaveLength(2);

    const [first] = screen.getAllByRole("button", { name: "Dismiss" });
    await userEvent.click(first as HTMLElement);
    const left = screen.getAllByRole("status");
    expect(left).toHaveLength(1);
    expect(left[0]).toHaveTextContent("gemini finished in docs");
  });

  it("shows the same notification only once", () => {
    render(<Background />);
    emit(done);
    emit(done);
    expect(screen.getAllByRole("status")).toHaveLength(1);
  });

  it("does not announce something that happened before it was listening", async () => {
    stubWebNotification("granted");
    render(<Background />);
    emit(done, { ts_ms: Date.now() - STALE_AFTER_MS - 1000 });
    emit({ ...done, id: "fresh", title: "fresh one" });

    await waitFor(() => expect(webShown).toHaveBeenCalledTimes(1));
    expect(webShown).toHaveBeenCalledWith("fresh one", expect.anything());
    expect(screen.getAllByRole("status")).toHaveLength(1);
  });

  it("ignores payloads that are not notifications", () => {
    render(<Background />);
    emit(null);
    emit("text");
    emit({ id: 7, title: "wrong id type" });
    emit({ id: "x" });
    emit(done, { kind: "something-else" });
    expect(screen.queryByRole("status")).not.toBeInTheDocument();

    // Unknown level and missing body still show, as plain info.
    emit({ id: "odd", title: "Half a payload", level: "purple" });
    expect(screen.getByRole("status")).toHaveTextContent("Half a payload");
  });

  it("does not announce a change to the history, such as an agent the user stopped", async () => {
    stubWebNotification("granted");
    render(<Background />);
    emit({ unread: 1 }, { kind: "history" });
    // Even if a daemon sent the entry along with it.
    emit({ ...done, title: "claude stopped in feat-login", level: "info" }, { kind: "history" });
    emit({ ...done, id: "fresh", title: "fresh one" });
    await waitFor(() => expect(webShown).toHaveBeenCalledTimes(1));
    expect(webShown).toHaveBeenLastCalledWith("fresh one", expect.anything());
    expect(screen.getAllByRole("status")).toHaveLength(1);
    expect(screen.queryByText("claude stopped in feat-login")).not.toBeInTheDocument();
  });

  it("does not announce old notifications again when the stream reconnects", async () => {
    stubWebNotification("granted");
    render(<Background />);
    emit(done);
    await waitFor(() => expect(webShown).toHaveBeenCalledTimes(1));
    await userEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByRole("status")).not.toBeInTheDocument();

    emit({}, { topic: "connection", kind: "open" });
    emit(done);
    emit({ ...done, id: "n2", title: "gemini finished in docs" });
    await waitFor(() => expect(webShown).toHaveBeenCalledTimes(2));
    expect(webShown).toHaveBeenLastCalledWith("gemini finished in docs", expect.anything());
    expect(screen.getAllByRole("status")).toHaveLength(1);
  });

  it("reloads the sound setting when the stream reconnects", async () => {
    stubWebNotification("granted");
    render(<Background />);
    await waitFor(() => expect(mocks.api).toHaveBeenCalledTimes(1));
    // Turned off on another device while this one was disconnected.
    mocks.api.mockResolvedValue({ agents: true, terminals: "off", sound: false });
    emit({}, { topic: "connection", kind: "open" });
    await waitFor(() => expect(mocks.api).toHaveBeenCalledTimes(2));
    emit(done);
    await waitFor(() => expect(webShown).toHaveBeenCalledTimes(1));
    expect(webShown).toHaveBeenLastCalledWith(
      done.title,
      expect.objectContaining({ silent: true }),
    );
  });

  it("stops listening when unmounted", () => {
    const { unmount } = render(<Background />);
    unmount();
    expect(mocks.handlers).toHaveLength(0);
    expect(mocks.unsubscribe).toHaveBeenCalledTimes(2);
  });
});

describe("system notifications in the app (Tauri)", () => {
  beforeEach(() => {
    mocks.isTauri.mockReturnValue(true);
    // The real webview has the API; "default" means the plugin is asked.
    stubWebNotification("default");
  });

  it("sends a native notification when permission is granted", async () => {
    render(<Background />);
    await waitFor(() => expect(mocks.api).toHaveBeenCalledWith("/api/notify/settings"));
    emit(done);

    await waitFor(() => expect(mocks.sendNotification).toHaveBeenCalledTimes(1));
    expect(mocks.sendNotification).toHaveBeenCalledWith({
      title: "claude finished in feat-login",
      body: "/repos/app/feat-login",
      sound: "Ping",
    });
    expect(mocks.requestPermission).not.toHaveBeenCalled();
    expect(webShown).not.toHaveBeenCalled();
  });

  it("asks for permission once, then sends", async () => {
    mocks.isPermissionGranted.mockResolvedValue(false);
    mocks.requestPermission.mockResolvedValue("granted");
    render(<Background />);
    emit(done);

    await waitFor(() => expect(mocks.sendNotification).toHaveBeenCalledTimes(1));
    expect(mocks.requestPermission).toHaveBeenCalledTimes(1);
  });

  it("stays quiet when permission is refused, and does not ask again", async () => {
    mocks.isPermissionGranted.mockResolvedValue(false);
    mocks.requestPermission.mockResolvedValue("denied");
    render(<Background />);

    emit(done);
    await waitFor(() => expect(mocks.requestPermission).toHaveBeenCalledTimes(1));
    emit({ ...done, id: "n2", title: "second" });
    await waitFor(() => expect(mocks.isPermissionGranted).toHaveBeenCalledTimes(2));
    // Let the second attempt run to its end before asserting what it did not do.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    expect(mocks.requestPermission).toHaveBeenCalledTimes(1);
    expect(mocks.sendNotification).not.toHaveBeenCalled();
    // The toasts are still there: the app itself always tells the user.
    expect(screen.getAllByRole("status")).toHaveLength(2);
  });

  it("still shows the toast when the plugin fails", async () => {
    mocks.isPermissionGranted.mockRejectedValue(new Error("plugin not available"));
    render(<Background />);
    emit(done);
    await waitFor(() => expect(mocks.isPermissionGranted).toHaveBeenCalled());
    expect(screen.getByRole("status")).toHaveTextContent("claude finished");
    expect(mocks.sendNotification).not.toHaveBeenCalled();
  });

  it("sends without a sound when the setting is off, and follows changes", async () => {
    mocks.api.mockResolvedValue({ agents: true, terminals: "off", sound: false });
    render(<Background />);
    await waitFor(() => expect(mocks.api).toHaveBeenCalled());
    await act(async () => {});

    emit(done);
    await waitFor(() => expect(mocks.sendNotification).toHaveBeenCalledTimes(1));
    expect(mocks.sendNotification.mock.calls[0]?.[0].sound).toBeUndefined();

    emit({ agents: true, terminals: "off", sound: true }, { kind: "settings" });
    emit({ ...done, id: "n2" });
    await waitFor(() => expect(mocks.sendNotification).toHaveBeenCalledTimes(2));
    expect(mocks.sendNotification.mock.calls[1]?.[0].sound).toBe("Ping");
  });
});

describe("system notifications in a browser", () => {
  it("uses the web Notification API when allowed", async () => {
    stubWebNotification("granted");
    render(<Background />);
    emit({ ...done, body: "" });

    await waitFor(() => expect(webShown).toHaveBeenCalledTimes(1));
    expect(webShown).toHaveBeenCalledWith("claude finished in feat-login", {
      body: undefined,
      silent: false,
      tag: "n1",
    });
    expect(mocks.sendNotification).not.toHaveBeenCalled();
  });

  it("never prompts by itself, and shows only the toast until allowed", async () => {
    const request = stubWebNotification("default");
    render(<Background />);
    emit(done);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(request).not.toHaveBeenCalled();
    expect(webShown).not.toHaveBeenCalled();
    expect(screen.getByRole("status")).toBeInTheDocument();
  });

  it("works where there is no Notification API at all", async () => {
    render(<Background />);
    emit(done);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(screen.getByRole("status")).toBeInTheDocument();
  });

  it("keeps working when the daemon has no notify settings yet", async () => {
    stubWebNotification("granted");
    mocks.api.mockRejectedValue(new Error("not implemented"));
    render(<Background />);
    emit(done);
    await waitFor(() => expect(webShown).toHaveBeenCalledTimes(1));
    expect(webShown.mock.calls[0]?.[1]).toMatchObject({ silent: false });
  });
});

describe("notification commands", () => {
  async function run(id: string) {
    await act(async () => {
      expect(runCommand(id)).toBe(true);
    });
  }

  it("are there while the settings page is closed, without shortcuts", async () => {
    render(<Background />);
    await act(async () => {});
    const mine = listCommands().filter((command) => command.group === "Notifications");
    expect(mine.map((command) => command.id)).toEqual([
      "notifications.markAllRead",
      "notifications.clear",
      "notifications.test",
      "notifications.toggleSound",
      "notifications.toggleAgents",
    ]);
    expect(mine.every((command) => command.shortcut === undefined)).toBe(true);
  });

  it("marks all read, clears the history and sends a test, telling the open page", async () => {
    const changed = vi.fn();
    window.addEventListener(CHANGED_EVENT, changed);
    render(<Background />);

    await run("notifications.markAllRead");
    expect(mocks.api).toHaveBeenCalledWith("/api/notify/read", { method: "POST" });
    await run("notifications.clear");
    expect(mocks.api).toHaveBeenCalledWith("/api/notify", { method: "DELETE" });
    await run("notifications.test");
    expect(mocks.api).toHaveBeenCalledWith("/api/notify/test", { method: "POST" });
    expect(changed).toHaveBeenCalledTimes(3);
    window.removeEventListener(CHANGED_EVENT, changed);
  });

  it("flips a setting from what the daemon holds now", async () => {
    mocks.api.mockResolvedValue({ agents: false, terminals: "off", sound: true });
    render(<Background />);

    await run("notifications.toggleSound");
    expect(mocks.api).toHaveBeenCalledWith("/api/notify/settings", {
      method: "PATCH",
      body: { sound: false },
    });
    await run("notifications.toggleAgents");
    expect(mocks.api).toHaveBeenCalledWith("/api/notify/settings", {
      method: "PATCH",
      body: { agents: true },
    });
  });

  it("shows a failed command as a toast", async () => {
    render(<Background />);
    await act(async () => {});
    mocks.api.mockRejectedValue(new Error("daemon unreachable"));

    await run("notifications.clear");
    const toast = screen.getByRole("alert");
    expect(toast).toHaveTextContent("Could not clear notifications");
    expect(toast).toHaveTextContent("daemon unreachable");
  });

  it("asks for system permission only while it has not been asked", async () => {
    const request = stubWebNotification("default");
    render(<Background />);
    await act(async () => {});

    await run("notifications.allow");
    expect(request).toHaveBeenCalled();
  });
});
