/**
 * The 40px top bar: the frame only. What sits in it is the top bar feature's
 * (features/topbar): the repository switcher in the centre, the layout menu
 * and the bell on the right.
 */
import { DrawerButton } from "../../features/mobile/drawer";
import { Bell } from "../../features/topbar/Bell";
import { LayoutMenu } from "../../features/topbar/LayoutMenu";
import { RepoSwitcher } from "../../features/topbar/RepoSwitcher";
import { useShell } from "../store";
import { useWorkspace } from "../workspace/store";
import "./topbar.css";

/** The daemon connection. Says nothing while all is well: a dot, and words only for trouble. */
function StatusDot() {
  const status = useShell((state) => state.daemonStatus);
  const label = { connecting: "Connecting", online: "Connected", offline: "Daemon offline" }[
    status
  ];
  return (
    <span className={`status status-${status}`} role="status">
      <span className="status-dot" aria-hidden="true" />
      <span className={status === "online" ? "sr-only" : undefined}>{label}</span>
    </span>
  );
}

export function TopBar() {
  const hasRepo = useWorkspace((state) => state.repo !== null);
  return (
    // The window has no native title bar, so this bar is how it is dragged.
    // "deep" makes the labels inside drag too; a bare attribute would only
    // count for clicks on the bar's own background. Buttons still click.
    <header
      className={hasRepo ? "topbar tb-bar tb-has-repo" : "topbar tb-bar"}
      data-tauri-drag-region="deep"
    >
      <div className="tb-left">
        <DrawerButton />
      </div>
      <div className="tb-centre">
        <RepoSwitcher />
      </div>
      <div className="tb-right">
        <StatusDot />
        {hasRepo ? <LayoutMenu /> : null}
        <Bell />
      </div>
    </header>
  );
}
