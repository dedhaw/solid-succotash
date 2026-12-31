/** Environment > Agents. Placeholder: each workspace's agent and its state. */
import { useWorkspace } from "../../app/workspace/store";

export function AgentsTab() {
  const workspaces = useWorkspace((state) => state.workspaces);
  const withAgent = workspaces.filter((workspace) => workspace.harness !== null);
  if (withAgent.length === 0) return <div className="env-empty">No agents yet</div>;
  return (
    <ul className="env-list">
      {withAgent.map((workspace) => (
        <li key={workspace.id} className="env-row">
          <span className="env-row-name">{workspace.branch}</span>
          <span className="env-row-meta">
            {workspace.harness} · {workspace.status}
          </span>
        </li>
      ))}
    </ul>
  );
}
