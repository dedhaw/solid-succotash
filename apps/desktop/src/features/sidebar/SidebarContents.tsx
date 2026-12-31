/**
 * What the sidebar tray lists: Workspaces, Terminals, Browsers. A simple
 * working version: the sidebar pull request owns this folder. The box around
 * it (pill <-> tray, Account, Settings) is app/shell/Sidebar.tsx.
 *
 * Terminals and Browsers list the tabs of those kinds that are open in the
 * panes; the real lists (every terminal and browser tab, with titles) come
 * with their features.
 */
import { GitBranch, Plus } from "lucide-react";
import type { CSSProperties } from "react";
import { formatShortcut } from "../../app/commands";
import type { TabKind } from "../../app/workspace/model";
import { useWorkspace, type Workspace } from "../../app/workspace/store";
import { tabKind } from "../tabKinds";
import "./sidebar.css";

const STATUS_WORDS: Record<Workspace["status"], string> = {
  idle: "idle",
  working: "working",
  needs: "needs you",
  done: "done",
};

function subtitle(workspace: Workspace): string {
  if (!workspace.harness) return workspace.main ? "your checkout" : "no agent yet";
  return `${workspace.harness} · ${STATUS_WORDS[workspace.status]}`;
}

/** `--i` staggers the rows as the tray opens. */
const order = (index: number) => ({ "--i": index }) as CSSProperties;

function WorkspaceRow({ workspace, index }: { workspace: Workspace; index: number }) {
  const selected = useWorkspace((state) => state.workspaceId === workspace.id);
  const selectWorkspace = useWorkspace((state) => state.selectWorkspace);
  return (
    <li className="sb-item sb-ws" style={order(index)}>
      <button
        type="button"
        className={selected ? "sb-row sb-row-ws sb-active" : "sb-row sb-row-ws"}
        aria-current={selected ? "true" : undefined}
        title={workspace.path}
        onClick={() => selectWorkspace(workspace.id)}
      >
        <span className="sb-ico">
          <GitBranch size={14} aria-hidden="true" />
        </span>
        <span className="sb-text">
          <span className="sb-branch">{workspace.branch}</span>
          <span className="sb-sub">{subtitle(workspace)}</span>
        </span>
        <span className="sb-meta">
          <span className="sb-dot" data-status={workspace.status} aria-hidden="true" />
          {index < 9 ? <span className="sb-hint">{formatShortcut(`Mod+${index + 1}`)}</span> : null}
        </span>
      </button>
    </li>
  );
}

/** The open tabs of one kind, and a button to open another. */
function ToolList({
  kind,
  title,
  add,
  from,
}: {
  kind: TabKind;
  title: string;
  add: string;
  from: number;
}) {
  const panes = useWorkspace((state) => state.panes);
  const activateTab = useWorkspace((state) => state.activateTab);
  const openTab = useWorkspace((state) => state.openTab);
  const { Icon, label } = tabKind(kind);
  const open = panes.flatMap((pane) =>
    pane.tabs.filter((tab) => tab.kind === kind).map((tab) => ({ pane, tab })),
  );

  return (
    <section aria-label={title}>
      <div className="sb-item sb-head sb-head-add" style={order(from)}>
        <h2 className="sb-label">{title}</h2>
        <button type="button" className="ws-iconbtn" aria-label={add} onClick={() => openTab(kind)}>
          <Plus size={14} aria-hidden="true" />
        </button>
      </div>
      <ul className="sb-list">
        {open.map(({ pane, tab }, index) => (
          <li key={tab.id} className="sb-item" style={order(from + 1 + index)}>
            <button
              type="button"
              className={pane.active === tab.id ? "sb-row sb-sel" : "sb-row"}
              onClick={() => activateTab(pane.id, tab.id)}
            >
              <span className="sb-ico">
                <Icon size={14} />
              </span>
              <span className="sb-title">{label}</span>
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}

export function SidebarContents() {
  const workspaces = useWorkspace((state) => state.workspaces);
  return (
    <nav className="sb-lists" aria-label="Workspace">
      <section aria-label="Workspaces">
        <div className="sb-item sb-head" style={order(0)}>
          <h2 className="sb-label">Workspaces</h2>
        </div>
        <ul className="sb-list">
          {workspaces.map((workspace, index) => (
            <WorkspaceRow key={workspace.id} workspace={workspace} index={index} />
          ))}
        </ul>
      </section>
      <ToolList kind="term" title="Terminals" add="New terminal" from={workspaces.length + 1} />
      <ToolList
        kind="browser"
        title="Browsers"
        add="New browser tab"
        from={workspaces.length + 3}
      />
    </nav>
  );
}
