/** Fills the main area until a worktree is selected: open a repository, or pick one up. */
import {
  ArrowRightIcon,
  CaretRightIcon,
  DesktopTowerIcon,
  FolderOpenIcon,
  GitBranchIcon,
  TerminalWindowIcon,
} from "@phosphor-icons/react";
import { MotionConfig, motion } from "motion/react";
import { type FormEvent, useCallback, useEffect, useId, useRef, useState } from "react";
import { addRepo, listWorktrees, type RepoWorktrees } from "../features/worktrees/api";
import { onDaemonChange } from "../lib/daemon";
import { subscribe } from "../lib/events";
import { useShell } from "./store";
import "./welcome.css";

const rise = {
  hidden: { opacity: 0, y: 12 },
  shown: { opacity: 1, y: 0, transition: { type: "spring" as const, stiffness: 260, damping: 26 } },
};

/** The worktree to land in when a repository is opened: its main checkout if it has one. */
function landingPath(entry: RepoWorktrees): string | null {
  const usable = entry.worktrees.filter((worktree) => !worktree.bare && !worktree.prunable);
  return (usable.find((worktree) => worktree.main) ?? usable[0])?.path ?? null;
}

function Hero() {
  return (
    <div className="welcome-hero" aria-hidden="true">
      <motion.div
        className="welcome-glow"
        animate={{ scale: [1, 1.12, 1], opacity: [0.55, 0.8, 0.55] }}
        transition={{ duration: 6, repeat: Number.POSITIVE_INFINITY, ease: "easeInOut" }}
      />
      <motion.div
        className="welcome-orbit"
        animate={{ rotate: 360 }}
        transition={{ duration: 22, repeat: Number.POSITIVE_INFINITY, ease: "linear" }}
      >
        <span className="welcome-dot welcome-dot-a" />
        <span className="welcome-dot welcome-dot-b" />
        <span className="welcome-dot welcome-dot-c" />
      </motion.div>
      <motion.div
        className="welcome-mark"
        animate={{ y: [0, -5, 0] }}
        transition={{ duration: 5, repeat: Number.POSITIVE_INFINITY, ease: "easeInOut" }}
      >
        <GitBranchIcon size={34} weight="duotone" />
      </motion.div>
    </div>
  );
}

export function Welcome() {
  const daemonStatus = useShell((state) => state.daemonStatus);
  const setActiveWorktree = useShell((state) => state.setActiveWorktree);
  const setActiveMain = useShell((state) => state.setActiveMain);
  const dismissWelcome = useShell((state) => state.dismissWelcome);
  const openSettings = useShell((state) => state.openSettings);

  const [repos, setRepos] = useState<RepoWorktrees[]>([]);
  const [path, setPath] = useState("");
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const latest = useRef(0);
  const pathId = useId();
  const errorId = useId();

  const load = useCallback(async (): Promise<RepoWorktrees[]> => {
    const request = ++latest.current;
    try {
      const next = await listWorktrees();
      const list = Array.isArray(next) ? next : [];
      if (request === latest.current) setRepos(list);
      return list;
    } catch {
      // The status in the top bar already says when the daemon is unreachable.
      return [];
    }
  }, []);

  useEffect(() => {
    if (daemonStatus === "offline") return;
    load();
  }, [daemonStatus, load]);

  useEffect(() => {
    const stops = [
      subscribe(() => load(), "worktrees"),
      onDaemonChange(() => {
        setRepos([]);
        load();
      }),
    ];
    return () => {
      latest.current++;
      for (const stop of stops) stop();
    };
  }, [load]);

  const open = async (event: FormEvent) => {
    event.preventDefault();
    const wanted = path.trim();
    if (!wanted || adding) return;
    setAdding(true);
    setError(null);
    try {
      const repo = await addRepo(wanted);
      setPath("");
      const entry = (await load()).find((candidate) => candidate.repo.id === repo.id);
      const landing = entry ? landingPath(entry) : null;
      if (landing) setActiveWorktree(landing);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Could not open that repository.");
    } finally {
      setAdding(false);
    }
  };

  return (
    <MotionConfig reducedMotion="user">
      <motion.section
        className="welcome"
        aria-labelledby="welcome-title"
        initial="hidden"
        animate="shown"
        transition={{ staggerChildren: 0.06 }}
      >
        <motion.div variants={rise}>
          <Hero />
        </motion.div>

        <motion.div className="welcome-intro" variants={rise}>
          <h1 id="welcome-title">Welcome to Workspace</h1>
          <p>
            Run coding agents across git worktrees, with an editor, terminal and browser beside each
            one.
          </p>
        </motion.div>

        <motion.form className="welcome-open" variants={rise} onSubmit={open}>
          <FolderOpenIcon size={22} weight="duotone" aria-hidden="true" />
          <label className="sr-only" htmlFor={pathId}>
            Path of the repository to open
          </label>
          <input
            id={pathId}
            value={path}
            onChange={(event) => setPath(event.target.value)}
            placeholder="/path/to/repository"
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
            aria-describedby={error ? errorId : undefined}
            aria-invalid={error ? true : undefined}
          />
          <motion.button
            type="submit"
            className="welcome-primary"
            disabled={!path.trim() || adding}
            whileTap={{ scale: 0.96 }}
          >
            {adding ? "Opening" : "Open repository"}
            <ArrowRightIcon size={16} weight="bold" aria-hidden="true" />
          </motion.button>
        </motion.form>
        {error ? (
          <p className="welcome-error" id={errorId} role="alert">
            {error}
          </p>
        ) : (
          <motion.p className="welcome-hint" variants={rise}>
            The path is on the machine this window is connected to.
          </motion.p>
        )}

        {repos.length > 0 ? (
          <motion.div className="welcome-group" variants={rise}>
            <h2>Your repositories</h2>
            <ul className="welcome-repos">
              {repos.map((entry) => {
                const landing = landingPath(entry);
                const count = entry.worktrees.length;
                return (
                  <li key={entry.repo.id}>
                    <motion.button
                      type="button"
                      className="welcome-repo"
                      disabled={!landing}
                      onClick={() => landing && setActiveWorktree(landing)}
                      whileHover={{ y: -2 }}
                      whileTap={{ scale: 0.98 }}
                    >
                      <span className="welcome-tile">
                        <GitBranchIcon size={20} weight="duotone" aria-hidden="true" />
                      </span>
                      <span className="welcome-repo-text">
                        <strong className="welcome-name">{entry.repo.name}</strong>
                        <span className="welcome-detail">{entry.error ?? entry.repo.path}</span>
                      </span>
                      <span className="welcome-count">
                        {count} {count === 1 ? "worktree" : "worktrees"}
                      </span>
                      <CaretRightIcon size={16} weight="bold" aria-hidden="true" />
                    </motion.button>
                  </li>
                );
              })}
            </ul>
          </motion.div>
        ) : null}

        <motion.div className="welcome-actions" variants={rise}>
          <motion.button
            type="button"
            className="welcome-action"
            onClick={() => openSettings("network")}
            whileHover={{ y: -2 }}
            whileTap={{ scale: 0.98 }}
          >
            <span className="welcome-tile">
              <DesktopTowerIcon size={20} weight="duotone" aria-hidden="true" />
            </span>
            <span className="welcome-repo-text">
              <strong className="welcome-name">Connect to another machine</strong>
              <span className="welcome-detail">Use a server or another Mac</span>
            </span>
          </motion.button>
          <motion.button
            type="button"
            className="welcome-action"
            onClick={() => {
              setActiveMain("terminal");
              dismissWelcome();
            }}
            whileHover={{ y: -2 }}
            whileTap={{ scale: 0.98 }}
          >
            <span className="welcome-tile">
              <TerminalWindowIcon size={20} weight="duotone" aria-hidden="true" />
            </span>
            <span className="welcome-repo-text">
              <strong className="welcome-name">Skip to a terminal</strong>
              <span className="welcome-detail">In your home folder, no repository</span>
            </span>
          </motion.button>
        </motion.div>
      </motion.section>
    </MotionConfig>
  );
}
