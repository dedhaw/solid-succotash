/**
 * The top bar's centre: "Workspace" with no repository; otherwise the open
 * repository's name with a menu to switch, and "/ branch" beside it while the
 * sidebar is closed. The menu lists the open repositories, the one on screen
 * ticked. "Close repository" takes that one off the list and goes to the open
 * one used before it, else the welcome screen. The daemon still knows a closed
 * one: typing part of its name in the path field finds it. A narrow window,
 * where nothing says so, lists those too. A phone lists what is open on the
 * computer, and can neither open nor close one there: "All repositories" goes
 * back to the start screen.
 * Settings has the bar's centre to itself: both are away while it is open.
 *
 * Label and switcher are both always in the DOM (the hidden one inert), so
 * they cross-slide when a repository opens or closes; the menu stays mounted
 * for a moment after it closes so that it animates out too.
 */
import { ChevronLeft, FolderOpen } from "lucide-react";
import {
  type FormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import { formatShortcut, isComposing, withKeys } from "../../app/commands";
import { useCover } from "../../app/covers";
import { CheckIcon, UpDownIcon, XIcon } from "../../app/icons/ws";
import { useDismiss } from "../../app/shell/useDismiss";
import { useShell } from "../../app/store";
import { useListedRepos } from "../../app/workspace/openRepos";
import {
  type RepoRef,
  samePath,
  selectSidebarShown,
  useSelectedWorkspace,
  useWorkspace,
} from "../../app/workspace/store";
import { askForRepository, openRepoByPath, useRepoPrompt } from "../../app/workspace/sync";
import { canPickFolder } from "../../lib/native";
import { useHandheld } from "../../lib/touch";
import { useNarrow } from "../mobile/drawer";
import "./topbar.css";
import { Loader } from "../../app/ui/Loader";

/** The menu's close animation (`--fast`). */
export const MENU_LEAVE_MS = 160;
/** Half of the branch name's swap: the old name fades out, then the new one in. */
export const BRANCH_SWAP_MS = 150;

function reducedMotion(): boolean {
  return (
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

/** True while `open`, and for `ms` after it turns false: time to animate out. */
function useLinger(open: boolean, ms: number): boolean {
  const [present, setPresent] = useState(open);
  useEffect(() => {
    if (open) {
      setPresent(true);
      return;
    }
    if (reducedMotion()) {
      setPresent(false);
      return;
    }
    const timer = setTimeout(() => setPresent(false), ms);
    return () => clearTimeout(timer);
  }, [open, ms]);
  return open || present;
}

/** The last non-null value: what a region keeps showing while it fades out. */
function useLast<T>(value: T | null): T | null {
  const last = useRef<T | null>(value);
  if (value !== null) last.current = value;
  return last.current;
}

/**
 * The branch name to draw. A change while it is on screen fades the old name
 * out, then the new one in; hidden, it just changes.
 */
function useBranchSwap(branch: string | null, visible: boolean) {
  const [shown, setShown] = useState(branch);
  const [swapping, setSwapping] = useState(false);
  const wasVisible = useRef(visible);

  useEffect(() => {
    const was = wasVisible.current;
    wasVisible.current = visible;
    if (branch === null || branch === shown) {
      setSwapping(false);
      return;
    }
    if (!was || !visible || reducedMotion()) {
      setShown(branch);
      setSwapping(false);
      return;
    }
    setSwapping(true);
    const timer = setTimeout(() => {
      setShown(branch);
      setSwapping(false);
    }, BRANCH_SWAP_MS);
    return () => clearTimeout(timer);
  }, [branch, visible, shown]);

  return { name: shown ?? branch ?? "", swapping };
}

/** How many closed repositories the path field offers at once. */
const FOUND_MAX = 5;

/**
 * A path field that registers and opens a repository on the daemon's machine.
 * Repositories the daemon knows that are not open (`closed`) are offered once
 * what is typed is part of their name or path.
 */
function OpenByPath({ closed, onOpened }: { closed: RepoRef[]; onOpened: () => void }) {
  const openRepo = useWorkspace((state) => state.openRepo);
  const [path, setPath] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const errorId = useId();
  const typed = path.trim().toLowerCase();
  const found = typed
    ? closed
        .filter((repo) => `${repo.name}\n${repo.path}`.toLowerCase().includes(typed))
        .slice(0, FOUND_MAX)
    : [];

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const wanted = path.trim();
    if (!wanted || busy) return;
    setBusy(true);
    setError(null);
    try {
      await openRepoByPath(wanted);
      onOpened();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Could not open that repository.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <form className="tb-path" onSubmit={submit}>
      <input
        value={path}
        onChange={(event) => setPath(event.target.value)}
        placeholder="/path/to/repository"
        aria-label="Path of the repository to open"
        aria-describedby={error ? errorId : undefined}
        aria-invalid={error ? true : undefined}
        spellCheck={false}
        autoCapitalize="off"
        autoCorrect="off"
      />
      {found.map((repo) => (
        <button
          key={repo.id}
          type="button"
          role="menuitem"
          className="ws-menu-item tb-repo-item"
          onClick={() => {
            onOpened();
            openRepo(repo.id);
          }}
        >
          <RepoText repo={repo} />
        </button>
      ))}
      {busy ? <Loader size="inline" label="Opening…" className="tb-path-busy" /> : null}
      {error ? (
        <p className="tb-path-error" id={errorId} role="alert">
          {error}
        </p>
      ) : null}
    </form>
  );
}

function RepoText({ repo }: { repo: RepoRef }) {
  return (
    <span className="tb-repo-text">
      <span className="tb-repo-name">{repo.name}</span>
      <span className="tb-repo-path ws-mono">{repo.path}</span>
    </span>
  );
}

interface MenuProps {
  repo: RepoRef;
  /** Every repository the daemon knows, open or not. */
  repos: RepoRef[];
  open: boolean;
  /** Put the keyboard in the path field (Mod+O) instead of on the open repository. */
  wantPath: boolean;
  close: () => void;
}

function RepoMenu({ repo, repos, open, wantPath, close }: MenuProps) {
  const openRepo = useWorkspace((state) => state.openRepo);
  const closeRepo = useWorkspace((state) => state.closeRepo);
  const leaveRepo = useWorkspace((state) => state.leaveRepo);
  const openRepos = useWorkspace((state) => state.openRepos);
  const menu = useRef<HTMLDivElement>(null);
  const picker = canPickFolder();
  const isOpen = (candidate: RepoRef) =>
    candidate.id === repo.id || openRepos.some((path) => samePath(path, candidate.path));
  const closed = repos.filter((candidate) => !isOpen(candidate));
  const narrow = useNarrow();
  const handheld = useHandheld();
  const onComputer = useListedRepos();
  const listed = handheld
    ? // The one on screen may have been closed there since.
      [...(onComputer.some(({ id }) => id === repo.id) ? [] : [repo]), ...onComputer]
    : [...repos.filter(isOpen), ...(narrow ? closed : [])];

  useCover("menu", open, menu);
  // Opening puts the keyboard in the menu: on the path field when that was
  // asked for, else on the open repository's row.
  useEffect(() => {
    if (!open) return;
    const root = menu.current;
    if (!root) return;
    const target =
      (wantPath ? root.querySelector<HTMLElement>("input") : null) ??
      root.querySelector<HTMLElement>('[aria-checked="true"]') ??
      root.querySelector<HTMLElement>("button, input");
    target?.focus({ preventScroll: true });
  }, [open, wantPath]);

  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const root = menu.current;
    if (!root || isComposing(event)) return;
    if (event.key === "Tab") {
      // A menu is one stop: Tab leaves it.
      close();
      return;
    }
    const stops = [...root.querySelectorAll<HTMLElement>("button, input")];
    const at = stops.indexOf(document.activeElement as HTMLElement);
    let next: number;
    if (event.key === "ArrowDown") next = at === -1 ? 0 : (at + 1) % stops.length;
    else if (event.key === "ArrowUp") next = at <= 0 ? stops.length - 1 : at - 1;
    else if (event.key === "Home" && !(event.target instanceof HTMLInputElement)) next = 0;
    else if (event.key === "End" && !(event.target instanceof HTMLInputElement))
      next = stops.length - 1;
    else return;
    event.preventDefault();
    stops[next]?.focus({ preventScroll: true });
  };

  return (
    <div
      ref={menu}
      className={open ? "ws-menu tb-menu tb-repo-menu" : "ws-menu tb-menu tb-repo-menu tb-closing"}
      role="menu"
      aria-label="Repositories"
      aria-hidden={!open}
      inert={!open}
      onKeyDown={onKeyDown}
    >
      <div className="tb-repo-list">
        {listed.map((candidate) => (
          <button
            key={candidate.id}
            type="button"
            role="menuitemradio"
            aria-checked={candidate.id === repo.id}
            className="ws-menu-item tb-repo-item"
            onClick={() => {
              close();
              openRepo(candidate.id);
            }}
          >
            <RepoText repo={candidate} />
            <span className="tb-check">
              {candidate.id === repo.id ? <CheckIcon size={14} /> : null}
            </span>
          </button>
        ))}
      </div>
      {repos.length > 0 ? <div className="tb-divider" /> : null}
      {handheld ? null : picker ? (
        <button
          type="button"
          role="menuitem"
          className="ws-menu-item"
          onClick={() => {
            close();
            void askForRepository();
          }}
        >
          <FolderOpen size={14} strokeWidth={1.6} aria-hidden="true" />
          <span>Open a repository…</span>
          <span className="tb-key" aria-hidden="true">
            {formatShortcut("Mod+O")}
          </span>
        </button>
      ) : (
        <OpenByPath closed={narrow ? [] : closed} onOpened={() => close()} />
      )}
      <button
        type="button"
        role="menuitem"
        className="ws-menu-item"
        onClick={() => {
          close();
          if (handheld) leaveRepo();
          else closeRepo();
        }}
      >
        {handheld ? <ChevronLeft size={14} aria-hidden="true" /> : <XIcon size={14} />}
        <span>{handheld ? "All repositories" : "Close repository"}</span>
      </button>
    </div>
  );
}

export function RepoSwitcher() {
  const repo = useWorkspace((state) => state.repo);
  const repos = useWorkspace((state) => state.repos);
  const sidebarShown = useWorkspace(selectSidebarShown);
  const workspace = useSelectedWorkspace();
  const prompt = useRepoPrompt((state) => state.open);
  const setPrompt = useRepoPrompt((state) => state.setOpen);
  const inSettings = useShell((state) => state.settings !== null);
  const [menu, setMenu] = useState(false);
  const wrap = useRef<HTMLDivElement>(null);

  // Mod+O with a repository open and no folder dialog: the menu, with its path field.
  const open = repo !== null && !inSettings && (menu || prompt);
  const close = () => {
    setMenu(false);
    setPrompt(false);
  };
  // Settings opened by key over the menu: closed for good, not just for now.
  // With no repository the prompt is the welcome screen's, which keeps it.
  useEffect(() => {
    if (!inSettings) return;
    setMenu(false);
    if (useWorkspace.getState().repo) setPrompt(false);
  }, [inSettings, setPrompt]);
  useDismiss(open, close, wrap);
  const menuPresent = useLinger(open, MENU_LEAVE_MS);

  // Everything keeps its last content while the bar fades back to the label.
  const drawn = useLast(repo);
  const drawnRepos = useLast(repo ? repos : null) ?? repos;
  const branchOn = repo !== null && !sidebarShown && workspace !== null;
  const branch = useBranchSwap(repo ? (workspace?.branch ?? null) : null, branchOn);

  return (
    <>
      <span className="tb-label" aria-hidden={repo !== null || inSettings}>
        Workspace
      </span>
      <div
        className="tb-anchor tb-switch-wrap"
        ref={wrap}
        aria-hidden={repo === null || inSettings}
        inert={repo === null || inSettings}
      >
        <button
          type="button"
          className="tb-switch"
          aria-label="Switch repository"
          aria-haspopup="menu"
          aria-expanded={open}
          title={withKeys("Switch repository", "Mod+O")}
          data-command="repo.open"
          onClick={() => (open ? close() : setMenu(true))}
          onKeyDown={(event) => {
            if (event.key !== "ArrowDown" || open) return;
            event.preventDefault();
            setMenu(true);
          }}
        >
          <span className="tb-switch-name">{drawn?.name}</span>
          <UpDownIcon size={13} />
        </button>
        <span
          className={branchOn ? "tb-branch ws-mono tb-on" : "tb-branch ws-mono"}
          aria-hidden={!branchOn}
        >
          <span className="tb-branch-slash" aria-hidden="true">
            /
          </span>
          <span className={branch.swapping ? "tb-branch-name tb-swap" : "tb-branch-name"}>
            {branch.name}
          </span>
        </span>
        {menuPresent && drawn ? (
          <RepoMenu repo={drawn} repos={drawnRepos} open={open} wantPath={prompt} close={close} />
        ) : null}
      </div>
    </>
  );
}
