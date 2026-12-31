import { useState } from "react";
import { formatShortcut, useCommandStore } from "../../app/commands";
import { ALSO, alsoRows, commandRows, grouped, matches, type Row } from "./rows";

function Keys({ row }: { row: Row }) {
  return (
    <span className="shortcuts-keys">
      {row.keys.map((shortcut, index) => (
        <span key={shortcut} className="shortcuts-key">
          {index > 0 ? <span className="shortcuts-or">or</span> : null}
          <kbd>{formatShortcut(shortcut)}</kbd>
        </span>
      ))}
    </span>
  );
}

/**
 * Settings page: every registered command with its keys. It reads the command
 * registry, so a shortcut a feature adds shows up here with no change to this
 * file.
 */
export function ShortcutsPanel() {
  const [query, setQuery] = useState("");
  const [keyless, setKeyless] = useState(false);
  // `version` is what changes when commands come, go or change.
  useCommandStore((state) => state.version);
  const commands = commandRows(useCommandStore.getState().sources);

  const taken = new Set(commands.flatMap((row) => row.keys));
  const rows = [
    ...commands.filter((row) => keyless || row.keys.length > 0),
    // A key that has since become a command is listed once, as the command.
    ...alsoRows().filter((row) => row.shared || !row.keys.some((key) => taken.has(key))),
  ].filter((row) => matches(row, query));

  return (
    <div className="shortcuts-panel">
      <h1>Keyboard shortcuts</h1>
      <p>
        Every command and the keys that run it. Commands are also in the command palette (
        <kbd>{formatShortcut("Mod+Shift+P")}</kbd>).
      </p>

      <div className="shortcuts-tools">
        <input
          type="search"
          className="shortcuts-search"
          placeholder="Search by command or key"
          aria-label="Search keyboard shortcuts"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
        <label className="shortcuts-toggle">
          <input
            type="checkbox"
            checked={keyless}
            onChange={(event) => setKeyless(event.target.checked)}
          />
          Show commands without a key
        </label>
      </div>

      {rows.length === 0 ? <p role="status">No matching shortcuts.</p> : null}

      {grouped(rows).map(([group, list]) => (
        <section key={group} className="shortcuts-section" aria-label={group}>
          <h2>{group}</h2>
          {group === ALSO ? <p>Keys that are not commands.</p> : null}
          <ul className="shortcuts-list">
            {list.map((row) => (
              <li key={row.id} className={row.note ? "shortcuts-off" : undefined}>
                <span className="shortcuts-name">{row.title}</span>
                {row.note ? <span className="shortcuts-note">{row.note}</span> : null}
                <Keys row={row} />
              </li>
            ))}
          </ul>
        </section>
      ))}
    </div>
  );
}
