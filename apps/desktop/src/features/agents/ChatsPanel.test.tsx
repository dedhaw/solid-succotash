import { act, render, screen } from "@testing-library/react";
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

import { ChatsPanel } from "./ChatsPanel";

let settings: ChatSettings;

beforeEach(() => {
  handlers.clear();
  settings = { sleep_after_secs: 1800 };
  api.mockReset();
  api.mockImplementation(async (path: string, options?: { method?: string; body?: object }) => {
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
    expect(await shown()).toBe("Never");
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
    api.mockRejectedValueOnce(new Error("disk is full"));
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
