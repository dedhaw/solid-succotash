/**
 * The sidebar: ONE box that is either the small pill (Account and Settings,
 * bottom left) or the full tray. It never unmounts, so the pill can grow into
 * the tray: the box changes size, the footer buttons travel by transform, and
 * the contents are laid out at the tray's full width all along. The version
 * pill between the two buttons (features/updates) is the tray's alone: it
 * stays where it is and fades.
 *
 * What the tray lists is the sidebar feature's: features/sidebar.
 */
import { useRef, useState } from "react";
import { SidebarContents } from "../../features/sidebar/SidebarContents";
import { VersionPill } from "../../features/updates/VersionPill";
import { useCover } from "../covers";
import { SettingsIcon } from "../icons/settings";
import { UserIcon } from "../icons/ws";
import { useShell } from "../store";
import "./sidebar.css";

/**
 * `open`: drawn as the tray. `drawer`: on a narrow screen the tray is a
 * slide-over drawer instead, open or closed (see mobile.css). `covered`:
 * Settings is over it.
 */
export function Sidebar({
  open,
  drawer,
  covered = false,
}: {
  open: boolean;
  drawer?: "open" | "closed";
  covered?: boolean;
}) {
  const openSettings = useShell((state) => state.openSettings);
  const settingsOpen = useShell((state) => state.settings !== null);
  const [hovered, setHovered] = useState(false);
  const box = useRef<HTMLElement>(null);
  useCover("drawer", drawer === "open", box);
  const contentsShown = drawer ? drawer === "open" : open;

  return (
    <aside
      className="sb-box"
      id="sidebar"
      aria-label="Sidebar"
      ref={box}
      inert={drawer === "closed" || covered}
    >
      <div className="sb-content" inert={!contentsShown} aria-hidden={!contentsShown}>
        <SidebarContents />
      </div>
      <button
        type="button"
        className="sb-foot sb-account"
        aria-label="Account"
        title="Machines"
        onClick={() => openSettings("network")}
      >
        <UserIcon size={18} strokeWidth={1.7} />
      </button>
      {/* Between the two, in the tray only: the pill has no room for it. */}
      <VersionPill shown={contentsShown} />
      <button
        type="button"
        className="sb-foot sb-settings"
        aria-label="Settings"
        data-command="settings.open"
        onClick={() => openSettings()}
        onPointerEnter={() => setHovered(true)}
        onPointerLeave={() => setHovered(false)}
      >
        <SettingsIcon active={hovered || settingsOpen} />
      </button>
    </aside>
  );
}
