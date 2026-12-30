import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useShell } from "../../app/store";
import { resetDaemon } from "../../lib/daemon";
import type { DiagramCanvasProps } from "./DiagramCanvas";
import { DiagramsPanel } from "./DiagramsPanel";
import { SCRATCH_KEY } from "./ScratchDiagram";

// Excalidraw needs a real canvas; the panel only relies on this small contract.
vi.mock("./DiagramCanvas", () => ({
  default: ({ initialText, name, onChange }: DiagramCanvasProps) => (
    <textarea
      aria-label={`Drawing ${name}`}
      defaultValue={initialText}
      onChange={(event) => {
        const text = event.target.value;
        onChange(() => text);
      }}
    />
  ),
}));

interface Call {
  method: string;
  path: string;
  query: Record<string, string>;
  body: Record<string, unknown> | null;
}

type Reply = { status?: number; json?: unknown };

const ROOT = "/repo/wt";
const scene = (label: string) => JSON.stringify({ type: "excalidraw", elements: [], label });

/** A stand-in daemon holding the files of `diagrams/` in memory. */
function fakeDaemon(initial: Record<string, string> = {}) {
  const files = new Map(
    Object.entries(initial).map(([name, content]) => [name, { content, at: 1000 }]),
  );
  const calls: Call[] = [];
  const overrides: Record<string, (call: Call) => Reply | undefined> = {};
  let clock = 1000;
  const nameOf = (path: unknown) => String(path).replace(/^diagrams\//, "");

  const routes: Record<string, (call: Call) => Reply> = {
    "GET /api/fs/tree": () => ({
      json: {
        path: "diagrams",
        truncated: false,
        entries: [
          { name: "notes.md", path: "diagrams/notes.md", kind: "file", size: 3, symlink: false },
          ...[...files].map(([name, file]) => ({
            name,
            path: `diagrams/${name}`,
            kind: "file",
            size: file.content.length,
            symlink: false,
          })),
        ],
      },
    }),
    "GET /api/fs/file": ({ query }) => {
      const file = files.get(nameOf(query.path));
      if (!file) return { status: 404, json: { code: "not_found", message: "no such file" } };
      return { json: { path: query.path, content: file.content, size: 1, modified_ms: file.at } };
    },
    "PUT /api/fs/file": ({ body }) => {
      const name = nameOf(body?.path);
      const expected = body?.expected_modified_ms;
      if (expected !== undefined && files.get(name)?.at !== expected) {
        return { status: 409, json: { code: "conflict", message: "changed on disk" } };
      }
      clock += 1;
      files.set(name, { content: String(body?.content), at: clock });
      return { json: { path: body?.path, size: 1, modified_ms: clock } };
    },
    "POST /api/fs/create": ({ body }) => {
      const name = nameOf(body?.path);
      if (files.has(name)) {
        return { status: 400, json: { code: "invalid", message: `${body?.path} already exists` } };
      }
      clock += 1;
      files.set(name, { content: "", at: clock });
      return { json: { name, path: body?.path, kind: "file", size: 0, symlink: false } };
    },
    "DELETE /api/fs/file": ({ query }) => {
      files.delete(nameOf(query.path));
      return { status: 204 };
    },
  };

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string, init?: RequestInit) => {
      const url = new URL(input);
      const call: Call = {
        method: init?.method ?? "GET",
        path: url.pathname,
        query: Object.fromEntries(url.searchParams),
        body: typeof init?.body === "string" ? JSON.parse(init.body) : null,
      };
      calls.push(call);
      const key = `${call.method} ${call.path}`;
      const reply = overrides[key]?.(call) ??
        routes[key]?.(call) ?? { status: 404, json: { code: "not_found", message: "no route" } };
      const body = reply.json === undefined ? null : JSON.stringify(reply.json);
      return new Response(body, { status: reply.status ?? 200 });
    }),
  );

  return {
    files,
    overrides,
    sent: (method: string, path: string) =>
      calls.filter((call) => call.method === method && call.path === path),
    /** Something other than this app rewrites a file. */
    editOnDisk(name: string, content: string) {
      clock += 1;
      files.set(name, { content, at: clock });
    },
  };
}

const SAVE_WAIT = { timeout: 3000 };

beforeEach(async () => {
  await resetDaemon();
  useShell.setState({ activeWorktree: ROOT, activeMain: "diagrams" });
});

describe("DiagramsPanel with a worktree", () => {
  it("loads nothing until the tab is first shown", async () => {
    const daemon = fakeDaemon({ "auth.excalidraw": scene("auth") });
    useShell.setState({ activeMain: "terminal" });
    const { container } = render(<DiagramsPanel />);
    expect(container).toBeEmptyDOMElement();
    expect(daemon.sent("GET", "/api/fs/tree")).toHaveLength(0);

    act(() => useShell.getState().setActiveMain("diagrams"));
    expect(await screen.findByRole("button", { name: "auth" })).toBeInTheDocument();
  });

  it("lists the .excalidraw files of the worktree's diagrams folder", async () => {
    const daemon = fakeDaemon({
      "auth.excalidraw": scene("auth"),
      "billing.excalidraw": scene("b"),
    });
    render(<DiagramsPanel />);

    const list = await screen.findByRole("list", { name: "Diagram files" });
    await within(list).findByRole("button", { name: "auth" });
    expect(within(list).getByRole("button", { name: "billing" })).toBeInTheDocument();
    expect(within(list).queryByText(/notes/)).not.toBeInTheDocument();
    expect(daemon.sent("GET", "/api/fs/tree")[0]?.query).toMatchObject({
      root: ROOT,
      path: "diagrams",
    });
  });

  it("treats a missing diagrams folder as no diagrams", async () => {
    const daemon = fakeDaemon();
    daemon.overrides["GET /api/fs/tree"] = () => ({
      status: 404,
      json: { code: "not_found", message: "diagrams does not exist" },
    });
    render(<DiagramsPanel />);
    expect(await screen.findByText(/No diagrams yet/)).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: "New diagram" })).toHaveLength(2);
  });

  it("says why the list could not be loaded", async () => {
    const daemon = fakeDaemon();
    daemon.overrides["GET /api/fs/tree"] = () => ({
      status: 500,
      json: { code: "internal", message: "disk on fire" },
    });
    render(<DiagramsPanel />);
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Could not list diagrams: disk on fire",
    );
  });

  it("creates a named diagram and opens it", async () => {
    const user = userEvent.setup();
    const daemon = fakeDaemon();
    render(<DiagramsPanel />);
    await screen.findByText(/No diagrams yet/);

    await user.click(screen.getAllByRole("button", { name: "New diagram" })[0] as HTMLElement);
    const input = screen.getByRole("textbox", { name: "New diagram name" });

    await user.type(input, "../escape{Enter}");
    expect(screen.getByRole("alert")).toHaveTextContent(/cannot contain/);
    expect(daemon.sent("POST", "/api/fs/create")).toHaveLength(0);

    await user.clear(input);
    await user.type(input, "Checkout flow{Enter}");

    expect(
      await screen.findByRole("textbox", { name: "Drawing Checkout flow" }),
    ).toBeInTheDocument();
    expect(daemon.sent("POST", "/api/fs/create")[0]?.body).toEqual({
      root: ROOT,
      path: "diagrams/Checkout flow.excalidraw",
      kind: "file",
    });
    const written = daemon.files.get("Checkout flow.excalidraw")?.content ?? "";
    expect(JSON.parse(written)).toMatchObject({ type: "excalidraw", version: 2, elements: [] });
    expect(screen.getByRole("button", { name: "Checkout flow" })).toHaveAttribute(
      "aria-current",
      "true",
    );
  });

  it("shows the daemon's reason when the name is taken", async () => {
    const user = userEvent.setup();
    fakeDaemon({ "auth.excalidraw": scene("auth") });
    render(<DiagramsPanel />);
    await screen.findByRole("button", { name: "auth" });

    await user.click(screen.getAllByRole("button", { name: "New diagram" })[0] as HTMLElement);
    await user.type(screen.getByRole("textbox", { name: "New diagram name" }), "auth{Enter}");
    expect(await screen.findByRole("alert")).toHaveTextContent("already exists");
  });

  it("opens a diagram, and explains one that is not a diagram", async () => {
    const user = userEvent.setup();
    fakeDaemon({ "auth.excalidraw": scene("auth"), "broken.excalidraw": "{oops" });
    render(<DiagramsPanel />);

    await user.click(await screen.findByRole("button", { name: "auth" }));
    expect(await screen.findByRole("textbox", { name: "Drawing auth" })).toHaveValue(scene("auth"));
    expect(screen.getByRole("status")).toHaveTextContent("Saved");

    await user.click(screen.getByRole("button", { name: "broken" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      /broken cannot be opened.*not valid JSON/,
    );
  });

  it("refuses to open a file over the size cap, readably", async () => {
    const user = userEvent.setup();
    const daemon = fakeDaemon({ "huge.excalidraw": scene("huge") });
    daemon.overrides["GET /api/fs/tree"] = () => ({
      json: {
        path: "diagrams",
        truncated: false,
        entries: [{ name: "huge.excalidraw", kind: "file", size: 7 * 1024 * 1024, symlink: false }],
      },
    });
    render(<DiagramsPanel />);

    await user.click(await screen.findByRole("button", { name: "huge" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/7\.0 MB.*over 5\.0 MB/);
    expect(daemon.sent("GET", "/api/fs/file")).toHaveLength(0);
  });

  it("saves edits once, after a pause, against the version it opened", async () => {
    const user = userEvent.setup();
    const daemon = fakeDaemon({ "auth.excalidraw": scene("auth") });
    render(<DiagramsPanel />);
    await user.click(await screen.findByRole("button", { name: "auth" }));
    const canvas = await screen.findByRole("textbox", { name: "Drawing auth" });

    await user.type(canvas, "abc");
    expect(screen.getByRole("status")).toHaveTextContent("Edited");
    expect(daemon.sent("PUT", "/api/fs/file")).toHaveLength(0);

    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("Saved"), SAVE_WAIT);
    expect(daemon.sent("PUT", "/api/fs/file")).toHaveLength(1);
    expect(daemon.sent("PUT", "/api/fs/file")[0]?.body).toEqual({
      root: ROOT,
      path: "diagrams/auth.excalidraw",
      content: `${scene("auth")}abc`,
      expected_modified_ms: 1000,
    });

    // The next save is checked against the version the first one produced.
    await user.type(canvas, "d");
    await waitFor(() => expect(daemon.sent("PUT", "/api/fs/file")).toHaveLength(2), SAVE_WAIT);
    expect(daemon.sent("PUT", "/api/fs/file")[1]?.body?.expected_modified_ms).toBe(1001);
  });

  it("saves pending edits before switching to another diagram", async () => {
    const user = userEvent.setup();
    const daemon = fakeDaemon({
      "auth.excalidraw": scene("auth"),
      "billing.excalidraw": scene("b"),
    });
    render(<DiagramsPanel />);
    await user.click(await screen.findByRole("button", { name: "auth" }));
    await user.type(await screen.findByRole("textbox", { name: "Drawing auth" }), "!");

    await user.click(screen.getByRole("button", { name: "billing" }));
    expect(await screen.findByRole("textbox", { name: "Drawing billing" })).toBeInTheDocument();
    expect(daemon.files.get("auth.excalidraw")?.content).toBe(`${scene("auth")}!`);
  });

  it("saves pending edits when the worktree changes", async () => {
    const user = userEvent.setup();
    const daemon = fakeDaemon({ "auth.excalidraw": scene("auth") });
    render(<DiagramsPanel />);
    await user.click(await screen.findByRole("button", { name: "auth" }));
    await user.type(await screen.findByRole("textbox", { name: "Drawing auth" }), "!");

    act(() => useShell.getState().setActiveWorktree("/repo/other"));
    await waitFor(() => expect(daemon.sent("PUT", "/api/fs/file")).toHaveLength(1));
    expect(daemon.sent("PUT", "/api/fs/file")[0]?.body).toMatchObject({
      root: ROOT,
      content: `${scene("auth")}!`,
    });
  });

  it("on a conflict offers to overwrite the version on disk", async () => {
    const user = userEvent.setup();
    const daemon = fakeDaemon({ "auth.excalidraw": scene("auth") });
    render(<DiagramsPanel />);
    await user.click(await screen.findByRole("button", { name: "auth" }));
    const canvas = await screen.findByRole("textbox", { name: "Drawing auth" });

    daemon.editOnDisk("auth.excalidraw", scene("agent"));
    await user.type(canvas, "!");

    const alert = await screen.findByRole("alert", {}, SAVE_WAIT);
    expect(alert).toHaveTextContent(/auth changed on disk/);
    expect(daemon.files.get("auth.excalidraw")?.content).toBe(scene("agent"));

    await user.click(within(alert).getByRole("button", { name: "Overwrite" }));
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("Saved"));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(daemon.files.get("auth.excalidraw")?.content).toBe(`${scene("auth")}!`);
    const puts = daemon.sent("PUT", "/api/fs/file");
    expect(puts.at(-1)?.body).not.toHaveProperty("expected_modified_ms");
  });

  it("on a conflict offers to reload from disk, dropping local edits", async () => {
    const user = userEvent.setup();
    const daemon = fakeDaemon({ "auth.excalidraw": scene("auth") });
    render(<DiagramsPanel />);
    await user.click(await screen.findByRole("button", { name: "auth" }));
    const canvas = await screen.findByRole("textbox", { name: "Drawing auth" });

    daemon.editOnDisk("auth.excalidraw", scene("agent"));
    await user.type(canvas, "!");
    const alert = await screen.findByRole("alert", {}, SAVE_WAIT);

    await user.click(within(alert).getByRole("button", { name: "Reload from disk" }));
    await waitFor(() =>
      expect(screen.getByRole("textbox", { name: "Drawing auth" })).toHaveValue(scene("agent")),
    );
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(daemon.files.get("auth.excalidraw")?.content).toBe(scene("agent"));
  });

  it("shows a failed save and can try again", async () => {
    const user = userEvent.setup();
    const daemon = fakeDaemon({ "auth.excalidraw": scene("auth") });
    render(<DiagramsPanel />);
    await user.click(await screen.findByRole("button", { name: "auth" }));
    const canvas = await screen.findByRole("textbox", { name: "Drawing auth" });

    daemon.overrides["PUT /api/fs/file"] = () => ({
      status: 500,
      json: { code: "internal", message: "disk full" },
    });
    await user.type(canvas, "!");
    const alert = await screen.findByRole("alert", {}, SAVE_WAIT);
    expect(alert).toHaveTextContent("Not saved: disk full");

    delete daemon.overrides["PUT /api/fs/file"];
    await user.click(within(alert).getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("Saved"));
    expect(daemon.files.get("auth.excalidraw")?.content).toBe(`${scene("auth")}!`);
  });

  it("picks up a diagram an agent rewrote, when the window gets focus again", async () => {
    const user = userEvent.setup();
    const daemon = fakeDaemon({ "auth.excalidraw": scene("auth") });
    render(<DiagramsPanel />);
    await user.click(await screen.findByRole("button", { name: "auth" }));
    await screen.findByRole("textbox", { name: "Drawing auth" });

    daemon.editOnDisk("auth.excalidraw", scene("agent"));
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await waitFor(() =>
      expect(screen.getByRole("textbox", { name: "Drawing auth" })).toHaveValue(scene("agent")),
    );
    expect(daemon.sent("PUT", "/api/fs/file")).toHaveLength(0);
  });

  it("deletes a diagram after asking", async () => {
    const user = userEvent.setup();
    const daemon = fakeDaemon({ "auth.excalidraw": scene("auth") });
    render(<DiagramsPanel />);
    await user.click(await screen.findByRole("button", { name: "auth" }));
    await screen.findByRole("textbox", { name: "Drawing auth" });

    await user.click(screen.getByRole("button", { name: "Delete auth" }));
    expect(daemon.sent("DELETE", "/api/fs/file")).toHaveLength(0);
    await user.click(screen.getByRole("button", { name: "Delete" }));

    expect(await screen.findByText(/No diagrams yet/)).toBeInTheDocument();
    expect(daemon.sent("DELETE", "/api/fs/file")[0]?.query).toEqual({
      root: ROOT,
      path: "diagrams/auth.excalidraw",
    });
    expect(screen.queryByRole("textbox", { name: "Drawing auth" })).not.toBeInTheDocument();
  });
});

describe("DiagramsPanel without a worktree", () => {
  beforeEach(() => useShell.setState({ activeWorktree: null }));

  it("keeps a scratch diagram on this device and says how to get files", async () => {
    const user = userEvent.setup();
    const daemon = fakeDaemon();
    const { unmount } = render(<DiagramsPanel />);

    expect(screen.getByText(/No worktree is selected/)).toBeInTheDocument();
    expect(screen.getByText(/Select a worktree to save diagrams as files/)).toBeInTheDocument();
    const canvas = await screen.findByRole("textbox", { name: "Drawing scratch" });
    expect(canvas).toHaveValue("");

    await user.type(canvas, scene("scratch").replace(/[{[]/g, "$&$&"));
    await waitFor(
      () => expect(localStorage.getItem(SCRATCH_KEY)).toBe(scene("scratch")),
      SAVE_WAIT,
    );
    expect(screen.getByRole("status")).toHaveTextContent("Kept on this device");
    expect(daemon.sent("PUT", "/api/fs/file")).toHaveLength(0);

    unmount();
    render(<DiagramsPanel />);
    expect(await screen.findByRole("textbox", { name: "Drawing scratch" })).toHaveValue(
      scene("scratch"),
    );
  });

  it("writes the last scratch edit when a worktree is selected", async () => {
    const user = userEvent.setup();
    fakeDaemon();
    render(<DiagramsPanel />);
    await user.type(await screen.findByRole("textbox", { name: "Drawing scratch" }), "x");

    act(() => useShell.getState().setActiveWorktree(ROOT));
    expect(localStorage.getItem(SCRATCH_KEY)).toBe("x");
    expect(await screen.findByText(/No diagrams yet/)).toBeInTheDocument();
  });
});
