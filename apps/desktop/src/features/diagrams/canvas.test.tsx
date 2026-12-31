import { act, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Canvas, useTheme } from "./canvas";

// The library failing on start-up (a browser without canvas support, a broken chunk).
vi.mock("./DiagramCanvas", () => ({
  default: () => {
    throw new Error("canvas is not supported");
  },
}));

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("Canvas", () => {
  it("says why the diagram editor could not start, and leaves the rest of the app up", async () => {
    // React reports the caught error on the console.
    vi.spyOn(console, "error").mockImplementation(() => {});
    render(
      <>
        <p>the rest</p>
        <Canvas initialText="" name="auth" theme="dark" onChange={() => {}} />
      </>,
    );
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "The diagram editor could not start.canvas is not supported",
    );
    expect(screen.getByText("the rest")).toBeInTheDocument();
    // Its fonts come from this app, never from a public CDN.
    expect((window as { EXCALIDRAW_ASSET_PATH?: string }).EXCALIDRAW_ASSET_PATH).toBe(
      "/excalidraw-assets/",
    );
  });
});

describe("useTheme", () => {
  function Theme() {
    return <output>{useTheme()}</output>;
  }

  it("is dark unless the system asks for light, and follows a change", () => {
    const system = Object.assign(new EventTarget(), { matches: false });
    vi.stubGlobal("matchMedia", () => system);
    const { unmount } = render(<Theme />);
    expect(screen.getByRole("status")).toHaveTextContent("dark");
    act(() => {
      system.matches = true;
      system.dispatchEvent(new Event("change"));
    });
    expect(screen.getByRole("status")).toHaveTextContent("light");
    unmount();
    render(<Theme />);
    expect(screen.getByRole("status")).toHaveTextContent("light");
  });
});
