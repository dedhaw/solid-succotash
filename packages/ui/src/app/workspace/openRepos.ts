/**
 * Which repositories are open on the computer. The app there tells its daemon
 * what it opens and closes; a phone connected to that daemon lists those, and
 * opens none itself (docs/features/mobile.md).
 */
import { useEffect, useMemo } from "react";
import { create } from "zustand";
import { changeOpenRepos, fetchOpenRepos, type OpenRepos } from "../../features/worktrees/api";
import { DaemonError, getDaemon, onDaemonChange } from "../../lib/daemon";
import { type DaemonEvent, subscribe } from "../../lib/events";
import { isHandheld, useHandheld } from "../../lib/touch";
import { daemonKey, windowRole } from "../store";

import { keepOpen, openRepoPaths, type RepoRef, samePath, useWorkspace } from "./store";

interface OpenOnComputer {
  /**
   * The one opened last first. Null: nobody says (an older daemon, or one on
   * a server no app was ever connected to). Undefined: not heard yet.
   */
  paths: string[] | null | undefined;
}

/** On a phone: what is open on the computer it is connected to. */
export const useOpenOnComputer = create<OpenOnComputer>(() => ({ paths: undefined }));

/** The repositories to offer, of all the daemon knows. */
export function listedRepos(repos: RepoRef[], { paths }: OpenOnComputer): RepoRef[] {
  if (!isHandheld() || paths === null) return repos;
  return (paths ?? []).flatMap((path) => repos.find((repo) => samePath(repo.path, path)) ?? []);
}

export function useListedRepos(): RepoRef[] {
  const repos = useWorkspace((state) => state.repos);
  const open = useOpenOnComputer();
  const handheld = useHandheld();
  // biome-ignore lint/correctness/useExhaustiveDependencies: `listedRepos` asks whether this is a phone itself
  return useMemo(() => listedRepos(repos, open), [repos, open, handheld]);
}

/** Tells the daemon what is open in this window, and every change of it. */
function tell(): () => void {
  // Another window starts with none and keeps none: it cannot say what is closed.
  if (windowRole() !== "main") return () => {};
  /** What the daemon was told. Null: nothing since it was connected. */
  let told: { daemon: string; paths: string[] } | null = null;
  let sending = false;
  let stopped = false;

  const send = async () => {
    if (sending) return;
    sending = true;
    try {
      while (!stopped) {
        const target = getDaemon();
        const daemon = daemonKey(target);
        const before = told?.daemon === daemon ? told.paths : null;
        // The app's own daemon has no other app: what it still lists from a launch
        // that ended too soon to say so is closed. Elsewhere it may be another's.
        const listed = before ?? (target.embedded ? ((await fetchOpenRepos()).paths ?? []) : []);
        const open = openRepoPaths();
        const opened = open.filter((path) => !listed.includes(path));
        const closed = listed.filter((path) => !open.includes(path));
        // The first time also with nothing open: that says an app is there.
        if (before && opened.length + closed.length === 0) return;
        await changeOpenRepos({ opened, closed });
        told = { daemon, paths: open };
      }
    } catch {
      // An older daemon, or none just now: said when it is connected again.
    } finally {
      sending = false;
    }
  };

  void send();
  const stops = [
    useWorkspace.subscribe((state, previous) => {
      if (state.openRepos !== previous.openRepos) void send();
    }),
    onDaemonChange(() => void send()),
    subscribe((event) => {
      if (event.kind !== "open") return;
      // It may be another daemon at the same address.
      told = null;
      void send();
    }, "connection"),
  ];
  return () => {
    stopped = true;
    for (const stop of stops) stop();
  };
}

/** Keeps `useOpenOnComputer` current. */
function listen(): () => void {
  let latest = 0;
  /** The repository this phone was left in was looked up in the first list. */
  let settled = false;

  const settle = () => {
    const { repo, repos, leaveRepo } = useWorkspace.getState();
    const { paths } = useOpenOnComputer.getState();
    if (settled || paths === undefined || repos.length === 0 || repo?.provisional) return;
    settled = true;
    // Only now: closed on the computer later, it stays in front of who reads it here.
    if (repo && paths && !paths.some((path) => samePath(path, repo.path))) leaveRepo();
  };
  const take = (answer: Partial<OpenRepos> | null) => {
    latest += 1;
    const paths = Array.isArray(answer?.paths) ? answer.paths : null;
    useOpenOnComputer.setState({ paths });
    settle();
    if (paths) keepOpen(paths);
  };
  const ask = async () => {
    latest += 1;
    const mine = latest;
    try {
      const answer = await fetchOpenRepos();
      if (mine === latest) take(answer);
    } catch (error) {
      // It answers, but not this: an older daemon.
      const silent = useOpenOnComputer.getState().paths === undefined;
      if (mine === latest && silent && error instanceof DaemonError && error.status > 0) take(null);
    }
  };

  void ask();
  const stops = [
    useWorkspace.subscribe(settle),
    subscribe((event: DaemonEvent) => {
      if (event.kind === "open") take(event.payload as Partial<OpenRepos> | null);
    }, "worktrees"),
    subscribe(() => void ask(), "connection"),
    onDaemonChange(() => {
      settled = false;
      useOpenOnComputer.setState({ paths: undefined });
      void ask();
    }),
  ];
  return () => {
    latest += 1;
    for (const stop of stops) stop();
  };
}

/** Mounted once, by the shell. */
export function useOpenReposSync(): void {
  const handheld = useHandheld();
  useEffect(() => (handheld ? listen() : tell()), [handheld]);
}
