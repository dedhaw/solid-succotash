/**
 * A row's hover action that opens a menu. Drawn on the page, not in the row:
 * the Workspaces list clips what leaves it.
 */
import {
  type KeyboardEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";

export interface RowMenuItem {
  key: string;
  icon: ReactNode;
  label: ReactNode;
  run: () => void;
}

export function RowMenu({
  label,
  title,
  menuLabel,
  icon,
  items,
}: {
  label: string;
  title: string;
  menuLabel: string;
  icon: ReactNode;
  items: RowMenuItem[];
}) {
  const [open, setOpen] = useState(false);
  const [place, setPlace] = useState<{ top: number; right: number } | null>(null);
  const button = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);

  const close = useCallback((refocus: boolean) => {
    setOpen(false);
    if (refocus) button.current?.focus();
  }, []);

  // Placed before it opens: a hidden menu could not take the focus.
  const show = () => {
    const rect = button.current?.getBoundingClientRect();
    setPlace(
      rect ? { top: rect.bottom + 4, right: Math.max(8, window.innerWidth - rect.right) } : null,
    );
    setOpen(true);
  };

  // No room under the button, as for the last rows of a phone's drawer: over it.
  useLayoutEffect(() => {
    const box = open ? menu.current : null;
    const rect = button.current?.getBoundingClientRect();
    if (!box || !rect || rect.bottom + 4 + box.offsetHeight <= window.innerHeight - 8) return;
    box.style.top = `${Math.max(8, rect.top - 4 - box.offsetHeight)}px`;
  }, [open]);

  useLayoutEffect(() => {
    if (open) menu.current?.querySelector<HTMLElement>("[role=menuitem]")?.focus();
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const away = (event: PointerEvent) => {
      const target = event.target as Node;
      if (menu.current?.contains(target) || button.current?.contains(target)) return;
      close(false);
    };
    window.addEventListener("pointerdown", away, true);
    return () => window.removeEventListener("pointerdown", away, true);
  }, [open, close]);

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape" || event.key === "Tab") {
      event.preventDefault();
      event.stopPropagation();
      close(true);
      return;
    }
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    event.preventDefault();
    const found = [...(menu.current?.querySelectorAll<HTMLElement>("[role=menuitem]") ?? [])];
    const at = found.indexOf(document.activeElement as HTMLElement);
    const step = event.key === "ArrowDown" ? 1 : -1;
    found[(at + step + found.length) % found.length]?.focus();
  };

  return (
    <>
      <button
        type="button"
        ref={button}
        className="ws-iconbtn sb-act"
        aria-label={label}
        title={title}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => (open ? close(false) : show())}
      >
        {icon}
      </button>
      {open
        ? createPortal(
            <div
              className="ws-menu sb-move-menu"
              role="menu"
              aria-label={menuLabel}
              ref={menu}
              style={place ? { top: place.top, right: place.right } : undefined}
              onKeyDown={onKeyDown}
            >
              {items.map((item) => (
                <button
                  key={item.key}
                  type="button"
                  className="ws-menu-item"
                  role="menuitem"
                  onClick={() => {
                    close(true);
                    item.run();
                  }}
                >
                  {item.icon}
                  {item.label}
                </button>
              ))}
            </div>,
            document.body,
          )
        : null}
    </>
  );
}
