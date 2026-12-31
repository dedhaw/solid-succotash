/**
 * Settings, "Chats": for each agent besides Claude Code that can run as a
 * chat, whether it does, or runs in a terminal with its own screen.
 */
import { useEffect } from "react";
import { useAgentData } from "./agentData";

export function RunInChoice() {
  const providers = useAgentData((state) => state.providers);
  const ableToChat = useAgentData((state) => state.ableToChat);
  const inTerminal = useAgentData((state) => state.inTerminal);
  const { loadProviders, setRunIn } = useAgentData.getState();
  const known = providers !== null;
  useEffect(() => {
    if (!known) void loadProviders();
  }, [known, loadProviders]);

  const offered = (providers ?? []).filter(
    ({ id, installed }) => installed && id !== "claude" && ableToChat.includes(id),
  );
  if (offered.length === 0) return null;
  return (
    <section aria-labelledby="chats-run-in">
      <h3 id="chats-run-in">Chat or terminal</h3>
      {offered.map(({ id, name }) => (
        <label key={id} className="chats-row">
          Run {name} in
          <select
            value={inTerminal.includes(id) ? "terminal" : "chat"}
            onChange={(event) => setRunIn(id, event.target.value === "chat" ? "chat" : "terminal")}
          >
            <option value="chat">a chat</option>
            <option value="terminal">a terminal</option>
          </select>
        </label>
      ))}
      <p className="chats-muted">
        A chat has this app’s messages, approvals and alerts, and asks before it starts a command or
        changes a file. A terminal shows the agent’s own screen, with its own commands and settings. This
        counts for new agents on this device.
      </p>
    </section>
  );
}
