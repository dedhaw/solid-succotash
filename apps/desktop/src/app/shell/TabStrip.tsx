/** A pane's row of tabs, with the new-tab menu. Hidden (height 0) for a solo pane. */
import { Plus, X } from "lucide-react";
import { useRef, useState } from "react";
import { tabKind, tabKinds } from "../../features/tabKinds";
import type { Pane, Tab } from "../workspace/model";
import { useWorkspace } from "../workspace/store";
import { useDismiss } from "./useDismiss";

function TabButton({ pane, tab, first }: { pane: Pane; tab: Tab; first: boolean }) {
  const activateTab = useWorkspace((state) => state.activateTab);
  const closeTab = useWorkspace((state) => state.closeTab);
  const active = pane.active === tab.id;
  const { Icon, Label, Extra, label } = tabKind(tab.kind);
  const classes = ["st-tab"];
  if (active) classes.push("st-active");
  if (first) classes.push("st-first");

  return (
    <div className={classes.join(" ")} data-kind={tab.kind}>
      <button
        type="button"
        role="tab"
        aria-selected={active}
        className="st-tab-main"
        onClick={() => activateTab(pane.id, tab.id)}
      >
        {Label ? (
          <Label tab={tab} active={active} />
        ) : (
          <>
            <span className="st-tab-icon">
              <Icon size={13} />
            </span>
            <span className="st-tab-title">{label}</span>
          </>
        )}
      </button>
      {Extra ? <Extra tab={tab} active={active} /> : null}
      <button
        type="button"
        className="st-tab-btn st-tab-x"
        aria-label={`Close ${label} tab`}
        onClick={() => closeTab(pane.id, tab.id)}
      >
        <X size={11} aria-hidden="true" />
      </button>
    </div>
  );
}

function NewTabMenu({ pane }: { pane: Pane }) {
  const openTab = useWorkspace((state) => state.openTab);
  const [open, setOpen] = useState(false);
  const wrap = useRef<HTMLDivElement>(null);

  useDismiss(open, () => setOpen(false), wrap);

  return (
    <div className="st-add-wrap" ref={wrap}>
      <button
        type="button"
        className={open ? "st-add st-open" : "st-add"}
        aria-label="New tab"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        <Plus size={13} aria-hidden="true" />
      </button>
      {open ? (
        <div className="ws-menu st-menu" role="menu">
          {tabKinds.map(({ kind, label, Icon }) => (
            <button
              key={kind}
              type="button"
              role="menuitem"
              className="ws-menu-item"
              onClick={() => {
                openTab(kind, { paneId: pane.id });
                setOpen(false);
              }}
            >
              <Icon size={14} />
              {label}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}

export function TabStrip({ pane, solo }: { pane: Pane; solo: boolean }) {
  return (
    <div className="st-strip" inert={solo} aria-hidden={solo}>
      <div className="st-tabs" role="tablist">
        {pane.tabs.map((tab, index) => (
          <TabButton key={tab.id} pane={pane} tab={tab} first={index === 0} />
        ))}
        <NewTabMenu pane={pane} />
      </div>
    </div>
  );
}
