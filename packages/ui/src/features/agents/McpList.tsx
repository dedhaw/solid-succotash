/**
 * The MCP servers of a chat: a small list over the text bar (`/mcp`, or the
 * command "Show MCP servers") with how each of them is, and the quiet note
 * beside the mode while one has failed and nobody has looked.
 *
 * Signing in to a server, and turning one on or off, is left to the CLI in a
 * terminal: it saves both for every chat in the folder, not for this one.
 */
import { RotateCw } from "lucide-react";
import { useEffect, useRef } from "react";
import { create } from "zustand";
import type { McpServer } from "./chat";

/** How often the list asks again while a server is still connecting. */
const LOOK_MS = 2000;

/** How a server is, in words. Another word is the provider's own. */
export function mcpState(server: McpServer, provider?: string): string {
  switch (server.status) {
    case "connected":
      return server.tools === undefined
        ? "Connected"
        : `${server.tools} ${server.tools === 1 ? "tool" : "tools"}`;
    case "connecting":
      return "Connecting…";
    case "failed":
      return server.error ? `Failed: ${server.error}` : "Failed";
    case "needs_sign_in":
      return provider === "codex"
        ? `Needs sign-in: run codex mcp login ${server.name} in a terminal`
        : "Needs sign-in: run /mcp in a terminal";
    case "off":
      return provider === "codex"
        ? "Off in Codex's own settings"
        : "Off: turn it on with /mcp in a terminal";
    default:
      return server.status.replace(/[-_]+/g, " ");
  }
}

/** The failures that have been looked at, in any chat of this window. */
const useSeen = create<{ seen: Record<string, true> }>(() => ({ seen: {} }));
const failure = (server: McpServer) => `${server.name}\n${server.error ?? ""}`;

/** For tests. */
export function resetMcpSeen(): void {
  useSeen.setState({ seen: {} });
}

function noteSeen(servers: readonly McpServer[]): void {
  const { seen } = useSeen.getState();
  const news = servers.filter((server) => server.status === "failed" && !seen[failure(server)]);
  if (news.length === 0) return;
  const next = { ...seen };
  for (const server of news) next[failure(server)] = true;
  useSeen.setState({ seen: next });
}

export interface McpNoteProps {
  servers: readonly McpServer[] | undefined;
  onOpen: () => void;
}

/** Says that a server failed, until the list was opened once. */
export function McpNote({ servers, onOpen }: McpNoteProps) {
  const seen = useSeen((state) => state.seen);
  const failed = (servers ?? []).filter(
    (server) => server.status === "failed" && !seen[failure(server)],
  );
  if (failed.length === 0) return null;
  return (
    <button
      type="button"
      className="ag-mcp-note"
      title={failed.map((server) => `${server.name}: ${mcpState(server)}`).join("\n")}
      onClick={onOpen}
    >
      {failed.length === 1 ? "MCP server failed" : `${failed.length} MCP servers failed`}
    </button>
  );
}

export interface McpListProps {
  servers: readonly McpServer[];
  /** Whose servers they are: where to sign in to one is its own. */
  provider?: string | undefined;
  /** Has the agent look again; with a name, after connecting to that one again. */
  onRefresh: (reconnect?: string) => void;
  /** `away`: closed by a press somewhere else, which keeps the focus it takes. */
  onClose: (away: boolean) => void;
}

export function McpList({ servers, provider, onRefresh, onClose }: McpListProps) {
  const root = useRef<HTMLDivElement>(null);
  const calls = useRef({ onRefresh, onClose });
  calls.current = { onRefresh, onClose };

  useEffect(() => {
    root.current?.focus({ preventScroll: true });
    calls.current.onRefresh();
    const away = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node | null)) calls.current.onClose(true);
    };
    window.addEventListener("pointerdown", away, true);
    return () => window.removeEventListener("pointerdown", away, true);
  }, []);

  useEffect(() => noteSeen(servers), [servers]);

  const connecting = servers.some((server) => server.status === "connecting");
  useEffect(() => {
    if (!connecting) return;
    const timer = setInterval(() => calls.current.onRefresh(), LOOK_MS);
    return () => clearInterval(timer);
  }, [connecting]);

  return (
    <div
      ref={root}
      className="ws-menu ag-slash ag-history"
      role="dialog"
      aria-label="MCP servers"
      tabIndex={-1}
      onKeyDown={(event) => {
        if (event.key !== "Escape") return;
        // This Escape is the list's: it does not stop the agent's turn too.
        event.preventDefault();
        event.stopPropagation();
        onClose(false);
      }}
    >
      <ul className="ag-history-list ag-mcp-list">
        {servers.map((server) => {
          const state = mcpState(server, provider);
          return (
            <li key={server.name} className="ag-history-row">
              <span className="ag-mcp-row" title={`${server.name}: ${state}`}>
                <span className="ag-mcp-dot" data-status={server.status} aria-hidden="true" />
                <span className="ag-mcp-name">{server.name}</span>
                <span className="ag-mcp-state">{state}</span>
                {server.scope ? <span className="ag-history-what">{server.scope}</span> : null}
              </span>
              {server.status === "failed" || server.status === "needs_sign_in" ? (
                <button
                  type="button"
                  className="ag-history-act"
                  aria-label={`Reconnect ${server.name}`}
                  title="Connect to it again"
                  onClick={() => {
                    // The button goes while it connects: the keys stay with the list.
                    root.current?.focus({ preventScroll: true });
                    onRefresh(server.name);
                  }}
                >
                  <RotateCw size={12} aria-hidden="true" />
                </button>
              ) : null}
            </li>
          );
        })}
      </ul>
    </div>
  );
}
