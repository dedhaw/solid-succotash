import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const tauri = vi.hoisted(() => ({ invoke: vi.fn(), listen: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: tauri.invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: tauri.listen }));

import {
  appVersion,
  checkForUpdate,
  installUpdate,
  isPreAlpha,
  UPDATE_PROGRESS_EVENT,
  versionLabel,
  versionName,
} from "./updates";

function insideTauri(): void {
  Object.defineProperty(window, "__TAURI_INTERNALS__", { value: {}, configurable: true });
}

beforeEach(() => {
  tauri.invoke.mockReset();
  tauri.listen.mockReset().mockResolvedValue(() => {});
});

afterEach(() => {
  Reflect.deleteProperty(window, "__TAURI_INTERNALS__");
});

describe("versionLabel", () => {
  it.each([
    ["0.0.0", "v0.0p-a"],
    ["0.0.3", "v0.0p-a"],
    ["0.4.12", "v0.4p-a"],
    ["0.0.1-rc.1", "v0.0p-a"],
    ["v0.0.0", "v0.0p-a"],
    ["1.0.0", "v1.0"],
    ["1.2.0", "v1.2"],
    ["12.30.4+build.5", "v12.30"],
    [" 2.1.0 ", "v2.1"],
  ])("%s is %s", (version, label) => {
    expect(versionLabel(version)).toBe(label);
  });

  it("shows what is not a version as it is", () => {
    expect(versionLabel("nightly")).toBe("nightly");
    expect(versionLabel("1")).toBe("1");
  });

  it("calls major version 0 the pre-alpha, in the full name too", () => {
    expect(isPreAlpha("0.9.0")).toBe(true);
    expect(isPreAlpha("1.0.0")).toBe(false);
    expect(versionName("0.0.3")).toBe("Workspace 0.0.3 (pre-alpha)");
    expect(versionName("1.2.0")).toBe("Workspace 1.2.0");
  });
});

describe("appVersion", () => {
  it("is null in a browser tab, without asking", async () => {
    expect(await appVersion()).toBeNull();
    expect(tauri.invoke).not.toHaveBeenCalled();
  });

  it("is the app's answer in the Mac app", async () => {
    insideTauri();
    tauri.invoke.mockResolvedValue({ version: "0.0.0" });
    expect(await appVersion()).toBe("0.0.0");
    expect(tauri.invoke).toHaveBeenCalledWith("updates_cmd", { action: "version", args: {} });
  });

  it("is null where the app has no such command (the phone)", async () => {
    insideTauri();
    tauri.invoke.mockRejectedValue("Command updates_cmd not found");
    expect(await appVersion()).toBeNull();
  });

  it("is null for an answer that is not a version", async () => {
    insideTauri();
    tauri.invoke.mockResolvedValue({ version: "" });
    expect(await appVersion()).toBeNull();
  });
});

describe("checkForUpdate", () => {
  it("passes the answer on", async () => {
    const available = { version: "0.0.4", notes: "Faster.", date: "2027-01-02" };
    tauri.invoke.mockResolvedValue({ current: "0.0.3", available });
    expect(await checkForUpdate()).toEqual({ current: "0.0.3", available });
    expect(tauri.invoke).toHaveBeenCalledWith("updates_cmd", { action: "check", args: {} });
  });

  it("rejects with the reason alone", async () => {
    tauri.invoke.mockRejectedValue("updates: the update server did not answer");
    await expect(checkForUpdate()).rejects.toThrow(/^the update server did not answer$/);
  });
});

describe("installUpdate", () => {
  it("reports progress while it runs and stops listening after", async () => {
    const unlisten = vi.fn();
    let emit: (event: { payload: unknown }) => void = () => {};
    tauri.listen.mockImplementation(async (_name: string, handler: typeof emit) => {
      emit = handler;
      return unlisten;
    });
    tauri.invoke.mockImplementation(async () => {
      emit({ payload: { downloaded: 10, total: 40 } });
      return null;
    });
    const seen: unknown[] = [];
    await installUpdate((progress) => seen.push(progress));
    expect(tauri.listen).toHaveBeenCalledWith(UPDATE_PROGRESS_EVENT, expect.any(Function));
    expect(UPDATE_PROGRESS_EVENT).toBe("updates://progress");
    expect(tauri.invoke).toHaveBeenCalledWith("updates_cmd", { action: "install", args: {} });
    expect(seen).toEqual([{ downloaded: 10, total: 40 }]);
    expect(unlisten).toHaveBeenCalledOnce();
  });

  it("rejects with the reason, and still installs when progress cannot be heard", async () => {
    tauri.listen.mockRejectedValue(new Error("no events"));
    tauri.invoke.mockRejectedValue("updates: no update was found");
    await expect(installUpdate(() => {})).rejects.toThrow(/^no update was found$/);
    expect(tauri.invoke).toHaveBeenCalledOnce();
  });
});
