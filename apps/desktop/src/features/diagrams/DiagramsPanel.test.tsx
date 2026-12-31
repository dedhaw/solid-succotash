import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useEffect } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useOverlays } from "../../app/overlays";
import { useShell } from "../../app/store";
import { everyTab, resetWorkspace, useWorkspace } from "../../app/workspace/store";
import { resetDaemon } from "../../lib/daemon";
import type { CanvasHandle, DiagramCanvasProps } from "./DiagramCanvas";
import { DiagramsPanel } from "./DiagramsPanel";
import { openDiagram, refToFile } from "./ref";
import { SCRATCH_KEY, SCRATCH_SAVE_DELAY_MS } from "./ScratchDiagram";
import tabKind from "./tab";

/** What the frame asked of the canvas: the zoom strip and Export go through this. */
const handle = vi.hoisted(() => ({
  zoomBy: vi.fn(),
  fit: vi.fn(),
  exportAs: vi.fn(),
}));

// Excalidraw needs a real canvas; the panel only relies on this small contract.
vi.mock("./DiagramCanvas", () => ({
  default: function FakeCanvas({
    initialText,
    name,
    onChange,
    onReady,
    onZoom,
  }: DiagramCanvasProps) {
    // biome-ignore lint/correctness/useExhaustiveDependencies: as the real canvas, it reports once.
    useEffect(() => {
      onReady?.(handle as CanvasHandle);
      onZoom?.(80);
      return () => onReady?.(null);
    }, []);
    return (
      <textarea
        aria-label={`Drawing ${name}`}
        defaultValue={initialText}
        onChange={(event) => {
          const text = event.target.value;
          onChange(() => text);
        }}
      />
    );
  },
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
  /** Requests to these routes are not answered until the promise is done. */
  const gates: Record<string, Promise<void>> = {};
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
    "POST /api/fs/rename": ({ body }) => {
      const from = nameOf(body?.from);
      const to = nameOf(body?.to);
      const file = files.get(from);
      if (!file) return { status: 404, json: { code: "not_found", message: "no such file" } };
      if (files.has(to)) {
        return { status: 400, json: { code: "invalid", message: `${body?.to} already exists` } };
      }
      files.delete(from);
      files.set(to, file);
      return { json: {} };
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
      if (gates[key]) await gates[key];
      const reply = overrides[key]?.(call) ??
        routes[key]?.(call) ?? { status: 404, json: { code: "not_found", message: "no route" } };
      const body = reply.json === undefined ? null : JSON.stringify(reply.json);
      return new Response(body, { status: reply.status ?? 200 });
    }),
  );

  return {
    files,
    overrides,
    /** Holds the answers of a route back. Returns what lets them go. */
    hold(route: string) {
      let release = () => {};
      gates[route] = new Promise((resolve) => {
        release = () => {
          delete gates[route];
          resolve();
        };
      });
      return () => release();
    },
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
const CONFLICT = "This diagram changed on disk while you were editing.";

const toasts = () => useOverlays.getState().toasts.map((toast) => toast.text);
const status = () => screen.getByRole("status");
const drawing = (name: string) => screen.findByRole("textbox", { name: `Drawing ${name}` });
/** Off until the canvas has handed over its controls, a moment after it is drawn. */
const exportButton = async () => {
  const button = screen.getByRole("button", { name: "Export" });
  await waitFor(() => expect(button).toBeEnabled());
  return button;
};

beforeEach(async () => {
  await resetDaemon();
  resetWorkspace();
  useOverlays.setState({ toasts: [], confirm: null });
  for (const spy of Object.values(handle)) spy.mockReset();
  useShell.setState({ activeWorktree: ROOT, activeMain: "diagrams" });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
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

  it("lists the folder's .excalidraw files and opens the first", async () => {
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

    expect(await drawing("auth")).toHaveValue(scene("auth"));
    expect(within(list).getByRole("button", { name: "auth" })).toHaveAttribute(
      "aria-current",
      "true",
    );
    expect(status()).toHaveTextContent("Saved");
  });

  it("with no diagrams offers only to make one", async () => {
    const daemon = fakeDaemon();
    daemon.overrides["GET /api/fs/tree"] = () => ({
      status: 404,
      json: { code: "not_found", message: "diagrams does not exist" },
    });
    render(<DiagramsPanel />);
    await waitFor(() =>
      expect(screen.getAllByRole("button", { name: "New diagram" })).toHaveLength(2),
    );
    expect(screen.queryByRole("button", { name: "Export" })).not.toBeInTheDocument();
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

  it("makes an untitled diagram, opens it and asks for its name on the row", async () => {
    const user = userEvent.setup();
    const daemon = fakeDaemon({ "untitled-1.excalidraw": scene("one") });
    render(<DiagramsPanel />);
    await drawing("untitled-1");

    await user.click(screen.getByRole("button", { name: "New diagram" }));
    const input = await screen.findByRole("textbox", { name: "New name for untitled-2" });
    expect(daemon.sent("POST", "/api/fs/create")[0]?.body).toEqual({
      root: ROOT,
      path: "diagrams/untitled-2.excalidraw",
      kind: "file",
    });
    const written = daemon.files.get("untitled-2.excalidraw")?.content ?? "";
    expect(JSON.parse(written)).toMatchObject({ type: "excalidraw", version: 2, elements: [] });
    expect(await drawing("untitled-2")).toBeInTheDocument();
    await waitFor(() => expect(input).toHaveFocus());

    // A name that would leave the folder is refused: the field shakes and stays.
    await user.clear(input);
    await user.type(input, "../escape{Enter}");
    await waitFor(() => expect(input).toHaveClass("dg-bad"));
    expect(daemon.sent("POST", "/api/fs/rename")).toHaveLength(0);

    await user.clear(input);
    await user.type(input, "Checkout flow{Enter}");
    expect(await drawing("Checkout flow")).toBeInTheDocument();
    expect(daemon.sent("POST", "/api/fs/rename")[0]?.body).toEqual({
      root: ROOT,
      from: "diagrams/untitled-2.excalidraw",
      to: "diagrams/Checkout flow.excalidraw",
    });
    const row = screen.getByRole("button", { name: "Checkout flow" });
    expect(row).toHaveAttribute("aria-current", "true");
    expect(row).toHaveFocus();
    expect(screen.queryByRole("textbox", { name: /New name/ })).not.toBeInTheDocument();
  });

  it("does not take the keys of an input method as the end of a name", async () => {
    const daemon = fakeDaemon({ "auth.excalidraw": scene("auth") });
    render(<DiagramsPanel />);
    await drawing("auth");
    await userEvent.click(screen.getByRole("button", { name: "Rename auth" }));
    const input = screen.getByRole("textbox", { name: "New name for auth" });
    fireEvent.change(input, { target: { value: "\u8a8d\u8a3c" } });
    for (const key of ["Enter", "Escape"]) {
      fireEvent.keyDown(input, { key, isComposing: true });
      fireEvent.keyDown(input, { key, keyCode: 229 });
    }
    await act(async () => {});
    expect(input).toBeInTheDocument();
    expect(daemon.sent("POST", "/api/fs/rename")).toHaveLength(0);
    fireEvent.keyDown(input, { key: "Enter" });
    expect(await screen.findByRole("button", { name: "\u8a8d\u8a3c" })).toBeInTheDocument();
  });

  it("renames from the row, refusing a name that is taken", async () => {
    const user = userEvent.setup();
    const daemon = fakeDaemon({
      "auth.excalidraw": scene("auth"),
      "billing.excalidraw": scene("b"),
    });
    render(<DiagramsPanel />);
    await drawing("auth");

    await user.click(screen.getByRole("button", { name: "Rename billing" }));
    const input = screen.getByRole("textbox", { name: "New name for billing" });
    await user.clear(input);
    await user.type(input, "Auth{Enter}");
    await waitFor(() => expect(input).toHaveClass("dg-bad"));
    expect(daemon.sent("POST", "/api/fs/rename")).toHaveLength(0);

    // Escape leaves the name as it was.
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("textbox", { name: /New name/ })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "billing" })).toHaveFocus();
    expect(daemon.files.has("billing.excalidraw")).toBe(true);

    // A double click on a row renames it too.
    await user.dblClick(screen.getByRole("button", { name: "billing" }));
    const again = screen.getByRole("textbox", { name: "New name for billing" });
    await user.clear(again);
    await user.type(again, "payments{Enter}");
    expect(await screen.findByRole("button", { name: "payments" })).toBeInTheDocument();
    expect(daemon.files.has("payments.excalidraw")).toBe(true);
    // The double click opened it first, as in the prototype; the header follows the new name.
    expect(await drawing("payments")).toHaveValue(scene("b"));
  });

  it("opens a diagram, and explains one that is not a diagram", async () => {
    const user = userEvent.setup();
    fakeDaemon({ "auth.excalidraw": scene("auth"), "broken.excalidraw": "{oops" });
    render(<DiagramsPanel />);
    expect(await drawing("auth")).toHaveValue(scene("auth"));

    await user.click(screen.getByRole("button", { name: "broken" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      /broken cannot be opened.*not valid JSON/,
    );
  });

  it("refuses to open a file over the size cap, readably", async () => {
    const daemon = fakeDaemon({ "huge.excalidraw": scene("huge") });
    daemon.overrides["GET /api/fs/tree"] = () => ({
      json: {
        path: "diagrams",
        truncated: false,
        entries: [{ name: "huge.excalidraw", kind: "file", size: 7 * 1024 * 1024, symlink: false }],
      },
    });
    render(<DiagramsPanel />);

    expect(await screen.findByRole("alert")).toHaveTextContent(/7\.0 MB.*over 5\.0 MB/);
    expect(daemon.sent("GET", "/api/fs/file")).toHaveLength(0);
  });

  it("saves edits once, after a pause, against the version it opened", async () => {
    const user = userEvent.setup();
    const daemon = fakeDaemon({ "auth.excalidraw": scene("auth") });
    render(<DiagramsPanel />);
    const canvas = await drawing("auth");

    await user.type(canvas, "abc");
    await waitFor(() => expect(status()).toHaveTextContent("Edited"));
    expect(daemon.sent("PUT", "/api/fs/file")).toHaveLength(0);

    await waitFor(() => expect(daemon.sent("PUT", "/api/fs/file")).toHaveLength(1), SAVE_WAIT);
    await waitFor(() => expect(status()).toHaveTextContent("Saved"), SAVE_WAIT);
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
    await user.type(await drawing("auth"), "!");

    await user.click(screen.getByRole("button", { name: "billing" }));
    expect(await drawing("billing")).toBeInTheDocument();
    expect(daemon.files.get("auth.excalidraw")?.content).toBe(`${scene("auth")}!`);
  });

  it("saves pending edits when the worktree changes", async () => {
    const user = userEvent.setup();
    const daemon = fakeDaemon({ "auth.excalidraw": scene("auth") });
    render(<DiagramsPanel />);
    await user.type(await drawing("auth"), "!");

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
    const canvas = await drawing("auth");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

    daemon.editOnDisk("auth.excalidraw", scene("agent"));
    await user.type(canvas, "!");

    const alert = await screen.findByRole("alert", {}, SAVE_WAIT);
    expect(alert).toHaveTextContent(CONFLICT);
    expect(alert.closest(".dg-banner-wrap")).toHaveAttribute("data-open", "true");
    await waitFor(() => expect(status()).toHaveTextContent("Not saved"));
    expect(daemon.files.get("auth.excalidraw")?.content).toBe(scene("agent"));

    await user.click(within(alert).getByRole("button", { name: "Overwrite" }));
    await waitFor(() => expect(status()).toHaveTextContent("Saved"));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(daemon.files.get("auth.excalidraw")?.content).toBe(`${scene("auth")}!`);
    const puts = daemon.sent("PUT", "/api/fs/file");
    expect(puts.at(-1)?.body).not.toHaveProperty("expected_modified_ms");
  });

  it("on a conflict offers to reload from disk, dropping local edits", async () => {
    const user = userEvent.setup();
    const daemon = fakeDaemon({ "auth.excalidraw": scene("auth") });
    render(<DiagramsPanel />);
    const canvas = await drawing("auth");

    daemon.editOnDisk("auth.excalidraw", scene("agent"));
    await user.type(canvas, "!");
    const alert = await screen.findByRole("alert", {}, SAVE_WAIT);

    await user.click(within(alert).getByRole("button", { name: "Reload from disk" }));
    await waitFor(async () => expect(await drawing("auth")).toHaveValue(scene("agent")));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(daemon.files.get("auth.excalidraw")?.content).toBe(scene("agent"));
  });

  it("asks at once when the file changes under edits that are not saved yet", async () => {
    const user = userEvent.setup();
    const daemon = fakeDaemon({ "auth.excalidraw": scene("auth") });
    render(<DiagramsPanel />);
    const canvas = await drawing("auth");

    await user.type(canvas, "!");
    daemon.editOnDisk("auth.excalidraw", scene("agent"));
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });

    expect(await screen.findByRole("alert")).toHaveTextContent(CONFLICT);
    // Nothing was written over the agent's version, and nothing will be until the user chooses.
    await new Promise((resolve) => setTimeout(resolve, 1000));
    expect(daemon.sent("PUT", "/api/fs/file")).toHaveLength(0);
    expect(canvas).toHaveValue(`${scene("auth")}!`);
  });

  it("shows a failed save and can try again", async () => {
    const user = userEvent.setup();
    const daemon = fakeDaemon({ "auth.excalidraw": scene("auth") });
    render(<DiagramsPanel />);
    const canvas = await drawing("auth");

    daemon.overrides["PUT /api/fs/file"] = () => ({
      status: 500,
      json: { code: "internal", message: "disk full" },
    });
    await user.type(canvas, "!");
    const alert = await screen.findByRole("alert", {}, SAVE_WAIT);
    expect(alert).toHaveTextContent("disk full");
    await waitFor(() => expect(status()).toHaveTextContent("Not saved"));

    delete daemon.overrides["PUT /api/fs/file"];
    await user.click(within(alert).getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(status()).toHaveTextContent("Saved"));
    expect(daemon.files.get("auth.excalidraw")?.content).toBe(`${scene("auth")}!`);
  });

  it("shows what an agent rewrote, without asking, when nothing is unsaved", async () => {
    const daemon = fakeDaemon({ "auth.excalidraw": scene("auth") });
    render(<DiagramsPanel />);
    await drawing("auth");

    daemon.editOnDisk("auth.excalidraw", scene("agent"));
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await waitFor(async () => expect(await drawing("auth")).toHaveValue(scene("agent")));
    await waitFor(() => expect(status()).toHaveTextContent("Updated from disk"));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(daemon.sent("PUT", "/api/fs/file")).toHaveLength(0);
    // After a moment the header is back to "Saved".
    await waitFor(() => expect(status()).toHaveTextContent("Saved"), SAVE_WAIT);
  });

  it("notices a rewrite while the tab stays in front", async () => {
    const daemon = fakeDaemon({ "auth.excalidraw": scene("auth") });
    render(<DiagramsPanel />);
    await drawing("auth");

    daemon.editOnDisk("auth.excalidraw", scene("agent"));
    await waitFor(async () => expect(await drawing("auth")).toHaveValue(scene("agent")), {
      timeout: 5000,
    });
  }, 8000);

  it("deletes a diagram after asking on its row, and opens the next one", async () => {
    const user = userEvent.setup();
    const daemon = fakeDaemon({
      "auth.excalidraw": scene("auth"),
      "billing.excalidraw": scene("b"),
    });
    render(<DiagramsPanel />);
    await drawing("auth");

    await user.click(screen.getByRole("button", { name: "Delete auth" }));
    const question = screen.getByRole("group", { name: "Delete auth?" });
    expect(within(question).getByRole("button", { name: "No" })).toHaveFocus();
    expect(daemon.sent("DELETE", "/api/fs/file")).toHaveLength(0);

    await user.click(within(question).getByRole("button", { name: "No" }));
    expect(screen.queryByRole("group", { name: "Delete auth?" })).not.toBeInTheDocument();
    expect(daemon.files.has("auth.excalidraw")).toBe(true);

    await user.click(screen.getByRole("button", { name: "Delete auth" }));
    await user.click(screen.getByRole("button", { name: "Yes" }));

    expect(await drawing("billing")).toBeInTheDocument();
    expect(daemon.sent("DELETE", "/api/fs/file")[0]?.query).toEqual({
      root: ROOT,
      path: "diagrams/auth.excalidraw",
    });
    expect(screen.queryByRole("textbox", { name: "Drawing auth" })).not.toBeInTheDocument();
    // The row collapses, then goes.
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "auth" })).not.toBeInTheDocument(),
    );

    await user.click(screen.getByRole("button", { name: "Delete billing" }));
    await user.click(screen.getByRole("button", { name: "Yes" }));
    await waitFor(() =>
      expect(screen.getAllByRole("button", { name: "New diagram" })).toHaveLength(2),
    );
  });

  it("zooms and fits the canvas from the zoom strip", async () => {
    const user = userEvent.setup();
    fakeDaemon({ "auth.excalidraw": scene("auth") });
    render(<DiagramsPanel />);
    await drawing("auth");

    // The percentage is the canvas's own zoom, not a number kept here.
    const fit = await screen.findByRole("button", { name: "Fit to view" });
    await waitFor(() => expect(fit).toHaveTextContent("80%"));

    await user.click(screen.getByRole("button", { name: "Zoom in" }));
    expect(handle.zoomBy).toHaveBeenLastCalledWith(1.25);
    await user.click(screen.getByRole("button", { name: "Zoom out" }));
    expect(handle.zoomBy).toHaveBeenLastCalledWith(0.8);
    await user.click(fit);
    expect(handle.fit).toHaveBeenCalledTimes(1);
  });

  it("exports the drawing as an image from the header", async () => {
    const user = userEvent.setup();
    fakeDaemon({ "auth.excalidraw": scene("auth") });
    const createObjectURL = vi.fn(() => "blob:diagram");
    vi.stubGlobal("URL", Object.assign(URL, { createObjectURL, revokeObjectURL: vi.fn() }));
    const saved: string[] = [];
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      saved.push(this.download);
    });
    render(<DiagramsPanel />);
    await drawing("auth");

    const blob = new Blob(["png"], { type: "image/png" });
    handle.exportAs.mockResolvedValueOnce(blob);
    await user.click(await exportButton());
    expect(screen.getByRole("menuitem", { name: "Export as PNG" })).toHaveFocus();
    await user.click(screen.getByRole("menuitem", { name: "Export as PNG" }));

    await waitFor(() => expect(toasts()).toContain("Exported auth.png"));
    expect(handle.exportAs).toHaveBeenCalledWith("png");
    expect(createObjectURL).toHaveBeenCalledWith(blob);
    expect(saved).toEqual(["auth.png"]);
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();

    // An empty drawing has nothing to export.
    handle.exportAs.mockResolvedValueOnce(null);
    await user.click(screen.getByRole("button", { name: "Export" }));
    await user.keyboard("{ArrowDown}");
    expect(screen.getByRole("menuitem", { name: "Export as SVG" })).toHaveFocus();
    await user.keyboard("{Enter}");
    await waitFor(() => expect(toasts()).toContain("Nothing to export"));
    expect(handle.exportAs).toHaveBeenLastCalledWith("svg");
    expect(saved).toHaveLength(1);
    click.mockRestore();
  });

  it("hides the list in a narrow pane and brings it back from the header", async () => {
    const user = userEvent.setup();
    fakeDaemon({ "auth.excalidraw": scene("auth"), "billing.excalidraw": scene("b") });
    // The pane's own width decides, whatever the window's is.
    const observed: { resize: (width: number) => void }[] = [];
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(private readonly callback: ResizeObserverCallback) {}
        observe(target: Element) {
          if (!target.classList.contains("dg-root")) return;
          observed.push({
            resize: (width) =>
              this.callback(
                [{ contentRect: { width } } as ResizeObserverEntry],
                this as unknown as ResizeObserver,
              ),
          });
        }
        unobserve() {}
        disconnect() {}
      },
    );
    const { container } = render(<DiagramsPanel />);
    await drawing("auth");
    const root = container.querySelector(".dg-root") as HTMLElement;
    const list = screen.getByRole("complementary", { name: "Diagrams" });
    expect(root).toHaveAttribute("data-narrow", "false");
    expect(list).not.toHaveAttribute("inert");

    act(() => observed.at(-1)?.resize(420));
    expect(root).toHaveAttribute("data-narrow", "true");
    expect(root).toHaveAttribute("data-list", "closed");
    expect(list).toHaveAttribute("inert");

    const toggle = screen.getByRole("button", { name: "Show diagrams" });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    await user.click(toggle);
    expect(root).toHaveAttribute("data-list", "open");
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(list).not.toHaveAttribute("inert");

    // Picking a diagram puts the list away again.
    await user.click(screen.getByRole("button", { name: "billing" }));
    expect(await drawing("billing")).toBeInTheDocument();
    expect(root).toHaveAttribute("data-list", "closed");

    // So do Escape and a press on the drawing.
    await user.click(toggle);
    await user.keyboard("{Escape}");
    expect(root).toHaveAttribute("data-list", "closed");
    await user.click(toggle);
    await user.click(screen.getByRole("textbox", { name: "Drawing billing" }));
    expect(root).toHaveAttribute("data-list", "closed");

    // A hidden window reports no width, which says nothing about the pane.
    act(() => observed.at(-1)?.resize(0));
    expect(root).toHaveAttribute("data-narrow", "true");
    act(() => observed.at(-1)?.resize(900));
    expect(root).toHaveAttribute("data-narrow", "false");
    expect(list).not.toHaveAttribute("inert");
  });
});

describe("DiagramsPanel when something goes wrong", () => {
  const PUT = "PUT /api/fs/file";
  const refused = (status: number, message: string) => () => ({
    status,
    json: { code: status === 409 ? "conflict" : "internal", message },
  });
  const puts = (daemon: ReturnType<typeof fakeDaemon>) =>
    daemon.sent("PUT", "/api/fs/file").map((call) => call.body?.content);

  /** Changes the drawing in one step, as one stroke does. */
  const edit = (canvas: HTMLElement, value: string) =>
    fireEvent.change(canvas, { target: { value } });
  /** Leaving the tab saves at once, without waiting for the pause. */
  const leave = () => act(async () => useShell.getState().setActiveMain("terminal"));
  const comeBack = () => act(async () => useShell.getState().setActiveMain("diagrams"));

  it("saves pending edits when the tab goes behind another one", async () => {
    const daemon = fakeDaemon({ "auth.excalidraw": scene("auth") });
    render(<DiagramsPanel />);
    edit(await drawing("auth"), "one");
    await leave();
    await waitFor(() => expect(daemon.files.get("auth.excalidraw")?.content).toBe("one"));
  });

  it("does not write a second save over a version the first one found on disk", async () => {
    const daemon = fakeDaemon({ "auth.excalidraw": scene("auth") });
    render(<DiagramsPanel />);
    const canvas = await drawing("auth");
    const release = daemon.hold(PUT);
    daemon.editOnDisk("auth.excalidraw", scene("agent"));
    edit(canvas, "one");
    await leave();
    await comeBack();
    // The first save is still on its way when the next edit is saved.
    edit(canvas, "one two");
    await leave();
    await comeBack();
    release();

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(CONFLICT);
    expect(puts(daemon)).toEqual(["one"]);
    expect(daemon.files.get("auth.excalidraw")?.content).toBe(scene("agent"));

    // Overwriting writes what is on screen, not the older text that was refused.
    await userEvent.click(within(alert).getByRole("button", { name: "Overwrite" }));
    await waitFor(() => expect(daemon.files.get("auth.excalidraw")?.content).toBe("one two"));
  });

  it("forgets a save that failed once a newer one went through", async () => {
    const daemon = fakeDaemon({ "auth.excalidraw": scene("auth") });
    render(<DiagramsPanel />);
    const canvas = await drawing("auth");
    const release = daemon.hold(PUT);
    daemon.overrides[PUT] = (call) =>
      call.body?.content === "one" ? refused(500, "disk full")() : undefined;
    edit(canvas, "one");
    await leave();
    await comeBack();
    edit(canvas, "one two");
    await leave();
    await comeBack();
    release();
    await waitFor(() => expect(daemon.files.get("auth.excalidraw")?.content).toBe("one two"));
    await waitFor(() => expect(status()).toHaveTextContent("Saved"));

    // Nothing is left to save: the older text must not come back over the newer.
    delete daemon.overrides[PUT];
    await leave();
    expect(puts(daemon)).toEqual(["one", "one two"]);
    expect(daemon.files.get("auth.excalidraw")?.content).toBe("one two");
  });

  it("does not send a drawing over the size cap, and says what to do", async () => {
    const daemon = fakeDaemon({ "auth.excalidraw": scene("auth") });
    render(<DiagramsPanel />);
    edit(await drawing("auth"), "x".repeat(6 * 1024 * 1024));
    await leave();
    await comeBack();
    expect(await screen.findByRole("alert")).toHaveTextContent(
      /6\.0 MB.*Embedded images are the usual cause/,
    );
    await waitFor(() => expect(status()).toHaveTextContent("Not saved"));
    expect(puts(daemon)).toEqual([]);

    // Made smaller again, it saves.
    edit(screen.getByRole("textbox", { name: "Drawing auth" }), "small");
    await leave();
    await waitFor(() => expect(puts(daemon)).toEqual(["small"]));
  });

  it("keeps the open diagram when the next one is chosen and it cannot be saved", async () => {
    const daemon = fakeDaemon({ "auth.excalidraw": scene("auth"), "b.excalidraw": scene("b") });
    render(<DiagramsPanel />);
    const canvas = await drawing("auth");
    daemon.overrides[PUT] = refused(500, "disk full");
    edit(canvas, "mine");
    await userEvent.click(screen.getByRole("button", { name: "b" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("disk full");
    expect(canvas).toHaveValue("mine");
    expect(screen.queryByRole("textbox", { name: "Drawing b" })).not.toBeInTheDocument();
  });

  it.each([
    ["was deleted", (daemon: ReturnType<typeof fakeDaemon>) => daemon.files.clear()],
    [
      "is half written",
      (daemon: ReturnType<typeof fakeDaemon>) => daemon.editOnDisk("auth.excalidraw", "{oops"),
    ],
  ])("keeps showing a diagram whose file %s", async (_what, change) => {
    const daemon = fakeDaemon({ "auth.excalidraw": scene("auth") });
    render(<DiagramsPanel />);
    const canvas = await drawing("auth");
    const reads = daemon.sent("GET", "/api/fs/file").length;
    change(daemon);
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
    });
    await waitFor(() => expect(daemon.sent("GET", "/api/fs/file")).toHaveLength(reads + 1));
    await act(async () => {});
    expect(screen.getByRole("textbox", { name: "Drawing auth" })).toBe(canvas);
    expect(canvas).toHaveValue(scene("auth"));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("says why a diagram could not be made", async () => {
    const daemon = fakeDaemon();
    daemon.overrides["POST /api/fs/create"] = refused(500, "read-only file system");
    render(<DiagramsPanel />);
    await waitFor(() =>
      expect(screen.getAllByRole("button", { name: "New diagram" })).toHaveLength(2),
    );
    await userEvent.click(screen.getAllByRole("button", { name: "New diagram" })[1] as HTMLElement);
    await waitFor(() => expect(toasts()).toEqual(["Not created: read-only file system"]));
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
  });

  it("makes the first diagram from the empty folder", async () => {
    const daemon = fakeDaemon();
    render(<DiagramsPanel />);
    await waitFor(() =>
      expect(screen.getAllByRole("button", { name: "New diagram" })).toHaveLength(2),
    );
    await userEvent.click(screen.getAllByRole("button", { name: "New diagram" })[1] as HTMLElement);
    expect(await drawing("untitled-1")).toBeInTheDocument();
    expect([...daemon.files.keys()]).toEqual(["untitled-1.excalidraw"]);
  });

  it("does not rename a diagram whose edits cannot be saved, or that the daemon refuses", async () => {
    const daemon = fakeDaemon({ "auth.excalidraw": scene("auth") });
    render(<DiagramsPanel />);
    const canvas = await drawing("auth");
    daemon.overrides[PUT] = refused(500, "disk full");
    daemon.overrides["POST /api/fs/rename"] = refused(500, "permission denied");
    edit(canvas, "mine");
    await userEvent.click(screen.getByRole("button", { name: "Rename auth" }));
    const input = screen.getByRole("textbox", { name: "New name for auth" });
    await userEvent.clear(input);
    await userEvent.type(input, "login{Enter}");
    await waitFor(() => expect(toasts()).toEqual(["Save this diagram before renaming it"]));
    expect(daemon.sent("POST", "/api/fs/rename")).toHaveLength(0);

    delete daemon.overrides[PUT];
    await userEvent.type(input, "{Enter}");
    await waitFor(() => expect(toasts()).toContain("Not renamed: permission denied"));
    // The field stays with what was typed, and the diagram with its name.
    expect(input).toHaveValue("login");
    expect(screen.getByRole("textbox", { name: "Drawing auth" })).toBe(canvas);
    expect(daemon.files.get("auth.excalidraw")?.content).toBe("mine");
  });

  it("keeps a diagram, and its unsaved edit, when it could not be deleted", async () => {
    const daemon = fakeDaemon({ "auth.excalidraw": scene("auth") });
    render(<DiagramsPanel />);
    const canvas = await drawing("auth");
    daemon.overrides["DELETE /api/fs/file"] = refused(500, "permission denied");
    edit(canvas, "mine");
    await userEvent.click(screen.getByRole("button", { name: "Delete auth" }));
    await userEvent.click(screen.getByRole("button", { name: "Yes" }));
    await waitFor(() => expect(toasts()).toEqual(["auth was not deleted: permission denied"]));
    expect(screen.getByRole("textbox", { name: "Drawing auth" })).toBe(canvas);
    expect(canvas).toHaveValue("mine");

    await leave();
    await waitFor(() => expect(daemon.files.get("auth.excalidraw")?.content).toBe("mine"));
  });

  it("says why an image could not be exported", async () => {
    fakeDaemon({ "auth.excalidraw": scene("auth") });
    render(<DiagramsPanel />);
    await drawing("auth");
    handle.exportAs.mockRejectedValueOnce(new Error("the canvas is too large"));
    await userEvent.click(await exportButton());
    await userEvent.click(screen.getByRole("menuitem", { name: "Export as PNG" }));
    await waitFor(() => expect(toasts()).toEqual(["Not exported: the canvas is too large"]));
  });

  it("changes the save status at once when motion is reduced", async () => {
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query === "(prefers-reduced-motion: reduce)",
      addEventListener() {},
      removeEventListener() {},
    }));
    fakeDaemon({ "auth.excalidraw": scene("auth") });
    render(<DiagramsPanel />);
    edit(await drawing("auth"), "mine");
    expect(status()).toHaveTextContent("Edited");
    expect(status()).toHaveStyle({ opacity: "1" });
  });
});

/** The tab's view, fed the tab from the store as the stage does. */
function Tab() {
  const View = tabKind.View;
  const tab = useWorkspace((state) => state.panes[0]?.tabs[0]);
  return tab ? <View tab={tab} paneId="p1" visible focused /> : null;
}

describe("the Diagrams tab", () => {
  const tabOf = () => useWorkspace.getState().panes[0]?.tabs[0];

  function openTab(ref?: string) {
    const tab = { id: "t1", kind: "draw" as const, ...(ref ? { ref } : {}) };
    useWorkspace.setState({
      tree: { type: "pane", id: "p1" },
      layout: "single",
      panes: [{ id: "p1", tabs: [tab], active: "t1" }],
      focusedPane: "p1",
    });
  }

  it("is one tab for all of a workspace's diagrams", () => {
    expect(tabKind).toMatchObject({ kind: "draw", feature: "diagrams", label: "Diagrams" });
  });

  it("opens the diagram its ref names, and keeps the ref on the one shown", async () => {
    const user = userEvent.setup();
    fakeDaemon({ "auth.excalidraw": scene("auth"), "billing.excalidraw": scene("b") });
    openTab("diagrams/billing.excalidraw");
    render(<Tab />);

    expect(await drawing("billing")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "auth" }));
    expect(await drawing("auth")).toBeInTheDocument();
    expect(tabOf()?.ref).toBe("diagrams/auth.excalidraw");
  });

  it("records the first diagram when the tab had none, and a rename", async () => {
    const user = userEvent.setup();
    fakeDaemon({ "auth.excalidraw": scene("auth") });
    openTab();
    render(<Tab />);

    await drawing("auth");
    expect(tabOf()?.ref).toBe("diagrams/auth.excalidraw");

    await user.click(screen.getByRole("button", { name: "Rename auth" }));
    const input = screen.getByRole("textbox", { name: "New name for auth" });
    await user.clear(input);
    await user.type(input, "login{Enter}");
    expect(await drawing("login")).toBeInTheDocument();
    expect(tabOf()?.ref).toBe("diagrams/login.excalidraw");
  });

  it("falls back to the first diagram when the ref's file is not in this workspace", async () => {
    fakeDaemon({ "auth.excalidraw": scene("auth") });
    openTab("diagrams/elsewhere.excalidraw");
    render(<Tab />);
    await drawing("auth");
    expect(tabOf()?.ref).toBe("diagrams/auth.excalidraw");
  });

  it("shows another diagram when it is pointed at one from outside", async () => {
    fakeDaemon({ "auth.excalidraw": scene("auth"), "billing.excalidraw": scene("b") });
    openTab();
    render(<Tab />);
    await drawing("auth");

    // What a file list or an agent's "Wrote diagrams/…" calls.
    act(() => openDiagram(`${ROOT}/diagrams/billing.excalidraw`));
    expect(await drawing("billing")).toBeInTheDocument();
    expect(useWorkspace.getState().panes).toHaveLength(1);
    expect(useWorkspace.getState().panes[0]?.tabs).toHaveLength(1);
  });

  it("finds a diagram that was written a moment ago, and stays put for one that is not there", async () => {
    const daemon = fakeDaemon({ "auth.excalidraw": scene("auth") });
    openTab();
    render(<Tab />);
    await drawing("auth");

    // The list has not heard of it yet.
    daemon.editOnDisk("fresh.excalidraw", scene("fresh"));
    act(() => openDiagram("diagrams/fresh.excalidraw"));
    expect(await drawing("fresh")).toHaveValue(scene("fresh"));

    act(() => openDiagram("diagrams/nowhere.excalidraw"));
    await waitFor(() => expect(tabOf()?.ref).toBe("diagrams/fresh.excalidraw"));
    expect(screen.getByRole("textbox", { name: "Drawing fresh" })).toBeInTheDocument();
  });

  it("reads a ref as a file name inside diagrams/ and nothing else", () => {
    expect(refToFile("diagrams/auth.excalidraw")).toBe("auth.excalidraw");
    expect(refToFile("auth.excalidraw")).toBe("auth.excalidraw");
    expect(refToFile("src/main.rs")).toBeNull();
    expect(refToFile("diagrams/.excalidraw")).toBeNull();
    expect(refToFile(undefined)).toBeNull();
  });
});

describe("DiagramsPanel without a worktree", () => {
  beforeEach(() => useShell.setState({ activeWorktree: null }));

  it("keeps a scratch diagram on this device, with no list", async () => {
    const user = userEvent.setup();
    const daemon = fakeDaemon();
    const { unmount } = render(<DiagramsPanel />);

    expect(screen.queryByRole("complementary", { name: "Diagrams" })).not.toBeInTheDocument();
    expect(screen.getByText("Scratch")).toBeInTheDocument();
    expect(status()).toHaveTextContent("On this device");
    const canvas = await drawing("scratch");
    expect(canvas).toHaveValue("");
    expect(screen.getByRole("button", { name: "Export" })).toBeInTheDocument();
    expect(await screen.findByRole("button", { name: "Zoom in" })).toBeInTheDocument();

    await user.type(canvas, scene("scratch").replace(/[{[]/g, "$&$&"));
    await waitFor(
      () => expect(localStorage.getItem(SCRATCH_KEY)).toBe(scene("scratch")),
      SAVE_WAIT,
    );
    await waitFor(() => expect(status()).toHaveTextContent("On this device"));
    expect(daemon.sent("PUT", "/api/fs/file")).toHaveLength(0);
    expect(daemon.sent("GET", "/api/fs/tree")).toHaveLength(0);

    unmount();
    render(<DiagramsPanel />);
    expect(await drawing("scratch")).toHaveValue(scene("scratch"));
  });

  it("starts empty when what was stored is not a diagram", async () => {
    fakeDaemon();
    localStorage.setItem(SCRATCH_KEY, "{oops");
    render(<DiagramsPanel />);
    expect(await drawing("scratch")).toHaveValue("");
  });

  it("says so when the device's storage is full, and can try again", async () => {
    fakeDaemon();
    render(<DiagramsPanel />);
    const canvas = await drawing("scratch");
    const full = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("full", "QuotaExceededError");
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    fireEvent.change(canvas, { target: { value: "mine" } });
    act(() => vi.advanceTimersByTime(SCRATCH_SAVE_DELAY_MS));
    // The status word fades over to the new one.
    act(() => vi.advanceTimersByTime(500));
    vi.useRealTimers();
    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent("This device's storage is full or unavailable.");
    await waitFor(() => expect(status()).toHaveTextContent("Not saved"));

    full.mockRestore();
    await userEvent.click(within(alert).getByRole("button", { name: "Try again" }));
    expect(localStorage.getItem(SCRATCH_KEY)).toBe("mine");
    await waitFor(() => expect(status()).toHaveTextContent("On this device"));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("writes the last scratch edit when a worktree is selected", async () => {
    const user = userEvent.setup();
    fakeDaemon();
    render(<DiagramsPanel />);
    await user.type(await drawing("scratch"), "x");

    act(() => useShell.getState().setActiveWorktree(ROOT));
    expect(localStorage.getItem(SCRATCH_KEY)).toBe("x");
    expect(await screen.findByRole("list", { name: "Diagram files" })).toBeInTheDocument();
  });
});

/** The view of the tab wherever it is, as the stage draws parked tabs too. */
function Parked({ id }: { id: string }) {
  const View = tabKind.View;
  const tab = useWorkspace((state) => everyTab(state).find((candidate) => candidate.id === id));
  const shown = useWorkspace((state) =>
    state.panes.some((pane) => pane.tabs.some((candidate) => candidate.id === id)),
  );
  return tab ? <View tab={tab} paneId="p1" visible={shown} focused={shown} /> : null;
}

describe("a Diagrams tab of a workspace that is not the selected one", () => {
  const OTHER = "/repo/other";
  const listed = (path: string, main: boolean) => ({
    repo: "r1",
    path,
    branch: main ? "main" : "feat/other",
    head: "abc1234def",
    detached: false,
    bare: false,
    locked: false,
    prunable: false,
    main,
    dirty: false,
  });

  it("keeps its own workspace's diagram, and its ref and name", async () => {
    const daemon = fakeDaemon({ "auth.excalidraw": scene("auth") });
    const store = useWorkspace.getState();
    store.syncDaemon(
      [
        {
          repo: { id: "r1", path: ROOT, name: "wt" },
          worktrees: [listed(ROOT, true), listed(OTHER, false)],
          error: null,
        },
      ],
      [],
    );
    act(() => useShell.getState().setActiveWorktree(ROOT));
    act(() => useWorkspace.getState().openTab("draw"));
    const id = useWorkspace
      .getState()
      .panes.flatMap((pane) => pane.tabs)
      .find((tab) => tab.kind === "draw")?.id;
    if (!id) throw new Error("no Diagrams tab");
    render(<Parked id={id} />);
    expect(await drawing("auth")).toBeInTheDocument();
    const mine = () => everyTab(useWorkspace.getState()).find((tab) => tab.id === id);
    expect(mine()).toMatchObject({ ref: "diagrams/auth.excalidraw", title: "auth" });
    const asked = daemon.sent("GET", "/api/fs/tree").length;

    act(() => useWorkspace.getState().selectWorkspace(OTHER));

    expect(useWorkspace.getState().workspaceId).toBe(OTHER);
    // Still the same canvas on the same diagram; nothing was asked of the other worktree.
    expect(await drawing("auth")).toBeInTheDocument();
    expect(mine()).toMatchObject({ ref: "diagrams/auth.excalidraw", title: "auth" });
    expect(daemon.sent("GET", "/api/fs/tree")).toHaveLength(asked);
  });
});
