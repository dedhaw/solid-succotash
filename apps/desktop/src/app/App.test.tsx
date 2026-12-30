import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "./App";
import { useShell } from "./store";

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("{}", { status: 200 })));
  window.history.replaceState(null, "", "/");
  useShell.setState({ settings: null, activeMain: "terminal" });
});

describe("App shell", () => {
  it("shows sidebar sections and main tabs from the registry", () => {
    render(<App />);
    expect(screen.getByRole("region", { name: "Worktrees" })).toBeInTheDocument();
    expect(screen.getByRole("region", { name: "Agents" })).toBeInTheDocument();
    const tabs = within(screen.getByRole("tablist"));
    expect(tabs.getByRole("tab", { name: "Terminal" })).toHaveAttribute("aria-selected", "true");
    expect(tabs.getByRole("tab", { name: "Editor" })).toBeInTheDocument();
    expect(tabs.getByRole("tab", { name: "Browser" })).toBeInTheDocument();
  });

  it("switches the visible panel when a tab is clicked", async () => {
    render(<App />);
    await userEvent.click(screen.getByRole("tab", { name: "Editor" }));
    expect(screen.getByRole("tab", { name: "Editor" })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByRole("tab", { name: "Terminal" })).toHaveAttribute("aria-selected", "false");
  });

  it("opens and closes settings", async () => {
    render(<App />);
    expect(screen.queryByRole("dialog", { name: "Settings" })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Settings" }));
    const dialog = screen.getByRole("dialog", { name: "Settings" });
    expect(within(dialog).getByRole("button", { name: "Local models" })).toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole("button", { name: "Close settings" }));
    expect(screen.queryByRole("dialog", { name: "Settings" })).not.toBeInTheDocument();
  });

  it("reports the daemon as connected once the health check passes", async () => {
    render(<App />);
    expect(await screen.findByText("Connected")).toBeInTheDocument();
  });

  it("renders a single panel with no shell for ?view=<feature>", () => {
    window.history.replaceState(null, "", "/?view=terminal&widget=1");
    const { container } = render(<App />);
    expect(screen.queryByRole("tablist")).not.toBeInTheDocument();
    expect(container.querySelector(".single.widget")).not.toBeNull();
  });
});
