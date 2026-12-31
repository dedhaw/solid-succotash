import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DaemonError } from "../../lib/daemon";
import type { RepoSetup } from "./api";
import { SetupForm } from "./Setup";

const api = vi.hoisted(() => ({ fetchRepoSetup: vi.fn(), changeRepoSetup: vi.fn() }));
vi.mock("./api", () => api);

const REPO = { id: "r1", path: "/code/app", name: "app" };
const setup = (overrides: Partial<RepoSetup> = {}): RepoSetup => ({
  copy: "",
  include: null,
  command: "",
  script: null,
  script_approved: false,
  matches: [],
  matches_total: 0,
  problems: [],
  ...overrides,
});

beforeEach(() => {
  api.fetchRepoSetup.mockReset();
  api.changeRepoSetup.mockReset();
});

describe("New worktree setup", () => {
  it("saves the patterns and shows what they match", async () => {
    api.fetchRepoSetup.mockResolvedValue(setup());
    api.changeRepoSetup.mockResolvedValue(
      setup({
        copy: ".env\nnode_modules/",
        matches: [
          { path: ".env", dir: false },
          { path: "node_modules", dir: true },
        ],
        matches_total: 3,
      }),
    );
    render(<SetupForm repo={REPO} onClose={() => {}} />);
    const field = await screen.findByLabelText("Ignored files to copy into new worktrees");
    expect(screen.getByText(/nothing is copied/)).toBeInTheDocument();
    const save = screen.getByRole("button", { name: "Save" });
    expect(save).toBeDisabled();

    await userEvent.type(field, ".env\nnode_modules/");
    await userEvent.click(save);
    expect(api.changeRepoSetup).toHaveBeenCalledWith("r1", {
      copy: ".env\nnode_modules/",
      command: "",
    });
    const items = await screen.findAllByRole("listitem");
    expect(items.map((item) => item.textContent)).toEqual([".env", "node_modules/", "and 1 more"]);
  });

  it("shows the repository's own patterns and what is wrong", async () => {
    api.fetchRepoSetup.mockResolvedValue(
      setup({ include: ".env.local\n", problems: ["“a{b” is not a pattern"] }),
    );
    render(<SetupForm repo={REPO} onClose={() => {}} />);
    expect(await screen.findByText(".env.local")).toBeInTheDocument();
    expect(screen.getByText("“a{b” is not a pattern")).toBeInTheDocument();
  });

  it("keeps the user's own command and says what becomes of the repository's", async () => {
    api.fetchRepoSetup.mockResolvedValue(setup({ script: "make deps\n" }));
    api.changeRepoSetup.mockResolvedValue(setup({ script: "make deps\n", command: "npm ci" }));
    render(<SetupForm repo={REPO} onClose={() => {}} />);
    const field = await screen.findByLabelText("Command to run in new worktrees");
    expect(screen.getByText("make deps")).toBeInTheDocument();
    expect(screen.getByText(/you are asked before it runs/)).toBeInTheDocument();
    await userEvent.type(field, "npm ci");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(api.changeRepoSetup).toHaveBeenCalledWith("r1", { copy: "", command: "npm ci" });
    expect(await screen.findByText(/not used, because of your command/)).toBeInTheDocument();
  });

  it("says that an older daemon cannot do this", async () => {
    api.fetchRepoSetup.mockRejectedValue(new DaemonError(404, "not_found", "no such route"));
    const close = vi.fn();
    render(<SetupForm repo={REPO} onClose={close} />);
    expect(await screen.findByRole("alert")).toHaveTextContent("Update it first");
    expect(screen.queryByRole("button", { name: "Save" })).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(close).toHaveBeenCalled();
  });
});
