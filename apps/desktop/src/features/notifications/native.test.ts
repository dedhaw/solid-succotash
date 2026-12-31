import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getPermission, requestPermission, showNative } from "./native";

const mocks = vi.hoisted(() => ({
  isTauri: vi.fn(),
  isPermissionGranted: vi.fn(),
  requestPermission: vi.fn(),
  sendNotification: vi.fn(),
}));

vi.mock("../../lib/daemon", () => ({ isTauri: mocks.isTauri }));
vi.mock("@tauri-apps/plugin-notification", () => ({
  isPermissionGranted: mocks.isPermissionGranted,
  requestPermission: mocks.requestPermission,
  sendNotification: mocks.sendNotification,
}));

const CONTENT = { id: "n1", title: "claude finished", body: "/repo" };

beforeEach(() => {
  vi.clearAllMocks();
  mocks.isTauri.mockReturnValue(false);
  mocks.isPermissionGranted.mockResolvedValue(true);
});

afterEach(() => vi.unstubAllGlobals());

describe("asking for permission", () => {
  it("falls back to what is allowed now when asking fails", async () => {
    vi.stubGlobal("Notification", {
      permission: "denied",
      requestPermission: () => Promise.reject(new Error("not from a click")),
    });
    expect(await requestPermission()).toBe("denied");
  });

  it("says a device without system notifications has none", async () => {
    vi.stubGlobal("Notification", undefined);
    expect(await requestPermission()).toBe("unsupported");

    mocks.isTauri.mockReturnValue(true);
    mocks.isPermissionGranted.mockRejectedValue(new Error("no such plugin"));
    expect(await getPermission()).toBe("unsupported");
  });

  it("tells a refusal from not having been asked, inside the app", async () => {
    mocks.isTauri.mockReturnValue(true);
    mocks.isPermissionGranted.mockResolvedValue(false);
    vi.stubGlobal("Notification", { permission: "denied" });
    expect(await getPermission()).toBe("denied");
    vi.stubGlobal("Notification", { permission: "default" });
    expect(await getPermission()).toBe("default");
  });

  it("does not ask by itself when it cannot remember having asked", async () => {
    mocks.isTauri.mockReturnValue(true);
    mocks.isPermissionGranted.mockResolvedValue(false);
    vi.stubGlobal("Notification", { permission: "default" });
    const getItem = vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new DOMException("denied", "SecurityError");
    });
    // Otherwise every notification would raise the system's question again.
    expect(await showNative(CONTENT, true)).toBe(false);
    getItem.mockRestore();
    expect(mocks.requestPermission).not.toHaveBeenCalled();
    expect(mocks.sendNotification).not.toHaveBeenCalled();
  });
});

describe("showing one", () => {
  it("says it was not shown when the browser refuses the constructor", async () => {
    // Chrome on Android: allowed, but only a service worker may show one.
    vi.stubGlobal(
      "Notification",
      class {
        static permission = "granted";
        constructor() {
          throw new TypeError("Illegal constructor");
        }
      },
    );
    expect(await showNative(CONTENT, true)).toBe(false);
  });
});

describe("with several windows open", () => {
  /** This module as a window that has just opened would load it. */
  async function openWindow() {
    vi.resetModules();
    return import("./native");
  }

  it("only the window that holds the lock announces, and the next takes over", async () => {
    const waiting: (() => Promise<never>)[] = [];
    const request = vi.fn((_name: string, granted: () => Promise<never>) => {
      waiting.push(granted);
      return new Promise<never>(() => {});
    });
    vi.stubGlobal("navigator", { userAgent: "test", locks: { request } });

    const first = await openWindow();
    const second = await openWindow();
    expect(request.mock.calls.map(([name]) => name)).toEqual([
      "workspace.native-notifications",
      "workspace.native-notifications",
    ]);
    waiting[0]?.();
    expect(first.announcesNatively()).toBe(true);
    expect(second.announcesNatively()).toBe(false);
    // The first window closed: the browser hands the lock on.
    waiting[1]?.();
    expect(second.announcesNatively()).toBe(true);
  });

  it("announces where there are no locks", async () => {
    vi.stubGlobal("navigator", { userAgent: "test" });
    expect((await openWindow()).announcesNatively()).toBe(true);
  });
});
