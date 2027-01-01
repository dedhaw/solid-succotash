import { useEffect, useState } from "react";
import { type Command, useCommands } from "../../app/commands";
import { isTauri } from "../../lib/daemon";
import { isTouchOnly } from "../../lib/touch";
import type { FeatureDef } from "../types";
import { closeAllWindows, closeThisWindow, newWorkspaceWindow, popOut } from "./api";

const GROUP = "Windows";

/**
 * The window commands. They live here and not in the settings panel because a
 * settings panel is only mounted while its page is open, and these must work
 * from anywhere in a full workspace window.
 */
export function WindowsCommands() {
  const [main, setMain] = useState<FeatureDef[]>([]);

  useEffect(() => {
    let cancelled = false;
    // Imported on demand: the registry imports this feature, so a static
    // import would be circular.
    void import("../registry").then(({ featuresIn }) => {
      if (!cancelled) setMain(featuresIn("main"));
    });
    return () => {
      cancelled = true;
    };
  }, []);

  const commands: Command[] = [
    {
      id: "windows.new",
      title: "New window",
      group: GROUP,
      shortcut: "Mod+Shift+N",
      over: ["settings"],
      keywords: ["workspace", "open", "another"],
      run: () => newWorkspaceWindow(),
    },
    ...main.flatMap((feature): Command[] => [
      {
        id: `windows.open.${feature.id}`,
        title: `Open ${feature.title} in a new window`,
        group: GROUP,
        keywords: ["pop out", "detach"],
        run: () => popOut(feature.id),
      },
      {
        id: `windows.widget.${feature.id}`,
        title: `Open ${feature.title} as a widget`,
        group: GROUP,
        keywords: ["pop out", "always on top", "float"],
        run: () => popOut(feature.id, { widget: true }),
      },
    ]),
    {
      id: "windows.closeAll",
      title: "Close all pop-out windows",
      group: GROUP,
      keywords: ["panels", "widgets"],
      // A browser cannot close tabs it did not open, or even list them.
      enabled: isTauri(),
      run: async () => {
        await closeAllWindows();
      },
    },
    {
      id: "windows.close",
      title: "Close this window",
      group: GROUP,
      run: () => closeThisWindow(),
    },
  ];
  // A phone has one window.
  useCommands(isTouchOnly() ? [] : commands);
  return null;
}
