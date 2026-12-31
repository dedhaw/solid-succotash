import { useEffect, useRef } from "react";
import { dismissToast, settleConfirm, useOverlays } from "./index";
import "./overlays.css";

function ConfirmDialog() {
  const pending = useOverlays((state) => state.confirm);
  const confirmButton = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!pending) return;
    confirmButton.current?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      settleConfirm(false);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [pending]);

  if (!pending) return null;
  return (
    <div
      className="ov-scrim"
      onPointerDown={(event) => {
        if (event.target === event.currentTarget) settleConfirm(false);
      }}
    >
      <div
        className="ov-modal"
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="ov-confirm-title"
        aria-describedby={pending.body ? "ov-confirm-body" : undefined}
      >
        <h2 className="ov-modal-title" id="ov-confirm-title">
          {pending.title}
        </h2>
        {pending.body ? (
          <p className="ov-modal-body" id="ov-confirm-body">
            {pending.body}
          </p>
        ) : null}
        <div className="ov-modal-actions">
          <button type="button" className="ws-btn ws-btn-lg" onClick={() => settleConfirm(false)}>
            {pending.cancelLabel ?? "Cancel"}
          </button>
          <button
            type="button"
            ref={confirmButton}
            className={`ws-btn ws-btn-lg ${pending.danger ? "ws-btn-danger" : "ws-btn-primary"}`}
            onClick={() => settleConfirm(true)}
          >
            {pending.confirmLabel ?? "Confirm"}
          </button>
        </div>
      </div>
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
          <button
            key={toast.id}
            type="button"
            className="ov-toast"
            onClick={() => dismissToast(toast.id)}
          >
            {toast.text}
          </button>
        ))}
      </div>
      <ConfirmDialog />
    </div>
  );
}
