/**
 * Window-level overlays any feature can raise: toasts and one confirm dialog.
 *
 *   toast("Deleted ~/code/app-feature");
 *   if (await confirm({ title: "Close feat/x?", body: "…", confirmLabel: "Close", danger: true })) …
 *
 * `<Overlays />` (mounted once by the shell) draws them.
 */
import { create } from "zustand";

export interface Toast {
  id: number;
  text: string;
}

export interface ConfirmOptions {
  title: string;
  body?: string;
  /** Default "Confirm". */
  confirmLabel?: string;
  /** Default "Cancel". */
  cancelLabel?: string;
  /** Draws the confirm button as destructive. */
  danger?: boolean;
}

interface PendingConfirm extends ConfirmOptions {
  resolve: (confirmed: boolean) => void;
}

interface OverlayState {
  toasts: Toast[];
  confirm: PendingConfirm | null;
}

export const useOverlays = create<OverlayState>(() => ({ toasts: [], confirm: null }));

/** How long a toast stays. */
export const TOAST_MS = 3600;

let nextToast = 0;

export function dismissToast(id: number): void {
  useOverlays.setState((state) => ({ toasts: state.toasts.filter((toast) => toast.id !== id) }));
}

/** Shows a short message at the bottom of the window for a few seconds. */
export function toast(text: string): void {
  const id = ++nextToast;
  useOverlays.setState((state) => ({ toasts: [...state.toasts, { id, text }] }));
  setTimeout(() => dismissToast(id), TOAST_MS);
}

/** Answers the open confirm dialog. The dialog's own buttons call this. */
export function settleConfirm(confirmed: boolean): void {
  const pending = useOverlays.getState().confirm;
  if (!pending) return;
  useOverlays.setState({ confirm: null });
  pending.resolve(confirmed);
}

/**
 * Asks the user to confirm something. Resolves true when confirmed, false
 * when cancelled, dismissed with Escape, or replaced by another question.
 */
export function confirm(options: ConfirmOptions): Promise<boolean> {
  settleConfirm(false);
  return new Promise<boolean>((resolve) => {
    useOverlays.setState({ confirm: { ...options, resolve } });
  });
}
