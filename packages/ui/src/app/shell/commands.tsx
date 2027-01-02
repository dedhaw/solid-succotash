/** Commands that belong to the shell itself: the palette, the repository, workspaces, tabs, layouts, settings. */
import { isNarrow, useDrawerStore, useNarrow } from "../../features/mobile/drawer";
import { isOffered } from "../../features/offered";
import { useFeaturesIn } from "../../features/registry";
import { tabKinds } from "../../features/tabKinds";
import { canPickFolder } from "../../lib/native";
import { useHandheld } from "../../lib/touch";
import { COMMANDS_PREFIX, type Command, isMac, useCommandStore, useCommands } from "../commands";
import { useShell } from "../store";
import {
  focusedPane,
  focusedTab,
  LAYOUT_IDS,
  LAYOUT_LABELS,
  type TabKind,
} from "../workspace/model";
import { useListedRepos } from "../workspace/openRepos";
import { selectCanReopen, selectSolo, useWorkspace } from "../workspace/store";
import { askForRepository } from "../workspace/sync";
import { startRename } from "./rename";
import { useTray } from "./useTray";
import { useTrayFits } from "./useTrayFits";

/**
 * Kinds whose feature has a "close the tab in front" command of its own on
 * `Mod+W` ("Close terminal", "Close file", "Close browser tab"). For every
 * other kind the key belongs to "Close this tab".
 */
const OWN_CLOSE_KEY: TabKind[] = ["term", "editor", "browser"];

/** Keys that show a kind's tab. The terminal has VS Code's. */
const SHOW_KEYS: Partial<Record<TabKind, string[]>> = { term: ["Mod+J", "Ctrl+`"] };

/**
 * Lets go of the keyboard when it is inside a pane, so the view that comes to
 * the front can take it: views leave it alone while someone types elsewhere.
 */
function releaseFocus(): void {
  const active = document.activeElement;
  if (active instanceof HTMLElement && active.closest("[data-pane]")) active.blur();
}

export function ShellCommands() {
  const tray = useTray();
  // No room for panes side by side: a layout that has them can only be undone.
  const narrow = useNarrow();
  const settings = useFeaturesIn("settings");
  const repo = useWorkspace((state) => state.repo);
  const handheld = useHandheld();
  const listed = useListedRepos();
  const workspaces = useWorkspace((state) => state.workspaces);
  const workspaceId = useWorkspace((state) => state.workspaceId);
  const layout = useWorkspace((state) => state.layout);
  // The welcome screen covers the panes: nothing on them answers a key.
  const onStage = useShell((state) => state.activeWorktree !== null || state.welcomeDismissed);
  const frontKind = useWorkspace((state) => focusedTab(state)?.kind);
  const tabsInPane = useWorkspace((state) => focusedPane(state)?.tabs.length ?? 0);
  const paneCount = useWorkspace((state) => state.panes.length);
  const tabCount = useWorkspace((state) =>
    state.panes.reduce((sum, pane) => sum + pane.tabs.length, 0),
  );
  // As one string, so the selector stays stable.
  const openKinds = useWorkspace((state) =>
    state.panes.flatMap((pane) => pane.tabs.map((tab) => tab.kind)).join(" "),
  );
  const canReopen = useWorkspace(selectCanReopen);
  // A name is typed in the tab strip, or in the sidebar when the pane is alone.
  const canRename = useWorkspace(
    (state) => focusedTab(state) !== undefined && (!selectSolo(state) || state.repo !== null),
  );
  const frontNamed = useWorkspace((state) => Boolean(focusedTab(state)?.name));
  const trayFits = useTrayFits();
  // Settings covers the sidebar and the tray: their commands would change
  // them unseen, for the person to find on the way out.
  const inSettings = useShell((state) => state.settings !== null);

  // `Mod+W`. Outside a Mac that is Control+W, which deletes a word in a shell:
  // written with `Ctrl` there, the key is left to a terminal that has the focus.
  const closeKey = isMac() ? "Mod+W" : "Ctrl+W";

  const commands: Command[] = [
    {
      id: "palette.open",
      title: "Show all commands",
      group: "Workspace",
      // Mod+Shift+P as in VS Code; Mod+K is the older key and stays.
      shortcut: ["Mod+Shift+P", "Mod+K"],
      over: ["settings", "palette"],
      keywords: ["command palette", "search"],
      run: () => {
        // From another mode (files, search) the keys switch to the commands.
        const { paletteOpen, paletteText, setPaletteOpen } = useCommandStore.getState();
        setPaletteOpen(!(paletteOpen && paletteText === COMMANDS_PREFIX));
      },
    },
    {
      id: "repo.open",
      title: "Open a repository",
      group: "Workspace",
      shortcut: "Mod+O",
      over: ["settings"],
      keywords: ["add", "repo", "folder", "project", "switch"],
      enabled: !handheld,
      run: () => {
        // The path is typed on the welcome screen or in the switcher's menu: behind Settings.
        if (!canPickFolder()) useShell.getState().closeSettings();
        return askForRepository();
      },
    },
    ...listed
      .filter((candidate) => candidate.id !== repo?.id)
      .map(
        (candidate): Command => ({
          id: `repo.open.${candidate.id}`,
          title: `Open repository: ${candidate.name}`,
          group: "Workspace",
          keywords: ["switch", "repo", candidate.path],
          run: () => useWorkspace.getState().openRepo(candidate.id),
        }),
      ),
    {
      id: "shell.welcome",
      title: handheld ? "All repositories" : "Close the repository",
      group: "Workspace",
      // Goes to the open repository used before it; the welcome screen when none is left.
      keywords: ["home", "start", "welcome", "close worktree", "switch"],
      enabled: repo !== null,
      run: () =>
        handheld ? useWorkspace.getState().leaveRepo() : useWorkspace.getState().closeRepo(),
    },
    {
      id: "shell.sidebar",
      title: "Show or hide the sidebar",
      group: "Workspace",
      shortcut: "Mod+B",
      keywords: ["toggle"],
      enabled: !inSettings,
      run: () => {
        // On a phone the sidebar is a drawer with its own open state.
        if (isNarrow()) {
          useDrawerStore.getState().setOpen(!useDrawerStore.getState().open);
        } else {
          useWorkspace.getState().toggleSidebar();
        }
      },
    },
    {
      id: "shell.tray",
      title: "Show or hide the environment",
      group: "Workspace",
      shortcut: "Mod+Alt+B",
      keywords: ["toggle", "tray", "files", "changes", "agents", "right bar", "panel"],
      enabled: tray.place !== null && !inSettings,
      run: tray.toggle,
    },
    ...workspaces.map(
      (workspace, index): Command => ({
        id: `workspace.select.${index + 1}`,
        title: `Go to workspace: ${workspace.name}`,
        group: "Workspace",
        shortcut: index < 9 ? `Mod+${index + 1}` : undefined,
        keywords: ["switch", "worktree", "branch", workspace.path],
        enabled: workspace.id !== workspaceId,
        run: () => useWorkspace.getState().selectWorkspace(workspace.id),
      }),
    ),
    ...tabKinds.map(
      ({ kind, feature, label }): Command => ({
        id: `shell.show.${feature}`,
        title: `Show ${label}`,
        group: "Workspace",
        shortcut: SHOW_KEYS[kind],
        keywords: ["tab", "switch", "open"],
        enabled: isOffered(kind) || openKinds.includes(kind),
        run: () => {
          useShell.getState().dismissWelcome();
          useWorkspace.getState().openTab(kind);
        },
      }),
    ),
    {
      id: "shell.closeTab",
      title: "Close this tab",
      group: "Workspace",
      // A tab whose feature closes it on this key keeps doing so; this is for the rest.
      shortcut: !onStage || (frontKind && OWN_CLOSE_KEY.includes(frontKind)) ? undefined : closeKey,
      keywords: ["pane"],
      run: () => {
        const state = useWorkspace.getState();
        const pane = focusedPane(state);
        if (pane) state.closeTab(pane.id, pane.active);
      },
    },
    {
      id: "shell.closeOtherTabs",
      title: "Close other tabs",
      group: "Workspace",
      keywords: ["pane", "others"],
      enabled: onStage && tabsInPane > 1,
      run: () => {
        const state = useWorkspace.getState();
        const pane = focusedPane(state);
        if (pane) state.closeOtherTabs(pane.id, pane.active);
      },
    },
    {
      id: "shell.closeAllTabs",
      title: "Close all tabs",
      group: "Workspace",
      keywords: ["panes", "everything"],
      enabled: onStage && tabCount > 1,
      run: () => useWorkspace.getState().closeAllTabs(),
    },
    {
      id: "shell.reopenTab",
      title: "Reopen closed tab",
      group: "Workspace",
      shortcut: "Mod+Shift+T",
      keywords: ["undo close", "restore", "last"],
      enabled: canReopen,
      run: () => {
        useShell.getState().dismissWelcome();
        releaseFocus();
        useWorkspace.getState().reopenClosedTab();
      },
    },
    {
      id: "shell.renameTab",
      title: "Rename tab",
      group: "Workspace",
      keywords: ["name", "title", "label"],
      enabled: onStage && canRename,
      run: () => {
        const tab = focusedTab(useWorkspace.getState());
        if (tab) startRename(tab.id);
      },
    },
    {
      id: "shell.resetTabName",
      title: "Reset tab name",
      group: "Workspace",
      keywords: ["rename", "automatic", "default", "clear"],
      enabled: onStage && frontNamed,
      run: () => {
        const state = useWorkspace.getState();
        const tab = focusedTab(state);
        if (tab) state.renameTab(tab.id, null);
      },
    },
    ...(
      [
        ["next", "Next tab", 1, ["Mod+Alt+ArrowRight", "Ctrl+Tab"]],
        ["previous", "Previous tab", -1, ["Mod+Alt+ArrowLeft", "Ctrl+Shift+Tab"]],
      ] as const
    ).map(
      ([name, title, delta, keys]): Command => ({
        id: `shell.${name}Tab`,
        title,
        group: "Workspace",
        shortcut: [...keys],
        keywords: ["switch", "pane", "cycle"],
        enabled: onStage && tabsInPane > 1,
        run: () => {
          releaseFocus();
          useWorkspace.getState().cycleTab(delta);
        },
      }),
    ),
    ...(
      [
        ["next", "Focus next pane", 1, "Mod+Alt+ArrowDown"],
        ["previous", "Focus previous pane", -1, "Mod+Alt+ArrowUp"],
      ] as const
    ).map(
      ([name, title, delta, key]): Command => ({
        id: `shell.${name}Pane`,
        title,
        group: "Workspace",
        shortcut: key,
        keywords: ["switch", "split", "cycle"],
        enabled: onStage && paneCount > 1,
        run: () => {
          releaseFocus();
          useWorkspace.getState().cyclePane(delta);
        },
      }),
    ),
    ...(
      [
        ["files", "Show files", "Mod+Shift+E", ["explorer", "tree", "environment", "tray"]],
        ["changes", "Show changes", "Mod+Shift+G", ["git", "diff", "source control", "tray"]],
      ] as const
    ).map(
      ([page, title, key, keywords]): Command => ({
        id: `shell.tray.${page}`,
        title,
        group: "Workspace",
        shortcut: key,
        keywords: [...keywords],
        enabled: tray.place !== null && !inSettings,
        run: () => {
          const state = useWorkspace.getState();
          state.setTrayTab(page);
          // Not over a single pane's agent or file: the page shows in the menu under the top bar's button.
          if (tray.place === "menu") {
            state.setTrayMenuOpen(true);
            return;
          }
          // Pushed away, or the window is too small for it to open by itself.
          if (!(state.trayOpen ?? trayFits)) state.setTrayOpen(trayFits ? null : true);
        },
      }),
    ),
    {
      id: "layout.toggleSplit",
      title: "Split side by side, or back to one pane",
      group: "Workspace",
      shortcut: "Mod+\\",
      keywords: ["layout", "panes", "columns"],
      enabled: repo !== null && (!narrow || layout !== "single"),
      run: () => {
        const state = useWorkspace.getState();
        state.setLayout(state.layout === "single" ? "cols2" : "single");
      },
    },
    ...(
      [
        ["right", "Move this tab to a new pane on the right"],
        ["bottom", "Move this tab to a new pane below"],
      ] as const
    ).map(
      ([side, title]): Command => ({
        id: `layout.split.${side}`,
        title,
        group: "Workspace",
        keywords: ["split", "pane", "layout"],
        enabled: !narrow,
        run: () => {
          const state = useWorkspace.getState();
          const pane = focusedPane(state);
          if (pane) state.splitPane(pane.id, side, pane.active);
        },
      }),
    ),
    ...LAYOUT_IDS.map(
      (id): Command => ({
        id: `layout.${id}`,
        title: `Layout: ${LAYOUT_LABELS[id]}`,
        group: "Workspace",
        keywords: ["split", "panes"],
        enabled: id !== layout && (!narrow || id === "single"),
        run: () => useWorkspace.getState().setLayout(id),
      }),
    ),
    {
      id: "settings.open",
      title: "Open settings",
      group: "Settings",
      shortcut: "Mod+,",
      over: ["settings"],
      keywords: ["preferences"],
      run: () => useShell.getState().openSettings(),
    },
    ...settings.map(
      (feature): Command => ({
        id: `settings.open.${feature.id}`,
        title: `Open ${feature.title} settings`,
        group: "Settings",
        keywords: ["preferences", ...(feature.keywords ?? [])],
        run: () => useShell.getState().openSettings(feature.id),
      }),
    ),
  ];
  useCommands(commands);
  return null;
}
