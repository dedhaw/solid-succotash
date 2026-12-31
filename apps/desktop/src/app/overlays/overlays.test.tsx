import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { confirm, TOAST_MS, toast, useOverlays } from "./index";
import { Overlays } from "./Overlays";

afterEach(() => {
  vi.useRealTimers();
  useOverlays.setState({ toasts: [], confirm: null });
});

describe("toasts", () => {
  it("show for a few seconds, then go", () => {
    vi.useFakeTimers();
    render(<Overlays />);
    act(() => toast("Deleted /code/app-login"));
    expect(screen.getByText("Deleted /code/app-login")).toBeInTheDocument();
    act(() => vi.advanceTimersByTime(TOAST_MS));
    expect(screen.queryByText("Deleted /code/app-login")).not.toBeInTheDocument();
  });
});

describe("confirm", () => {
  const ask = () => {
    let answer: Promise<boolean> | undefined;
    act(() => {
      answer = confirm({ title: "Close feat/login?", body: "Deletes the folder.", danger: true });
    });
    return answer as Promise<boolean>;
  };

  it("resolves true when confirmed, with the confirm button focused", async () => {
    render(<Overlays />);
    const answer = ask();
    const dialog = screen.getByRole("alertdialog", { name: "Close feat/login?" });
    expect(dialog).toHaveAccessibleDescription("Deletes the folder.");
    expect(screen.getByRole("button", { name: "Confirm" })).toHaveFocus();
    await userEvent.click(screen.getByRole("button", { name: "Confirm" }));
    await expect(answer).resolves.toBe(true);
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
  });

  it("resolves false on Cancel, on Escape, and when another question replaces it", async () => {
    render(<Overlays />);
    const cancelled = ask();
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await expect(cancelled).resolves.toBe(false);

    const escaped = ask();
    await userEvent.keyboard("{Escape}");
    await expect(escaped).resolves.toBe(false);

    const replaced = ask();
    const second = ask();
    await expect(replaced).resolves.toBe(false);
    await userEvent.click(screen.getByRole("button", { name: "Confirm" }));
    await expect(second).resolves.toBe(true);
  });
});
