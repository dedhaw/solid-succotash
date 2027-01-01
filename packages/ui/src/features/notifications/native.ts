/**
 * System notifications: the Tauri plugin inside the desktop and mobile apps,
 * the web Notification API in a browser tab.
 */
import { isTauri } from "../../lib/daemon";

/** `unsupported`: this device cannot show system notifications at all. */
export type Permission = "granted" | "denied" | "default" | "unsupported";

export interface NativeContent {
  id: string;
  title: string;
  body: string;
}

/** Remembers that the app already asked, so it asks at most once by itself. */
const ASKED_KEY = "workspace.notifications.asked";

function webPermission(): Permission {
  return typeof Notification === "undefined" ? "unsupported" : Notification.permission;
}

const plugin = () => import("@tauri-apps/plugin-notification");

/**
 * The app run with `tauri dev` on macOS. There it is not a bundled app, so
 * the plugin posts as the terminal it was started from and cannot tell what
 * macOS allows: it always answers "granted".
 */
export function isMacDevBuild(): boolean {
  return import.meta.env.DEV && isTauri() && /Macintosh/i.test(navigator.userAgent);
}

/** Whether system notifications may be shown. Never prompts. */
export async function getPermission(): Promise<Permission> {
  if (!isTauri()) return webPermission();
  try {
    if (await (await plugin()).isPermissionGranted()) return "granted";
    // The plugin only says "not granted"; the webview knows if it was refused.
    return webPermission() === "denied" ? "denied" : "default";
  } catch {
    return "unsupported";
  }
}

/** Asks the system for permission. Resolves to the outcome; never throws. */
export async function requestPermission(): Promise<Permission> {
  try {
    localStorage.setItem(ASKED_KEY, "1");
  } catch {
    // Storage can be unavailable; asking again later is harmless.
  }
  try {
    if (isTauri()) return await (await plugin()).requestPermission();
    if (typeof Notification === "undefined") return "unsupported";
    return await Notification.requestPermission();
  } catch {
    return getPermission();
  }
}

function alreadyAsked(): boolean {
  try {
    return localStorage.getItem(ASKED_KEY) !== null;
  } catch {
    return true;
  }
}

/**
 * Shows a system notification if allowed. Inside the app it asks for
 * permission the first time it is needed; a browser only allows asking from a
 * click, so there the settings panel does it. Resolves to whether one was
 * shown; never throws.
 */
export async function showNative(content: NativeContent, sound: boolean): Promise<boolean> {
  try {
    let permission = await getPermission();
    if (permission === "default" && isTauri() && !alreadyAsked()) {
      permission = await requestPermission();
    }
    if (permission !== "granted") return false;

    const body = content.body || undefined;
    if (isTauri()) {
      (await plugin()).sendNotification({
        title: content.title,
        body,
        // A macOS system sound; other platforms fall back to their default.
        sound: sound ? "Ping" : undefined,
      });
    } else {
      new Notification(content.title, { body, silent: !sound, tag: content.id });
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * With several workspace windows open, each one hears every notification.
 * Only one of them may raise the system notification, or it would appear (and
 * sound) once per window. A Web Lock picks that window: the first to ask holds
 * the lock for as long as it is open, and when it closes the next one gets it.
 */
let announces = typeof navigator === "undefined" || !navigator.locks;
if (!announces) {
  void navigator.locks.request("workspace.native-notifications", () => {
    announces = true;
    // Never settles: the lock is held until this window goes away.
    return new Promise<never>(() => {});
  });
}

/** True in the one window that raises system notifications. */
export function announcesNatively(): boolean {
  return announces;
}
