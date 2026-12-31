import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const tauri = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: tauri.invoke }));

import { resetDaemon, setDaemon } from "./daemon";
import {
  canPickFolder,
  canReveal,
  fileManagerName,
  NativeUnavailableError,
  pickFolder,
  revealInFileManager,
} from "./native";

const EMBEDDED = { url: "http://127.0.0.1:50123", token: "launch-token" };

/** What `native_cmd` answers in a test. */
let native: (action: string, args: Record<string, unknown>) => unknown;

function nativeCalls(): unknown[] {
  return tauri.invoke.mock.calls
    .filter(([command]) => command === "native_cmd")
    .map(([, payload]) => payload);
}

function insideTauri(): void {
  Object.defineProperty(window, "__TAURI_INTERNALS__", { value: {}, configurable: true });
}

/** The desktop app as it starts: inside Tauri, on its own embedded daemon. */
async function desktopApp(): Promise<void> {
  insideTauri();
  await resetDaemon();
}

beforeEach(() => {
  localStorage.clear();
  native = () => null;
  tauri.invoke.mockReset().mockImplementation(async (command: string, payload: unknown) => {
    if (command === "daemon_info") return EMBEDDED;
    if (command === "native_cmd") {
      const { action, args } = payload as { action: string; args: Record<string, unknown> };
      return native(action, args);
    }
    throw new Error(`unexpected command ${command}`);
  });
});

afterEach(async () => {
  Reflect.deleteProperty(window, "__TAURI_INTERNALS__");
  localStorage.clear();
  await resetDaemon();
  vi.unstubAllGlobals();
});

describe("in the desktop app on its embedded daemon", () => {
  beforeEach(desktopApp);

  it("can pick and reveal", () => {
    expect(canPickFolder()).toBe(true);
    expect(canReveal()).toBe(true);
  });

  it("resolves to the folder the user chose", async () => {
    native = () => "/Users/me/code/repo";
    await expect(pickFolder({ title: "Open a repository" })).resolves.toBe("/Users/me/code/repo");
    expect(nativeCalls()).toEqual([
      { action: "pick_folder", args: { title: "Open a repository" } },
    ]);
  });

  it("resolves to null when the user cancels", async () => {
    native = () => null;
    await expect(pickFolder()).resolves.toBeNull();
  });

  it("rejects with a readable message when the dialog fails", async () => {
    native = () => Promise.reject("native: the folder dialog closed unexpectedly");
    const error = await pickFolder().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(NativeUnavailableError);
    expect((error as Error).message).toBe("the folder dialog closed unexpectedly");
  });

  it("keeps the message of a failure that is an Error already", async () => {
    native = () => Promise.reject(new Error("native: ipc is closed"));
    await expect(pickFolder()).rejects.toThrow(/^ipc is closed$/);
  });

  it("reveals exactly the path it was given", async () => {
    await expect(revealInFileManager("/Users/me/code/my repo")).resolves.toBeUndefined();
    expect(nativeCalls()).toEqual([{ action: "reveal", args: { path: "/Users/me/code/my repo" } }]);
  });

  it("rejects when the native side refuses the path", async () => {
    native = () => Promise.reject("native: not a folder: /etc/hosts");
    await expect(revealInFileManager("/etc/hosts")).rejects.toThrow(/^not a folder: \/etc\/hosts$/);
  });

  it("stops offering both once connected to another machine, and offers them again after", async () => {
    setDaemon({ url: "http://100.64.0.2:7433", token: "t" });
    expect(canPickFolder()).toBe(false);
    expect(canReveal()).toBe(false);
    await expect(pickFolder()).rejects.toBeInstanceOf(NativeUnavailableError);
    await expect(revealInFileManager("/srv/repo")).rejects.toBeInstanceOf(NativeUnavailableError);
    expect(nativeCalls()).toEqual([]);

    await resetDaemon();
    expect(canPickFolder()).toBe(true);
    expect(canReveal()).toBe(true);
  });
});

describe("where the daemon is not this computer's own", () => {
  async function expectUnavailable(): Promise<void> {
    expect(canPickFolder()).toBe(false);
    expect(canReveal()).toBe(false);
    await expect(pickFolder()).rejects.toBeInstanceOf(NativeUnavailableError);
    await expect(revealInFileManager("/code/repo")).rejects.toBeInstanceOf(NativeUnavailableError);
    expect(nativeCalls()).toEqual([]);
  }

  it("is unavailable in a browser tab, even on a loopback daemon", async () => {
    await resetDaemon();
    await expectUnavailable();
    setDaemon({ url: "http://127.0.0.1:7433" });
    await expectUnavailable();
  });

  it("is unavailable in the mobile app, which has no embedded daemon", async () => {
    insideTauri();
    tauri.invoke.mockImplementation(async (command: string) => {
      if (command === "daemon_info") throw "this build has no embedded daemon";
      return null;
    });
    await resetDaemon();
    await expectUnavailable();
    setDaemon({ url: "http://100.64.0.2:7433", token: "t" });
    await expectUnavailable();
  });

  it("is unavailable before the daemon target is known", async () => {
    vi.resetModules();
    insideTauri();
    const fresh = await import("./native");
    expect(fresh.canPickFolder()).toBe(false);
    expect(fresh.canReveal()).toBe(false);
  });
});

describe("fileManagerName", () => {
  it.each([
    ["Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15", "Finder"],
    ["Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36", "File Explorer"],
    ["Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/605.1.15", "file manager"],
  ])("%s -> %s", (userAgent, name) => {
    vi.stubGlobal("navigator", { userAgent });
    expect(fileManagerName()).toBe(name);
  });
});
