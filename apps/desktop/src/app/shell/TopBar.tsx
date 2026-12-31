/**
 * The 40px top bar: the frame, the sidebar toggle and the daemon status. The
 * rest is the top bar feature's (features/topbar): the repository switcher in
 * the centre, the bell on the right.
 */
import { DrawerButton, useNarrow } from "../../features/mobile/drawer";
import { Bell } from "../../features/topbar/Bell";
import { RepoSwitcher } from "../../features/topbar/RepoSwitcher";
import { formatShortcut } from "../commands";
import { SidebarIcon } from "../icons/ws";
import { useShell } from "../store";
import { useWorkspace } from "../workspace/store";
import { useFullscreen } from "./useFullscreen";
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

/** Opens and closes the sidebar by mouse. A narrow screen has the drawer button instead. */
function SidebarToggle({ hasRepo }: { hasRepo: boolean }) {
  const open = useWorkspace((state) => state.sidebarOpen);
  const toggle = useWorkspace((state) => state.toggleSidebar);
  const narrow = useNarrow();
  if (narrow) return null;
  return (
    <button
      type="button"
      className="ws-iconbtn tb-side tb-repo-only"
      aria-label="Toggle sidebar"
      aria-pressed={hasRepo && open}
      aria-controls="sidebar"
      title={`Toggle sidebar (${formatShortcut("Mod+B")})`}
      inert={!hasRepo}
      onClick={toggle}
    >
      <SidebarIcon size={15} />
    </button>
  );
}

export function TopBar() {
  const hasRepo = useWorkspace((state) => state.repo !== null);
  const fullscreen = useFullscreen();
  const className = ["topbar", "tb-bar", hasRepo && "tb-has-repo", fullscreen && "tb-fullscreen"]
    .filter(Boolean)
    .join(" ");
  return (
    // The window has no native title bar, so this bar is how it is dragged.
    // "deep" makes the labels inside drag too; a bare attribute would only
    // count for clicks on the bar's own background. Buttons still click.
    <header className={className} data-tauri-drag-region="deep">
      <div className="tb-left">
        <DrawerButton />
        <SidebarToggle hasRepo={hasRepo} />
      </div>
      <div className="tb-centre">
        <RepoSwitcher />
      </div>
      <div className="tb-right">
        <StatusDot />
        {/* The bell exists only while a repository is open: it fades and slides in. */}
        <div className="tb-repo-only tb-bell-slot" inert={!hasRepo}>
          <Bell />
        </div>
      </div>
    </header>
  );
}
