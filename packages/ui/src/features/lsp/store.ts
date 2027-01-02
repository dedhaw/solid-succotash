/**
 * What this window knows about language servers: for each worktree whether
 * they may run and which the machine has, the state of each one that was
 * started here, and how many problems each open file has.
 */
import type { Extension } from "@codemirror/state";
import { create } from "zustand";
import { DaemonError, onDaemonChange } from "../../lib/daemon";
import { subscribe } from "../../lib/events";
import { getServers, type Servers, setApproved } from "./api";
import { Connection, type LinkState } from "./connection";
import { fileUri, type Target } from "./languages";
import { problemCounter } from "./problems";

export interface Problems {
  errors: number;
  warnings: number;
}

interface LspState {
  /** By worktree. `none`: not a worktree of a repository, so nothing runs there. */
  roots: Record<string, Servers | "none">;
  /** By `linkKey`. */
  links: Record<string, LinkState>;
  /** By file address. */
  problems: Record<string, Problems>;
}

export const useLsp = create<LspState>(() => ({ roots: {}, links: {}, problems: {} }));

export const linkKey = (root: string, server: string) => `${server}\n${root}`;

const connections = new Map<string, Connection>();
const loading = new Map<string, Promise<void>>();
let listening = false;

function listen(): void {
  if (listening) return;
  listening = true;
  // The answer changed (in this window or another), or the stream was away
  // and may have missed that: ask again for every worktree that was asked about.
  subscribe((event) => {
    const fresh = event.topic === "lsp" || (event.topic === "connection" && event.kind === "open");
    if (fresh) for (const root of Object.keys(useLsp.getState().roots)) void load(root, true);
  });
  // Another daemon has other files and other programs.
  onDaemonChange(() => {
    for (const connection of [...connections.values()]) connection.close();
    useLsp.setState({ roots: {}, links: {}, problems: {} });
  });
}

/** Asks the daemon what could run in a worktree, once unless `again`. */
export function load(root: string, again = false): Promise<void> {
  listen();
  const known = useLsp.getState().roots[root];
  if (known !== undefined && !again) return Promise.resolve();
  const running = loading.get(root);
  if (running) return running;
  const asked = getServers(root)
    .then(
      (servers): Servers | "none" | null => servers,
      (error) => (error instanceof DaemonError && error.status === 404 ? "none" : null),
    )
    .then((answer) => {
      loading.delete(root);
      // Unanswered: what was known stays, and the next event asks again.
      if (answer === null) return;
      useLsp.setState((state) => ({ roots: { ...state.roots, [root]: answer } }));
      if (answer === "none" || !answer.approved) closeAll(root);
    });
  loading.set(root, asked);
  return asked;
}

/** The user's answer for the repository of a worktree. */
export async function approve(root: string, approved: boolean): Promise<void> {
  const servers = await setApproved(root, approved);
  useLsp.setState((state) => ({ roots: { ...state.roots, [root]: servers } }));
  if (!approved) closeAll(root);
}

function closeAll(root: string): void {
  for (const connection of [...connections.values()]) {
    if (connection.root === root) connection.close();
  }
}

function connectionFor(root: string, server: string): Connection {
  const key = linkKey(root, server);
  const open = connections.get(key);
  if (open) return open;
  const setLink = (connection: Connection) =>
    useLsp.setState((state) => ({ links: { ...state.links, [key]: connection.state } }));
  const connection = new Connection(root, server, setLink, (gone) => {
    if (connections.get(key) === gone) connections.delete(key);
    useLsp.setState((state) => {
      const { [key]: _, ...links } = state.links;
      return { links };
    });
  });
  connections.set(key, connection);
  setLink(connection);
  return connection;
}

/**
 * Starts to use the server for a file. Answers with what to add to the file's
 * editor, and what to call when the editor is done with it.
 */
export function attach(
  root: string,
  path: string,
  target: Target,
): { extension: Extension; release: () => void } {
  const connection = connectionFor(root, target.server);
  connection.retain();
  const uri = fileUri(root, path);
  const count = (problems: Problems | null) =>
    useLsp.setState((state) => {
      const { [uri]: before, ...others } = state.problems;
      if (!problems) return before ? { problems: others } : state;
      const same = before?.errors === problems.errors && before.warnings === problems.warnings;
      return same ? state : { problems: { ...others, [uri]: problems } };
    });
  return {
    extension: [connection.client.plugin(uri, target.languageId), problemCounter(count)],
    release: () => {
      count(null);
      connection.release();
    },
  };
}

/** Starts a server that stopped again. */
export function restart(root: string, server: string): void {
  connections.get(linkKey(root, server))?.restart();
}

/** For tests: ends every server and forgets everything. */
export function resetLsp(): void {
  for (const connection of [...connections.values()]) connection.close();
  loading.clear();
  useLsp.setState({ roots: {}, links: {}, problems: {} });
}
