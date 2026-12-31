import { Loader2, Mic, Square } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { DaemonError } from "../../lib/daemon";
import { transcribe } from "./api";
import "./models.css";

export interface VoiceInputProps {
  /** Receives the transcript once the recording has been turned into text. */
  onText: (text: string) => void;
  /** Receives the same message the button shows when something goes wrong. */
  onError?: (message: string) => void;
  /** A hint such as `en`. Without it the model detects the language. */
  language?: string;
  disabled?: boolean;
  /** Button text while idle. */
  label?: string;
  className?: string;
}

type Phase = "idle" | "starting" | "recording" | "transcribing";

function explain(error: unknown): string {
  if (error instanceof DaemonError) {
    if (error.code === "not_configured") {
      return "No speech-to-text model is set up. Add one in Settings, Local models.";
    }
    return `Transcription failed: ${error.message}`;
  }
  const name = error instanceof Error ? error.name : "";
  if (name === "NotAllowedError" || name === "SecurityError") {
    return "Microphone access was denied. Allow it for Workspace in your system settings, then try again.";
  }
  if (name === "NotFoundError" || name === "OverconstrainedError") {
    return "No microphone was found.";
  }
  if (name === "NotReadableError") {
    return "The microphone is in use by another app.";
  }
  if (error instanceof TypeError) {
    return "Could not reach the daemon to transcribe the recording.";
  }
  return "Recording could not be started.";
}

/**
 * A dictation button: click to record, click again to stop. The recording is
 * sent to the daemon's selected speech-to-text model and the text is handed to
 * `onText`. Drop it next to any text field.
 */
export function VoiceInput({
  onText,
  onError,
  language,
  disabled,
  label = "Dictate",
  className,
}: VoiceInputProps) {
  const [phase, setPhase] = useState<Phase>("idle");
  const [problem, setProblem] = useState<string | null>(null);
  const recorder = useRef<MediaRecorder | null>(null);
  const stream = useRef<MediaStream | null>(null);
  const mounted = useRef(true);
  // The latest callbacks, so a recording started before a re-render still
  // reports to the current ones.
  const callbacks = useRef({ onText, onError, language });
  callbacks.current = { onText, onError, language };

  const releaseMicrophone = useCallback(() => {
    for (const track of stream.current?.getTracks() ?? []) track.stop();
    stream.current = null;
    recorder.current = null;
  }, []);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      const active = recorder.current;
      if (active) {
        // Leaving mid-recording discards it.
        active.onstop = null;
        active.ondataavailable = null;
        if (active.state !== "inactive") active.stop();
      }
      releaseMicrophone();
    };
  }, [releaseMicrophone]);

  const report = useCallback((message: string) => {
    if (!mounted.current) return;
    setProblem(message);
    setPhase("idle");
    callbacks.current.onError?.(message);
  }, []);
  const fail = useCallback((error: unknown) => report(explain(error)), [report]);

  const start = useCallback(async () => {
    setProblem(null);
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") {
      // Browsers only offer the microphone to pages loaded over https or from
      // this machine. On a plain http address (the phone UI reached by IP,
      // say) the API is simply absent, which is not a permission problem.
      report(
        window.isSecureContext === false
          ? "The browser only allows recording on a secure page. Open Workspace over https, or on the machine itself (localhost), to dictate."
          : "Recording is not available in this window.",
      );
      return;
    }
    setPhase("starting");
    try {
      const media = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (!mounted.current) {
        for (const track of media.getTracks()) track.stop();
        return;
      }
      stream.current = media;
      const chunks: Blob[] = [];
      const active = new MediaRecorder(media);
      recorder.current = active;
      active.ondataavailable = (event) => {
        if (event.data.size > 0) chunks.push(event.data);
      };
      active.onerror = () => {
        releaseMicrophone();
        fail(new Error("recorder"));
      };
      active.onstop = async () => {
        const type = active.mimeType || chunks[0]?.type || "audio/webm";
        releaseMicrophone();
        if (!mounted.current) return;
        if (chunks.length === 0) {
          report("Nothing was recorded.");
          return;
        }
        setPhase("transcribing");
        try {
          const text = await transcribe(new Blob(chunks, { type }), {
            language: callbacks.current.language,
          });
          if (!mounted.current) return;
          setPhase("idle");
          callbacks.current.onText(text);
        } catch (error) {
          fail(error);
        }
      };
      active.start();
      setPhase("recording");
    } catch (error) {
      releaseMicrophone();
      fail(error);
    }
  }, [fail, report, releaseMicrophone]);

  const stop = useCallback(() => {
    const active = recorder.current;
    if (active && active.state !== "inactive") active.stop();
  }, []);

  const recording = phase === "recording";
  const busy = phase === "starting" || phase === "transcribing";
  const text = {
    idle: label,
    starting: "Starting…",
    recording: "Stop",
    transcribing: "Transcribing…",
  }[phase];

  return (
    <span className={`models-voice${className ? ` ${className}` : ""}`}>
      <button
        type="button"
        className={`models-button${recording ? " models-voice-recording" : ""}`}
        aria-pressed={recording}
        disabled={disabled || busy}
        onClick={recording ? stop : start}
      >
        {recording ? (
          <Square size={13} aria-hidden="true" />
        ) : busy ? (
          <Loader2 size={13} aria-hidden="true" className="models-spin" />
        ) : (
          <Mic size={13} aria-hidden="true" />
        )}
        {text}
      </button>
      {problem ? (
        <span role="alert" className="models-error">
          {problem}
        </span>
      ) : null}
    </span>
  );
}
