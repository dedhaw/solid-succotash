/**
 * Window-level overlays any feature can raise: toasts and one confirm dialog.
 *
 *   toast("Deleted ~/code/app-feature");
 *   toast("Claude Code opened feat/login", { action: { label: "Show", run: show } });
 *   if (await confirm({ title: "Close feat/x?", body: "…", confirmLabel: "Close", danger: true })) …
 *
 * `<Overlays />` (mounted once by the shell) draws them.
 */
import { create } from "zustand";

/** A button on a toast, e.g. "Show". Pressing it also sends the toast away. */
export interface ToastAction {
  label: string;
  run: () => void;
}

export interface Toast {
  id: number;
  text: string;
  action?: ToastAction;
  /** Dismissed and animating out; removed `TOAST_LEAVE_MS` later. */
  leaving?: boolean;
}

export interface ToastOptions {
  /** How long it stays, in ms. Default `TOAST_MS`. */
  duration?: number;
  /** A button beside the text. */
  action?: ToastAction;
}

export interface ConfirmOptions {
  title: string;
  body?: string;
  /** Default "Confirm". */
  confirmLabel?: string;
  /** Default "Cancel". */
  cancelLabel?: string;
  /** Draws the confirm button as destructive, and puts the keyboard on Cancel. */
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
/** How long a dismissed toast takes to collapse out of the stack. */
export const TOAST_LEAVE_MS = 340;
/** The stack holds this many; a newer toast pushes the oldest out. */
export const MAX_TOASTS = 4;

let nextToast = 0;

function reducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

function removeToast(id: number): void {
  useOverlays.setState((state) => ({ toasts: state.toasts.filter((toast) => toast.id !== id) }));
}

/** Sends a toast away: it collapses out of the stack, then is gone. */
export function dismissToast(id: number): void {
  const found = useOverlays.getState().toasts.find((toast) => toast.id === id);
  if (!found || found.leaving) return;
  if (reducedMotion()) {
    removeToast(id);
    return;
  }
  useOverlays.setState((state) => ({
    toasts: state.toasts.map((toast) => (toast.id === id ? { ...toast, leaving: true } : toast)),
  }));
  setTimeout(() => removeToast(id), TOAST_LEAVE_MS);
}

/**
 * Shows a short message at the bottom of the window for a few seconds. Toasts
 * stack, newest lowest. Returns the toast's id (for `dismissToast`).
 */
export function toast(text: string, options: ToastOptions = {}): number {
  const id = ++nextToast;
  useOverlays.setState((state) => ({
    toasts: [...state.toasts, { id, text, action: options.action }],
  }));
  const staying = useOverlays.getState().toasts.filter((each) => !each.leaving);
  for (const extra of staying.slice(0, Math.max(0, staying.length - MAX_TOASTS))) {
    dismissToast(extra.id);
  }
  setTimeout(() => dismissToast(id), options.duration ?? TOAST_MS);
  return id;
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
