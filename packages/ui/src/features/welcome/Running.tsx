/**
 * What the daemon is busy with, on a phone with no repository open: the
 * agents that wait for an answer (the bell's own rows), the ones at work, the
 * ones that are done, and the repositories. Each agent leads
 * to its chat, or to its terminal, and shows its repository on the way.
 * A phone lists what is open on the computer and opens nothing itself
 * (app/workspace/openRepos.ts).
 *
 * Reads what the bell keeps current anyway (features/attention).
 */
import { type ReactNode, useEffect, useId, useMemo, useState } from "react";
import { useListedRepos, useOpenOnComputer } from "../../app/workspace/openRepos";
import {
  describeWorktree,
  homeOf,
  isWorkspace,
  type RepoRef,
  useWorkspace,
} from "../../app/workspace/store";
import { useHandheld } from "../../lib/touch";
import { AgentLogo } from "../agents/AgentLogo";
import type { ChatSession } from "../agents/chat";
import { chatTitle } from "../agents/history";
import { chatAlive } from "../agents/housekeeping";
import { type Session, sessionState } from "../agents/types";
import { AttentionRows, goToAgent, placeOf } from "../attention/AttentionList";
import { ago, attentionItems, harnessName, useAttention } from "../attention/store";
import { Machines, useMachineName } from "../mobile/Machines";
import { Logo } from "./Logo";
import "../attention/attention.css";

/** How many finished agents show before "Show more". */
const FINISHED_SHOWN = 5;

export interface RunningAgent {
  id: string;
  kind: "chat" | "terminal";
  /** Provider id. */
  provider: string;
  title: string;
  /** The worktree it belongs in. */
  home: string;
  status: "working" | "done" | "failed";
  /** Working: when it started. Else: when it last did something. */
  at: number;
}

/**
 * The agents of now that do not wait for a person, newest first. A chat whose
 * agent has ended is history, as in the Environment tray. Pure.
 */
export function runningAgents(chats: ChatSession[], sessions: Session[]): RunningAgent[] {
  const waiting = new Set(attentionItems(chats, sessions).map((item) => item.sessionId));
  const agents: RunningAgent[] = [];
  for (const chat of chats) {
    const working = chat.status === "working";
    if (waiting.has(chat.id) || !(working || chatAlive(chat))) continue;
    agents.push({
      id: chat.id,
      kind: "chat",
      provider: chat.provider,
      title: chat.title,
      home: homeOf(chat),
      status: working ? "working" : chat.status === "failed" ? "failed" : "done",
      at: working ? chat.started_at_ms : chat.updated_at_ms,
    });
  }
  for (const session of sessions) {
    if (session.status !== "running" || waiting.has(session.id)) continue;
    const state = sessionState(session);
    const working = state === "working";
    agents.push({
      id: session.id,
      kind: "terminal",
      provider: session.provider,
      title: session.title,
      home: homeOf(session),
      status: working ? "working" : state === "failed" ? "failed" : "done",
      at: working ? session.started_at_ms : (session.report?.at_ms ?? session.started_at_ms),
    });
  }
  return agents.sort((a, b) => b.at - a.at || a.id.localeCompare(b.id));
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  const id = useId();
  return (
    <section className="wl-section" aria-labelledby={id}>
      <h2 className="wl-heading" id={id}>
        {title}
      </h2>
      {children}
    </section>
  );
}

function Agent({ agent, now }: { agent: RunningAgent; now: number }) {
  const names = useAttention((state) => state.names);
  const harness = harnessName(agent.provider, names);
  const what = [
    agent.kind === "terminal" ? "in a terminal" : "",
    agent.status === "failed" ? "failed" : "",
  ]
    .filter(Boolean)
    .join(", ");
  const title = chatTitle(agent, harness);
  return (
    <div className="at-item wl-agent" data-status={agent.status}>
      <button
        type="button"
        className="at-body"
        onClick={() =>
          goToAgent({
            sessionId: agent.id,
            home: agent.home,
            provider: agent.provider,
            ...(agent.kind === "terminal" ? { terminal: true as const } : {}),
          })
        }
      >
        <span className="at-dot" aria-hidden="true" />
        <AgentLogo name={harness} />
        <span className="at-text">
          <span className="at-title">{title ?? harness}</span>
          {title !== null || what ? (
            <span className="at-what">{[title && harness, what].filter(Boolean).join(" ")}</span>
          ) : null}
          <span className="at-where">
            {placeOf(agent.home)} · {ago(agent.at, now)}
          </span>
        </span>
      </button>
    </div>
  );
}

/** `children` (the welcome screen as elsewhere) while there is nothing to list; a phone says so. */
export function Running({
  shown,
  onOpen,
  children,
}: {
  /** The welcome screen is on screen: only then do the times need to keep up. */
  shown: boolean;
  /** "Open a repository" was pressed. */
  onOpen: () => void;
  children: ReactNode;
}) {
  const chats = useAttention((state) => state.chats);
  const sessions = useAttention((state) => state.sessions);
  const handheld = useHandheld();
  const machine = useMachineName();
  const known = useWorkspace((state) => state.repos);
  const repos = useListedRepos();
  const heard = useOpenOnComputer((state) => state.paths !== undefined);
  const openRepo = useWorkspace((state) => state.openRepo);
  const [all, setAll] = useState(false);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (!shown) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, [shown]);

  const waiting = useMemo(() => attentionItems(chats, sessions), [chats, sessions]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: `isWorkspace` reads what came with `known`
  const agents = useMemo(
    // One in a folder that is no workspace has nowhere to be shown.
    () =>
      runningAgents(chats, sessions).filter(
        (agent) =>
          isWorkspace(agent.home) &&
          repos.some((repo) => repo.path === describeWorktree(agent.home)?.repo.path),
      ),
    [chats, sessions, repos, known],
  );
  const working = agents.filter((agent) => agent.status === "working");
  const finished = agents.filter((agent) => agent.status !== "working");
  const more = all ? 0 : finished.length - FINISHED_SHOWN;

  if (!handheld && waiting.length + agents.length + repos.length === 0) return children;
  return (
    <section className="wl-running" aria-label="Welcome">
      {waiting.length > 0 ? (
        <Section title="Needs your attention">
          <AttentionRows items={waiting} open={shown} onGo={() => {}} onAnswered={() => {}} />
        </Section>
      ) : null}
      {working.length > 0 ? (
        <Section title="Working">
          {working.map((agent) => (
            <Agent key={agent.id} agent={agent} now={now} />
          ))}
        </Section>
      ) : null}
      {finished.length > 0 ? (
        <Section title="Finished">
          {(more > 0 ? finished.slice(0, FINISHED_SHOWN) : finished).map((agent) => (
            <Agent key={agent.id} agent={agent} now={now} />
          ))}
          {more > 0 ? (
            <button type="button" className="wl-more" onClick={() => setAll(true)}>
              Show {more} more
            </button>
          ) : null}
        </Section>
      ) : null}
      {repos.length > 0 ? (
        <Section title={handheld ? `Open on ${machine}` : "Repositories"}>
          <Repositories repos={repos} onPick={openRepo} />
        </Section>
      ) : null}
      {handheld && heard && repos.length === 0 ? (
        <div className="wl-nothing">
          <h2 className="wl-nothing-title">Nothing is open on {machine}</h2>
          <p className="wl-hint">
            Open a repository in Workspace on that computer, and it appears here.
          </p>
          <Logo />
        </div>
      ) : null}
      {handheld ? (
        <Machines />
      ) : (
        <button type="button" className="wl-more" onClick={onOpen}>
          Open a repository
        </button>
      )}
    </section>
  );
}

export function Repositories({
  repos,
  onPick,
}: {
  repos: RepoRef[];
  onPick: (repoId: string) => void;
}) {
  return (
    <ul className="wl-repos" aria-label="Repositories">
      {repos.map((repo) => (
        <li key={repo.id}>
          <button type="button" className="wl-repo" onClick={() => onPick(repo.id)}>
            <span className="wl-repo-name">{repo.name}</span>
            <span className="wl-repo-path">{repo.path}</span>
          </button>
        </li>
      ))}
    </ul>
  );
}
