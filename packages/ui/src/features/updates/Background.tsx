import { useEffect } from "react";
import { useCommands } from "../../app/commands";
import { useShell } from "../../app/store";
import { CHECK_EVERY_MS, FIRST_CHECK_MS, useUpdates } from "./store";

/** Opens Settings on the Updates page and looks for a newer version. */
export function checkNow(): void {
  useShell.getState().openSettings("updates");
  void useUpdates.getState().check();
}

/**
 * Looks for a newer version shortly after the window is up and every six
 * hours after that. These checks say nothing when they fail; the Updates page
 * shows the last reason. Each workspace window checks for itself: a check
 * downloads nothing.
 */
export function UpdatesBackground() {
  const version = useUpdates((state) => state.version);
  const here = version !== null;

  useEffect(() => {
    void useUpdates.getState().init();
  }, []);

  useEffect(() => {
    if (!here) return;
    const check = () => void useUpdates.getState().check();
    const first = window.setTimeout(check, FIRST_CHECK_MS);
    const every = window.setInterval(check, CHECK_EVERY_MS);
    return () => {
      window.clearTimeout(first);
      window.clearInterval(every);
    };
  }, [here]);

  useCommands([
    {
      id: "updates.check",
      title: "Check for updates",
      group: "Updates",
      keywords: ["version", "upgrade", "new release", "about"],
      enabled: here,
      run: checkNow,
    },
  ]);
  return null;
}
