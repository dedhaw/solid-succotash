import { afterEach, describe, expect, it, vi } from "vitest";

const render = vi.fn();

afterEach(() => {
  Reflect.deleteProperty(window, "__TAURI_INTERNALS__");
  vi.doUnmock("@tauri-apps/api/core");
  vi.doUnmock("react-dom/client");
  vi.doUnmock("./app/App");
  document.body.innerHTML = "";
});

describe("entry point", () => {
  it("renders nothing until the daemon target is known", async () => {
    let answer: (info: { url: string; token: string }) => void = () => {};
    Object.defineProperty(window, "__TAURI_INTERNALS__", { value: {}, configurable: true });
    vi.doMock("@tauri-apps/api/core", () => ({
      invoke: (command: string) =>
        command === "secrets_cmd"
          ? Promise.resolve(null)
          : new Promise((resolve) => (answer = resolve)),
    }));
    vi.doMock("react-dom/client", () => ({ createRoot: () => ({ render }) }));
    vi.doMock("./app/App", () => ({ App: () => null }));
    document.body.innerHTML = '<div id="root"></div>';
    vi.resetModules();

    await import("./main");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(render).not.toHaveBeenCalled();

    answer({ url: "http://127.0.0.1:51234", token: "embedded" });
    await vi.waitFor(() => expect(render).toHaveBeenCalledTimes(1));
    const { getDaemon } = await import("./lib/daemon");
    expect(getDaemon()).toMatchObject({ url: "http://127.0.0.1:51234", embedded: true });
  });
});
