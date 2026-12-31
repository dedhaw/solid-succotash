import type { FeatureModule } from "../types";
import { Background } from "./commands";
import { ModelsPanel } from "./ModelsPanel";

// For other features: dictation into any text field, backed by whichever
// speech-to-text model the user selected. See docs/features/models.md.
export type { TranscribeOptions } from "./api";
export { transcribe, transcribeDetailed } from "./api";
export { Dictation } from "./Dictation";
export type { VoiceInputProps } from "./VoiceInput";
export { VoiceInput } from "./VoiceInput";

const feature: FeatureModule = {
  id: "models",
  title: "Local models",
  area: "settings",
  order: 40,
  Panel: ModelsPanel,
  Background,
};

export default feature;
