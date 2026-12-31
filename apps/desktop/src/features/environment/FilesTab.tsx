/**
 * Environment > Files. Placeholder: opens the editor, which has the file
 * tree. The tree itself moves here with the Files pull request.
 */
import { useSelectedWorkspace, useWorkspace } from "../../app/workspace/store";

export function FilesTab() {
  const workspace = useSelectedWorkspace();
  const openTab = useWorkspace((state) => state.openTab);
  return (
    <div className="env-empty">
      <span className="env-path">{workspace?.path ?? "No workspace"}</span>
      <button type="button" className="ws-btn" onClick={() => openTab("editor")}>
        Open the editor
      </button>
    </div>
  );
}
