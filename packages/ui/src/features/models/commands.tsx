import { create } from "zustand";
import { useCommands } from "../../app/commands";
import { useShell } from "../../app/store";

/** `addAsked`: the settings page should open its "Add a backend" form. */
export const useModelsAsk = create<{ addAsked: boolean }>(() => ({ addAsked: false }));

/**
 * Local models commands. They live here because the settings page is only
 * mounted while it is open; the page picks the request up from the store.
 */
export function Background() {
  useCommands([
    {
      id: "models.addBackend",
      title: "Add a speech-to-text backend",
      group: "Local models",
      keywords: ["whisper", "mlx", "dictation", "voice", "model"],
      run: () => {
        useModelsAsk.setState({ addAsked: true });
        useShell.getState().openSettings("models");
      },
    },
  ]);
  return null;
}
