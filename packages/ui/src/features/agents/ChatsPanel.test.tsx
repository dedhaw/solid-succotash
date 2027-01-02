import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DaemonError } from "../../lib/daemon";
import type { DaemonEvent } from "../../lib/events";
import type { ChatSettings } from "./housekeeping";

const handlers = vi.hoisted(() => new Set<(event: DaemonEvent) => void>());
vi.mock("../../lib/events", () => ({
  subscribe: (handler: (event: DaemonEvent) => void, topic?: string) => {
    const wrapped = (event: DaemonEvent) => {
      if (!topic || event.topic === topic) handler(event);
    };
    handlers.add(wrapped);
    return () => handlers.delete(wrapped);
  },
}));

const api = vi.hoisted(() => vi.fn());
vi.mock("../../lib/daemon", async (original) => ({
  ...(await original<typeof import("../../lib/daemon")>()),
  api,
}));

import { settleConfirm, useOverlays } from "../../app/overlays";
import { useAgentData } from "./agentData";
import { ChatsPanel } from "./ChatsPanel";

let settings: ChatSettings;
let cleanup: { unused: string[]; worktree_gone: string[]; running_commands?: string[] };
let chats: { id: string; title: string; worktree: string; updated_at_ms: number }[];
const calls = () => api.mock.calls.map(([path, options]) => `${options?.method ?? "GET"} ${path}`);

beforeEach(() => {
  handlers.clear();
  settings = { sleep_after_secs: 1800, delete_unused_days: 0 };
  cleanup = { unused: [], worktree_gone: [] };
  chats = [];
  useOverlays.setState({ confirm: null, toasts: [] });
  // Known already: the choice of chat or terminal (runIn.test.tsx) and of the
  // model of new chats (UsualChoice.test.tsx) ask for nothing.
  useAgentData.setState({ providers: [], models: [] });
  api.mockReset();
  api.mockImplementation(async (path: string, options?: { method?: string; body?: object }) => {
    if (path.startsWith("/api/agents/chat-cleanup")) return cleanup;
    if (path === "/api/agents/open-chats") return undefined;
    if (path === "/api/agents/chats") return chats;
    if (path.startsWith("/api/agents/chats/") && options?.method === "DELETE") {
      const id = path.split("/").at(-1);
      chats = chats.filter((chat) => chat.id !== id);
      cleanup = { ...cleanup, worktree_gone: cleanup.worktree_gone.filter((one) => one !== id) };
      return undefined;
    }
    if (path !== "/api/agents/chat-settings") throw new Error(`unexpected ${path}`);
    if (options?.method === "PATCH") settings = { ...settings, ...options.body };
    return settings;
  });
});

const sleep = () => screen.findByRole("combobox", { name: /idle for/ });
const shown = async () => ((await sleep()) as HTMLSelectElement).selectedOptions[0]?.textContent;

describe("the Chats settings", () => {
  it("shows how long an agent may sit idle and changes it on the daemon", async () => {
    render(<ChatsPanel />);
    expect(await shown()).toBe("30 minutes");
    await userEvent.selectOptions(await sleep(), "Never");
    expect(settings.sleep_after_secs).toBe(0);
    await waitFor(async () => expect(await shown()).toBe("Never"));
  });

  it("follows a change made elsewhere, also to a time that is no choice of its own", async () => {
    render(<ChatsPanel />);
    await sleep();
    act(() => {
      for (const handler of handlers)
        handler({
          topic: "agent_chat",
          kind: "settings",
          payload: { sleep_after_secs: 5 },
          ts_ms: 1,
        });
    });
    expect(await shown()).toBe("5 seconds");
  });

  it("says why a change was refused and keeps what holds", async () => {
    render(<ChatsPanel />);
    await sleep();
    // Only the change: the panel's other requests may still be on their way.
    const answer = api.getMockImplementation();
    api.mockImplementation(async (path: string, options?: { method?: string; body?: object }) => {
      if (options?.method === "PATCH") throw new Error("disk is full");
      return answer?.(path, options);
    });
    await userEvent.selectOptions(await sleep(), "1 hour");
    expect((await screen.findByRole("alert")).textContent).toBe("disk is full");
    expect(await shown()).toBe("30 minutes");
  });

  it("says so on a daemon that has no such settings", async () => {
    api.mockRejectedValue(new DaemonError(404, "not_found", "no route"));
    render(<ChatsPanel />);
    expect(await screen.findByText(/too old/)).toBeTruthy();
  });

  it("offers to try again when the daemon could not be asked", async () => {
    api.mockRejectedValueOnce(new Error("offline"));
    render(<ChatsPanel />);
    expect((await screen.findByRole("alert")).textContent).toContain("offline");
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await shown()).toBe("30 minutes");
  });
});

describe("keeping the Mac awake", () => {
  const box = () => screen.findByRole("checkbox", { name: "Keep the Mac awake while agents work" });

  it("is off until it is ticked, and says what still puts a Mac to sleep", async () => {
    settings = { ...settings, keep_awake: false, awake_now: false };
    render(<ChatsPanel />);
    expect(await box()).not.toBeChecked();
    expect(screen.getByText(/closing the lid still puts a Mac to sleep/)).toBeInTheDocument();
    expect(screen.queryByRole("status")).toBeNull();
    await userEvent.click(await box());
    expect(await box()).toBeChecked();
    expect(api).toHaveBeenCalledWith("/api/agents/chat-settings", {
      method: "PATCH",
      body: { keep_awake: true },
    });
    expect(screen.getByRole("status")).toHaveTextContent("No agent is working");
  });

  it("follows the daemon in saying whether it holds now", async () => {
    settings = { ...settings, keep_awake: true, awake_now: false };
    render(<ChatsPanel />);
    await box();
    act(() => {
      for (const handler of handlers)
        handler({
          topic: "agent_chat",
          kind: "settings",
          payload: { ...settings, awake_now: true },
          ts_ms: 1,
        });
    });
    expect(screen.getByRole("status")).toHaveTextContent("being kept awake now");
  });

  it("is not shown where the daemon cannot do it", async () => {
    render(<ChatsPanel />);
    await sleep();
    expect(screen.queryByRole("checkbox")).toBeNull();
    expect(screen.queryByText(/awake/)).toBeNull();
  });
});

const deleting = () => screen.findByRole("combobox", { name: /not used for/ });
const question = async () => {
  await vi.waitFor(() => expect(useOverlays.getState().confirm).not.toBeNull());
  return useOverlays.getState().confirm;
};

describe("deleting old chats", () => {
  it("is never, until a person agreed to what would go", async () => {
    cleanup.unused = ["a", "b", "c"];
    render(<ChatsPanel />);
    expect((await deleting()) as HTMLSelectElement).toHaveValue("0");
    expect(screen.getByText("No chat is ever deleted by itself.")).toBeInTheDocument();

    await userEvent.selectOptions(await deleting(), "30 days");
    expect(await question()).toMatchObject({
      title: "Delete chats not used for 30 days?",
      body: expect.stringContaining("3 chats would be deleted now"),
      danger: true,
    });
    // What is open was told first, so that it is not counted.
    const asked = calls();
    expect(asked.indexOf("POST /api/agents/open-chats")).toBeGreaterThan(-1);
    expect(asked.indexOf("POST /api/agents/open-chats")).toBeLessThan(
      asked.indexOf("GET /api/agents/chat-cleanup?days=30"),
    );
    act(() => settleConfirm(false));
    await act(async () => {});
    expect(calls()).not.toContain("PATCH /api/agents/chat-settings");
    expect(await deleting()).toHaveValue("0");

    await userEvent.selectOptions(await deleting(), "90 days");
    await question();
    act(() => settleConfirm(true));
    await vi.waitFor(() => expect(settings.delete_unused_days).toBe(90));
    await waitFor(async () => expect(await deleting()).toHaveValue("90"));

    // Off again: nothing to ask.
    await userEvent.selectOptions(await deleting(), "Never");
    await vi.waitFor(() => expect(settings.delete_unused_days).toBe(0));
    expect(useOverlays.getState().confirm).toBeNull();
  });

  it("does not turn it on when the daemon cannot say what would go", async () => {
    render(<ChatsPanel />);
    await deleting();
    // Only the question about 30 days fails: the list below asks the daemon
    // too, and "whichever request comes next" could be that one.
    const answer = api.getMockImplementation();
    api.mockImplementation(async (path: string, options?: object) => {
      if (path === "/api/agents/chat-cleanup?days=30") throw new Error("offline");
      return answer?.(path, options);
    });
    await userEvent.selectOptions(await deleting(), "30 days");
    expect((await screen.findByRole("alert")).textContent).toBe("offline");
    expect(settings.delete_unused_days).toBe(0);
  });

  it("is not offered by a daemon that cannot", async () => {
    settings = { sleep_after_secs: 1800 };
    render(<ChatsPanel />);
    await sleep();
    expect(screen.queryByRole("combobox", { name: /not used for/ })).toBeNull();
    expect(screen.queryByText(/Chats of removed worktrees/)).toBeNull();
  });
});

describe("chats of removed worktrees", () => {
  beforeEach(() => {
    chats = [
      { id: "old", title: "Old one", worktree: "/gone/a", updated_at_ms: 1 },
      { id: "here", title: "Still here", worktree: "/here", updated_at_ms: 2 },
      { id: "new", title: "Newer one", worktree: "/gone/b", updated_at_ms: 3 },
    ];
    cleanup.worktree_gone = ["old", "new"];
  });
  const deleted = () => calls().filter((call) => call.startsWith("DELETE"));

  it("are counted and listed, and go only when that is confirmed", async () => {
    render(<ChatsPanel />);
    expect(
      await screen.findByRole("heading", { name: "Chats of removed worktrees (2)" }),
    ).toBeInTheDocument();
    expect(screen.queryByText("Still here")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Delete all 2" }));
    expect(await question()).toMatchObject({ title: "Delete 2 chats?", danger: true });
    act(() => settleConfirm(false));
    await act(async () => {});
    expect(deleted()).toEqual([]);

    await userEvent.click(screen.getByRole("button", { name: "Delete all 2" }));
    await question();
    act(() => settleConfirm(true));
    expect(await screen.findByText("There are none.")).toBeInTheDocument();
    expect(deleted()).toEqual(["DELETE /api/agents/chats/new", "DELETE /api/agents/chats/old"]);
  });

  it("can go one by one", async () => {
    render(<ChatsPanel />);
    await userEvent.click(await screen.findByRole("button", { name: "Delete chat Old one" }));
    expect((await question())?.body).not.toContain("shell command");
    act(() => settleConfirm(false));
    cleanup.running_commands = ["old"];
    await userEvent.click(screen.getByRole("button", { name: "Delete chat Old one" }));
    expect(await question()).toMatchObject({
      title: 'Delete "Old one"?',
      body: expect.stringContaining("A shell command is still running in it and is stopped."),
    });
    act(() => settleConfirm(true));
    await vi.waitFor(() => expect(screen.queryByText("Old one")).toBeNull());
    expect(deleted()).toEqual(["DELETE /api/agents/chats/old"]);
    expect(screen.getByText("Newer one")).toBeInTheDocument();
  });
});
