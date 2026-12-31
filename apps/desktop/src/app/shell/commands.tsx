/** Commands that belong to the shell itself: the palette, the repository, workspaces, tabs, layouts, settings. */
import { NARROW_QUERY, useDrawerStore } from "../../features/mobile/drawer";
import { featuresIn } from "../../features/registry";
import { tabKinds } from "../../features/tabKinds";
import { COMMANDS_PREFIX, type Command, useCommandStore, useCommands } from "../commands";
import { useShell } from "../store";
import { focusedPane, LAYOUT_IDS, LAYOUT_LABELS } from "../workspace/model";
import { useWorkspace } from "../workspace/store";
import { askForRepository } from "../workspace/sync";
import { useTray } from "./useTray";

export function ShellCommands() {
  const tray = useTray();
  const settings = featuresIn("settings");
  const repo = useWorkspace((state) => state.repo);
  const repos = useWorkspace((state) => state.repos);
  const workspaces = useWorkspace((state) => state.workspaces);
  const workspaceId = useWorkspace((state) => state.workspaceId);
  const layout = useWorkspace((state) => state.layout);

  const commands: Command[] = [
    {
      id: "palette.open",
      title: "Show all commands",
      group: "Workspace",
      // Mod+Shift+P as in VS Code; Mod+K is the older key and stays.
      shortcut: ["Mod+Shift+P", "Mod+K"],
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
      keywords: ["add", "repo", "folder", "project", "switch"],
      run: () => askForRepository(),
    },
    ...repos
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
      title: "Close the repository",
      group: "Workspace",
      // Goes to the open repository used before it; the welcome screen when none is left.
      keywords: ["home", "start", "welcome", "close worktree", "switch"],
      enabled: repo !== null,
      run: () => useWorkspace.getState().closeRepo(),
    },
    {
      id: "shell.sidebar",
      title: "Show or hide the sidebar",
      group: "Workspace",
      shortcut: "Mod+B",
      keywords: ["toggle"],
      run: () => {
        // On a phone the sidebar is a drawer with its own open state.
        if (window.matchMedia?.(NARROW_QUERY).matches) {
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
      enabled: tray.place !== null,
      run: tray.toggle,
    },
    ...workspaces.map(
      (workspace, index): Command => ({
        id: `workspace.select.${index + 1}`,
        title: `Go to workspace: ${workspace.branch}`,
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
        keywords: ["tab", "switch", "open"],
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
      keywords: ["pane"],
      run: () => {
        const state = useWorkspace.getState();
        const pane = focusedPane(state);
        if (pane) state.closeTab(pane.id, pane.active);
      },
    },
    {
      id: "layout.toggleSplit",
      title: "Split side by side, or back to one pane",
      group: "Workspace",
      shortcut: "Mod+\\",
      keywords: ["layout", "panes", "columns"],
      enabled: repo !== null,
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
        enabled: id !== layout,
        run: () => useWorkspace.getState().setLayout(id),
      }),
    ),
    {
      id: "settings.open",
      title: "Open settings",
      group: "Settings",
      shortcut: "Mod+,",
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
