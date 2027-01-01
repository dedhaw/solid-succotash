import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useOverlays } from "../../app/overlays";
import { useShell } from "../../app/store";
import { everyTab, resetWorkspace, useWorkspace } from "../../app/workspace/store";
import { stubViewport } from "../mobile/testing";
import { openLink } from "./link";

const URL = "https://example.com/pull/7";
const asked = vi.fn();
const kinds = () => everyTab(useWorkspace.getState()).map((tab) => tab.kind);
const toasts = () => useOverlays.getState().toasts.map((toast) => toast.text);

beforeEach(() => {
  resetWorkspace();
  useShell.setState({ activeMain: "agents" });
  useOverlays.setState({ toasts: [] });
  asked.mockReset();
  window.addEventListener("workspace:open-url", asked);
});
afterEach(() => {
  window.removeEventListener("workspace:open-url", asked);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("opens in a browser tab in a wide window", () => {
  stubViewport(false);
  const open = vi.spyOn(window, "open");
  openLink(URL);
  expect(asked).toHaveBeenCalledOnce();
  expect(kinds()).toContain("browser");
  expect(open).not.toHaveBeenCalled();
});

it("opens in the system's browser on a phone, and no tab", () => {
  stubViewport(true);
  const page = { opener: window } as unknown as Window;
  const open = vi.spyOn(window, "open").mockReturnValue(page);
  openLink(URL);
  expect(open).toHaveBeenCalledWith(URL, "_blank");
  expect(page.opener).toBeNull();
  expect(asked).not.toHaveBeenCalled();
  expect(kinds()).toEqual(["agent"]);
});

it("copies the address where no page can be opened, and says so", async () => {
  stubViewport(true);
  vi.spyOn(window, "open").mockReturnValue(null);
  const writeText = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
  openLink(URL);
  await vi.waitFor(() => expect(toasts()).toEqual([expect.stringContaining("Link copied")]));
  expect(writeText).toHaveBeenCalledWith(URL);
});

it("says the address when it cannot be copied either", async () => {
  stubViewport(true);
  vi.spyOn(window, "open").mockReturnValue(null);
  vi.stubGlobal("navigator", { ...navigator, clipboard: undefined });
  openLink(URL);
  await vi.waitFor(() => expect(toasts()).toEqual([expect.stringContaining(URL)]));
});

it("leaves a link in a narrow pop-out of the Mac app to the main window", async () => {
  stubViewport(true);
  const open = vi.spyOn(window, "open").mockReturnValue(null);
  // What a window is for is read from its address once, as it loads.
  window.history.replaceState(null, "", "/?view=agents&widget=1");
  vi.resetModules();
  try {
    (await import("./link")).openLink(URL);
  } finally {
    window.history.replaceState(null, "", "/");
  }
  expect(asked).toHaveBeenCalledOnce();
  expect(open).not.toHaveBeenCalled();
});
