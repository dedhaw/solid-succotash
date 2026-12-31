/**
 * The sidebar: ONE box that is either the small pill (Account and Settings,
 * bottom left) or the full tray. It never unmounts, so the pill can grow into
 * the tray: the box changes size, the footer buttons travel by transform, and
 * the contents are laid out at the tray's full width all along.
 *
 * What the tray lists is the sidebar feature's: features/sidebar.
 */
import { UserIcon } from "@phosphor-icons/react";
import { useState } from "react";
import { SidebarContents } from "../../features/sidebar/SidebarContents";
import { SettingsIcon } from "../icons/settings";
import { useShell } from "../store";
import "./sidebar.css";

/**
 * `open`: drawn as the tray. `drawer`: on a narrow screen the tray is a
 * slide-over drawer instead, open or closed (see mobile.css).
 */
export function Sidebar({ open, drawer }: { open: boolean; drawer?: "open" | "closed" }) {
  const openSettings = useShell((state) => state.openSettings);
  const settingsOpen = useShell((state) => state.settings !== null);
  const [hovered, setHovered] = useState(false);
  const contentsShown = drawer ? drawer === "open" : open;

  return (
    <aside className="sb-box" id="sidebar" aria-label="Sidebar" inert={drawer === "closed"}>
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
        <UserIcon size={18} weight="duotone" aria-hidden="true" />
      </button>
      <button
        type="button"
        className="sb-foot sb-settings"
        aria-label="Settings"
        onClick={() => openSettings()}
        onPointerEnter={() => setHovered(true)}
        onPointerLeave={() => setHovered(false)}
      >
        <SettingsIcon active={hovered || settingsOpen} />
      </button>
    </aside>
  );
}
