/**
 * What the person should know of the setup commands in the workspace on
 * screen, over the top of its stage: one is running, one failed, or the
 * repository has one that must be read and approved before it runs. One that
 * went well says nothing. Agents work on underneath.
 */
import {
  type CSSProperties,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { type Command, useCommands } from "../../app/commands";
import { XIcon } from "../../app/icons/ws";
import { LoaderMark } from "../../app/ui/Loader";
import { useSelectedWorkspace } from "../../app/workspace/store";
import { subscribe } from "../../lib/events";
import type { WorktreeSetup, WorktreeSetupChanged } from "./api";
import {
  announceSetup,
  forgetSetup,
  setupName,
  showSetupOutput,
  startSetup,
  useSetups,
} from "./setups";
import "./setup.css";

/** How long a command has to be on screen before it can be approved. */
const READ_MS = 1000;

/**
 * A command to read and allow. It can be run only once its end has been on
 * screen and it has stood there for a moment: a click meant for something else,
 * or the second of a double click, must not allow a text that just appeared.
 */
function Question({ path, setup, name }: { path: string; setup: WorktreeSetup; name: string }) {
  const { command } = setup;
  const box = useRef<HTMLPreElement>(null);
  const hintId = useId();
  const [busy, setBusy] = useState(false);
  // The command each is true of: another one starts over.
  const [readable, setReadable] = useState<string | null>(null);
  const [ended, setEnded] = useState<string | null>(null);

  const look = useCallback(() => {
    const it = box.current;
    if (it && it.clientHeight > 0 && it.scrollTop + it.clientHeight >= it.scrollHeight - 2) {
      setEnded(command);
    }
  }, [command]);

  useLayoutEffect(() => {
    const it = box.current;
    if (!it) return;
    it.scrollTop = 0;
    look();
    // It may be drawn later, or have more room then.
    const observer = new ResizeObserver(look);
    observer.observe(it);
    return () => observer.disconnect();
  }, [look]);

  useEffect(() => {
    const timer = setTimeout(() => setReadable(command), READ_MS);
    return () => clearTimeout(timer);
  }, [command]);

  const lines = command.replace(/\n+$/, "").split("\n").length;
  const read = ended === command;
  const ready = !busy && read && readable === command;
  const run = async () => {
    if (!ready) return;
    setBusy(true);
    await startSetup(path, command);
    setBusy(false);
  };

  const theirs = setup.source === "repository";
  return (
    <section className="su-notice su-ask" aria-label={`Setup of ${name}`}>
      <p className="su-title">
        {theirs
          ? `This repository wants to run a command to set up ${name}`
          : `Run your setup command in ${name}?`}
      </p>
      <p className="su-hint">
        {theirs
          ? "It comes from the file .worktreesetup and can do anything you can. The files it runs are not checked. Run it only if you trust them. You are asked again if its text changes."
          : "The files it runs are not checked."}
        {setup.credited
          ? " An agent seems to have made this worktree. That can be wrong, so you are asked each time."
          : null}
      </p>
      <pre
        ref={box}
        className="su-command"
        // About as many as it takes when wrapped: a short command needs no high box.
        style={{ "--lines": Math.max(lines, Math.ceil(command.length / 40)) } as CSSProperties}
        // biome-ignore lint/a11y/noNoninteractiveTabindex: a scrolling region needs the focus.
        tabIndex={0}
        onScroll={look}
      >
        {command}
      </pre>
      <p className="su-hint" id={hintId}>
        {lines === 1 ? "1 line" : `${lines} lines`}
        {read ? null : ". Scroll to the end to run it."}
      </p>
      <div className="su-actions">
        {/* Not `disabled`, which would take the focus away. */}
        <button
          type="button"
          className="ws-btn ws-btn-primary"
          aria-disabled={!ready}
          aria-describedby={hintId}
          onClick={() => void run()}
        >
          {theirs ? "Approve and run" : "Run"}
        </button>
        <button type="button" className="ws-btn" onClick={() => void forgetSetup(path)}>
          Not now
        </button>
      </div>
    </section>
  );
}

function Notice({ path, setup }: { path: string; setup: WorktreeSetup }) {
  const name = setupName(path);
  const output = setup.terminal_id ? (
    <button type="button" className="ws-btn" onClick={() => void showSetupOutput(path, setup)}>
      Show output
    </button>
  ) : null;

  if (setup.state === "waiting") return <Question path={path} setup={setup} name={name} />;
  const running = setup.state === "running";
  const how =
    setup.error ?? (setup.exit_code === null ? "it was stopped" : `exit code ${setup.exit_code}`);
  return (
    <section className="su-notice su-line" aria-label={`Setup of ${name}`} data-state={setup.state}>
      {running ? <LoaderMark /> : null}
      <span className="su-text" role="status">
        <span className="su-name" title={name}>
          {running ? `Setting up ${name}…` : `Setup failed in ${name}:`}
        </span>
        {running ? null : (
          <>
            {" "}
            <span className="su-how">{how}</span>
          </>
        )}
      </span>
      <div className="su-buttons">
        {output}
        {running ? null : (
          <>
            <button type="button" className="ws-btn" onClick={() => void startSetup(path)}>
              Run again
            </button>
            <button
              type="button"
              className="ws-iconbtn"
              aria-label="Dismiss"
              title="Dismiss"
              onClick={() => void forgetSetup(path)}
            >
              <XIcon size={12} />
            </button>
          </>
        )}
      </div>
    </section>
  );
}

export function SetupBackground() {
  const workspace = useSelectedWorkspace();
  const setups = useSetups();

  useEffect(
    () =>
      subscribe((event) => {
        if (event.kind === "setup") {
          announceSetup(event.payload as Partial<WorktreeSetupChanged> | null);
        }
      }, "worktrees"),
    [],
  );

  const path = workspace && !workspace.main && !workspace.draft ? workspace.path : null;
  const commands: Command[] = [
    {
      id: "worktrees.setup",
      title: "Run worktree setup",
      group: "Worktrees",
      keywords: ["install", "script", "again", "prepare"],
      enabled: path !== null && setups[path]?.state !== "running",
      run: () => {
        if (path !== null) void startSetup(path);
      },
    },
  ];
  useCommands(commands);

  const shown = (workspace?.worktrees ?? []).flatMap((worktree) => {
    const setup = setups[worktree.path];
    return setup && setup.state !== "done" ? [{ path: worktree.path, setup }] : [];
  });
  const stage = document.querySelector(".shell-main");
  if (shown.length === 0 || !stage) return null;
  return createPortal(
    <div className="su-layer">
      {shown.map((each) => (
        <Notice key={each.path} {...each} />
      ))}
    </div>,
    stage,
  );
}
