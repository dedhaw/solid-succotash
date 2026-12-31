/** The pop-out browser window, on the desktop app's native webviews. */
import { act, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useCommandStore } from "../../app/commands";
import { useShell } from "../../app/store";
import { Browser } from "./Browser";

const tauri = vi.hoisted(() => ({
  invoke: vi.fn(),
  handlers: new Map<string, (event: { payload: unknown }) => void>(),
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: tauri.invoke }));
vi.mock("@tauri-apps/api/event", () => ({
  listen: async (event: string, handler: (event: { payload: unknown }) => void) => {
    tauri.handlers.set(event, handler);
    return () => tauri.handlers.delete(event);
  },
}));
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => ({ label: "main" }) }));

beforeEach(() => {
  Object.assign(window, { __TAURI_INTERNALS__: {} });
  tauri.invoke.mockReset().mockResolvedValue(null);
  useShell.setState({ settings: null, welcomeDismissed: true });
  useCommandStore.setState({ paletteOpen: false });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
    x: 0,
    y: 40,
    left: 0,
    top: 40,
    right: 800,
    bottom: 640,
    width: 800,
    height: 600,
  } as DOMRect);
});

afterEach(() => {
  Reflect.deleteProperty(window, "__TAURI_INTERNALS__");
});

it("opens a link that asks for a new window in the one page it has", async () => {
  const sent = (action: string) =>
    tauri.invoke.mock.calls
      .filter(([, payload]) => payload?.action === action)
      .map(([, payload]) => payload.args as { id: string; url: string });
  render(<Browser />);
  act(() => {
    window.dispatchEvent(
      new CustomEvent("workspace:open-url", { detail: { url: "http://localhost:5173/" } }),
    );
  });
  await waitFor(() => expect(sent("open")).toHaveLength(1));
  const id = sent("open")[0]?.id;
  await waitFor(() => expect(tauri.handlers.has("browser:new-tab")).toBe(true));

  act(() =>
    tauri.handlers.get("browser:new-tab")?.({ payload: { id, url: "https://example.com/docs" } }),
  );
  await waitFor(() => expect(sent("navigate")).toEqual([{ id, url: "https://example.com/docs" }]));
  expect(sent("open")).toHaveLength(1);
  expect(screen.getByRole("textbox", { name: "Address" })).toHaveValue("https://example.com/docs");
});
