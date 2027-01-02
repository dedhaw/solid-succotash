/**
 * Settings, "Chats": the agent and model every new chat starts with. Without
 * one a new chat starts with whatever was picked last.
 */
import { useEffect } from "react";
import { type ModelPick, providerName, useAgentData } from "./agentData";
import { menuModels } from "./types";

const LAST = "last";
/** A choice as an option's value: the provider alone is its own default model. */
const optionOf = ({ provider, model }: ModelPick) => JSON.stringify([provider, model]);

export function UsualChoice() {
  const providers = useAgentData((state) => state.providers);
  const models = useAgentData((state) => state.models);
  const usual = useAgentData((state) => state.usual);
  const { loadModels, setUsual } = useAgentData.getState();
  const known = models !== null;
  useEffect(() => {
    if (!known) void loadModels();
  }, [known, loadModels]);

  const sections = (models ?? []).filter((section) => section.chat);
  // What is set stays on show when its agent or model is not listed now.
  const listed =
    usual === null ||
    sections.some(
      (section) =>
        section.provider === usual.provider &&
        (usual.model === null ||
          menuModels(section, usual.model).some((m) => m.id === usual.model)),
    );
  if (sections.length === 0 && usual === null) return null;
  return (
    <section aria-labelledby="chats-usual">
      <h3 id="chats-usual">New chats</h3>
      <label className="chats-row">
        Start a new chat with
        <select
          value={usual === null ? LAST : optionOf(usual)}
          onChange={(event) => {
            if (event.target.value === LAST) return setUsual(null);
            const [provider, model] = JSON.parse(event.target.value) as [string, string | null];
            setUsual({ provider, model });
          }}
        >
          <option value={LAST}>the model used last</option>
          {usual !== null && !listed ? (
            <option value={optionOf(usual)}>
              {providerName(providers, usual.provider)}
              {usual.model === null ? "" : `: ${usual.model}`} (not available now)
            </option>
          ) : null}
          {sections.map((section) => (
            <optgroup key={section.provider} label={section.name}>
              <option value={optionOf({ provider: section.provider, model: null })}>
                {section.default_label ? `Default (${section.default_label})` : "Default"}
              </option>
              {menuModels(section, usual?.provider === section.provider ? usual.model : null).map(
                (model) => (
                  <option
                    key={model.id}
                    value={optionOf({ provider: section.provider, model: model.id })}
                  >
                    {model.name}
                  </option>
                ),
              )}
            </optgroup>
          ))}
        </select>
      </label>
      <p className="chats-muted">
        {usual === null
          ? "A new chat starts with the agent and model you picked last."
          : listed
            ? "Every new chat starts with this one. You can still pick another in the chat itself, which counts for that chat only."
            : "It is not installed, signed out or no longer listed, so a new chat starts with the one you picked last until it is back."}{" "}
        This counts on this device.
      </p>
    </section>
  );
}
