import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const MAC = "http://100.64.0.2:7433";
const BOX = "http://100.64.0.3:7433";

/** The Keychain, as it survives a launch. Null: a device without one. */
let keychain: Record<string, string> | null;
let broken: "load" | "save" | null;

/** The app as at launch: every module anew, localStorage and Keychain as they are. */
async function launch() {
  vi.resetModules();
  const daemon = await import("./daemon");
  const machines = await import("../features/network/machines");
  const secrets = await import("./secrets");
  const target = await daemon.initDaemon();
  return { ...daemon, ...machines, settled: secrets.tokensSettled, target };
}

const stored = () => JSON.stringify({ ...localStorage });

beforeEach(() => {
  keychain = {};
  broken = null;
  localStorage.clear();
  vi.spyOn(console, "error").mockImplementation(() => {});
  Object.defineProperty(window, "__TAURI_INTERNALS__", { value: {}, configurable: true });
  vi.doMock("@tauri-apps/api/core", () => ({
    invoke: async (command: string, call: { action: string; args: { tokens?: object } }) => {
      if (command !== "secrets_cmd") throw new Error("this build has no embedded daemon");
      if (broken === call.action) throw new Error("secrets: the Keychain answered -25308");
      if (call.action === "load") return keychain;
      keychain = { ...(call.args.tokens as Record<string, string>) };
      return null;
    },
  }));
});

afterEach(() => {
  Reflect.deleteProperty(window, "__TAURI_INTERNALS__");
  vi.doUnmock("@tauri-apps/api/core");
});

describe("on a phone", () => {
  it("keeps the token out of localStorage, and has it at the next launch", async () => {
    const app = await launch();
    app.setDaemon({ url: MAC, token: "sesame" });
    app.saveMachine({ name: "mac", url: MAC, token: "sesame" });
    await app.settled();
    expect(stored()).not.toContain("sesame");
    expect(keychain).toEqual({ [MAC]: "sesame" });

    const next = await launch();
    expect(next.target).toEqual({ url: MAC, token: "sesame" });
    expect(next.loadMachines()).toEqual([{ name: "mac", url: MAC, token: "sesame" }]);
  });

  it("moves tokens saved by an earlier version", async () => {
    localStorage.setItem("workspace.daemon", JSON.stringify({ url: MAC, token: "sesame" }));
    localStorage.setItem(
      "workspace.network.machines",
      JSON.stringify([{ name: "box", url: BOX, token: "open" }]),
    );
    const app = await launch();
    expect(app.target).toEqual({ url: MAC, token: "sesame" });
    expect(app.loadMachines()).toEqual([{ name: "box", url: BOX, token: "open" }]);
    expect(keychain).toEqual({ [MAC]: "sesame", [BOX]: "open" });
    expect(stored()).not.toMatch(/sesame|open|token/);
  });

  it("leaves them where they were until they are safely in the Keychain", async () => {
    const before = JSON.stringify({ url: MAC, token: "sesame" });
    localStorage.setItem("workspace.daemon", before);
    for (const step of ["save", "load"] as const) {
      broken = step;
      expect((await launch()).target).toEqual({ url: MAC, token: "sesame" });
      expect(localStorage.getItem("workspace.daemon")).toBe(before);
    }
    broken = null;
    await launch();
    expect(keychain).toEqual({ [MAC]: "sesame" });
    expect(stored()).not.toContain("sesame");
  });

  it("forgets a token with the last record that needs it", async () => {
    const app = await launch();
    app.setDaemon({ url: MAC, token: "sesame" });
    app.saveMachine({ name: "mac", url: MAC, token: "sesame" });
    app.forgetMachine(MAC);
    await app.settled();
    expect(keychain).toEqual({ [MAC]: "sesame" });

    const next = await launch();
    await next.resetDaemon();
    await next.settled();
    expect(keychain).toEqual({});
  });

  it("forgets what an app that was deleted left in the Keychain", async () => {
    keychain = { [MAC]: "sesame" };
    await launch();
    expect(keychain).toEqual({});
  });

  it("does not lose the other tokens when the Keychain could not be read at first", async () => {
    keychain = { [BOX]: "open" };
    localStorage.setItem("workspace.network.machines", JSON.stringify([{ name: "box", url: BOX }]));
    broken = "load";
    const app = await launch();
    broken = null;
    app.setDaemon({ url: MAC, token: "sesame" });
    await app.settled();
    expect(keychain).toEqual({ [MAC]: "sesame", [BOX]: "open" });
  });

  it("never puts a token that could not be saved into localStorage or an error", async () => {
    const app = await launch();
    broken = "save";
    app.setDaemon({ url: MAC, token: "sesame" });
    await app.settled();
    expect(app.getDaemon().token).toBe("sesame");
    expect(stored()).not.toContain("sesame");
    expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain("sesame");
    expect(console.error).toHaveBeenCalled();
  });
});

it("keeps tokens with their records on a device without such a store", async () => {
  keychain = null;
  const app = await launch();
  app.setDaemon({ url: MAC, token: "sesame" });
  expect(localStorage.getItem("workspace.daemon")).toBe(
    JSON.stringify({ url: MAC, token: "sesame" }),
  );
  expect((await launch()).target).toEqual({ url: MAC, token: "sesame" });
});
