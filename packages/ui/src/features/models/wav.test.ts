import { afterEach, describe, expect, it, vi } from "vitest";
import { encodeWav, toWav } from "./wav";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("encodeWav", () => {
  it("writes a 16-bit mono PCM WAV", () => {
    const wav = new DataView(encodeWav(new Float32Array([0, 1, -1, 0.5, 2]), 16000));
    const ascii = (offset: number, length: number) =>
      String.fromCharCode(...Array.from({ length }, (_, index) => wav.getUint8(offset + index)));
    expect(wav.byteLength).toBe(44 + 10);
    expect(ascii(0, 4)).toBe("RIFF");
    expect(wav.getUint32(4, true)).toBe(wav.byteLength - 8);
    expect(ascii(8, 8)).toBe("WAVEfmt ");
    expect(wav.getUint16(20, true)).toBe(1); // PCM
    expect(wav.getUint16(22, true)).toBe(1); // mono
    expect(wav.getUint32(24, true)).toBe(16000);
    expect(wav.getUint16(34, true)).toBe(16);
    expect(ascii(36, 4)).toBe("data");
    expect(wav.getUint32(40, true)).toBe(10);
    expect(wav.getInt16(44, true)).toBe(0);
    expect(wav.getInt16(46, true)).toBe(32767);
    expect(wav.getInt16(48, true)).toBe(-32767);
    expect(wav.getInt16(50, true)).toBe(16384);
    // Out-of-range samples are clamped instead of wrapping around.
    expect(wav.getInt16(52, true)).toBe(32767);
  });
});

describe("toWav", () => {
  it("leaves the recording alone when it cannot be decoded here", async () => {
    const webm = new Blob(["x"], { type: "audio/webm" });
    expect(await toWav(webm)).toBe(webm);
  });

  it("does not re-encode WAV", async () => {
    const decode = vi.fn();
    vi.stubGlobal(
      "OfflineAudioContext",
      class {
        decodeAudioData = decode;
      },
    );
    const wav = new Blob(["x"], { type: "audio/wav" });
    expect(await toWav(wav)).toBe(wav);
    expect(decode).not.toHaveBeenCalled();
  });

  it("resamples a recording to 16 kHz mono WAV", async () => {
    const created: Array<{ channels: number; frames: number; rate: number }> = [];
    vi.stubGlobal(
      "OfflineAudioContext",
      class {
        destination = {};
        constructor(channels: number, frames: number, rate: number) {
          created.push({ channels, frames, rate });
        }
        async decodeAudioData() {
          return { duration: 0.25 };
        }
        createBufferSource() {
          return { buffer: null, connect: vi.fn(), start: vi.fn() };
        }
        async startRendering() {
          return { getChannelData: () => new Float32Array(4000).fill(0.5) };
        }
      },
    );
    const converted = await toWav(new Blob(["opus"], { type: "audio/webm;codecs=opus" }));
    expect(converted.type).toBe("audio/wav");
    expect(converted.size).toBe(44 + 8000);
    expect(created.at(-1)).toEqual({ channels: 1, frames: 4000, rate: 16000 });
  });

  it("falls back to the original recording if decoding fails", async () => {
    vi.stubGlobal(
      "OfflineAudioContext",
      class {
        async decodeAudioData() {
          throw new Error("unsupported codec");
        }
      },
    );
    const webm = new Blob(["x"], { type: "audio/webm" });
    expect(await toWav(webm)).toBe(webm);
  });
});
