/**
 * Saved machines and the check that runs before the app switches daemon.
 *
 * Saved machines live in this device's localStorage, their tokens where
 * `lib/secrets.ts` keeps them. They are never sent to a daemon other than the
 * one they belong to.
 */
import {
  DAEMON_KEY,
  MACHINES_KEY,
  recordsChanged,
  tokenInRecord,
  tokenOf,
} from "../../lib/secrets";
import { normaliseDaemonAddress } from "./address";

export interface SavedMachine {
  name: string;
  /** Base URL with no trailing slash. */
  url: string;
  token: string;
}

const CHECK_TIMEOUT_MS = 5000;

export function loadMachines(): SavedMachine[] {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(MACHINES_KEY) ?? "[]");
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (item): item is SavedMachine =>
          typeof item === "object" &&
          item !== null &&
          typeof item.name === "string" &&
          typeof item.url === "string" &&
          (typeof item.token === "string" || !tokenInRecord()),
      )
      .map(({ name, url, token }) => ({ name, url, token: tokenOf(url, token) ?? "" }));
  } catch {
    return [];
  }
}

function store(machines: SavedMachine[]): SavedMachine[] {
  const kept = tokenInRecord() ? machines : machines.map(({ name, url }) => ({ name, url }));
  localStorage.setItem(MACHINES_KEY, JSON.stringify(kept));
  return machines;
}

/** Adds a machine, or updates the one already saved under the same URL. */
export function saveMachine(machine: SavedMachine): SavedMachine[] {
  const others = loadMachines().filter((saved) => saved.url !== machine.url);
  const machines = store([...others, machine]);
  recordsChanged(machine.url, machine.token);
  return machines;
}

/** Keeps a machine the app connects to, under the name it has or else its host's. */
export function rememberMachine(url: string, token: string): SavedMachine[] {
  const name = loadMachines().find((saved) => saved.url === url)?.name ?? hostLabel(url);
  return saveMachine({ name, url, token });
}

export function forgetMachine(url: string): SavedMachine[] {
  const machines = store(loadMachines().filter((saved) => saved.url !== url));
  recordsChanged();
  return machines;
}

/**
 * Turns what a person types into a daemon base URL, or null if it cannot be
 * one: `100.64.0.2` becomes `http://100.64.0.2:7433`. The rules are in
 * `address.ts`, shared with the connect screen.
 */
export function normaliseUrl(input: string): string | null {
  return normaliseDaemonAddress(input);
}

/**
 * True if the user picked a daemon earlier (as opposed to the app falling back
 * to the embedded or default one). Reads what `lib/daemon.ts` writes.
 */
export function hasChosenDaemon(): boolean {
  try {
    return localStorage.getItem(DAEMON_KEY) !== null;
  } catch {
    return false;
  }
}

/** A short label for a URL, used when the user does not name a machine. */
export function hostLabel(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return url;
  }
}

export type CheckResult = { ok: true; version: string | null } | { ok: false; message: string };

/** The time is for the whole answer: one can also stop halfway. */
async function fetchWithTimeout(
  url: string,
  init: RequestInit = {},
): Promise<{ ok: boolean; status: number; text: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CHECK_TIMEOUT_MS);
  try {
    const response = await fetch(url, { ...init, signal: controller.signal });
    return { ok: response.ok, status: response.status, text: await response.text() };
  } finally {
    clearTimeout(timer);
  }
}

function readHealth(text: string): { name?: unknown; version?: unknown } | null {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/**
 * Checks that `url` is a Workspace daemon and that it accepts `token`, without
 * changing which daemon the app talks to.
 */
export async function checkMachine(url: string, token: string): Promise<CheckResult> {
  let version: string | null = null;
  try {
    const response = await fetchWithTimeout(`${url}/health`);
    const health = response.ok ? readHealth(response.text) : null;
    if (health?.name !== "workspaced") {
      return { ok: false, message: `Something answered at ${url}, but it is not Workspace.` };
    }
    version = typeof health.version === "string" ? health.version : null;
  } catch {
    return {
      ok: false,
      message: `Nothing answered at ${url}. Check the address, that workspaced is running there, and that both devices are on the same network.`,
    };
  }

  // Health needs no token, so ask for something that does.
  try {
    const response = await fetchWithTimeout(`${url}/api/network/self`, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
    if (response.status === 401 || response.status === 403) {
      return {
        ok: false,
        message: token
          ? "That machine did not accept the token."
          : "That machine needs a token. Enter the one workspaced was started with.",
      };
    }
  } catch {
    return { ok: false, message: `The connection to ${url} dropped while checking the token.` };
  }
  return { ok: true, version };
}
