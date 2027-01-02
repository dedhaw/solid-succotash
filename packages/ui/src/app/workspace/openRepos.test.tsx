/** The computer says which repositories are open; a phone lists them and opens none. */
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NARROW_QUERY } from "../../features/mobile/drawer";
import { RepoSwitcher } from "../../features/topbar/RepoSwitcher";
import { Welcome } from "../../features/welcome/Welcome";
import type { RepoWorktrees } from "../../features/worktrees/api";
import { DaemonError, setDaemon } from "../../lib/daemon";
import { TOUCH_QUERY } from "../../lib/touch";
import { useShell } from "../store";
import { useOpenOnComputer, useOpenReposSync } from "./openRepos";
import { resetWorkspace, useWorkspace } from "./store";
import { askForRepository, useRepoPrompt } from "./sync";

const daemon = vi.hoisted(() => ({
  fetchOpenRepos: vi.fn(),
  changeOpenRepos: vi.fn(),
  listeners: new Set<{ topic?: string; say: (event: unknown) => void }>(),
}));
vi.mock("../../features/worktrees/api", async (original) => ({
  ...(await original<typeof import("../../features/worktrees/api")>()),
  fetchOpenRepos: daemon.fetchOpenRepos,
  changeOpenRepos: daemon.changeOpenRepos,
}));
vi.mock("../../lib/events", async (original) => ({
  ...(await original<typeof import("../../lib/events")>()),
  subscribe: (say: (event: unknown) => void, topic?: string) => {
    const entry = { topic, say };
    daemon.listeners.add(entry);
    return () => daemon.listeners.delete(entry);
  },
}));

const say = (topic: string, kind: string, payload: unknown = null) =>
  act(async () => {
    for (const entry of daemon.listeners)
      if (!entry.topic || entry.topic === topic) entry.say({ topic, kind, payload });
  });

const repo = (id: string): RepoWorktrees => ({
  repo: { id, path: `/code/${id}`, name: id },
  worktrees: [
    {
      repo: id,
      path: `/code/${id}`,
      branch: "main",
      head: "abc1234def",
      detached: false,
      bare: false,
      locked: false,
      prunable: false,
      main: true,
      dirty: false,
    },
  ],
  error: null,
});

const workspace = () => useWorkspace.getState();

function device(phone: boolean) {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: phone && (query === NARROW_QUERY || query === TOUCH_QUERY),
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
}

function App() {
  useOpenReposSync();
  return (
    <>
      <RepoSwitcher />
      <Welcome />
    </>
  );
}

const list = () => act(async () => workspace().syncDaemon([repo("api"), repo("web")], []));
const rows = () =>
  within(screen.getByRole("list", { name: "Repositories" }))
    .getAllByRole("button")
    .map((row) => row.querySelector(".wl-repo-name")?.textContent);

beforeEach(() => {
  daemon.listeners.clear();
  daemon.fetchOpenRepos.mockReset().mockResolvedValue({ paths: ["/code/web"] });
  daemon.changeOpenRepos.mockReset().mockResolvedValue({ paths: [] });
  localStorage.clear();
  setDaemon({ url: "http://mac.test:7433", token: "secret" });
  useShell.setState({ activeWorktree: null, welcomeDismissed: false, settings: null });
  resetWorkspace();
  useRepoPrompt.setState({ open: false });
  useOpenOnComputer.setState({ paths: undefined });
});
afterEach(() => vi.unstubAllGlobals());

describe("on a computer", () => {
  beforeEach(() => device(false));
  const told = () => daemon.changeOpenRepos.mock.calls.map(([change]) => change);

  it("says what is open, also when that is nothing, then each change", async () => {
    render(<App />);
    await list();
    await waitFor(() => expect(told()).toEqual([{ opened: [], closed: [] }]));
    await act(async () => workspace().openRepo("api"));
    await act(async () => workspace().openRepo("web"));
    await act(async () => workspace().closeRepo());
    expect(told().slice(1)).toEqual([
      { opened: ["/code/api"], closed: [] },
      { opened: ["/code/web"], closed: [] },
      { opened: [], closed: ["/code/web"] },
    ]);
    expect(daemon.fetchOpenRepos).not.toHaveBeenCalled();
  });

  it("says it all again when connected again, and after a refusal", async () => {
    daemon.changeOpenRepos.mockRejectedValueOnce(new DaemonError(404, "not_found", "no"));
    render(<App />);
    await list();
    await act(async () => workspace().openRepo("api"));
    await say("connection", "open");
    expect(told().at(-1)).toEqual({ opened: ["/code/api"], closed: [] });
  });
});

it("the app closes what its own daemon still lists from before", async () => {
  device(false);
  setDaemon({ url: "http://127.0.0.1:5555", token: "secret", embedded: true });
  daemon.fetchOpenRepos.mockResolvedValue({ paths: ["/code/web"] });
  render(<App />);
  await waitFor(() =>
    expect(daemon.changeOpenRepos).toHaveBeenCalledWith({ opened: [], closed: ["/code/web"] }),
  );
});

describe("on a phone", () => {
  beforeEach(() => device(true));

  it("lists what is open on the computer, as that changes, and tells it nothing", async () => {
    render(<App />);
    await list();
    expect(rows()).toEqual(["web"]);
    await say("worktrees", "open", { paths: ["/code/api", "/code/web"] });
    expect(rows()).toEqual(["api", "web"]);
    await userEvent.click(screen.getByRole("button", { name: /api/ }));
    expect(workspace().repo?.id).toBe("api");
    expect(daemon.changeOpenRepos).not.toHaveBeenCalled();
  });

  it("has no way to open one", async () => {
    render(<App />);
    await list();
    expect(screen.queryByRole("button", { name: /open a repository/i })).toBeNull();
    await askForRepository();
    expect(useRepoPrompt.getState().open).toBe(false);
    await act(async () => workspace().openRepo("web"));
    await userEvent.click(screen.getByRole("button", { name: "Switch repository" }));
    const menu = screen.getByRole("menu", { name: "Repositories" });
    expect(within(menu).queryByRole("textbox")).toBeNull();
    expect(within(menu).getAllByRole("menuitemradio")).toHaveLength(1);
    expect(within(menu).queryByText("Close repository")).toBeNull();
  });

  it("goes back to the list, and to the same workspace again", async () => {
    render(<App />);
    await list();
    await act(async () => workspace().openRepo("web"));
    await userEvent.click(screen.getByRole("button", { name: "Switch repository" }));
    await userEvent.click(screen.getByRole("menuitem", { name: "All repositories" }));
    expect(workspace().repo).toBeNull();
    expect(workspace().openRepos).toEqual(["/code/web"]);
    expect(rows()).toEqual(["web"]);
  });

  it("says so when nothing is open there", async () => {
    daemon.fetchOpenRepos.mockResolvedValue({ paths: [] });
    render(<App />);
    await list();
    expect(screen.getByText("Nothing is open on mac.test")).toBeInTheDocument();
    expect(screen.queryByRole("list", { name: "Repositories" })).toBeNull();
  });

  it.each([
    ["no app ever said", () => Promise.resolve({ paths: null })],
    ["an older daemon", () => Promise.reject(new DaemonError(404, "not_found", "no"))],
  ])("lists all the daemon knows: %s", async (_, answer) => {
    daemon.fetchOpenRepos.mockImplementation(answer);
    render(<App />);
    await list();
    expect(rows()).toEqual(["api", "web"]);
  });

  it("starts on the list when the repository it was left in was closed since", async () => {
    useShell.setState({ activeWorktree: "/code/api" });
    render(<App />);
    await list();
    expect(workspace().repo).toBeNull();
  });

  it("stays in a repository that is closed on the computer meanwhile", async () => {
    render(<App />);
    await list();
    await act(async () => workspace().openRepo("web"));
    await say("worktrees", "open", { paths: ["/code/api"] });
    expect(workspace().repo?.id).toBe("web");
    await act(async () => workspace().leaveRepo());
    expect(rows()).toEqual(["api"]);
  });
});
