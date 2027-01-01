/**
 * The phone's native side, for WebKit, which has none: `links_cmd`, `scan_cmd`,
 * `secrets_cmd` and `daemon_info`, answering as `src-tauri/src/features/*.rs`
 * do on an iPhone. It lives here and not in the page, so it outlasts a reload,
 * as the Keychain outlasts a launch.
 */
import type { Page } from "@playwright/test";
import type { Daemon } from "./daemon";

/** What `scan_cmd` ends with: a code it read, or one of `Failure`'s codes in `scan.rs`. */
type Scan = { code: string } | { failure: "denied" | "cancelled" | "unavailable" };

/** As `is_pair_link` in `links.rs`. */
const isPairLink = (link: string) => link.startsWith("workspace://pair?") && link.length <= 2048;

export class Native {
  /** What the Keychain holds, by daemon address. */
  keychain: Record<string, string> = {};
  /** The Keychain answers every call with an error. */
  locked = false;
  /** The web addresses that were opened in Safari. */
  readonly safari: string[] = [];
  private opened: string | null = null;
  private scanning: ((end: Scan) => void) | null = null;

  constructor(private readonly page: Page) {}

  /** Call before the page is opened. */
  async install(): Promise<void> {
    await this.page.exposeFunction(
      "nativeCall",
      async (command: string, args: Record<string, unknown>) => {
        try {
          return { ok: await this.answer(command, args) };
        } catch (error) {
          return { error: String(error instanceof Error ? error.message : error) };
        }
      },
    );
    await this.page.addInitScript(() => {
      type Callback = (data: unknown) => void;
      const callbacks = new Map<number, Callback>();
      const listeners = new Map<string, Set<number>>();
      let next = 1;
      const page = window as unknown as Record<string, unknown>;
      // An iPhone says 5; Playwright's WebKit takes touches and says 0.
      Object.defineProperty(navigator, "maxTouchPoints", { value: 5 });
      const call = page.nativeCall as (
        command: string,
        args: unknown,
      ) => Promise<{ ok?: unknown; error?: string }>;
      page.__TAURI_INTERNALS__ = {
        metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main" } },
        transformCallback(callback: Callback) {
          callbacks.set(next, callback);
          return next++;
        },
        unregisterCallback: (id: number) => callbacks.delete(id),
        convertFileSrc: (path: string) => path,
        async invoke(command: string, args: { event?: string; handler?: number } = {}) {
          if (command === "plugin:event|listen") {
            const ids = listeners.get(args.event ?? "") ?? new Set();
            listeners.set(args.event ?? "", ids.add(args.handler ?? 0));
            return args.handler;
          }
          if (command.startsWith("plugin:event|")) return null;
          const answer = await call(command, args);
          // Tauri rejects with the command's text, not with an `Error`.
          if (answer.error !== undefined) throw answer.error;
          return answer.ok;
        },
      };
      page.__TAURI_EVENT_PLUGIN_INTERNALS__ = {
        unregisterListener: (event: string, id: number) => listeners.get(event)?.delete(id),
      };
      page.nativeEmit = (event: string) => {
        for (const id of listeners.get(event) ?? [])
          callbacks.get(id)?.({ event, id, payload: null });
      };
    });
  }

  /** The system opens the app with a link: another app's, or the Camera's. */
  async open(link: string): Promise<void> {
    if (!isPairLink(link)) return;
    this.opened = link;
    await this.page.evaluate(() =>
      (window as unknown as { nativeEmit?: (event: string) => void }).nativeEmit?.("links:pair"),
    );
  }

  /** The app is started by a link: call before the page is opened. */
  startWith(link: string): void {
    this.opened = link;
  }

  /** Ends the scan that is running, as the camera does. */
  scanned(end: Scan): void {
    if (!this.scanning) throw new Error("nothing is scanning");
    this.scanning(end);
  }

  get cameraOn(): boolean {
    return this.scanning !== null;
  }

  private async answer(command: string, given: Record<string, unknown>): Promise<unknown> {
    const { action, args } = given as {
      action?: string;
      args?: { tokens?: unknown; url?: string };
    };
    switch (`${command} ${action ?? ""}`.trim()) {
      case "daemon_info":
        throw "this build has no embedded daemon";
      case "windows_cmd list":
        return [];
      case "links_cmd take_pair": {
        const link = this.opened;
        this.opened = null;
        return link;
      }
      case "links_cmd open_web":
        if (!/^https?:/.test(args?.url ?? "")) throw "links: not a web address";
        this.safari.push(args?.url ?? "");
        return null;
      case "secrets_cmd load":
        if (this.locked) throw "secrets: the Keychain answered -25308";
        return this.keychain;
      case "secrets_cmd save":
        if (this.locked) throw "secrets: the Keychain answered -25308";
        this.keychain = { ...(args?.tokens as Record<string, string>) };
        return null;
      case "scan_cmd scan": {
        const end = await new Promise<Scan>((resolve) => {
          this.scanning = resolve;
        });
        this.scanning = null;
        if ("failure" in end) throw end.failure;
        return isPairLink(end.code) ? end.code : null;
      }
      case "scan_cmd cancel":
        this.scanning?.({ failure: "cancelled" });
        return null;
      default:
        throw `no such command: ${command}`;
    }
  }
}

/** The link in the QR code a computer shows for `daemon`, with a code that works once. */
export async function pairingLink(daemon: Daemon, url = daemon.url): Promise<string> {
  const { code } = await daemon.api<{ code: string }>("/api/pair", { method: "POST" });
  return `workspace://pair?${new URLSearchParams({ url, code })}`;
}
