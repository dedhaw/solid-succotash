/** Picks one of the seven split layouts. A simple version: the top bar pull request owns this file. */
import { LayoutGrid } from "lucide-react";
import { useRef, useState } from "react";
import { useDismiss } from "../../app/shell/useDismiss";
import { LAYOUT_IDS, LAYOUT_LABELS, paneRects } from "../../app/workspace/model";
import { useWorkspace } from "../../app/workspace/store";
import "./topbar.css";

export function LayoutMenu() {
  const layout = useWorkspace((state) => state.layout);
  const setLayout = useWorkspace((state) => state.setLayout);
  const [open, setOpen] = useState(false);
  const wrap = useRef<HTMLDivElement>(null);
  useDismiss(open, () => setOpen(false), wrap);

  return (
    <div className="tb-anchor" ref={wrap}>
      <button
        type="button"
        className="ws-iconbtn"
        aria-label="Layout"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        <LayoutGrid size={15} aria-hidden="true" />
      </button>
      {open ? (
        <div className="ws-menu tb-menu tb-layout-menu" role="menu" aria-label="Layout">
          <div className="tb-tiles">
            {LAYOUT_IDS.map((id) => (
              <button
                key={id}
                type="button"
                role="menuitemradio"
                aria-checked={id === layout}
                aria-label={LAYOUT_LABELS[id]}
                title={LAYOUT_LABELS[id]}
                className="tb-tile"
                onClick={() => {
                  setLayout(id);
                  setOpen(false);
                }}
              >
                <span className="tb-diagram" aria-hidden="true">
                  {paneRects(id).map((rect) => (
                    <span
                      key={`${rect.x},${rect.y}`}
                      style={{
                        left: `calc(${rect.x * 100}% + 1px)`,
                        top: `calc(${rect.y * 100}% + 1px)`,
                        width: `calc(${rect.w * 100}% - 2px)`,
                        height: `calc(${rect.h * 100}% - 2px)`,
                      }}
                    />
                  ))}
                </span>
              </button>
            ))}
          </div>
        </div>
      ) : null}
    </div>
  );
}
