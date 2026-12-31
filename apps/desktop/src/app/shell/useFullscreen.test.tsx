import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const win = {
  fullscreen: false,
  resized: undefined as (() => void) | undefined,
  stopped: 0,
};

vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({
    isFullscreen: async () => win.fullscreen,
    onResized: async (handler: () => void) => {
      win.resized = handler;
      return () => {
        win.stopped += 1;
      };
    },
  }),
}));

import { useFullscreen } from "./useFullscreen";

afterEach(() => {
  delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
  win.fullscreen = false;
  win.resized = undefined;
  win.stopped = 0;
});

describe("useFullscreen", () => {
  it("is false in a browser tab and never asks the window", () => {
    const { result } = renderHook(() => useFullscreen());
    expect(result.current).toBe(false);
    expect(win.resized).toBeUndefined();
  });

  it("follows the window into and out of fullscreen, and stops listening", async () => {
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
    const { result, unmount } = renderHook(() => useFullscreen());
    await waitFor(() => expect(win.resized).toBeDefined());
    expect(result.current).toBe(false);

    win.fullscreen = true;
    await act(async () => win.resized?.());
    await waitFor(() => expect(result.current).toBe(true));

    win.fullscreen = false;
    await act(async () => win.resized?.());
    await waitFor(() => expect(result.current).toBe(false));

    unmount();
    expect(win.stopped).toBe(1);
  });

  it("stops listening even if the view goes before the window has answered", async () => {
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
    win.fullscreen = true;
    const { result, unmount } = renderHook(() => useFullscreen());
    unmount();
    await waitFor(() => expect(win.stopped).toBe(1));
    expect(result.current).toBe(false);
  });
});
