/**
 * The messages that wait for the agent's turn to end, at the end of the
 * transcript: each is a bubble of the person's, drawn with a dashed outline
 * and "Queued" over it, so it reads as said but not sent yet. A press on one
 * puts it in the text bar to be changed (as Up there does); the one being
 * changed says "Editing".
 */
import { Play, X } from "lucide-react";
import type { QueuedMessage } from "./drafts";
import { saidText } from "./messageImages";
import { Pictures } from "./Pictures";

export interface QueuedProps {
  queue: QueuedMessage[];
  /** The id of the one in the text bar being changed. */
  editing: number | null;
  /** The agent is in a turn: "send now" stops it first. */
  turn: boolean;
  onEdit: (entry: QueuedMessage) => void;
  onSendNow: (entry: QueuedMessage) => void;
  onRemove: (entry: QueuedMessage) => void;
}

export function Queued({ queue, editing, turn, onEdit, onSendNow, onRemove }: QueuedProps) {
  if (queue.length === 0) return null;
  return (
    <ul className="ag-queue" aria-label="Queued messages">
      {queue.map((entry) => {
        const mine = entry.id === editing;
        const says = saidText(entry.text, entry.images);
        return (
          <li key={entry.id} className="ag-queued" data-editing={mine || undefined}>
            <div className="ag-queued-head">
              <span className="ag-queued-tag">{mine ? "Editing" : "Queued"}</span>
              <button
                type="button"
                className="ag-queued-x"
                aria-label={`Send queued message now: ${says}`}
                title={turn ? "Stop the agent and send this now" : "Send this now"}
                onClick={() => onSendNow(entry)}
              >
                <Play size={11} aria-hidden="true" />
              </button>
              <button
                type="button"
                className="ag-queued-x"
                aria-label={`Remove queued message: ${says}`}
                title="Remove it from the queue"
                onClick={() => onRemove(entry)}
              >
                <X size={12} aria-hidden="true" />
              </button>
            </div>
            <Pictures images={entry.images ?? []} look="said" />
            <button
              type="button"
              className="ag-queued-text"
              aria-label={`Edit queued message: ${says}`}
              aria-pressed={mine}
              title={
                mine ? "Being changed in the text bar" : "Change it in the text bar (or Up there)"
              }
              onClick={() => onEdit(entry)}
            >
              {says}
            </button>
          </li>
        );
      })}
    </ul>
  );
}
