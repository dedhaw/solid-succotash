/**
 * One language server for one worktree in this window: the socket to the
 * daemon, and the client that speaks the protocol over it.
 *
 * The server is started by opening the socket and ended by closing it. It is
 * kept while an editor uses it and a little longer, so that going from one
 * file to the next does not start it again. A socket that drops is opened
 * again a few times; after that the server counts as stopped until asked.
 */
import {
  findReferencesKeymap,
  formatKeymap,
  hoverTooltips,
  jumpToDefinitionKeymap,
  LSPClient,
  renameKeymap,
  serverCompletion,
  serverDiagnostics,
  signatureHelp,
  type Transport,
} from "@codemirror/lsp-client";
import { keymap } from "@codemirror/view";
import { serverSocketUrl } from "./api";
import { fileUri } from "./languages";
import { sanitizeHTML } from "./sanitize";
import { clickToDefinition, EditorWorkspace } from "./workspace";

export type LinkState = "connecting" | "ready" | "stopped";

/** How long a server nobody uses is kept. */
export const LINGER_MS = 15_000;
/** How many times in a row a socket that closed is opened again. */
export const RETRIES = 3;
/** The wait before the first of them; each next one waits twice as long. */
export const RETRY_MS = 800;
/** A server that is reading a project in answers slowly. */
const REQUEST_TIMEOUT_MS = 15_000;

/**
 * What a server does in an editor. Its completions take the place of the
 * ones the editor makes up from the file, which would show the same names twice.
 */
const features = [
  serverCompletion({ override: true }),
  hoverTooltips(),
  signatureHelp(),
  serverDiagnostics(),
  keymap.of([...formatKeymap, ...renameKeymap, ...jumpToDefinitionKeymap, ...findReferencesKeymap]),
];

type Handler = (message: string) => void;

export class Connection {
  readonly client: LSPClient;
  state: LinkState = "connecting";
  private socket: WebSocket | null = null;
  private users = 0;
  private failures = 0;
  private retry: ReturnType<typeof setTimeout> | null = null;
  private linger: ReturnType<typeof setTimeout> | null = null;
  private closed = false;

  constructor(
    readonly root: string,
    readonly server: string,
    private readonly changed: (connection: Connection) => void,
    private readonly forget: (connection: Connection) => void,
  ) {
    this.client = new LSPClient({
      rootUri: fileUri(root),
      timeout: REQUEST_TIMEOUT_MS,
      sanitizeHTML,
      workspace: (client) => new EditorWorkspace(client),
      extensions: [...features, clickToDefinition],
    });
    this.open();
  }

  private set(state: LinkState): void {
    if (this.state === state) return;
    this.state = state;
    this.changed(this);
  }

  private open(): void {
    this.set("connecting");
    const socket = new WebSocket(serverSocketUrl(this.root, this.server));
    this.socket = socket;
    const handlers = new Set<Handler>();
    const transport: Transport = {
      send: (message) => {
        if (socket.readyState !== WebSocket.OPEN) throw new Error("the language server is gone");
        socket.send(message);
      },
      subscribe: (handler) => handlers.add(handler),
      unsubscribe: (handler) => handlers.delete(handler),
    };
    socket.onopen = () => {
      if (this.socket !== socket) return;
      this.client.connect(transport);
      this.client.initializing.then(
        () => {
          if (this.socket !== socket) return;
          this.failures = 0;
          this.set("ready");
        },
        // It closes the socket, or the socket is closed for it below.
        () => socket.close(),
      );
    };
    socket.onmessage = (event) => {
      if (typeof event.data !== "string") return;
      for (const handler of [...handlers]) handler(event.data);
    };
    socket.onclose = () => {
      if (this.socket !== socket) return;
      this.socket = null;
      if (this.client.connected) this.client.disconnect();
      if (this.closed) return;
      this.failures += 1;
      if (this.failures > RETRIES) {
        this.set("stopped");
        return;
      }
      this.set("connecting");
      this.retry = setTimeout(() => this.open(), RETRY_MS * 2 ** (this.failures - 1));
    };
  }

  /** An editor starts to use the server. */
  retain(): void {
    this.users += 1;
    if (this.linger) clearTimeout(this.linger);
    if (this.state === "stopped") this.restart();
  }

  /** An editor is done with it. The last one to leave ends it, after a while. */
  release(): void {
    this.users = Math.max(0, this.users - 1);
    if (this.users > 0) return;
    if (this.linger) clearTimeout(this.linger);
    this.linger = setTimeout(() => {
      if (this.users === 0) this.close();
    }, LINGER_MS);
  }

  /** Starts a server that stopped. */
  restart(): void {
    if (this.closed || this.socket) return;
    if (this.retry) clearTimeout(this.retry);
    this.failures = 0;
    this.open();
  }

  /** Ends the server for good. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.retry) clearTimeout(this.retry);
    if (this.linger) clearTimeout(this.linger);
    const socket = this.socket;
    this.socket = null;
    if (this.client.connected) this.client.disconnect();
    socket?.close();
    this.forget(this);
  }
}
