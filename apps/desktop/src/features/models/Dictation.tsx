/**
 * The microphone in a text bar: `VoiceInput` as an icon, which says where the
 * recording goes. When that is another machine it asks first, once for each
 * place, so nobody's voice leaves the computer without their knowing.
 */
import { useCallback, useState } from "react";
import { confirm } from "../../app/overlays";
import { getDaemon } from "../../lib/daemon";
import { getConfig } from "./api";
import { type AudioRoute, audioRoute } from "./route";
import { VoiceInput } from "./VoiceInput";

const AGREED_KEY = "workspace.dictation.agreed";

function agreed(): string[] {
  try {
    const list: unknown = JSON.parse(localStorage.getItem(AGREED_KEY) ?? "[]");
    return Array.isArray(list) ? list.filter((item) => typeof item === "string") : [];
  } catch {
    return [];
  }
}

function agree(place: string): void {
  try {
    localStorage.setItem(AGREED_KEY, JSON.stringify([...agreed(), place]));
  } catch {
    // Asked again next time.
  }
}

const said = (route: AudioRoute) =>
  route.away.length === 0
    ? `Dictate. The recording goes to ${route.backend}, on this computer.`
    : `Dictate. The recording is sent to ${route.away.join(", then to ")} (${route.backend}).`;

export function Dictation({
  onText,
  onError,
  disabled,
  shown,
}: {
  onText: (text: string) => void;
  /** What went wrong; null at each press, when an earlier problem no longer counts. */
  onError: (message: string | null) => void;
  disabled?: boolean;
  /** The text bar is on screen. */
  shown?: boolean;
}) {
  const [title, setTitle] = useState("Dictate");

  // Read at each press: the backend can have been changed anywhere.
  const before = useCallback(async () => {
    onError(null);
    const route = audioRoute(await getConfig(), getDaemon());
    if (route === null) {
      onError("No speech-to-text model is set up. Add one in Settings, Local models.");
      return false;
    }
    setTitle(said(route));
    if (route.away.length === 0) return true;
    const place = route.away.join(" > ");
    if (agreed().includes(place)) return true;
    const yes = await confirm({
      title: "Send recordings off this computer?",
      body: `What you dictate is recorded and sent to ${route.away.join(", then to ")}, where "${route.backend}" turns it into text. You are asked once for each place.`,
      confirmLabel: "Send and record",
    });
    if (yes) agree(place);
    return yes;
  }, [onError]);

  return (
    <VoiceInput
      compact
      title={title}
      before={before}
      disabled={disabled}
      shown={shown}
      onError={onError}
      onText={(text) => {
        if (text.trim() === "") onError("No words were heard in the recording.");
        else onText(text.trim());
      }}
    />
  );
}
