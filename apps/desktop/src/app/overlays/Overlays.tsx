import { useEffect, useLayoutEffect, useRef } from "react";
import { type ConfirmOptions, dismissToast, settleConfirm, type Toast, useOverlays } from "./index";
import "./overlays.css";

/**
 * The confirm dialog. It stays in the DOM (inert while closed) so that it
 * animates out as well as in, and keeps its last text while it fades.
 */
function ConfirmDialog() {
  const pending = useOverlays((state) => state.confirm);
  const open = pending !== null;
  const last = useRef<ConfirmOptions | null>(null);
  if (pending) last.current = pending;
  const shown = last.current;

  const cancelButton = useRef<HTMLButtonElement>(null);
  const confirmButton = useRef<HTMLButtonElement>(null);
  // Only picks where focus starts; a later change must not move it.
  const danger = useRef(false);
  if (pending) danger.current = pending.danger === true;

  // Focus moves in on open and back to where it was on close. A destructive
  // question starts on Cancel, so a stray Enter does no harm.
  useEffect(() => {
    if (!open) return;
    const before = document.activeElement;
    (danger.current ? cancelButton : confirmButton).current?.focus({ preventScroll: true });
    return () => {
      if (before instanceof HTMLElement && before.isConnected && before !== document.body) {
        before.focus({ preventScroll: true });
      }
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        settleConfirm(false);
        return;
      }
      if (event.key !== "Tab") return;
      // Keep the keyboard inside the dialog.
      const buttons = [cancelButton.current, confirmButton.current].filter(
        (button): button is HTMLButtonElement => button !== null,
      );
      if (buttons.length === 0) return;
      const at = buttons.indexOf(document.activeElement as HTMLButtonElement);
      const step = event.shiftKey ? -1 : 1;
      const next = at === -1 ? 0 : (at + step + buttons.length) % buttons.length;
      event.preventDefault();
      buttons[next]?.focus({ preventScroll: true });
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [open]);

  return (
    <div
      className={open ? "ov-scrim ov-open" : "ov-scrim"}
      inert={!open}
      aria-hidden={!open}
      onPointerDown={(event) => {
        if (event.target === event.currentTarget) settleConfirm(false);
      }}
    >
      <div
        className="ov-modal"
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="ov-confirm-title"
        aria-describedby={shown?.body ? "ov-confirm-body" : undefined}
      >
        <h2 className="ov-modal-title" id="ov-confirm-title">
          {shown?.title}
        </h2>
        {shown?.body ? (
          <p className="ov-modal-body" id="ov-confirm-body">
            {shown.body}
          </p>
        ) : null}
        <div className="ov-modal-actions">
          <button
            type="button"
            ref={cancelButton}
            className="ws-btn ws-btn-lg"
            onClick={() => settleConfirm(false)}
          >
            {shown?.cancelLabel ?? "Cancel"}
          </button>
          <button
            type="button"
            ref={confirmButton}
            className={`ws-btn ws-btn-lg ${shown?.danger ? "ws-btn-danger" : "ws-btn-primary"}`}
            onClick={() => settleConfirm(true)}
          >
            {shown?.confirmLabel ?? "Confirm"}
          </button>
        </div>
      </div>
    </div>
  );
}

/** One toast. Leaving, it collapses so the ones above it settle down smoothly. */
function ToastItem({ toast }: { toast: Toast }) {
  const row = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const element = row.current;
    if (!toast.leaving || !element) return;
    // Pin the height it has now, so the collapse to 0 has a start to run from.
    element.style.height = `${element.offsetHeight}px`;
    void element.offsetHeight;
    element.classList.add("ov-leaving");
  }, [toast.leaving]);

  return (
    <div className="ov-toast" ref={row} inert={toast.leaving}>
      {toast.action ? (
        <div className="ov-toast-in ov-toast-acted">
          <span className="ov-toast-text">{toast.text}</span>
          <button
            type="button"
            className="ov-toast-act"
            onClick={() => {
              toast.action?.run();
              dismissToast(toast.id);
            }}
          >
            {toast.action.label}
          </button>
        </div>
      ) : (
        <button type="button" className="ov-toast-in" onClick={() => dismissToast(toast.id)}>
          {toast.text}
        </button>
      )}
    </div>
  );
}

/** Draws the toasts and the confirm dialog. Mounted once, by the shell. */
export function Overlays() {
  const toasts = useOverlays((state) => state.toasts);
  return (
    <div className="ov-layer">
      <div className="ov-toasts" role="status" aria-live="polite">
        {toasts.map((toast) => (
          <ToastItem key={toast.id} toast={toast} />
        ))}
      </div>
      <ConfirmDialog />
    </div>
  );
}
