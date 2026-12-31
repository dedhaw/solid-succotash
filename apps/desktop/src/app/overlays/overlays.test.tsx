import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CommandLayer } from "../commands";
import { confirm, MAX_TOASTS, TOAST_LEAVE_MS, TOAST_MS, toast, useOverlays } from "./index";
import { Overlays } from "./Overlays";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  useOverlays.setState({ toasts: [], confirm: null });
});

describe("toasts", () => {
  it("show for a few seconds, collapse out, then go", () => {
    vi.useFakeTimers();
    render(<Overlays />);
    act(() => void toast("Deleted /code/app-login"));
    const row = screen.getByText("Deleted /code/app-login").closest(".ov-toast");
    expect(row).not.toHaveClass("ov-leaving");

    act(() => vi.advanceTimersByTime(TOAST_MS));
    // Still drawn while it animates out, but out of reach.
    expect(row).toHaveClass("ov-leaving");
    expect(row).toHaveAttribute("inert");
    act(() => vi.advanceTimersByTime(TOAST_LEAVE_MS));
    expect(screen.queryByText("Deleted /code/app-login")).not.toBeInTheDocument();
  });

  it("stack oldest first, and each leaves on its own time", () => {
    vi.useFakeTimers();
    render(<Overlays />);
    act(() => void toast("one"));
    act(() => vi.advanceTimersByTime(1000));
    act(() => void toast("two", { duration: 10_000 }));
    expect([...document.querySelectorAll(".ov-toast")].map((row) => row.textContent)).toEqual([
      "one",
      "two",
    ]);
    act(() => vi.advanceTimersByTime(TOAST_MS - 1000 + TOAST_LEAVE_MS));
    expect(screen.queryByText("one")).not.toBeInTheDocument();
    expect(screen.getByText("two")).toBeInTheDocument();
    act(() => vi.advanceTimersByTime(10_000));
    expect(screen.queryByText("two")).not.toBeInTheDocument();
  });

  it("go when clicked", () => {
    vi.useFakeTimers();
    render(<Overlays />);
    act(() => void toast("Copied"));
    act(() => screen.getByRole("button", { name: "Copied" }).click());
    act(() => vi.advanceTimersByTime(TOAST_LEAVE_MS));
    expect(screen.queryByText("Copied")).not.toBeInTheDocument();
  });

  it("can carry a button: it runs, and the toast goes", () => {
    vi.useFakeTimers();
    render(<Overlays />);
    const show = vi.fn();
    act(() => void toast("Claude Code opened fix/cart", { action: { label: "Show", run: show } }));
    // The text is not a button here: only "Show" acts.
    expect(screen.getByText("Claude Code opened fix/cart").closest("button")).toBeNull();
    act(() => screen.getByRole("button", { name: "Show" }).click());
    expect(show).toHaveBeenCalledTimes(1);
    act(() => vi.advanceTimersByTime(TOAST_LEAVE_MS));
    expect(screen.queryByText("Claude Code opened fix/cart")).not.toBeInTheDocument();
  });

  it("push the oldest out when the stack is full", () => {
    vi.useFakeTimers();
    render(<Overlays />);
    act(() => {
      for (let n = 0; n <= MAX_TOASTS; n++) toast(`toast ${n}`);
    });
    expect(screen.getByText("toast 0").closest(".ov-toast")).toHaveClass("ov-leaving");
    expect(screen.getByText("toast 1").closest(".ov-toast")).not.toHaveClass("ov-leaving");
    act(() => vi.advanceTimersByTime(TOAST_LEAVE_MS));
    expect(document.querySelectorAll(".ov-toast")).toHaveLength(MAX_TOASTS);
  });

  it("go at once when the user asked for less motion", () => {
    vi.useFakeTimers();
    vi.stubGlobal(
      "matchMedia",
      vi.fn((query: string) => ({ matches: query.includes("reduced-motion") })),
    );
    render(<Overlays />);
    act(() => void toast("Saved"));
    act(() => vi.advanceTimersByTime(TOAST_MS));
    expect(screen.queryByText("Saved")).not.toBeInTheDocument();
  });
});

describe("confirm", () => {
  const ask = (danger = false) => {
    let answer: Promise<boolean> | undefined;
    act(() => {
      answer = confirm({ title: "Close feat/login?", body: "Deletes the folder.", danger });
    });
    return answer as Promise<boolean>;
  };

  it("resolves true when confirmed, with the confirm button focused", async () => {
    render(<Overlays />);
    const answer = ask();
    const dialog = screen.getByRole("alertdialog", { name: "Close feat/login?" });
    expect(dialog).toHaveAccessibleDescription("Deletes the folder.");
    expect(screen.getByRole("button", { name: "Confirm" })).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    await expect(answer).resolves.toBe(true);
    // It stays in the DOM to fade out, hidden from everyone.
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    expect(document.querySelector(".ov-scrim")).toHaveAttribute("inert");
    expect(document.querySelector(".ov-scrim")).not.toHaveClass("ov-open");
    expect(document.querySelector(".ov-modal-title")).toHaveTextContent("Close feat/login?");
  });

  it("starts a destructive question on Cancel", async () => {
    render(<Overlays />);
    const answer = ask(true);
    expect(screen.getByRole("button", { name: "Cancel" })).toHaveFocus();
    expect(screen.getByRole("button", { name: "Confirm" })).toHaveClass("ws-btn-danger");
    await userEvent.keyboard("{Enter}");
    await expect(answer).resolves.toBe(false);
  });

  it("keeps Tab inside, and gives focus back when it closes", async () => {
    render(
      <>
        <button type="button">Outside</button>
        <Overlays />
        <CommandLayer />
      </>,
    );
    const outside = screen.getByRole("button", { name: "Outside" });
    outside.focus();
    const answer = ask();
    const cancel = screen.getByRole("button", { name: "Cancel" });
    const ok = screen.getByRole("button", { name: "Confirm" });
    expect(ok).toHaveFocus();
    await userEvent.tab();
    expect(cancel).toHaveFocus();
    await userEvent.tab();
    expect(ok).toHaveFocus();
    await userEvent.tab({ shift: true });
    expect(cancel).toHaveFocus();
    await userEvent.keyboard("{Escape}");
    await expect(answer).resolves.toBe(false);
    expect(outside).toHaveFocus();
  });

  it("resolves false on Cancel, on Escape, on the scrim, and when another question replaces it", async () => {
    render(<Overlays />);
    const cancelled = ask();
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await expect(cancelled).resolves.toBe(false);

    const escaped = ask();
    await userEvent.keyboard("{Escape}");
    await expect(escaped).resolves.toBe(false);

    const scrimmed = ask();
    await userEvent.click(document.querySelector(".ov-scrim") as HTMLElement);
    await expect(scrimmed).resolves.toBe(false);

    const replaced = ask();
    const second = ask();
    await expect(replaced).resolves.toBe(false);
    await userEvent.click(screen.getByRole("button", { name: "Confirm" }));
    await expect(second).resolves.toBe(true);
  });
});
