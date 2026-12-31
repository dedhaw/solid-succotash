/**
 * The Environment tray on the right: a row of tabs and the active tab's body.
 * Shown only for a single pane whose visible tab is an agent; it slides out
 * otherwise but stays mounted. The tabs are features/environment's.
 */
import { trayTabs } from "../../features/environment";
import { useWorkspace } from "../workspace/store";
import "./tray.css";

export function EnvTray({ shown }: { shown: boolean }) {
  const trayTab = useWorkspace((state) => state.trayTab);
  const setTrayTab = useWorkspace((state) => state.setTrayTab);
  const current = trayTabs.find((tab) => tab.id === trayTab) ?? trayTabs[0];

  return (
    <div className="env-region" id="tray">
      <aside className="env-tray" aria-label="Environment" inert={!shown} aria-hidden={!shown}>
        <div className="env-tabs" role="tablist" aria-label="Environment">
          {trayTabs.map((tab) => (
            <button
              key={tab.id}
              type="button"
              role="tab"
              id={`env-tab-${tab.id}`}
              className="env-tab"
              aria-selected={tab.id === current?.id}
              onClick={() => setTrayTab(tab.id)}
            >
              {tab.label}
              {tab.Badge ? <tab.Badge /> : null}
            </button>
          ))}
        </div>
        {current ? (
          <div
            className="env-panel"
            role="tabpanel"
            aria-labelledby={`env-tab-${current.id}`}
            data-tab={current.id}
          >
            <current.Body />
          </div>
        ) : null}
      </aside>
    </div>
  );
}
