/**
 * The language server feature against a daemon and a server that are both
 * played by the test: the socket is a stand-in that answers as a server would.
 */
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Overlays } from "../../app/overlays/Overlays";
import { DaemonError } from "../../lib/daemon";
import type { Servers } from "./api";
import { LINGER_MS, RETRIES, RETRY_MS } from "./connection";
import { LanguageServerChip, useLanguageServer } from "./index";
import { fileUri } from "./languages";
import { attach, linkKey, load, resetLsp, useLsp } from "./store";

const ROOT = "/work/repo";
const RUST = { server: "rust", languageId: "rust" };

let answer: Servers | null = null;
const getServers = vi.fn(async (): Promise<Servers> => {
  if (!answer) throw new DaemonError(404, "not_found", "not a worktree");
  return answer;
});
const setApproved = vi.fn(async (_root: string, approved: boolean): Promise<Servers> => {
  answer = { ...(answer as Servers), approved };
  return answer;
});

vi.mock("./api", () => ({
  getServers: (...args: unknown[]) => getServers(...(args as [])),
  setApproved: (...args: [string, boolean]) => setApproved(...args),
  serverSocketUrl: (root: string, server: string) => `ws://daemon/lsp?${server}&${root}`,
}));

// The daemon's events are not part of this.
vi.mock("../../lib/events", () => ({ subscribe: () => () => {} }));

const servers = (approved: boolean, program: string | null = "rust-analyzer"): Servers => ({
  repo: "r1",
  approved,
  servers: [{ id: "rust", program, install: "rustup component add rust-analyzer" }],
});

/** The daemon's socket, and behind it a server that answers what a test tells it to. */
class FakeSocket {
  static all: FakeSocket[] = [];
  static OPEN = 1;
  readyState = 0;
  sent: { id?: number; method?: string; params?: unknown }[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;

  constructor(readonly url: string) {
    FakeSocket.all.push(this);
  }

  send(message: string): void {
    const parsed = JSON.parse(message);
    this.sent.push(parsed);
    if (parsed.method === "initialize") {
      this.say({ id: parsed.id, result: { capabilities: { textDocumentSync: 1 } } });
    }
  }

  /** The socket opens: the daemon started the server. */
  accept(): void {
    this.readyState = 1;
    this.onopen?.();
  }

  say(message: object): void {
    this.onmessage?.({ data: JSON.stringify({ jsonrpc: "2.0", ...message }) });
  }

  close(): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.onclose?.();
  }

  methods(): (string | undefined)[] {
    return this.sent.map((message) => message.method);
  }
}

const last = () => FakeSocket.all[FakeSocket.all.length - 1] as FakeSocket;
const link = () => useLsp.getState().links[linkKey(ROOT, "rust")];

beforeEach(() => {
  FakeSocket.all = [];
  vi.stubGlobal("WebSocket", FakeSocket);
  answer = servers(true);
  getServers.mockClear();
  setApproved.mockClear();
});

afterEach(() => {
  cleanup();
  resetLsp();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function editor(extension: ReturnType<typeof attach>["extension"], doc = "fn main() {}\n") {
  const parent = document.body.appendChild(document.createElement("div"));
  return new EditorView({ parent, state: EditorState.create({ doc, extensions: [extension] }) });
}

describe("a server for a worktree", () => {
  it("is started by the first editor and told which file is open", async () => {
    const one = attach(ROOT, "src/main.rs", RUST);
    expect(FakeSocket.all).toHaveLength(1);
    expect(last().url).toBe(`ws://daemon/lsp?rust&${ROOT}`);
    expect(link()).toBe("connecting");
    const view = editor(one.extension);

    last().accept();
    await waitFor(() => expect(link()).toBe("ready"));
    const opened = last().sent.find((message) => message.method === "textDocument/didOpen");
    expect(opened?.params).toMatchObject({
      textDocument: {
        uri: fileUri(ROOT, "src/main.rs"),
        languageId: "rust",
        text: "fn main() {}\n",
      },
    });
    expect(last().sent[0]?.params).toMatchObject({ rootUri: "file:///work/repo" });

    // A second file of the worktree uses the same server.
    const two = attach(ROOT, "src/lib.rs", RUST);
    expect(FakeSocket.all).toHaveLength(1);
    two.release();
    one.release();
    view.destroy();
  });

  it("counts the problems the server finds in a file", async () => {
    const attached = attach(ROOT, "src/main.rs", RUST);
    const view = editor(attached.extension, "let wrong: u32 = 1;\nlet other = 2;\n");
    last().accept();
    await waitFor(() => expect(link()).toBe("ready"));

    const uri = fileUri(ROOT, "src/main.rs");
    const range = { start: { line: 0, character: 4 }, end: { line: 0, character: 9 } };
    const warning = { start: { line: 1, character: 4 }, end: { line: 1, character: 9 } };
    act(() =>
      last().say({
        method: "textDocument/publishDiagnostics",
        params: {
          uri,
          diagnostics: [
            { range, severity: 1, message: "mismatched types" },
            { range: warning, severity: 2, message: "unused variable" },
            { range: warning, severity: 4, message: "a hint" },
          ],
        },
      }),
    );
    await waitFor(() =>
      expect(useLsp.getState().problems[uri]).toEqual({ errors: 1, warnings: 1 }),
    );

    attached.release();
    expect(useLsp.getState().problems[uri]).toBeUndefined();
    view.destroy();
  });

  it("is started again when its socket drops, a few times", async () => {
    vi.useFakeTimers();
    const attached = attach(ROOT, "src/main.rs", RUST);
    last().accept();
    await vi.waitFor(() => expect(link()).toBe("ready"));

    for (let attempt = 1; attempt <= RETRIES; attempt += 1) {
      last().close();
      expect(link()).toBe("connecting");
      vi.advanceTimersByTime(RETRY_MS * 2 ** (attempt - 1));
      expect(FakeSocket.all).toHaveLength(attempt + 1);
    }
    // It never got as far as answering: that is enough.
    last().close();
    expect(link()).toBe("stopped");
    vi.advanceTimersByTime(60_000);
    expect(FakeSocket.all).toHaveLength(RETRIES + 1);
    attached.release();
  });

  it("is kept a while after the last editor left, then ended", async () => {
    vi.useFakeTimers();
    const attached = attach(ROOT, "src/main.rs", RUST);
    last().accept();
    await vi.waitFor(() => expect(link()).toBe("ready"));
    attached.release();
    vi.advanceTimersByTime(LINGER_MS - 1);
    // Another file is opened in time.
    const next = attach(ROOT, "src/lib.rs", RUST);
    vi.advanceTimersByTime(LINGER_MS);
    expect(last().readyState).toBe(1);

    next.release();
    vi.advanceTimersByTime(LINGER_MS);
    expect(last().readyState).toBe(3);
    expect(link()).toBeUndefined();
    // No new one is started for it.
    vi.advanceTimersByTime(60_000);
    expect(FakeSocket.all).toHaveLength(1);
  });

  it("is ended when the answer for the repository is taken back", async () => {
    attach(ROOT, "src/main.rs", RUST);
    last().accept();
    await waitFor(() => expect(link()).toBe("ready"));
    answer = servers(false);
    await load(ROOT, true);
    expect(last().readyState).toBe(3);
    expect(link()).toBeUndefined();
  });
});

function Header({ path = "src/main.rs" }: { path?: string }) {
  const support = useLanguageServer(ROOT, path);
  return (
    <>
      <LanguageServerChip root={ROOT} path={path} />
      <output data-testid="support">{support ? "yes" : "no"}</output>
      <Overlays />
    </>
  );
}

describe("the editor's header", () => {
  it("starts nothing before the user said that servers may run, and asks what that means", async () => {
    answer = servers(false);
    render(<Header />);
    const button = await screen.findByRole("button", { name: "Turn on rust-analyzer" });
    expect(FakeSocket.all).toHaveLength(0);
    expect(screen.getByTestId("support").textContent).toBe("no");

    await userEvent.click(button);
    expect(await screen.findByText(/runs the repository's build scripts/)).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(setApproved).not.toHaveBeenCalled();
    expect(FakeSocket.all).toHaveLength(0);

    await userEvent.click(button);
    await userEvent.click(await screen.findByRole("button", { name: "Turn on" }));
    await waitFor(() => expect(setApproved).toHaveBeenCalledWith(ROOT, true));
    await waitFor(() => expect(FakeSocket.all).toHaveLength(1));
    expect(screen.getByTestId("support").textContent).toBe("yes");
    expect(screen.getByText("rust-analyzer…")).toBeTruthy();
    act(() => last().accept());
    await waitFor(() => expect(screen.getByText("rust-analyzer")).toBeTruthy());
  });

  it("says when the machine has no server, with the command that installs one", async () => {
    answer = servers(true, null);
    render(<Header />);
    await userEvent.click(await screen.findByRole("button", { name: "No language server" }));
    expect(await screen.findByText(/rustup component add rust-analyzer/)).toBeTruthy();
    expect(FakeSocket.all).toHaveLength(0);
  });

  it("shows what was found, and offers to start a server that stopped", async () => {
    render(<Header />);
    await waitFor(() => expect(FakeSocket.all).toHaveLength(1));
    act(() => last().accept());
    await waitFor(() => expect(link()).toBe("ready"));
    act(() =>
      useLsp.setState({ problems: { [fileUri(ROOT, "src/main.rs")]: { errors: 2, warnings: 1 } } }),
    );
    expect(document.querySelector(".ls-problems")?.textContent).toBe("2 errors, 1 warning");

    act(() => useLsp.setState({ links: { [linkKey(ROOT, "rust")]: "stopped" } }));
    expect(screen.getByRole("button", { name: "rust-analyzer stopped" })).toBeTruthy();
  });

  it("is silent for a file no server knows, and for a folder that is no worktree", async () => {
    const { container, unmount } = render(<Header path="notes.txt" />);
    expect(getServers).not.toHaveBeenCalled();
    expect(container.querySelector(".ls-chip")).toBeNull();
    unmount();

    answer = null;
    const second = render(<Header />);
    await waitFor(() => expect(useLsp.getState().roots[ROOT]).toBe("none"));
    expect(second.container.querySelector(".ls-chip")).toBeNull();
    expect(FakeSocket.all).toHaveLength(0);
  });
});
