/**
 * Where a recording goes to become text: from this window to the daemon, and
 * from there to the selected backend, which is a program on the daemon's
 * machine or a server at any address.
 */
import type { DaemonTarget } from "../../lib/daemon";
import type { ModelsConfig } from "./types";

export interface AudioRoute {
  /** The backend's name. */
  backend: string;
  /** The machines outside this one that get the recording, in order. Empty: the backend is on this
   * machine. What the backend itself does with the recording is not known. */
  away: string[];
}

/** The host of an address, with its port; the address itself when it is none. */
function hostOf(url: string): string {
  try {
    return new URL(url).host || url;
  } catch {
    return url;
  }
}

/** The address is the machine that asks. Anything not known to be is not. */
function isLoopback(url: string): boolean {
  try {
    const name = new URL(url).hostname.replace(/^\[|\]$/g, "");
    return name === "localhost" || name === "::1" || /^127\.\d+\.\d+\.\d+$/.test(name);
  } catch {
    return false;
  }
}

/** Null: no backend is selected, so nothing can be dictated. */
export function audioRoute(config: ModelsConfig, daemon: DaemonTarget): AudioRoute | null {
  const { selected, backends } = config.speech_to_text;
  const backend = backends.find((candidate) => candidate.name === selected);
  if (!backend) return null;
  const away: string[] = [];
  if (!daemon.embedded && !isLoopback(daemon.url)) away.push(hostOf(daemon.url));
  if (backend.kind === "http" && !isLoopback(backend.base_url)) away.push(hostOf(backend.base_url));
  return { backend: backend.name, away };
}
