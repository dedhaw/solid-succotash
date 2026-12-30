import { ExternalLink, Settings, X } from "lucide-react";
import { useEffect } from "react";
import { DrawerButton, DrawerScrim, useDrawer } from "../features/mobile/drawer";
import { featuresIn, findFeature, features as registry } from "../features/registry";
import { popOut } from "../features/windows";
import { initDaemon, onDaemonChange, pingDaemon } from "../lib/daemon";
import { useShell } from "./store";

/** `?view=<featureId>` renders one panel with no shell: used by pop-out and widget windows. */
function requestedView() {
  const params = new URLSearchParams(window.location.search);
  return { view: params.get("view"), widget: params.get("widget") === "1" };
}

function useDaemonConnection() {
  const setStatus = useShell((state) => state.setDaemonStatus);
  useEffect(() => {
    let cancelled = false;
    const check = async () => {
      const online = await pingDaemon();
      if (!cancelled) setStatus(online ? "online" : "offline");
    };
    initDaemon().then(check);
    const unsubscribe = onDaemonChange(() => {
      setStatus("connecting");
      check();
    });
    const timer = setInterval(check, 5000);
    return () => {
      cancelled = true;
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

  return (
    <div className="shell" data-drawer={drawer}>
      <header className="topbar" data-tauri-drag-region>
        <DrawerButton />
        <span className="brand">Workspace</span>
        <span className="topbar-worktree" title={activeWorktree ?? undefined}>
          {activeWorktree ?? "No worktree selected"}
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
