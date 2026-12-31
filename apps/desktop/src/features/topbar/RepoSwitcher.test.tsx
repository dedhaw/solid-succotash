import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CommandLayer } from "../../app/commands";
import { TopBar } from "../../app/shell/TopBar";
import { useShell } from "../../app/store";
import { forgetDaemon, resetWorkspace, useWorkspace } from "../../app/workspace/store";
import { useRepoPrompt } from "../../app/workspace/sync";
import type { RepoWorktrees, Worktree } from "../worktrees/api";
import { BRANCH_SWAP_MS, MENU_LEAVE_MS } from "./RepoSwitcher";

const native = vi.hoisted(() => ({ canPick: false, pickFolder: vi.fn() }));
vi.mock("../../lib/native", async (original) => ({
  ...(await original<typeof import("../../lib/native")>()),
  canPickFolder: () => native.canPick,
  pickFolder: native.pickFolder,
}));

const worktree = (repo: string, path: string, branch: string, main = false): Worktree => ({
  repo,
  path,
  branch,
  head: "abc1234def",
  detached: false,
  bare: false,
  locked: false,
  prunable: false,
  main,
  dirty: false,
});

const APP: RepoWorktrees = {
  repo: { id: "r1", path: "/code/app", name: "app" },
  worktrees: [
    worktree("r1", "/code/app", "main", true),
    worktree("r1", "/code/app-login", "feat/login"),
  ],
  error: null,
};
const SITE: RepoWorktrees = {
  repo: { id: "r2", path: "/code/site", name: "site" },
  worktrees: [worktree("r2", "/code/site", "main", true)],
  error: null,
};

function openApp() {
  act(() => {
    useWorkspace.getState().syncDaemon([APP, SITE], []);
    useWorkspace.getState().openRepo("r1");
  });
}

/** Both open, `app` on screen. */
function openBoth() {
  openApp();
  act(() => {
    useWorkspace.getState().openRepo("r2");
    useWorkspace.getState().openRepo("r1");
  });
}

const rowNames = () =>
  within(screen.getByRole("menu", { name: "Repositories" }))
    .getAllByRole("menuitemradio")
    .map((row) => row.querySelector(".tb-repo-name")?.textContent);

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("[]", { status: 200 })));
  useShell.setState({ settings: null, activeWorktree: null, welcomeDismissed: false });
  resetWorkspace();
  useRepoPrompt.setState({ open: false });
  native.canPick = false;
  native.pickFolder.mockReset();
});

afterEach(() => {
  vi.useRealTimers();
});

const switcher = () => screen.getByRole("button", { name: "Switch repository" });

describe("top bar centre", () => {
  it("swaps the label for the switcher, keeping both drawn so they cross-slide", () => {
    const { container } = render(<TopBar />);
    const bar = container.querySelector("header") as HTMLElement;
    const label = screen.getByText("Workspace");
    const wrap = container.querySelector(".tb-switch-wrap") as HTMLElement;
    expect(bar).not.toHaveClass("tb-has-repo");
    expect(label).toHaveAttribute("aria-hidden", "false");
    expect(wrap).toHaveAttribute("inert");
    expect(screen.queryByRole("button", { name: "Switch repository" })).not.toBeInTheDocument();

    openApp();
    expect(bar).toHaveClass("tb-has-repo");
    expect(label).toHaveAttribute("aria-hidden", "true");
    expect(wrap).not.toHaveAttribute("inert");
    expect(switcher()).toHaveTextContent("app");

    // Closing keeps the name while it fades back to the label.
    act(() => useWorkspace.getState().closeRepo());
    expect(bar).not.toHaveClass("tb-has-repo");
    expect(wrap).toHaveAttribute("inert");
    expect(container.querySelector(".tb-switch-name")).toHaveTextContent("app");
  });

  it("hangs / branch beside the switcher only while the sidebar is closed", () => {
    const { container } = render(<TopBar />);
    openApp();
    const branch = container.querySelector(".tb-branch") as HTMLElement;
    expect(branch).not.toHaveClass("tb-on");
    expect(branch).toHaveAttribute("aria-hidden", "true");

    act(() => useWorkspace.getState().toggleSidebar());
    expect(branch).toHaveClass("tb-on");
    expect(branch).toHaveTextContent("/main");

    act(() => useWorkspace.getState().toggleSidebar());
    expect(branch).not.toHaveClass("tb-on");
  });

  it("fades the old branch name out before the new one comes in", () => {
    vi.useFakeTimers();
    const { container } = render(<TopBar />);
    openApp();
    act(() => useWorkspace.getState().toggleSidebar());
    const name = container.querySelector(".tb-branch-name") as HTMLElement;
    expect(name).toHaveTextContent("main");

    act(() => useWorkspace.getState().selectWorkspace("/code/app-login"));
    expect(name).toHaveClass("tb-swap");
    expect(name).toHaveTextContent("main");
    act(() => vi.advanceTimersByTime(BRANCH_SWAP_MS));
    expect(name).not.toHaveClass("tb-swap");
    expect(name).toHaveTextContent("feat/login");
  });

  it("changes the branch name at once while it is hidden", () => {
    const { container } = render(<TopBar />);
    openApp();
    act(() => useWorkspace.getState().selectWorkspace("/code/app-login"));
    act(() => useWorkspace.getState().toggleSidebar());
    expect(container.querySelector(".tb-branch")).toHaveTextContent("/feat/login");
    expect(container.querySelector(".tb-branch-name")).not.toHaveClass("tb-swap");
  });
});

describe("sidebar toggle", () => {
  it("opens and closes the sidebar, and exists only with a repository", async () => {
    const { container } = render(<TopBar />);
    const button = container.querySelector(".tb-side") as HTMLElement;
    expect(button).toHaveAttribute("inert");

    openApp();
    expect(button).not.toHaveAttribute("inert");
    const toggle = screen.getByRole("button", { name: "Toggle sidebar" });
    expect(toggle).toHaveAttribute("aria-pressed", "true");
    await userEvent.click(toggle);
    expect(useWorkspace.getState().sidebarOpen).toBe(false);
    expect(toggle).toHaveAttribute("aria-pressed", "false");
    await userEvent.click(toggle);
    expect(useWorkspace.getState().sidebarOpen).toBe(true);
  });
});

describe("repository menu", () => {
  it("lists the repositories, marks the open one, and switches", async () => {
    render(
      <>
        <TopBar />
        <CommandLayer />
      </>,
    );
    openBoth();
    await userEvent.click(switcher());
    expect(switcher()).toHaveAttribute("aria-expanded", "true");
    const menu = within(screen.getByRole("menu", { name: "Repositories" }));
    const rows = menu.getAllByRole("menuitemradio");
    expect(rows.map((row) => row.getAttribute("aria-checked"))).toEqual(["true", "false"]);
    expect(rows[0]).toHaveFocus();
    expect(rows[1]).toHaveTextContent("site/code/site");

    await userEvent.click(rows[1] as HTMLElement);
    expect(useWorkspace.getState().repo?.id).toBe("r2");
    expect(switcher()).toHaveTextContent("site");
    expect(switcher()).toHaveAttribute("aria-expanded", "false");
    expect(switcher()).toHaveFocus();
  });

  it("stays drawn while it animates out, then unmounts", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { container } = render(<TopBar />);
    openApp();
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    await user.click(switcher());
    await user.click(switcher());
    const menu = container.querySelector(".tb-repo-menu") as HTMLElement;
    expect(menu).toHaveClass("tb-closing");
    expect(menu).toHaveAttribute("inert");
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    act(() => vi.advanceTimersByTime(MENU_LEAVE_MS));
    expect(container.querySelector(".tb-repo-menu")).not.toBeInTheDocument();
  });

  it("is driven from the keyboard", async () => {
    render(
      <>
        <TopBar />
        <CommandLayer />
      </>,
    );
    openBoth();
    switcher().focus();
    await userEvent.keyboard("{ArrowDown}");
    const menu = within(screen.getByRole("menu", { name: "Repositories" }));
    const [app, site] = menu.getAllByRole("menuitemradio");
    const path = menu.getByLabelText("Path of the repository to open");
    const closeItem = menu.getByRole("menuitem", { name: "Close repository" });
    expect(app).toHaveFocus();
    await userEvent.keyboard("{ArrowDown}");
    expect(site).toHaveFocus();
    await userEvent.keyboard("{ArrowDown}");
    expect(path).toHaveFocus();
    await userEvent.keyboard("{ArrowDown}");
    expect(closeItem).toHaveFocus();
    await userEvent.keyboard("{ArrowDown}");
    expect(app).toHaveFocus();
    await userEvent.keyboard("{ArrowUp}");
    expect(closeItem).toHaveFocus();
    await userEvent.keyboard("{Home}");
    expect(app).toHaveFocus();
    await userEvent.keyboard("{End}");
    expect(closeItem).toHaveFocus();

    await userEvent.keyboard("{Escape}");
    expect(switcher()).toHaveAttribute("aria-expanded", "false");
    expect(switcher()).toHaveFocus();
  });

  it("closes on a press outside", async () => {
    render(
      <>
        <TopBar />
        <button type="button">Elsewhere</button>
      </>,
    );
    openApp();
    await userEvent.click(switcher());
    await userEvent.click(screen.getByRole("button", { name: "Elsewhere" }));
    expect(switcher()).toHaveAttribute("aria-expanded", "false");
  });

  it("closes the repository: back to the welcome screen when no other is open", async () => {
    render(<TopBar />);
    openApp();
    await userEvent.click(switcher());
    await userEvent.click(screen.getByRole("menuitem", { name: "Close repository" }));
    expect(useWorkspace.getState().repo).toBeNull();
    expect(useShell.getState().activeWorktree).toBeNull();
  });

  it("closes the repository: on to the open one used before it, in its last workspace", async () => {
    render(<TopBar />);
    openApp();
    act(() => {
      useWorkspace.getState().selectWorkspace("/code/app-login");
      useWorkspace.getState().openRepo("r2");
    });
    expect(switcher()).toHaveTextContent("site");
    await userEvent.click(switcher());
    await userEvent.click(screen.getByRole("menuitem", { name: "Close repository" }));
    expect(useWorkspace.getState().repo?.id).toBe("r1");
    expect(useWorkspace.getState().workspaceId).toBe("/code/app-login");
    expect(switcher()).toHaveTextContent("app");
    expect(useWorkspace.getState().openRepos).toEqual(["/code/app"]);
  });

  it("lists only the open repositories: one the daemon merely knows is not there", async () => {
    render(<TopBar />);
    openApp();
    await userEvent.click(switcher());
    expect(rowNames()).toEqual(["app"]);
  });

  it("a closed repository leaves the menu and stays out of it until it is opened again", async () => {
    render(<TopBar />);
    openBoth();
    await userEvent.click(switcher());
    expect(rowNames()).toEqual(["app", "site"]);
    await userEvent.click(screen.getByRole("menuitem", { name: "Close repository" }));
    expect(switcher()).toHaveTextContent("site");
    await userEvent.click(switcher());
    expect(rowNames()).toEqual(["site"]);

    // The daemon goes on listing it: on an event, and after a reconnect.
    act(() => useWorkspace.getState().syncDaemon([APP, SITE], []));
    expect(rowNames()).toEqual(["site"]);
    act(() => {
      forgetDaemon();
      useWorkspace.getState().syncDaemon([APP, SITE], []);
    });
    expect(rowNames()).toEqual(["site"]);

    act(() => useWorkspace.getState().openRepo("r1"));
    expect(rowNames()).toEqual(["app", "site"]);
  });

  it("switches back to a repository in the workspace last used there", async () => {
    render(<TopBar />);
    openApp();
    act(() => {
      useWorkspace.getState().selectWorkspace("/code/app-login");
      useWorkspace.getState().openRepo("r2");
    });
    await userEvent.click(switcher());
    await userEvent.click(
      within(screen.getByRole("menu", { name: "Repositories" })).getByRole("menuitemradio", {
        name: /app/,
      }),
    );
    expect(useWorkspace.getState().workspaceId).toBe("/code/app-login");
  });

  it("opens with the path field focused when Mod+O asks for it", () => {
    render(<TopBar />);
    openApp();
    act(() => useRepoPrompt.getState().setOpen(true));
    expect(screen.getByLabelText("Path of the repository to open")).toHaveFocus();
  });

  it("opens another repository through the system folder dialog where there is one", async () => {
    native.canPick = true;
    native.pickFolder.mockResolvedValue(null);
    render(<TopBar />);
    openApp();
    await userEvent.click(switcher());
    expect(screen.queryByLabelText("Path of the repository to open")).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("menuitem", { name: /Open a repository/ }));
    expect(native.pickFolder).toHaveBeenCalledWith({ title: "Open a repository" });
    expect(switcher()).toHaveAttribute("aria-expanded", "false");
  });

  it("wraps around upwards too, and Tab leaves the menu", async () => {
    render(<TopBar />);
    openApp();
    switcher().focus();
    await userEvent.keyboard("{ArrowDown}");
    const menu = within(screen.getByRole("menu", { name: "Repositories" }));
    await userEvent.keyboard("{ArrowUp}{ArrowUp}");
    expect(menu.getByLabelText("Path of the repository to open")).toHaveFocus();
    await userEvent.keyboard("{Tab}");
    expect(switcher()).toHaveAttribute("aria-expanded", "false");
  });

  describe("opening a repository by its path", () => {
    const DOCS: RepoWorktrees = {
      repo: { id: "r3", path: "/code/docs", name: "docs" },
      worktrees: [worktree("r3", "/code/docs", "main", true)],
      error: null,
    };
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

    /** A daemon that registers a repository the way `add` says; returns the paths it was sent. */
    function daemon(add: () => Response | Promise<Response>) {
      const paths: unknown[] = [];
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
          const { pathname } = new URL(String(input));
          if (pathname === "/api/worktrees/repos" && init?.method === "POST") {
            paths.push(JSON.parse(String(init.body)).path);
            return add();
          }
          return json(pathname === "/api/worktrees" ? [APP, SITE, DOCS] : []);
        }),
      );
      return paths;
    }

    async function pathField() {
      render(<TopBar />);
      openApp();
      await userEvent.click(switcher());
      return screen.getByLabelText("Path of the repository to open");
    }

    it("registers it with the daemon, shows it and closes the menu", async () => {
      let answer: (response: Response) => void = () => {};
      const paths = daemon(
        () =>
          new Promise((resolve) => {
            answer = resolve;
          }),
      );
      const field = await pathField();
      await userEvent.type(field, "  /code/docs {Enter}");
      expect(screen.getByText("Opening…")).toBeInTheDocument();
      // A second Return while the daemon works does not ask twice.
      await userEvent.type(field, "{Enter}");
      expect(paths).toEqual(["/code/docs"]);

      answer(json(DOCS.repo));
      await waitFor(() => expect(switcher()).toHaveTextContent("docs"));
      expect(useWorkspace.getState().repo?.id).toBe("r3");
      await waitFor(() => expect(switcher()).toHaveAttribute("aria-expanded", "false"));
    });

    it("offers a repository that is not open once part of its name is typed", async () => {
      render(<TopBar />);
      openApp();
      await userEvent.click(switcher());
      const menu = within(screen.getByRole("menu", { name: "Repositories" }));
      const offer = () => menu.queryByRole("menuitem", { name: /site/ });
      expect(offer()).not.toBeInTheDocument();
      const field = menu.getByLabelText("Path of the repository to open");
      await userEvent.type(field, "ap");
      // Already in the list above.
      expect(menu.queryByRole("menuitem", { name: /app/ })).not.toBeInTheDocument();
      await userEvent.clear(field);
      await userEvent.type(field, "SIT");
      await userEvent.click(offer() as HTMLElement);
      expect(useWorkspace.getState().repo?.id).toBe("r2");
      expect(switcher()).toHaveAttribute("aria-expanded", "false");
    });

    it("says why the daemon refused, and lets the path be corrected", async () => {
      let known = false;
      const paths = daemon(() =>
        known
          ? json(DOCS.repo)
          : json({ code: "invalid", message: "/code/dosc is not a git repository" }, 400),
      );
      const field = await pathField();
      await userEvent.type(field, "/code/dosc{Enter}");
      expect(await screen.findByRole("alert")).toHaveTextContent("not a git repository");
      expect(field).toHaveAccessibleDescription(/not a git repository/);
      expect(field).toHaveAttribute("aria-invalid", "true");
      expect(field).toHaveValue("/code/dosc");
      expect(useWorkspace.getState().repo?.id).toBe("r1");

      known = true;
      await userEvent.clear(field);
      await userEvent.type(field, "/code/docs{Enter}");
      await waitFor(() => expect(useWorkspace.getState().repo?.id).toBe("r3"));
      expect(paths).toEqual(["/code/dosc", "/code/docs"]);
    });

    it("asks nothing for an empty path", async () => {
      const paths = daemon(() => json(DOCS.repo));
      await userEvent.type(await pathField(), "   {Enter}");
      expect(paths).toEqual([]);
      expect(switcher()).toHaveAttribute("aria-expanded", "true");
    });
  });
});
