import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { AppMark } from "./AppMark";

const mark = (container: HTMLElement) => container.querySelector("svg.ws-mark") as SVGSVGElement;

describe("AppMark", () => {
  it("is decoration unless it is given a name", () => {
    const { container } = render(<AppMark />);
    expect(mark(container)).toHaveAttribute("aria-hidden", "true");
    expect(screen.queryByRole("img")).toBeNull();
  });

  it("is an image with that name when it stands alone", () => {
    render(<AppMark title="Workspace" />);
    const image = screen.getByRole("img", { name: "Workspace" });
    expect(image).not.toHaveAttribute("aria-hidden");
  });

  it("is as large as asked", () => {
    const { container } = render(<AppMark size={56} />);
    expect(mark(container)).toHaveAttribute("width", "56");
    expect(mark(container)).toHaveAttribute("height", "56");
    expect(mark(container)).toHaveAttribute("viewBox", "0 0 100 100");
  });

  it("draws the tile only when asked", () => {
    const { container, rerender } = render(<AppMark />);
    expect(container.querySelector(".ws-mark-tile")).toBeNull();
    rerender(<AppMark tile />);
    expect(container.querySelector(".ws-mark-tile")).not.toBeNull();
    expect(mark(container)).toHaveAttribute("data-tile", "true");
  });

  it("joins the two smallest boxes at 32 px and below", () => {
    const boxes = (size: number) =>
      render(<AppMark size={size} />).container.querySelectorAll(".ws-mark-box rect").length;
    expect(boxes(33)).toBe(4);
    expect(boxes(32)).toBe(3);
    expect(boxes(16)).toBe(3);
  });

  it("has no ids and no letters, so several can be on a page", () => {
    const { container } = render(
      <>
        <AppMark />
        <AppMark tile size={24} />
      </>,
    );
    expect(container.querySelectorAll("[id]")).toHaveLength(0);
    expect(container.querySelectorAll("text, title")).toHaveLength(0);
    expect(container).toHaveTextContent("");
  });

  it("keeps a class the caller adds", () => {
    const { container } = render(<AppMark className="wl-mark" />);
    expect(mark(container)).toHaveClass("ws-mark", "wl-mark");
  });
});
