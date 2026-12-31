import { act, render, renderHook, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../../app/App";
import { useShell } from "../../app/store";
import { resetWorkspace, useWorkspace } from "../../app/workspace/store";
import { openFile, openReview } from "../editor/open";
import { useDrawerStore, useTrayGivesWay } from "./drawer";
import { stubViewport } from "./testing";

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("{}", { status: 200 })));
  window.history.replaceState(null, "", "/");
  useShell.setState({
    settings: null,
    activeMain: "terminal",
    activeWorktree: null,
    welcomeDismissed: true,
  });
  useDrawerStore.setState({ open: false });
});

const shell = (container: HTMLElement) => container.querySelector(".shell");
const sidebar = (container: HTMLElement) => container.querySelector("#sidebar");
const toggle = () => screen.getByRole("button", { name: "Sidebar" });

describe("sidebar drawer on a narrow screen", () => {
  it("starts closed, with the sidebar out of reach and a button to open it", () => {
    stubViewport(true);
    const { container } = render(<App />);
    expect(shell(container)).toHaveAttribute("data-drawer", "closed");
    expect(sidebar(container)).toHaveAttribute("inert");
    expect(toggle()).toHaveAttribute("aria-expanded", "false");
    expect(toggle()).toHaveAttribute("aria-controls", "sidebar");
    // The pane's tabs are still there.
    expect(
      within(screen.getByRole("tablist")).getByRole("tab", { name: "Terminal" }),
    ).toBeVisible();
  });

  it("opens from the top bar and closes from the scrim", async () => {
    stubViewport(true);
    const { container } = render(<App />);
    await userEvent.click(toggle());
    expect(shell(container)).toHaveAttribute("data-drawer", "open");
    expect(sidebar(container)).not.toHaveAttribute("inert");
    expect(toggle()).toHaveAttribute("aria-expanded", "true");

    await userEvent.click(screen.getByRole("button", { name: "Close sidebar" }));
    expect(shell(container)).toHaveAttribute("data-drawer", "closed");
    expect(screen.queryByRole("button", { name: "Close sidebar" })).not.toBeInTheDocument();
  });

  it("closes on Escape and on a second press of the button", async () => {
    stubViewport(true);
    const { container } = render(<App />);
    await userEvent.click(toggle());
    await userEvent.keyboard("{Escape}");
    expect(shell(container)).toHaveAttribute("data-drawer", "closed");

    await userEvent.click(toggle());
    await userEvent.click(toggle());
    expect(shell(container)).toHaveAttribute("data-drawer", "closed");
  });

  it("closes when the user picks a worktree or something opens in the main area", async () => {
    stubViewport(true);
    const { container } = render(<App />);
    await userEvent.click(toggle());
    act(() => useShell.getState().setActiveWorktree("/repo/feature"));
    expect(shell(container)).toHaveAttribute("data-drawer", "closed");

    await userEvent.click(toggle());
    act(() => useShell.getState().setActiveMain("editor"));
    expect(shell(container)).toHaveAttribute("data-drawer", "closed");
  });

  it("goes back to a plain sidebar when the screen becomes wide", async () => {
    const viewport = stubViewport(true);
    const { container } = render(<App />);
    await userEvent.click(toggle());
    act(() => viewport.set(false));
    expect(shell(container)).not.toHaveAttribute("data-drawer");
    expect(sidebar(container)).not.toHaveAttribute("inert");
    expect(screen.queryByRole("button", { name: "Sidebar" })).not.toBeInTheDocument();
    expect(useDrawerStore.getState().open).toBe(false);
  });
});

describe("sidebar at desktop width", () => {
  it("has no drawer: the sidebar is always there and there is no button", () => {
    stubViewport(false);
    const { container } = render(<App />);
    expect(shell(container)).not.toHaveAttribute("data-drawer");
    expect(sidebar(container)).not.toHaveAttribute("inert");
    expect(screen.queryByRole("button", { name: "Sidebar" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Settings" })).toBeInTheDocument();
  });
});

describe("the Environment tray over the page", () => {
  beforeEach(() => resetWorkspace());

  const drop = () => act(() => useWorkspace.getState().setTrayMenuOpen(true));
  const isOpen = () => useWorkspace.getState().trayMenuOpen;

  it("gives way to the file or the review chosen in it", () => {
    stubViewport(true);
    renderHook(() => useTrayGivesWay());
    drop();
    act(() => useWorkspace.getState().setTrayTab("changes"));
    expect(isOpen()).toBe(true);
    act(() => openReview("/code/app"));
    expect(isOpen()).toBe(false);

    drop();
    act(() => openFile("/code/app", "README.md"));
    expect(isOpen()).toBe(false);
  });

  it("stays on a wide screen, where it leaves the page in view", () => {
    stubViewport(false);
    renderHook(() => useTrayGivesWay());
    drop();
    act(() => openReview("/code/app"));
    expect(isOpen()).toBe(true);
  });
});
