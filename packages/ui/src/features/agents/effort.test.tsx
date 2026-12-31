/** The effort level: the picker beside the mode, `/effort`, and what a new chat starts with. */
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useShell } from "../../app/store";
import { resetWorkspace, useWorkspace } from "../../app/workspace/store";
import { resetAgentData, useAgentData } from "./agentData";
import type { ChatSession } from "./chat";
import { resetDrafts } from "./drafts";
import { effortChoices, effortLevels, effortName } from "./effort";
import tabKind from "./tab";
import type { ProviderModels } from "./types";

vi.mock("../../lib/events", () => ({ subscribe: () => () => {} }));
const api = vi.hoisted(() => vi.fn());
vi.mock("../../lib/daemon", async (original) => ({
  ...(await original<typeof import("../../lib/daemon")>()),
  api: (...args: unknown[]) => api(...args),
}));
vi.mock("../statusline/StatusPills", () => ({ StatusPills: () => null }));
const { DaemonError } = await import("../../lib/daemon");
const { View } = tabKind;

const WT = "/code/app";
const LEVELS = ["low", "medium", "xhigh"];
const MODELS: ProviderModels[] = [
  {
    provider: "claude",
    name: "Claude Code",
    chat: true,
    default_label: "Opus",
    default_effort_levels: LEVELS,
    models: [
      { id: "opus", name: "Opus", description: null, effort_levels: LEVELS },
      { id: "few", name: "Few", description: null, effort_levels: ["low"] },
      { id: "plain", name: "Plain", description: null },
    ],
  },
];
const chat = (more: Partial<ChatSession> = {}): ChatSession => ({
  id: "c1",
  provider: "claude",
  worktree: WT,
  title: "Fix it",
  status: "idle",
  running: true,
  model: null,
  requested_model: null,
  mode: "auto",
  cost_usd: null,
  pending: [],
  subagents: [],
  started_at_ms: 1,
  updated_at_ms: 1,
  seq: 1,
  ...more,
});

type Options = { method?: string; body?: Record<string, unknown> };
let session: ChatSession | null;
let refuse: unknown;
function route(path: string, { method = "GET", body }: Options = {}): unknown {
  if (path === "/api/agents/providers") {
    const { name, chat: chats } = MODELS[0] as ProviderModels;
    return [{ id: "claude", name, chat: chats, installed: true, auth: "signed_in", builtin: true }];
  }
  if (path === "/api/agents/models") return MODELS;
  if (path === "/api/agents/sessions") return [];
  if (path.startsWith("/api/agents/commands?")) {
    return [{ name: "effort", description: "The CLI's", argument_hint: null, aliases: [] }];
  }
  if (path === "/api/agents/chats" && method === "GET") return session ? [session] : [];
  if (path === "/api/agents/chats") {
    session = chat({ id: "new1", status: "working" });
    return session;
  }
  if (method === "GET") return { session, items: [] };
  if (path.endsWith("/messages")) return { id: "m1", type: "user", text: body?.text, at_ms: 1 };
  if (path.endsWith("/effort")) {
    if (refuse) throw refuse;
    const { effort: _, ...rest } = session as ChatSession;
    session = { ...rest, seq: rest.seq + 1, ...(body?.effort ? { effort: `${body.effort}` } : {}) };
    return session;
  }
  return undefined;
}
const posted = (end: string) =>
  api.mock.calls
    .filter(([path, options]) => path.endsWith(end) && options?.method === "POST")
    .map(([, options]) => options.body);

function Views() {
  const panes = useWorkspace((state) => state.panes);
  return panes.flatMap((pane) =>
    pane.tabs.map((tab) => <View key={tab.id} tab={tab} paneId={pane.id} visible focused />),
  );
}
async function show(more?: Partial<ChatSession>) {
  if (more) {
    session = chat(more);
    const tab = useWorkspace.getState().panes[0]?.tabs[0];
    useWorkspace.getState().updateTab(tab?.id ?? "", { ref: "c1" });
  }
  render(<Views />);
  await waitFor(() => expect(useAgentData.getState().models).not.toBeNull());
  await act(async () => {});
}
const pill = () => screen.queryByRole("button", { name: /^Effort: / });
const box = () => screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Message" });

beforeEach(() => {
  session = null;
  refuse = null;
  api.mockReset();
  api.mockImplementation(async (path: string, options?: Options) => route(path, options));
  localStorage.clear();
  resetAgentData();
  resetDrafts();
  useShell.setState({ activeWorktree: null, welcomeDismissed: false });
  resetWorkspace();
  const main = { repo: "r1", path: WT, branch: "main", head: "a", main: true };
  const flags = { detached: false, bare: false, locked: false, prunable: false, dirty: false };
  useWorkspace.getState().syncDaemon(
    [
      {
        repo: { id: "r1", path: WT, name: "app" },
        worktrees: [{ ...main, ...flags }],
        error: null,
      },
    ],
    [],
  );
  useWorkspace.getState().openRepo("r1");
});

describe("the levels of a model", () => {
  it("are the model's own, or the default model's, or none", () => {
    expect(effortLevels(MODELS, "claude", null)).toEqual(LEVELS);
    expect(effortLevels(MODELS, "claude", "few")).toEqual(["low"]);
    expect(effortLevels(MODELS, "claude", "plain")).toEqual([]);
    expect(effortLevels(MODELS, "claude", "unknown")).toEqual([]);
    expect(effortLevels(MODELS, "codex", null)).toEqual([]);
    expect(effortLevels(null, "claude", null)).toEqual([]);
  });

  it("are offered under the default, with the one in use marked", () => {
    expect(effortChoices([], null)).toEqual([]);
    expect(effortChoices(["low", "xhigh"], null, "low")).toEqual([
      { value: "default", label: "Default", note: "Low", current: true },
      { value: "low", label: "Low" },
      { value: "xhigh", label: "Extra high" },
    ]);
    expect(effortChoices(["low"], "low", "low")).toEqual([
      { value: "default", label: "Default" },
      { value: "low", label: "Low", current: true },
    ]);
    expect(effortName("max")).toBe("Max");
  });
});

describe("the effort of a chat", () => {
  it("is picked beside the mode, for the chat and for the next one", async () => {
    const user = userEvent.setup();
    await show({ effort_in_use: "medium" });
    expect(pill()).toHaveTextContent("Medium effort");
    await user.click(pill() as HTMLElement);
    const menu = screen.getByRole("menu", { name: "Effort" });
    expect(within(menu).getByRole("menuitemradio", { checked: true })).toHaveTextContent("Default");
    await user.click(within(menu).getByRole("menuitemradio", { name: "Extra high" }));
    expect(posted("/c1/effort")).toEqual([{ effort: "xhigh" }]);
    expect(pill()).toHaveAccessibleName("Effort: Extra high");
    expect(screen.queryByRole("menu", { name: "Effort" })).toBeNull();
    expect(localStorage.getItem("agents.effort.claude")).toBe("xhigh");

    await user.click(pill() as HTMLElement);
    await user.keyboard("{ArrowDown}{Enter}");
    expect(posted("/c1/effort").at(-1)).toEqual({ effort: null });
    expect(localStorage.getItem("agents.effort.claude")).toBeNull();
  });

  it("goes back to what it was when the daemon refuses, and says why", async () => {
    const user = userEvent.setup();
    refuse = new DaemonError(400, "invalid", "Not this one");
    await show({ effort: "low" });
    await user.type(box(), "/effort medium{Enter}");
    expect(await screen.findByRole("alert")).toHaveTextContent("Not this one");
    expect(pill()).toHaveAccessibleName("Effort: Low");
  });

  it("closes its menu with Escape, without stopping the agent", async () => {
    const user = userEvent.setup();
    await show({ status: "working" });
    await user.click(pill() as HTMLElement);
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("menu", { name: "Effort" })).toBeNull();
    expect(pill()).toHaveFocus();
    expect(posted("/interrupt")).toEqual([]);
  });

  it("is chosen with /effort, and what is no level of the model goes to the agent", async () => {
    const user = userEvent.setup();
    await show({});
    await user.type(box(), "/effort ");
    const rows = within(screen.getByRole("listbox", { name: "/effort" })).getAllByRole("option");
    expect(rows.map((row) => row.textContent)).toEqual(["Default", "Low", "Medium", "Extra high"]);
    await user.keyboard("{ArrowDown}{Enter}");
    expect(posted("/c1/effort")).toEqual([{ effort: "low" }]);
    expect(posted("/messages")).toEqual([]);
    await user.type(box(), "/effort ultracode on{Enter}");
    expect(posted("/messages")).toEqual([{ text: "/effort ultracode on" }]);
  });

  it("is what a new chat starts with, unless its model lacks the level", async () => {
    localStorage.setItem("agents.effort.claude", "medium");
    localStorage.setItem("agents.harness", "claude");
    const user = userEvent.setup();
    await show();
    expect(pill()).toHaveTextContent("Medium effort");
    await user.type(box(), "/model few{Enter}");
    expect(pill()).toHaveAccessibleName("Effort: Default");
    await user.type(box(), "/model opus{Enter}");
    await user.type(box(), "Go{Enter}");
    expect(posted("/api/agents/chats")).toMatchObject([{ model: "opus", effort: "medium" }]);
  });

  it("shows nothing for a model without levels, and leaves /effort to the agent", async () => {
    const user = userEvent.setup();
    await show({ requested_model: "plain" });
    expect(pill()).toBeNull();
    await user.type(box(), "/eff");
    expect(screen.getByRole("option", { name: /effort/ })).toHaveTextContent("The CLI's");
  });
});
