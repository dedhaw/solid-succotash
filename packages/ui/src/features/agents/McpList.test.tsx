/** The MCP servers of a chat: the list, its commands, and the note that one failed. */
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useShell } from "../../app/store";
import { resetWorkspace, useWorkspace } from "../../app/workspace/store";
import { resetAgentData, useAgentData } from "./agentData";
import type { ChatSession, McpServer } from "./chat";
import { resetDrafts } from "./drafts";
import { mcpState, resetMcpSeen } from "./McpList";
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
const SERVERS: McpServer[] = [
  { name: "notes", status: "connected", scope: "project", tools: 2 },
  { name: "broken", status: "failed", error: "Connection closed" },
  { name: "door", status: "needs_sign_in" },
];
const MODELS: ProviderModels[] = [
  {
    provider: "claude",
    name: "Claude Code",
    chat: true,
    default_label: "Opus",
    models: [],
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
    return [{ name: "mcp", description: "The CLI's", argument_hint: null, aliases: [] }];
  }
  if (path === "/api/agents/chats" && method === "GET") return session ? [session] : [];
  if (path === "/api/agents/chats") {
    session = chat({ id: "new1", status: "working" });
    return session;
  }
  if (method === "GET") return { session, items: [] };
  if (path.endsWith("/messages")) return { id: "m1", type: "user", text: body?.text, at_ms: 1 };
  if (path.endsWith("/mcp")) {
    if (refuse) throw refuse;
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
const list = () => screen.queryByRole("dialog", { name: "MCP servers" });
const note = () => screen.queryByRole("button", { name: /MCP servers? failed/ });
const box = () => screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Message" });

beforeEach(() => {
  session = null;
  refuse = null;
  api.mockReset();
  api.mockImplementation(async (path: string, options?: Options) => route(path, options));
  localStorage.clear();
  resetAgentData();
  resetDrafts();
  resetMcpSeen();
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

describe("the state of a server", () => {
  it("is said in words, another provider's word as it is", () => {
    const say = (more: Partial<McpServer>) => mcpState({ name: "a", status: "failed", ...more });
    expect(say({ status: "connected", tools: 1 })).toBe("1 tool");
    expect(say({ status: "connected" })).toBe("Connected");
    expect(say({ status: "connecting" })).toBe("Connecting…");
    expect(say({})).toBe("Failed");
    expect(say({ error: "No luck" })).toBe("Failed: No luck");
    expect(say({ status: "off" })).toContain("/mcp in a terminal");
    expect(say({ status: "pending-approval" })).toBe("pending approval");
    // Codex has no `/mcp` to sign in with.
    const server = { name: "docs", status: "needs_sign_in" };
    expect(mcpState(server, "codex")).toContain("codex mcp login docs");
    expect(mcpState({ ...server, status: "off" }, "codex")).not.toContain("/mcp");
  });
});

describe("the MCP servers of a chat", () => {
  it("are listed with /mcp, looked at again, and connected to again", async () => {
    const user = userEvent.setup();
    await show({ mcp_servers: SERVERS });
    await user.type(box(), "/mcp{Enter}");
    const rows = within(list() as HTMLElement).getAllByRole("listitem");
    expect(rows.map((row) => row.textContent)).toEqual([
      "notes2 toolsproject",
      "brokenFailed: Connection closed",
      "doorNeeds sign-in: run /mcp in a terminal",
    ]);
    expect(posted("/messages")).toEqual([]);
    expect(posted("/c1/mcp")).toEqual([{}]);
    expect(screen.queryByRole("button", { name: "Reconnect notes" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Reconnect broken" }));
    expect(posted("/c1/mcp").at(-1)).toEqual({ reconnect: "broken" });
    expect(list()).toHaveFocus();
    await user.keyboard("{Escape}");
    expect(list()).toBeNull();
    expect(box()).toHaveFocus();
    expect(posted("/interrupt")).toEqual([]);
  });

  it("say once that one failed, until the list was opened", async () => {
    const user = userEvent.setup();
    await show({ mcp_servers: SERVERS });
    expect(note()).toHaveAttribute("title", "broken: Failed: Connection closed");
    await user.click(note() as HTMLElement);
    expect(list()).not.toBeNull();
    expect(note()).toBeNull();
    await user.click(box());
    expect(list()).toBeNull();
    expect(note()).toBeNull();
  });

  it("say why the daemon could not look", async () => {
    const user = userEvent.setup();
    refuse = new DaemonError(400, "invalid", "It has gone");
    await show({ mcp_servers: SERVERS });
    await user.type(box(), "/mcp{Enter}");
    expect(await screen.findByRole("alert")).toHaveTextContent("It has gone");
  });

  it("leave no trace in a chat without any, where /mcp is the agent's", async () => {
    const user = userEvent.setup();
    await show({});
    expect(note()).toBeNull();
    await user.type(box(), "/mcp");
    expect(screen.getByRole("option", { name: /mcp/ })).toHaveTextContent("The CLI's");
    await user.keyboard("{Enter}");
    expect(list()).toBeNull();
    expect(posted("/messages")).toEqual([{ text: "/mcp" }]);
  });

  it("are the agent's to change: words after /mcp go to it", async () => {
    const user = userEvent.setup();
    await show({ mcp_servers: SERVERS });
    await user.type(box(), "/mcp reconnect notes{Enter}");
    expect(posted("/messages")).toEqual([{ text: "/mcp reconnect notes" }]);
  });
});
