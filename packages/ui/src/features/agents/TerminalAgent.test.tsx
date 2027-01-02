import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useShell } from "../../app/store";
import { resetAgentData, useAgentData } from "./agentData";
import { TerminalAgent } from "./TerminalAgent";
import { AgentName } from "./tab";
import type { Provider, Session } from "./types";

const api = vi.hoisted(() => vi.fn());
vi.mock("../../lib/daemon", async (original) => ({
  ...(await original<typeof import("../../lib/daemon")>()),
  api: (...args: unknown[]) => api(...args),
}));
// xterm needs a real layout: the terminal is stood in for.
vi.mock("../terminal/TerminalEmbed", () => ({
  TerminalEmbed: ({ id }: { id: string }) => <div data-testid="terminal">{id}</div>,
}));

const { DaemonError } = await import("../../lib/daemon");

const codex: Provider = {
  id: "codex",
  name: "Codex",
  installed: true,
  version: "1.0",
  auth: "signed_out",
  can_login: true,
  can_logout: true,
  builtin: true,
};
const started: Session = {
  id: "s1",
  provider: "codex",
  worktree: "/code/app",
  terminal_id: "t1",
  title: "Codex",
  status: "running",
  exit_code: null,
  started_at_ms: 1,
};

const draw = (more: Partial<Parameters<typeof TerminalAgent>[0]> = {}) =>
  render(
    <TerminalAgent tabId="tab" provider={codex} worktree="/code/app" visible focused {...more} />,
  );
const start = () => screen.getByRole("button", { name: "Start Codex" });

beforeEach(() => {
  api.mockReset();
  resetAgentData();
  useAgentData.setState({ sessions: [] });
  useShell.setState({ activeMain: "editor" });
});

describe("a terminal agent's tab with no agent yet", () => {
  it("starts one, once however often the button is pressed, and hands it over", async () => {
    const user = userEvent.setup();
    let answer: (session: Session) => void = () => {};
    api.mockImplementation((_path: string, options?: { method?: string }) =>
      options?.method === "POST"
        ? new Promise((resolve) => {
            answer = resolve;
          })
        : Promise.resolve([started]),
    );
    const onStarted = vi.fn();
    draw({ onStarted, model: "gpt" });
    await user.click(start());
    expect(start()).toBeDisabled();
    await user.click(start());
    await act(async () => answer(started));
    expect(onStarted).toHaveBeenCalledExactlyOnceWith(started);
    expect(api.mock.calls.filter(([, options]) => options?.method === "POST")).toEqual([
      [
        "/api/agents/sessions",
        { method: "POST", body: { provider: "codex", worktree: "/code/app", model: "gpt" } },
      ],
    ]);
    expect(useAgentData.getState().sessions).toEqual([started]);
    expect(start()).toBeEnabled();
  });

  it("starts one at the effort picked, of the levels its model has", async () => {
    const user = userEvent.setup();
    api.mockResolvedValue(started);
    const model = (id: string, effort_levels?: string[]) => ({
      id,
      name: id,
      description: null,
      ...(effort_levels ? { effort_levels } : {}),
    });
    useAgentData.setState({
      models: [
        {
          provider: "codex",
          name: "Codex",
          chat: false,
          default_label: null,
          models: [model("deep", ["low", "high"]), model("quick", ["low"]), model("plain")],
        },
      ],
    });
    const { rerender } = draw({ model: "plain" });
    expect(screen.queryByRole("button", { name: /Effort/ })).toBeNull();

    const show = (id: string) =>
      rerender(
        <TerminalAgent
          tabId="tab"
          provider={codex}
          worktree="/code/app"
          visible
          focused
          model={id}
        />,
      );
    const body = () =>
      api.mock.calls.filter(([, options]) => options?.method === "POST").at(-1)?.[1].body;
    show("deep");
    await user.click(screen.getByRole("button", { name: "Effort: Default" }));
    await user.click(screen.getByRole("menuitemradio", { name: "High" }));
    await user.click(start());
    expect(body()).toMatchObject({ model: "deep", effort: "high" });

    // This model has no such level: its default.
    show("quick");
    expect(screen.getByRole("button", { name: "Effort: Default" })).toBeInTheDocument();
    await user.click(start());
    expect(body()).not.toHaveProperty("effort");
  });

  it("says why one could not start, and lets the person try again", async () => {
    const user = userEvent.setup();
    api.mockRejectedValueOnce(new DaemonError(400, "invalid", "codex exited at once"));
    const onStarted = vi.fn();
    draw({ onStarted });
    await user.click(start());
    expect(await screen.findByRole("alert")).toHaveTextContent("codex exited at once");
    expect(onStarted).not.toHaveBeenCalled();

    // A failure with no words of its own.
    api.mockRejectedValueOnce("no");
    await user.click(start());
    expect(await screen.findByRole("alert")).toHaveTextContent("Something went wrong.");

    api.mockImplementation(async (_path: string, options?: { method?: string }) =>
      options?.method === "POST" ? started : [started],
    );
    await user.click(start());
    expect(screen.queryByRole("alert")).toBeNull();
    expect(onStarted).toHaveBeenCalledTimes(1);
  });

  it("cannot start without a worktree, nor before the running agents are known", () => {
    const { unmount } = draw({ worktree: null });
    expect(start()).toBeDisabled();
    unmount();
    useAgentData.setState({ sessions: null });
    draw();
    expect(start()).toBeDisabled();
  });

  it("says when the provider is not installed, and offers nothing", () => {
    draw({ provider: { ...codex, installed: false } });
    expect(screen.getByText("Codex is not installed")).toBeInTheDocument();
    expect(screen.queryByRole("button")).toBeNull();
  });
});

describe("signing in from the tab", () => {
  it("runs the provider's own sign-in in a terminal and shows it", async () => {
    const user = userEvent.setup();
    api.mockResolvedValue({ terminal_id: "login-1" });
    const shown: string[] = [];
    const listen = (event: Event) => shown.push((event as CustomEvent<{ id: string }>).detail.id);
    window.addEventListener("workspace:focus-terminal", listen);
    draw();
    await user.click(screen.getByRole("button", { name: "Sign in" }));
    window.removeEventListener("workspace:focus-terminal", listen);
    expect(api).toHaveBeenCalledExactlyOnceWith("/api/agents/providers/codex/login", {
      method: "POST",
    });
    expect(shown).toEqual(["login-1"]);
    expect(useShell.getState().activeMain).toBe("terminal");
  });

  it("stays where it is and says why when the sign-in cannot start", async () => {
    const user = userEvent.setup();
    api.mockRejectedValue(new DaemonError(409, "conflict", "A sign-in is already open"));
    draw();
    await user.click(screen.getByRole("button", { name: "Sign in" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("A sign-in is already open");
    expect(useShell.getState().activeMain).toBe("editor");
  });

  it("is offered only when the provider is signed out and can sign in", () => {
    draw({ provider: { ...codex, auth: "signed_in" } });
    draw({ provider: { ...codex, can_login: false } });
    expect(screen.queryByRole("button", { name: "Sign in" })).toBeNull();
  });
});

describe("the tab of a terminal agent", () => {
  it("has the dot of what the agent says it is doing, and of working when it says nothing", () => {
    const { container } = render(<AgentName tab={{ id: "tab", kind: "agent", ref: "s1" }} />);
    const says = (report?: Session["report"]) => {
      act(() => useAgentData.setState({ sessions: [{ ...started, ...(report && { report }) }] }));
      return container.querySelector(".st-dot")?.getAttribute("data-status");
    };
    const at = { question: false, message: null, at_ms: 1 };
    expect(says()).toBe("working");
    expect(says({ ...at, state: "needs" })).toBe("needs");
    expect(says({ ...at, state: "done" })).toBe("done");
    expect(says({ ...at, state: "failed" })).toBe("done");
    expect(says({ ...at, state: "idle" })).toBe("idle");
  });

  it("is named by the mark and the model, in front or not; the harness is not written out", () => {
    act(() => useAgentData.setState({ sessions: [{ ...started, model: "gpt-9" }] }));
    const { container } = render(<AgentName tab={{ id: "tab", kind: "agent", ref: "s1" }} />);
    // No menu button: a tab that is not in front, or a row of the sidebar.
    expect(container.querySelector("button")).toBeNull();
    expect(container.querySelector(".ag-tab-model")).toHaveTextContent("gpt-9");
    expect(container.querySelector(".st-tab-title")).toBeNull();
    expect(container.querySelector(".ag-tab-mark .ag-logo")).not.toBeNull();
    // Said to a screen reader and in the tooltip, and nowhere to the eye.
    expect(screen.getByText(/Codex/)).toHaveClass("sr-only");
    expect(container.querySelector(".ag-tab-model")).toHaveAttribute(
      "title",
      "Codex\nModel: gpt-9",
    );
  });

  it("keeps a name the user typed, before the model", () => {
    act(() => useAgentData.setState({ sessions: [{ ...started, model: "gpt-9" }] }));
    const { container } = render(
      <AgentName tab={{ id: "tab", kind: "agent", ref: "s1", name: "Billing" }} />,
    );
    const name = container.querySelector(".st-tab-title[data-named]");
    expect(name).toHaveTextContent("Billing");
    expect(name?.nextElementSibling).toHaveClass("ag-tab-model");
    expect(name?.nextElementSibling).toHaveTextContent("gpt-9");
    expect(name).toHaveAttribute("title", "Billing\nAgent: Codex\nModel: gpt-9");
  });
});
