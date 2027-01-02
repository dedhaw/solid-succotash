import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, it, vi } from "vitest";

const api = vi.hoisted(() => vi.fn());
vi.mock("../../lib/daemon", async (original) => ({
  ...(await original<typeof import("../../lib/daemon")>()),
  api,
}));

import { harnessFor, modelFor, resetAgentData, useAgentData } from "./agentData";
import type { ProviderModels } from "./types";
import { UsualChoice } from "./UsualChoice";

const section = (
  provider: string,
  name: string,
  models: string[],
  chat = true,
): ProviderModels => ({
  provider,
  name,
  chat,
  default_label: provider === "claude" ? "Sonnet" : null,
  models: models.map((id) => ({ id, name: id.toUpperCase(), description: null })),
});

const sections = [
  section("claude", "Claude Code", ["opus", "haiku"]),
  section("codex", "Codex", ["gpt"]),
  section("gemini", "Gemini CLI", ["pro"], false),
];

const data = () => useAgentData.getState();
const choice = () => screen.getByRole("combobox", { name: "Start a new chat with" });
const shown = () => (choice() as HTMLSelectElement).selectedOptions[0]?.textContent;

beforeEach(() => {
  localStorage.clear();
  resetAgentData();
  api.mockReset();
  api.mockResolvedValue(sections);
});

it("starts new chats with what was picked last until a model is chosen", async () => {
  useAgentData.setState({ models: sections });
  data().pick("t1", "codex", "gpt");
  render(<UsualChoice />);
  expect(shown()).toBe("the model used last");
  // Each agent that can chat, with its own default first. Not one that runs in a terminal.
  expect(screen.getAllByRole("group").map((group) => group.getAttribute("label"))).toEqual([
    "Claude Code",
    "Codex",
  ]);
  expect(screen.getByRole("option", { name: "Default (Sonnet)" })).toBeTruthy();

  await userEvent.selectOptions(choice(), screen.getByRole("option", { name: "OPUS" }));
  expect(shown()).toBe("OPUS");
  expect(data().usual).toEqual({ provider: "claude", model: "opus" });
  expect(harnessFor("t2", { ...data(), providers: null })).toBe("claude");
  expect(modelFor("t2", "claude", data())).toBe("opus");
  expect(screen.getByText(/Every new chat starts with this one/)).toBeTruthy();

  await userEvent.selectOptions(choice(), screen.getAllByRole("option", { name: "Default" })[0]!);
  expect(data().usual).toEqual({ provider: "codex", model: null });

  await userEvent.selectOptions(choice(), "the model used last");
  expect(data().usual).toBeNull();
  expect(harnessFor("t2", { ...data(), providers: null })).toBe("codex");
});

it("asks the daemon for the models when nothing is known of them", async () => {
  render(<UsualChoice />);
  expect(await screen.findByRole("option", { name: "GPT" })).toBeTruthy();
  expect(api).toHaveBeenCalledWith("/api/agents/models");
});

it("keeps showing a choice whose agent is not there now, and says what happens meanwhile", () => {
  localStorage.setItem("agents.default", JSON.stringify({ provider: "codex", model: "gpt" }));
  resetAgentData();
  useAgentData.setState({ models: [sections[0]!] });
  render(<UsualChoice />);
  expect(shown()).toBe("Codex: gpt (not available now)");
  expect(screen.getByText(/until it is back/)).toBeTruthy();
});

it("is not shown while no agent can chat and nothing is set", () => {
  useAgentData.setState({ models: [] });
  const { container } = render(<UsualChoice />);
  expect(container.innerHTML).toBe("");
});
