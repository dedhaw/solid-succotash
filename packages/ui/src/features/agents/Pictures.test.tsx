import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CommandLayer } from "../../app/commands";
import { Pictures, splitPath } from "./Pictures";

const readImage = vi.hoisted(() => vi.fn());
vi.mock("./files", () => ({ readImage }));

const shot = { path: "/d/one/shot.png", name: "shot.png", width: 40, height: 30 };
const gone = { path: "/d/two/gone.png", name: "gone.png" };

beforeEach(() => {
  readImage.mockReset();
  readImage.mockImplementation(async (_root: string, name: string) => {
    if (name === "gone.png") throw new Error("404");
    return new Blob(["x"]);
  });
  let made = 0;
  URL.createObjectURL = vi.fn(() => {
    made += 1;
    return `blob:${made}`;
  });
  URL.revokeObjectURL = vi.fn();
});

describe("the pictures of a message", () => {
  it("are asked for by folder and file, and let go of when they leave", async () => {
    const { unmount } = render(<Pictures images={[shot]} look="said" />);
    const button = screen.getByRole("button", { name: "Show picture: shot.png" });
    // Room is kept for it before it is here.
    expect(button).toBeDisabled();
    expect(button).toHaveStyle({ aspectRatio: "40 / 30" });
    await act(async () => {});
    expect(readImage).toHaveBeenCalledWith("/d/one", "shot.png");
    expect(button).toBeEnabled();
    expect(button.querySelector("img")).toHaveAttribute("src", "blob:1");
    unmount();
    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:1");
  });

  it("show large on a press, until Escape, the button or a press beside it", async () => {
    const user = userEvent.setup();
    const outer = vi.fn();
    window.addEventListener("keydown", outer);
    render(
      <>
        <Pictures images={[shot]} look="said" />
        <CommandLayer />
      </>,
    );
    await act(async () => {});
    const button = screen.getByRole("button", { name: "Show picture: shot.png" });
    await user.click(button);
    expect(screen.getByRole("dialog", { name: "shot.png" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Close picture" })).toHaveFocus();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).toBeNull();
    // Escape closed the picture and did nothing else (it stops the agent elsewhere).
    expect(outer.mock.calls.some(([event]) => event.key === "Escape")).toBe(false);
    window.removeEventListener("keydown", outer);
    expect(button).toHaveFocus();

    await user.click(button);
    await user.click(screen.getByRole("button", { name: "Close picture" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    await user.click(button);
    fireEvent.click(screen.getByRole("dialog").parentElement as HTMLElement);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("say quietly that one is gone, and can still be taken out", async () => {
    const onRemove = vi.fn();
    render(<Pictures images={[shot, gone]} look="bar" onRemove={onRemove} />);
    await act(async () => {});
    expect(screen.getByTitle("gone.png is no longer there")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Show picture: gone.png" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Remove picture: gone.png" }));
    expect(onRemove).toHaveBeenCalledWith(1);
  });

  it("are not asked for until they are near the screen", async () => {
    let seen: (entries: { isIntersecting: boolean }[]) => void = () => {};
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        constructor(callback: typeof seen) {
          seen = callback;
        }
        observe() {}
        disconnect() {}
      },
    );
    render(<Pictures images={[shot]} look="said" />);
    await act(async () => {});
    expect(readImage).not.toHaveBeenCalled();
    await act(async () => seen([{ isIntersecting: true }]));
    expect(readImage).toHaveBeenCalledTimes(1);
    vi.unstubAllGlobals();
  });

  it("draw nothing when there are none", () => {
    const { container } = render(<Pictures images={[]} look="bar" />);
    expect(container).toBeEmptyDOMElement();
  });
});

it("splits a path into the folder and the file", () => {
  expect(splitPath("/d/one/a.png")).toEqual({ root: "/d/one", name: "a.png" });
  expect(splitPath("/a.png")).toEqual({ root: "/", name: "a.png" });
});
