/**
 * Browsers record WebM or MP4, but most local speech models (whisper.cpp for
 * one) read only 16 kHz mono WAV. Converting here means a plain model command
 * works without an ffmpeg wrapper.
 */

const TARGET_RATE = 16000;

/** Encodes mono samples in the range -1..1 as a 16-bit PCM WAV file. */
export function encodeWav(samples: Float32Array, sampleRate: number): ArrayBuffer {
  const dataLength = samples.length * 2;
  const buffer = new ArrayBuffer(44 + dataLength);
  const view = new DataView(buffer);
  const ascii = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i));
  };
  ascii(0, "RIFF");
  view.setUint32(4, 36 + dataLength, true);
  ascii(8, "WAVEfmt ");
  view.setUint32(16, 16, true); // size of the fmt chunk
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // channels
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true); // bytes per second
  view.setUint16(32, 2, true); // bytes per frame
  view.setUint16(34, 16, true); // bits per sample
  ascii(36, "data");
  view.setUint32(40, dataLength, true);
  for (let i = 0; i < samples.length; i++) {
    const clamped = Math.max(-1, Math.min(1, samples[i] ?? 0));
    view.setInt16(44 + i * 2, Math.round(clamped * 32767), true);
  }
  return buffer;
}

type OfflineContext = typeof OfflineAudioContext;

function offlineContext(): OfflineContext | undefined {
  if (typeof window === "undefined") return undefined;
  const scope = window as unknown as {
    OfflineAudioContext?: OfflineContext;
    webkitOfflineAudioContext?: OfflineContext;
  };
  return scope.OfflineAudioContext ?? scope.webkitOfflineAudioContext;
}

/**
 * Converts a recording to 16 kHz mono WAV. Returns the recording unchanged if
 * it is already WAV, or if this environment cannot decode it: the backend then
 * gets the original format and may still cope.
 */
export async function toWav(audio: Blob): Promise<Blob> {
  const type = (audio.type.split(";")[0] ?? "").trim().toLowerCase();
  if (type === "audio/wav" || type === "audio/x-wav" || type === "audio/wave") return audio;
  const Offline = offlineContext();
  if (!Offline) return audio;
  try {
    const decoded = await new Offline(1, 1, TARGET_RATE).decodeAudioData(await audio.arrayBuffer());
    const frames = Math.ceil(decoded.duration * TARGET_RATE);
    if (frames <= 0) return audio;
    // Rendering through a 16 kHz mono context resamples and mixes down.
    const context = new Offline(1, frames, TARGET_RATE);
    const source = context.createBufferSource();
    source.buffer = decoded;
    source.connect(context.destination);
    source.start();
    const rendered = await context.startRendering();
    return new Blob([encodeWav(rendered.getChannelData(0), TARGET_RATE)], { type: "audio/wav" });
  } catch {
    return audio;
  }
}
