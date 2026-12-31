import { ExternalLink, Settings, X } from "lucide-react";
import { useEffect } from "react";
import { DrawerButton, DrawerScrim, useDrawer } from "../features/mobile/drawer";
import { featuresIn, findFeature, features as registry } from "../features/registry";
import { popOut } from "../features/windows";
import { daemonReady, onDaemonChange, pingDaemon } from "../lib/daemon";
import { useShell } from "./store";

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

function StatusDot() {
  const status = useShell((state) => state.daemonStatus);
  const label = { connecting: "Connecting", online: "Connected", offline: "Daemon offline" }[
    status
  ];
  return (
    <span className={`status status-${status}`} role="status">
      <span className="status-dot" aria-hidden="true" />
      {label}
    </span>
  );
}

function SettingsView() {
  const settings = useShell((state) => state.settings);
  const openSettings = useShell((state) => state.openSettings);
  const closeSettings = useShell((state) => state.closeSettings);
  const panels = featuresIn("settings");
  if (settings === null) return null;
  const current = findFeature(settings) ?? panels[0];

  return (
    <div className="settings" role="dialog" aria-label="Settings">
      <nav className="settings-nav">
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

/**
 * A path as its parent folder and its last segment. The top bar cuts the
 * parent short when space is tight and always shows the last segment, which
 * is the part that tells worktrees apart.
 */
function splitPath(path: string): [parent: string, name: string] {
  const trimmed = path.replace(/[\\/]+$/, "");
  const cut = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  if (!trimmed || cut < 0) return ["", trimmed || path];
  return [trimmed.slice(0, cut + 1), trimmed.slice(cut + 1)];
}

function Shell() {
  const activeMain = useShell((state) => state.activeMain);
  const setActiveMain = useShell((state) => state.setActiveMain);
  const activeWorktree = useShell((state) => state.activeWorktree);
  const openSettings = useShell((state) => state.openSettings);
  const sidebar = featuresIn("sidebar");
  const main = featuresIn("main");
  const visible = main.some((feature) => feature.id === activeMain) ? activeMain : main[0]?.id;
  // Narrow screens only: the sidebar becomes a slide-over drawer (see mobile.css).
  const drawer = useDrawer();
  const [parent, name] = splitPath(activeWorktree ?? "");

  return (
    <div className="shell" data-drawer={drawer}>
      {/* The window has no native title bar, so this bar is how it is dragged.
          "deep" makes the labels inside drag too; a bare attribute would only
          count for clicks on the bar's own background. Buttons still click. */}
      <header className="topbar" data-tauri-drag-region="deep">
        <DrawerButton />
        <span className="brand">Workspace</span>
        <span className="topbar-worktree" title={activeWorktree ?? undefined}>
          {activeWorktree ? (
            <>
              <span className="topbar-worktree-parent">{parent}</span>
              <span className="topbar-worktree-name">{name}</span>
            </>
          ) : (
            <span className="topbar-worktree-name">No worktree selected</span>
          )}
        </span>
        <StatusDot />
        <button type="button" className="icon-button" onClick={() => openSettings()}>
          <Settings size={16} aria-hidden="true" />
          <span className="sr-only">Settings</span>
        </button>
      </header>

      <aside className="sidebar" id="sidebar" inert={drawer === "closed"}>
        {sidebar.map((feature) => (
          <section key={feature.id} className="sidebar-section" aria-label={feature.title}>
            <h2>{feature.title}</h2>
            <feature.Panel />
          </section>
        ))}
      </aside>

      <main className="main">
        <div className="tabs" role="tablist">
          {main.map((feature) => (
            <button
              key={feature.id}
              type="button"
              role="tab"
              aria-selected={feature.id === visible}
              onClick={() => setActiveMain(feature.id)}
            >
              {feature.title}
            </button>
          ))}
          <span className="tabs-spacer" />
          {visible ? (
            <button type="button" className="icon-button" onClick={() => popOut(visible)}>
              <ExternalLink size={15} aria-hidden="true" />
              <span className="sr-only">Open in new window</span>
            </button>
          ) : null}
        </div>
        {/* Every panel stays mounted so terminals and editors keep their state. */}
        {main.map((feature) => (
          <div key={feature.id} className="panel" role="tabpanel" hidden={feature.id !== visible}>
            <feature.Panel />
          </div>
        ))}
      </main>

      <DrawerScrim />
      <SettingsView />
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
        <single.Panel />
      </div>
    );
  }
  return <Shell />;
}
