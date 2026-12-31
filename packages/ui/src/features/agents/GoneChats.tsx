/**
 * The chats whose worktree is gone. They are kept, and listed with the
 * repository's main worktree if the app knows it.
 * Nothing here deletes one without asking.
 */
import { Trash2 } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { confirm, toast } from "../../app/overlays";
import { onDaemonChange } from "../../lib/daemon";
import { subscribe } from "../../lib/events";
import { CHAT_TOPIC, type ChatSession, fetchChats } from "./chat";
import { commandsWarning, countChats, deleteChats, fetchChatCleanup } from "./housekeeping";

const day = (ms: number) => new Date(ms).toLocaleDateString(undefined, { dateStyle: "medium" });

export function GoneChats() {
  /** Null while it is not known. */
  const [chats, setChats] = useState<ChatSession[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const asked = useRef(0);

  const load = useCallback(async () => {
    asked.current += 1;
    const mine = asked.current;
    try {
      const [found, all] = await Promise.all([fetchChatCleanup(), fetchChats()]);
      if (mine !== asked.current) return;
      const gone = new Set(found.worktree_gone);
      setChats(
        all.filter((chat) => gone.has(chat.id)).sort((a, b) => b.updated_at_ms - a.updated_at_ms),
      );
      setFailed(false);
    } catch {
      if (mine === asked.current) setFailed(true);
    }
  }, []);

  useEffect(() => {
    void load();
    const stops = [
      onDaemonChange(() => void load()),
      subscribe((event) => {
        if (event.kind === "removed") void load();
      }, CHAT_TOPIC),
      subscribe(() => void load(), "worktrees"),
    ];
    return () => {
      asked.current += 1;
      for (const stop of stops) stop();
    };
  }, [load]);

  const remove = async (which: ChatSession[]) => {
    const one = which.length === 1 ? which[0] : undefined;
    const commands = await commandsWarning(which.map((chat) => chat.id));
    const agreed = await confirm({
      title: one ? `Delete "${one.title}"?` : `Delete ${countChats(which.length)}?`,
      body: `${one ? "Its worktree is" : "Their worktrees are"} not on this machine now. A folder on a disk that is not connected looks the same.${commands ? ` ${commands}` : ""} A deleted chat cannot be brought back.`,
      confirmLabel: one ? "Delete chat" : `Delete ${countChats(which.length)}`,
      danger: true,
    });
    if (!agreed) return;
    setBusy(true);
    const left = await deleteChats(which.map((chat) => chat.id));
    if (left > 0) toast(`Could not delete ${countChats(left)}.`);
    await load();
    setBusy(false);
  };

  return (
    <section aria-labelledby="chats-gone">
      <h3 id="chats-gone">Chats of removed worktrees{chats?.length ? ` (${chats.length})` : ""}</h3>
      {failed ? (
        <p role="alert" className="chats-problem">
          Could not list these chats.{" "}
          <button type="button" className="agents-button" onClick={() => void load()}>
            Try again
          </button>
        </p>
      ) : null}
      {chats?.length === 0 ? <p className="chats-muted">There are none.</p> : null}
      {chats && chats.length > 0 ? (
        <>
          <p className="chats-muted">
            The worktree they worked in is gone. They are kept until you delete them.
          </p>
          <ul className="chats-list">
            {chats.map((chat) => (
              <li key={chat.id}>
                <span className="chats-name">
                  <span className="chats-title">{chat.title}</span>
                  <span className="chats-muted chats-path" title={chat.worktree}>
                    {chat.worktree}
                  </span>
                </span>
                <span className="chats-muted">{day(chat.updated_at_ms)}</span>
                <button
                  type="button"
                  className="icon-button"
                  disabled={busy}
                  onClick={() => void remove([chat])}
                >
                  <Trash2 size={13} aria-hidden="true" />
                  <span className="sr-only">Delete chat {chat.title}</span>
                </button>
              </li>
            ))}
          </ul>
          <button
            type="button"
            className="agents-button"
            disabled={busy}
            onClick={() => void remove(chats)}
          >
            Delete all {chats.length}
          </button>
        </>
      ) : null}
    </section>
  );
}
