import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const tauri = vi.hoisted(() => ({ invoke: vi.fn(), listen: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: tauri.invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: tauri.listen }));

import { App } from "../../app/App";
import { runCommand } from "../../app/commands";
import { Sidebar } from "../../app/shell/Sidebar";
import { useShell } from "../../app/store";
import { resetWorkspace } from "../../app/workspace/store";
import { UpdatesBackground } from "./Background";
import { UpdatesPanel } from "./Panel";
import { CHECK_EVERY_MS, FIRST_CHECK_MS, resetUpdates, useUpdates } from "./store";
import sheet from "./updates.css?raw";

type Answer = (action: string) => unknown;
/** What `updates_cmd` answers in a test. */
let updates: Answer;
let emit: (payload: unknown) => void;

const calls = (action: string): number =>
  tauri.invoke.mock.calls.filter(
    ([command, payload]) =>
      command === "updates_cmd" && (payload as { action: string }).action === action,
  ).length;

const NEWER = { version: "0.0.4", notes: "Faster.\n<b>Not bold</b>", date: "2027-01-02" };

function insideTauri(): void {
  Object.defineProperty(window, "__TAURI_INTERNALS__", { value: {}, configurable: true });
}

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("{}", { status: 200 })));
  window.history.replaceState(null, "", "/");
  useShell.setState({ settings: null, activeWorktree: null, welcomeDismissed: true });
  resetWorkspace();
  resetUpdates();
  updates = (action) => (action === "version" ? { version: "0.0.3" } : null);
  emit = () => {};
  tauri.invoke.mockReset().mockImplementation(async (command: string, payload: unknown) => {
    if (command !== "updates_cmd") throw new Error(`unexpected command ${command}`);
    return updates((payload as { action: string }).action);
  });
  tauri.listen.mockReset().mockImplementation(async (_name: string, handler) => {
    emit = (payload) => handler({ payload });
    return () => {};
  });
});

afterEach(() => {
  Reflect.deleteProperty(window, "__TAURI_INTERNALS__");
  vi.useRealTimers();
});

const pill = () => document.querySelector<HTMLElement>(".up-pill");

describe("the version pill", () => {
  it("is not there in a browser tab", async () => {
    render(
      <>
        <UpdatesBackground />
        <Sidebar open />
      </>,
    );
    await act(async () => {});
    expect(pill()).toBeNull();
    expect(tauri.invoke).not.toHaveBeenCalled();
  });

  it("is not there in an app without the command (the phone)", async () => {
    insideTauri();
    updates = () => {
      throw "Command updates_cmd not found";
    };
    render(
      <>
        <UpdatesBackground />
        <Sidebar open drawer="open" />
      </>,
    );
    await waitFor(() => expect(calls("version")).toBe(1));
    await act(async () => {});
    expect(pill()).toBeNull();
    expect(useUpdates.getState().version).toBeNull();
  });

  it("sits between Account and Settings in the open sidebar", async () => {
    insideTauri();
    render(
      <>
        <UpdatesBackground />
        <Sidebar open />
      </>,
    );
    const found = await screen.findByRole("button", { name: "Workspace 0.0.3 (pre-alpha)" });
    expect(found).toHaveTextContent(/^v0\.0p-a$/);
    expect(found).toHaveAttribute("title", "Workspace 0.0.3 (pre-alpha)");
    expect(found).not.toHaveAttribute("inert");
    const sidebar = document.querySelector("#sidebar") as HTMLElement;
    const buttons = [...sidebar.querySelectorAll(":scope > button")];
    expect(buttons.map((button) => button.className)).toEqual([
      "sb-foot sb-account",
      "up-pill",
      "sb-foot sb-settings",
    ]);
  });

  it("is out of sight and reach while the sidebar is the small pill", () => {
    useUpdates.setState({ version: "0.0.3" });
    const { rerender } = render(<Sidebar open={false} />);
    expect(pill()).toHaveAttribute("inert");
    expect(pill()).toHaveAttribute("aria-hidden", "true");
    expect(screen.queryByRole("button", { name: /Workspace 0\.0\.3/ })).not.toBeInTheDocument();
    rerender(<Sidebar open />);
    expect(pill()).not.toHaveAttribute("inert");
    // A closed drawer on a narrow screen likewise.
    rerender(<Sidebar open drawer="closed" />);
    expect(pill()).toHaveAttribute("inert");
  });

  it("is hidden by its stylesheet unless the sidebar is open", () => {
    expect(sheet).toMatch(/\.up-pill \{[^}]*opacity: 0;[^}]*visibility: hidden;/);
    expect(sheet).toMatch(
      /\.shell\[data-sidebar="open"\] \.up-pill \{[^}]*opacity: 1;[^}]*visibility: visible;/,
    );
    // Centred in the tray, clear of the two 36px buttons 14px from its edges.
    expect(sheet).toMatch(/\.up-pill \{[^}]*left: calc\(var\(--side-w\) \/ 2\);/);
    expect(sheet).toMatch(/\.up-pill \{[^}]*max-width: calc\(var\(--side-w\) - 128px\);/);
  });

  it("lights up when a newer version is out, and opens Settings on Updates", async () => {
    useUpdates.setState({ version: "0.0.3", available: NEWER });
    render(<Sidebar open />);
    const lit = screen.getByRole("button", { name: /^Update available: 0\.0\.4/ });
    expect(lit).toHaveAttribute("data-update", "available");
    expect(lit).toHaveAttribute("title", "Update available: 0.0.4");
    expect(lit).toHaveTextContent(/^v0\.0p-a$/);
    expect(lit.querySelector(".up-dot")).not.toBeNull();
    await userEvent.click(lit);
    expect(useShell.getState().settings).toBe("updates");
  });

  it("opens the same page without an update", async () => {
    useUpdates.setState({ version: "1.2.0" });
    render(<Sidebar open />);
    const plain = screen.getByRole("button", { name: "Workspace 1.2.0" });
    expect(plain).toHaveTextContent(/^v1\.2$/);
    expect(plain).not.toHaveAttribute("data-update");
    await userEvent.click(plain);
    expect(useShell.getState().settings).toBe("updates");
  });
});

describe("checking by itself", () => {
  it("checks shortly after launch and every six hours, saying nothing when it fails", async () => {
    vi.useFakeTimers();
    insideTauri();
    let fail = true;
    updates = (action) => {
      if (action === "version") return { version: "0.0.3" };
      if (fail) throw "updates: offline";
      return { current: "0.0.3", available: NEWER };
    };
    render(<UpdatesBackground />);
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(useUpdates.getState().version).toBe("0.0.3");
    expect(calls("version")).toBe(1);
    expect(calls("check")).toBe(0);

    await act(() => vi.advanceTimersByTimeAsync(FIRST_CHECK_MS - 1));
    expect(calls("check")).toBe(0);
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(calls("check")).toBe(1);
    expect(useUpdates.getState()).toMatchObject({ checkError: "offline", available: null });
    expect(useShell.getState().settings).toBeNull();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

    fail = false;
    await act(() => vi.advanceTimersByTimeAsync(CHECK_EVERY_MS - FIRST_CHECK_MS));
    expect(calls("check")).toBe(2);
    expect(useUpdates.getState()).toMatchObject({ checkError: null, available: NEWER });
    await act(() => vi.advanceTimersByTimeAsync(CHECK_EVERY_MS));
    expect(calls("check")).toBe(3);
    expect(calls("install")).toBe(0);
  });

  it("never checks where there is no version", async () => {
    vi.useFakeTimers();
    render(<UpdatesBackground />);
    await act(() => vi.advanceTimersByTimeAsync(CHECK_EVERY_MS * 2));
    expect(tauri.invoke).not.toHaveBeenCalled();
  });
});

describe("Settings > Updates", () => {
  beforeEach(() => {
    insideTauri();
    useUpdates.setState({ version: "0.0.3" });
  });

  it("shows the version and checks on request", async () => {
    updates = () => ({ current: "0.0.3", available: null });
    render(<UpdatesPanel />);
    const version = screen.getByRole("region", { name: "This version" });
    expect(version).toHaveTextContent("Workspace 0.0.3");
    expect(version).toHaveTextContent("v0.0p-a");
    expect(version).toHaveTextContent("Pre-alpha");
    expect(screen.getByRole("status")).toHaveTextContent("Not checked yet.");
    expect(screen.queryByRole("button", { name: "Install and restart" })).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "Check for updates" }));
    expect(await screen.findByText(/^Workspace is up to date as of /)).toBeInTheDocument();
    expect(calls("check")).toBe(1);
  });

  it("says it is checking, with the button off", async () => {
    let answer: (value: unknown) => void = () => {};
    updates = () => new Promise((resolve) => (answer = resolve));
    render(<UpdatesPanel />);
    const button = screen.getByRole("button", { name: "Check for updates" });
    await userEvent.click(button);
    expect(screen.getByText("Checking for updates…")).toBeInTheDocument();
    expect(button).toBeDisabled();
    await act(async () => answer({ current: "0.0.3", available: null }));
    expect(button).toBeEnabled();
  });

  it("shows why a check failed, and the last good answer stays", async () => {
    useUpdates.setState({ available: NEWER, checkedAt: Date.now() });
    updates = () => {
      throw "updates: the update server did not answer";
    };
    render(<UpdatesPanel />);
    await userEvent.click(screen.getByRole("button", { name: "Check for updates" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Could not check for updates: the update server did not answer",
    );
    expect(screen.getByRole("button", { name: "Install and restart" })).toBeEnabled();
  });

  it("offers a newer version with its notes as plain text and a warning", async () => {
    updates = () => ({ current: "0.0.3", available: NEWER });
    const { container } = render(<UpdatesPanel />);
    await userEvent.click(screen.getByRole("button", { name: "Check for updates" }));
    expect(await screen.findByText("Version 0.0.4 is available.")).toBeInTheDocument();
    const notes = container.querySelector(".up-notes") as HTMLElement;
    expect(notes.textContent).toBe("Faster.\n<b>Not bold</b>");
    expect(notes.querySelector("b")).toBeNull();
    expect(screen.getByText(/Installing restarts Workspace\./)).toHaveTextContent(
      "Running agents and terminals are stopped, and come back after the restart.",
    );
    // Nothing is fetched until the button is pressed.
    expect(calls("install")).toBe(0);
  });

  it("installs on the click, with progress and the buttons off", async () => {
    useUpdates.setState({ available: NEWER });
    // The app restarts: the call never answers.
    updates = () => new Promise(() => {});
    render(<UpdatesPanel />);
    await userEvent.click(screen.getByRole("button", { name: "Install and restart" }));
    expect(calls("install")).toBe(1);
    expect(screen.getByRole("button", { name: "Install and restart" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Check for updates" })).toBeDisabled();
    const bar = screen.getByRole("progressbar", { name: "Download" });
    expect(bar).not.toHaveAttribute("value");
    expect(screen.getByText("Installing…")).toBeInTheDocument();

    act(() => emit({ downloaded: 3_000_000, total: null }));
    expect(screen.getByText("Downloading… 3.0 MB")).toBeInTheDocument();
    act(() => emit({ downloaded: 10, total: 40 }));
    expect(screen.getByText("Downloading… 25%")).toBeInTheDocument();
    expect(bar).toHaveAttribute("value", "10");
    expect(bar).toHaveAttribute("max", "40");
  });

  it("shows why an install failed and lets it be tried again", async () => {
    useUpdates.setState({ available: NEWER });
    updates = () => {
      throw "updates: the download was cut short";
    };
    render(<UpdatesPanel />);
    const install = screen.getByRole("button", { name: "Install and restart" });
    await userEvent.click(install);
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "The update was not installed: the download was cut short",
    );
    expect(install).toBeEnabled();
    expect(screen.getByRole("button", { name: "Check for updates" })).toBeEnabled();
    expect(screen.queryByRole("progressbar")).not.toBeInTheDocument();

    updates = () => new Promise(() => {});
    await userEvent.click(install);
    expect(calls("install")).toBe(2);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });
});

describe("in the app", () => {
  const nav = () =>
    within(screen.getByRole("dialog", { name: "Settings" })).getByRole("navigation");

  it("has no Updates page in a browser tab", async () => {
    render(<App />);
    act(() => useShell.getState().openSettings("updates"));
    expect(within(nav()).queryByRole("button", { name: "Updates" })).not.toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Updates" })).not.toBeInTheDocument();
    await act(async () => {});
    expect(runCommand("updates.check")).toBe(false);
    expect(tauri.invoke).not.toHaveBeenCalled();
  });

  it("has one where the app can update, and a command that checks", async () => {
    render(<App />);
    // Once the app has asked for its version (none, in a test).
    await act(async () => {});
    act(() => useUpdates.setState({ version: "0.0.3" }));
    updates = () => ({ current: "0.0.3", available: NEWER });
    await act(async () => {
      expect(runCommand("updates.check")).toBe(true);
    });
    expect(within(nav()).getByRole("button", { name: "Updates" })).toHaveClass("active");
    expect(await screen.findByText("Version 0.0.4 is available.")).toBeInTheDocument();
    expect(calls("check")).toBe(1);
  });
});
