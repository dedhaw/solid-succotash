/**
 * The 40px top bar: the frame, the sidebar toggle, the daemon status and the
 * Environment button. The rest is the top bar feature's
 * (features/topbar): the repository switcher in the centre, the bell on the
 * right.
 *
 * While Settings is on screen the bar belongs to it: the centre says
 * "Settings", and what acts on the workspace behind it (the sidebar toggle,
 * the drawer button, the repository switcher, Environment) is away.
 */
import { ChevronDown, FileDiff } from "lucide-react";
import { openReview } from "../../features/editor/open";
import { useEnv, useTrayWorktree } from "../../features/environment/data";
import { DrawerButton, useDrawerStore, useNarrow } from "../../features/mobile/drawer";
import { Bell } from "../../features/topbar/Bell";
import { RepoSwitcher } from "../../features/topbar/RepoSwitcher";
import { withKeys } from "../commands";
import { SidebarIcon } from "../icons/ws";
import { useShell } from "../store";
import { TryNow } from "../TryNow";
import { useWorkspace } from "../workspace/store";
import { ENV_MENU_BUTTON } from "./EnvTray";
import { useFullscreen } from "./useFullscreen";
import { useTray } from "./useTray";
import "./topbar.css";

/** The daemon connection. Shows nothing while all is well: a dot and words only for trouble. */
function Status() {
  const status = useShell((state) => state.daemonStatus);
  const label = { connecting: "Connecting", online: "Connected", offline: "Daemon offline" }[
    status
  ];
  const online = status === "online";
  return (
    <>
      <span className={`status status-${status}`} role="status">
        {online ? null : <span className="status-dot" aria-hidden="true" />}
        <span className={online ? "sr-only" : undefined}>{label}</span>
      </span>
      {status === "offline" ? <TryNow className="status-try" /> : null}
    </>
  );
}

/**
 * The Environment tray's button (EnvTray.tsx). Unless a single pane has an
 * agent or a file in front, it drops the tray down as a menu under the bar's
 * right end, and the tray goes up into it when that begins. Such a pane has
 * the tray over it and no button while the tray shows; pushed away, the button
 * is how it comes back. The welcome screen has no button, nor has a phone.
 */
function EnvironmentButton() {
  const tray = useTray();
  const hasRepo = useWorkspace((state) => state.repo !== null);
  const dismissed = useShell((state) => state.welcomeDismissed);
  const inSettings = useShell((state) => state.settings !== null);
  if (inSettings) return null;
  // The welcome screen covers the stage: there is no tray to open.
  if (tray.place === null || (!hasRepo && !dismissed)) return null;
  // Over a single pane the tray is simply there: no button beside it. Pushed
  // away (the command, or a window too small for it), the button brings it back.
  if (tray.place === "over" && tray.open) return null;
  return (
    <button
      type="button"
      id={ENV_MENU_BUTTON}
      className="tb-env"
      aria-haspopup={tray.place === "menu" ? "true" : undefined}
      aria-expanded={tray.open}
      aria-controls="env-tray"
      title={withKeys(tray.open ? "Hide environment" : "Show environment", "Mod+Alt+B")}
      data-command="shell.tray"
      onClick={tray.toggle}
    >
      <span className="tb-env-label">Environment</span>
      <FileDiff className="tb-env-icon" size={18} aria-hidden="true" />
      <ChevronDown className="tb-env-caret" size={13} aria-hidden="true" />
    </button>
  );
}

/** On a phone, which has no Environment tray: to what changed in the workspace, and how many files. */
function ReviewButton() {
  const narrow = useNarrow();
  const worktree = useTrayWorktree();
  const count = useEnv((state) => (worktree ? state.changes[worktree]?.files.length : undefined));
  const inSettings = useShell((state) => state.settings !== null);
  if (!narrow || inSettings || worktree === null) return null;
  const files = count ? `, ${count} ${count === 1 ? "file" : "files"}` : "";
  return (
    <button
      type="button"
      className="ws-iconbtn tb-review"
      aria-label={`Review changes${files}`}
      onClick={() => {
        useDrawerStore.getState().setOpen(false);
        openReview(worktree);
      }}
    >
      <FileDiff size={18} aria-hidden="true" />
      {count ? (
        <span className="tb-review-count" aria-hidden="true">
          {count > 99 ? "99+" : count}
        </span>
      ) : null}
    </button>
  );
}

/** Opens and closes the sidebar by mouse. A narrow screen has the drawer button instead. */
function SidebarToggle({ hasRepo, away }: { hasRepo: boolean; away: boolean }) {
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
      title={withKeys("Toggle sidebar", "Mod+B")}
      data-command="shell.sidebar"
      inert={!hasRepo || away}
      onClick={toggle}
    >
      <SidebarIcon size={15} />
    </button>
  );
}

export function TopBar() {
  const hasRepo = useWorkspace((state) => state.repo !== null);
  const inSettings = useShell((state) => state.settings !== null);
  const fullscreen = useFullscreen();
  const className = [
    "topbar",
    "tb-bar",
    hasRepo && "tb-has-repo",
    inSettings && "tb-in-settings",
    fullscreen && "tb-fullscreen",
  ]
    .filter(Boolean)
    .join(" ");
  return (
    // The window has no native title bar, so this bar is how it is dragged.
    // "deep" makes the labels inside drag too; a bare attribute would only
    // count for clicks on the bar's own background. Buttons still click.
    <header className={className} data-tauri-drag-region="deep">
      <div className="tb-left">
        {inSettings ? null : <DrawerButton />}
        <SidebarToggle hasRepo={hasRepo} away={inSettings} />
      </div>
      <div className="tb-centre">
        <RepoSwitcher />
        <span className="tb-label tb-settings-title" aria-hidden={!inSettings}>
          Settings
        </span>
      </div>
      <div className="tb-right">
        <Status />
        <EnvironmentButton />
        <ReviewButton />
        {/* The bell exists only while a repository is open: it fades and slides in. */}
        <div className="tb-repo-only tb-bell-slot" inert={!hasRepo}>
          <Bell />
        </div>
      </div>
    </header>
  );
}
