/**
 * The bell, top right: how many workspaces need a person. Placeholder: the
 * count only. The list with Allow / Deny comes with the approvals pull
 * request, which owns this file.
 */
import { Bell as BellIcon } from "lucide-react";
import { useAttentionCount } from "../../app/workspace/store";
import "./topbar.css";

export function Bell() {
  const count = useAttentionCount();
  return (
    <button
      type="button"
      className="ws-iconbtn tb-bell"
      aria-label={count > 0 ? `Needs your attention: ${count}` : "Needs your attention"}
    >
      <BellIcon size={15} aria-hidden="true" />
      {count > 0 ? <span className="tb-badge">{count}</span> : null}
    </button>
  );
}
