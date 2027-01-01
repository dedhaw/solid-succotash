/**
 * Follows a web address the app shows: a link in an agent's answer or in a
 * terminal, a pull request. It opens in a browser tab, or outside the app where
 * there are none (`features/offered.ts`).
 */
import { toast } from "../../app/overlays";
import { useShell, windowRole } from "../../app/store";
import { isTauri } from "../../lib/daemon";
import { isOffered } from "../offered";

export function openLink(url: string): void {
  // A pop-out of the Mac app can be as narrow as a phone. Its main window opens the link.
  if (!isOffered("browser") && windowRole() !== "pop-out") {
    void openOutside(url);
    return;
  }
  // The browser feature listens for this. If it is not there, nothing happens.
  window.dispatchEvent(new CustomEvent("workspace:open-url", { detail: { url } }));
  useShell.getState().setActiveMain("browser");
}

/**
 * In the system's browser. The iPhone app's web view cannot open one: its
 * shell does (`links_cmd` in `apps/mobile/src-tauri/src/features/links.rs`).
 * Where neither works the address is copied.
 */
async function openOutside(url: string): Promise<void> {
  if (isTauri()) {
    try {
      const { invoke } = await import("@tauri-apps/api/core");
      await invoke("links_cmd", { action: "open_web", args: { url } });
      return;
    } catch {
      // The Mac app has no such command, and not every link is a web address.
    }
  }
  // Not "noopener": with it the answer is null whether or not a page opened.
  const opened = window.open(url, "_blank");
  if (opened) {
    opened.opener = null;
    return;
  }
  try {
    // Missing in a page that is not served safely.
    if (!navigator.clipboard) throw new Error("no clipboard");
    await navigator.clipboard.writeText(url);
    toast("Link copied. Paste it in your browser to open it.");
  } catch {
    toast(`Open this in your browser: ${url}`);
  }
}
