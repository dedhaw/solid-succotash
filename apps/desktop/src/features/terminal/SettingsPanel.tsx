/** Settings, "Terminal": what a person may want different about its keys. */
import { useOptionKey } from "./optionKey";

export function SettingsPanel() {
  const meta = useOptionKey((state) => state.meta);
  const setMeta = useOptionKey((state) => state.setMeta);
  return (
    <div className="tl-settings">
      <h2>Terminal</h2>
      <section aria-labelledby="terminal-keys">
        <h3 id="terminal-keys">Keys</h3>
        <label className="tl-settings-row">
          <input
            type="checkbox"
            checked={meta}
            onChange={(event) => setMeta(event.target.checked)}
          />
          Use Option as Meta
        </label>
        <p className="tl-settings-note">
          Off, Option types the characters on your keyboard, such as # @ [ ] and accents. On, it
          sends Escape before the key, for shortcuts like Option+B in a shell or Option+P in Claude
          Code. Option with the left and right arrows moves by a word either way.
        </p>
      </section>
    </div>
  );
}
