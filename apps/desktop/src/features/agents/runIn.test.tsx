import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Provider, ProviderModels } from "./types";

const api = vi.hoisted(() => ({
  fetchProviders: vi.fn(),
  fetchModels: vi.fn(),
  fetchSessions: vi.fn(),
}));
vi.mock("./api", async (original) => ({ ...(await original<object>()), ...api }));

import { useAgentData } from "./agentData";
import { RunInChoice } from "./RunInChoice";
import { storeRunIn, terminalProviders } from "./runIn";

const provider = (id: string, name: string, chat: boolean, installed = true): Provider => ({
  id,
  name,
  installed,
  version: null,
  auth: "signed_in",
  can_login: true,
  can_logout: true,
  builtin: true,
  chat,
});
const section = (id: string, chat: boolean): ProviderModels => ({
  provider: id,
  name: id,
  chat,
  default_label: null,
  models: [],
});

const chats = () => ({
  provider: useAgentData.getState().providers?.find(({ id }) => id === "codex")?.chat,
  models: useAgentData.getState().models?.find((one) => one.provider === "codex")?.chat,
});

beforeEach(() => {
  localStorage.clear();
  useAgentData.setState({ providers: null, models: null, ableToChat: [], inTerminal: [] });
  api.fetchProviders.mockResolvedValue([
    provider("claude", "Claude Code", true),
    provider("codex", "Codex", true),
    provider("gemini", "Gemini CLI", false),
  ]);
  api.fetchModels.mockResolvedValue([section("claude", true), section("codex", true)]);
});

describe("running an agent in a chat or a terminal", () => {
  it("takes the chat away where a terminal is wanted, now and when read again", async () => {
    const { loadProviders, loadModels, setRunIn } = useAgentData.getState();
    await loadProviders();
    await loadModels();
    expect(chats()).toEqual({ provider: true, models: true });

    setRunIn("codex", "terminal");
    expect(chats()).toEqual({ provider: false, models: false });
    await loadProviders();
    await loadModels();
    expect(chats()).toEqual({ provider: false, models: false });
    expect(terminalProviders()).toEqual(["codex"]);

    setRunIn("codex", "chat");
    expect(chats()).toEqual({ provider: true, models: true });
    // Nothing but the daemon can make a chat of one.
    setRunIn("gemini", "chat");
    expect(useAgentData.getState().providers?.at(-1)?.chat).toBe(false);
  });

  it("offers the choice for those that have one", async () => {
    render(<RunInChoice />);
    const choice = await screen.findByRole("combobox", { name: "Run Codex in" });
    expect(screen.getAllByRole("combobox")).toHaveLength(1);
    await userEvent.selectOptions(choice, "a terminal");
    expect(chats().provider).toBe(false);
    // Still offered, to go back.
    expect(screen.getByRole<HTMLSelectElement>("combobox").value).toBe("terminal");
  });

  it("shows nothing when there is no choice", async () => {
    api.fetchProviders.mockResolvedValue([
      provider("claude", "Claude Code", true),
      provider("codex", "Codex", true, false),
    ]);
    const { container } = render(<RunInChoice />);
    await vi.waitFor(() => expect(useAgentData.getState().providers).not.toBeNull());
    expect(container.textContent).toBe("");
  });

  it("does without what is stored when that makes no sense", () => {
    localStorage.setItem("agents.runInTerminal", "{");
    expect(terminalProviders()).toEqual([]);
    localStorage.setItem("agents.runInTerminal", '["codex",3]');
    expect(terminalProviders()).toEqual(["codex"]);
    storeRunIn("codex", "chat");
    expect(terminalProviders()).toEqual([]);
  });
});
