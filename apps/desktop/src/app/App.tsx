import { X } from "lucide-react";
import { useEffect, useRef } from "react";
import { DrawerScrim, useDrawer } from "../features/mobile/drawer";
import { featuresIn, findFeature, features as registry } from "../features/registry";
import { Welcome } from "../features/welcome/Welcome";
import { daemonReady, onDaemonChange, pingDaemon } from "../lib/daemon";
import { CommandLayer, isComposing } from "./commands";
import { topCover, useCover, useCovered } from "./covers";
import { Overlays } from "./overlays/Overlays";
import { ShellCommands } from "./shell/commands";
import { EnvTray } from "./shell/EnvTray";
import { Sidebar } from "./shell/Sidebar";
import { Stage } from "./shell/Stage";
import { TopBar } from "./shell/TopBar";
import { useFilesForEditor } from "./shell/useFilesForEditor";
import { useTray } from "./shell/useTray";
import { WorktreeCommands } from "./shell/worktreeCommands";
import { useShell } from "./store";
import { Loader } from "./ui/Loader";
import { selectSidebarShown, useWorkspace } from "./workspace/store";
import { useRepoOpening, useWorkspaceSync } from "./workspace/sync";

/** `?view=<featureId>` renders one panel with no shell: used by pop-out and widget windows. */
function requestedView() {
  const params = new URLSearchParams(window.location.search);
  return { view: params.get("view"), widget: params.get("widget") === "1" };
}

function useDaemonConnection() {
  const setStatus = useShell((state) => state.setDaemonStatus);
  useEffect(() => {
    // The one health check whose answer still counts. Starting another, or
    // switching daemons, aborts it so a late answer about the previous
    // daemon cannot overwrite the status of the current one.
    let inFlight: AbortController | null = null;
    const check = async () => {
      inFlight?.abort();
      const mine = new AbortController();
      inFlight = mine;
      const online = await pingDaemon(mine.signal);
      if (inFlight !== mine || mine.signal.aborted) return;
      setStatus(online ? "online" : "offline");
    };
    const unsubscribe = onDaemonChange(() => {
      setStatus("connecting");
      check();
    });
    daemonReady().then(check);
    const timer = setInterval(check, 5000);
    return () => {
      inFlight?.abort();
      inFlight = null;
      unsubscribe();
      clearInterval(timer);
    };
  }, [setStatus]);
}

function SettingsView() {
  const settings = useShell((state) => state.settings);
  const openSettings = useShell((state) => state.openSettings);
  const closeSettings = useShell((state) => state.closeSettings);
  const panels = featuresIn("settings");
  const open = settings !== null;
  const dialog = useRef<HTMLDivElement>(null);
  useCover("settings", open, dialog);
  // Escape closes the dialog, unless something drawn over it (the palette, a
  // confirmation, a menu or a list inside it) is open and takes the key itself.
  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || isComposing(event)) return;
      if (topCover() !== "settings") return;
      if (document.querySelector("[role=menu]:not([inert]), [role=listbox]:not(.palette *)"))
        return;
      closeSettings();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, closeSettings]);
  // On a narrow screen the sections are one scrolling strip (see mobile.css):
  // keep the open one in view, clear of the close button over the strip's end.
  const nav = useRef<HTMLElement>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: `settings` is the section to bring into view.
  useEffect(() => {
    const strip = nav.current;
    const active = strip?.querySelector<HTMLElement>("button.active");
    if (!strip || !active || strip.scrollWidth <= strip.clientWidth) return;
    strip.scrollLeft = active.offsetLeft - (strip.clientWidth - active.offsetWidth) / 2;
  }, [settings]);
  if (settings === null) return null;
  const current = findFeature(settings) ?? panels[0];

  return (
    <div className="settings" role="dialog" aria-label="Settings" ref={dialog}>
      <nav className="settings-nav" ref={nav}>
        <div className="settings-title">Settings</div>
        {panels.map((feature) => (
          <button
            key={feature.id}
            type="button"
            className={feature.id === current?.id ? "active" : ""}
            onClick={() => openSettings(feature.id)}
          >
            {feature.title}
          </button>
        ))}
      </nav>
      <div className="settings-body">
        <button type="button" className="icon-button settings-close" onClick={closeSettings}>
          <X size={16} aria-hidden="true" />
          <span className="sr-only">Close settings</span>
        </button>
        {current ? <current.Panel /> : null}
      </div>
    </div>
  );
}

function Shell() {
  useWorkspaceSync();
  const hasRepo = useWorkspace((state) => state.repo !== null);
  const sidebarShown = useWorkspace(selectSidebarShown);
  const tray = useTray();
  useFilesForEditor();
  // No repository: the welcome screen, until something asks for a panel
  // anyway (a terminal in the home folder).
  const welcome = useShell((state) => !hasRepo && !state.welcomeDismissed);
  // Narrow screens only: the sidebar becomes a slide-over drawer (see mobile.css).
  const drawer = useDrawer();
  const opening = useRepoOpening((state) => state.opening);
  const loading = useRef<HTMLDivElement>(null);
  useCover("opening", opening !== null, loading);
  // Out of reach while covered (covers.ts), but still mounted and updating.
  const behindDialog = useCovered("dialog", "palette");
  const stageCovered = useCovered("settings", "drawer", "opening");
  const trayShown = tray.open && !welcome;
  // Settings covers it where it is. Out of use meanwhile, so the keys and
  // presses meant for Settings do not close it.
  const inSettings = useShell((state) => state.settings !== null);
  // "shown": over an agent or a file, which keeps clear of it. "menu": dropped
  // down from the top bar's Environment button over whatever else is there.
  const trayAttr = !trayShown ? "hidden" : tray.place === "menu" ? "menu" : "shown";
  // Back over a single pane the menu is closed, so the next time the tray is
  // a menu it starts closed.
  const setTrayMenuOpen = useWorkspace((state) => state.setTrayMenuOpen);
  useEffect(() => {
    if (tray.place !== "menu") setTrayMenuOpen(false);
  }, [tray.place, setTrayMenuOpen]);

  return (
    <div
      className="shell"
      data-repo={hasRepo ? "open" : "none"}
      data-welcome={welcome ? "shown" : "hidden"}
      data-sidebar={sidebarShown ? "open" : "pill"}
      data-tray={trayAttr}
      data-tray-place={tray.place ?? "none"}
      data-drawer={drawer}
    >
      <div className="shell-behind" inert={behindDialog}>
        <TopBar />
        <div className="shell-main">
          <div className="shell-welcome" inert={!welcome || stageCovered} aria-hidden={!welcome}>
            <Welcome />
          </div>
          {/* Always mounted: terminals and editors keep their state behind the welcome screen. */}
          <Stage shown={!welcome} covered={stageCovered} />
          {/* A repository is being opened: over the welcome screen or the stage until it is ready. */}
          {opening ? (
            <div className="shell-opening" ref={loading}>
              <Loader size="stage" label={`Opening ${opening.name}…`} immediate />
            </div>
          ) : null}
        </div>
        <Sidebar open={sidebarShown} drawer={drawer} covered={inSettings} />
        <EnvTray
          shown={trayShown && !inSettings}
          menu={tray.place === "menu"}
          onToggle={tray.toggle}
        />

        <DrawerScrim />
        <SettingsView />
      </div>
      <ShellCommands />
      <WorktreeCommands />
      <CommandLayer />
      <Overlays />
      {registry.map((feature) =>
        feature.Background ? <feature.Background key={feature.id} /> : null,
      )}
    </div>
  );
}

export function App() {
  useDaemonConnection();
  const { view, widget } = requestedView();
  const single = findFeature(view);
  if (single) {
    return (
      // Bare on purpose: only the container's own background drags a widget.
      // "deep" here would turn every click in the panel into a window drag.
      // The widget header (features/windows/WidgetChrome.tsx) is the handle.
      <div
        className={widget ? "single widget" : "single"}
        data-tauri-drag-region={widget || undefined}
      >
        {single.area === "settings" ? (
          <div className="single-page">
            <single.Panel />
          </div>
        ) : (
          <single.Panel />
        )}
        {/* A pop-out window runs its own panel's commands; a widget is too small. */}
        {widget ? null : <CommandLayer />}
      </div>
    );
  }
  return <Shell />;
}
