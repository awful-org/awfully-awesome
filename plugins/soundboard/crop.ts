export const MIN_CLIP_SECONDS = 0.25;
export const MAX_CLIP_SECONDS = 5;
export const OUTPUT_SAMPLE_RATE = 48_000;
export const MAX_WAVEFORM_SAMPLES_PER_BUCKET = 2048;

export interface CropSelection {
  startSeconds: number;
  endSeconds: number;
}

export function clampSelection(
  selection: CropSelection,
  sourceDuration: number,
  maxClipSeconds = MAX_CLIP_SECONDS,
): CropSelection {
  if (!Number.isFinite(sourceDuration) || sourceDuration < MIN_CLIP_SECONDS) {
    throw new Error("Source is too short");
  }
  if (!Number.isFinite(maxClipSeconds) || maxClipSeconds < MIN_CLIP_SECONDS) {
    throw new Error("Maximum clip duration is invalid");
  }
  let start = Math.max(0, Math.min(selection.startSeconds, sourceDuration - MIN_CLIP_SECONDS));
  let end = Math.max(start + MIN_CLIP_SECONDS, Math.min(selection.endSeconds, sourceDuration));
  if (end - start > maxClipSeconds) end = start + maxClipSeconds;
  if (end > sourceDuration) {
    end = sourceDuration;
    start = Math.max(0, end - maxClipSeconds);
  }
  return { startSeconds: start, endSeconds: end };
}

/** The clip's start put at a time. It stops short of the end, and past the longest clip it takes the end along. */
export function moveStart(selection: CropSelection, seconds: number, maxClipSeconds: number): CropSelection {
  const start = Math.max(0, Math.min(seconds, selection.endSeconds - MIN_CLIP_SECONDS));
  return { startSeconds: start, endSeconds: Math.min(selection.endSeconds, start + maxClipSeconds) };
}

/** The clip's end put at a time, the mirror of moveStart. */
export function moveEnd(
  selection: CropSelection,
  seconds: number,
  sourceDuration: number,
  maxClipSeconds: number,
): CropSelection {
  const end = Math.min(sourceDuration, Math.max(seconds, selection.startSeconds + MIN_CLIP_SECONDS));
  return { startSeconds: Math.max(selection.startSeconds, end - maxClipSeconds), endSeconds: end };
}

/** The whole clip moved, its length kept, inside [from, to]. */
export function moveClip(selection: CropSelection, startSeconds: number, from: number, to: number): CropSelection {
  const length = selection.endSeconds - selection.startSeconds;
  const start = Math.max(from, Math.min(startSeconds, to - length));
  return { startSeconds: start, endSeconds: start + length };
}

/** A clip ready to store and play: the selected part as WAV, and its length. */
export function renderClip(
  buffer: AudioBuffer,
  selection: CropSelection,
  maxClipSeconds: number,
): { blob: Blob; durationMs: number } {
  const pcm = cropToMonoPcm(buffer, selection, OUTPUT_SAMPLE_RATE, maxClipSeconds);
  return { blob: encodePcm16Wav(pcm), durationMs: Math.round((pcm.length / OUTPUT_SAMPLE_RATE) * 1000) };
}

/** Peaks of a buffer, or of the part of it between two times. */
export function buildWaveform(
  buffer: AudioBuffer,
  buckets: number,
  fromSeconds = 0,
  toSeconds = buffer.duration,
): Float32Array {
  const count = Math.max(1, Math.floor(buckets));
  const result = new Float32Array(count);
  const channels = Array.from({ length: buffer.numberOfChannels }, (_, i) => buffer.getChannelData(i));
  const first = Math.max(0, Math.floor(fromSeconds * buffer.sampleRate));
  const frames = Math.min(buffer.length, Math.ceil(toSeconds * buffer.sampleRate)) - first;
  for (let bucket = 0; bucket < count; bucket++) {
    const from = first + Math.floor((bucket / count) * frames);
    const to = Math.max(from + 1, first + Math.floor(((bucket + 1) / count) * frames));
    const span = Math.max(0, Math.min(buffer.length, to) - from);
    if (span === 0) continue;
    const sampleCount = Math.min(span, MAX_WAVEFORM_SAMPLES_PER_BUCKET);
    let peak = 0;
    for (const channel of channels) {
      for (let sample = 0; sample < sampleCount; sample++) {
        const offset = sampleCount === 1
          ? 0
          : Math.floor((sample / (sampleCount - 1)) * (span - 1));
        const index = Math.min(from + offset, channel.length - 1);
        peak = Math.max(peak, Math.abs(channel[index] ?? 0));
      }
    }
    result[bucket] = peak;
  }
  return result;
}

export function cropToMonoPcm(
  buffer: AudioBuffer,
  selection: CropSelection,
  outputRate = OUTPUT_SAMPLE_RATE,
  maxClipSeconds = MAX_CLIP_SECONDS,
): Float32Array {
  const selected = clampSelection(selection, buffer.duration, maxClipSeconds);
  const duration = selected.endSeconds - selected.startSeconds;
  const outputLength = Math.max(1, Math.round(duration * outputRate));
  const output = new Float32Array(outputLength);
  const channels = Array.from({ length: buffer.numberOfChannels }, (_, i) => buffer.getChannelData(i));
  const startFrame = selected.startSeconds * buffer.sampleRate;

  for (let i = 0; i < outputLength; i++) {
    const sourcePosition = startFrame + (i * buffer.sampleRate) / outputRate;
    const left = Math.floor(sourcePosition);
    const fraction = sourcePosition - left;
    let sample = 0;
    for (const channel of channels) {
      const a = channel[Math.min(left, channel.length - 1)] ?? 0;
      const b = channel[Math.min(left + 1, channel.length - 1)] ?? a;
      sample += a + (b - a) * fraction;
    }
    output[i] = Math.max(-1, Math.min(1, sample / channels.length));
  }
  return output;
}

function writeAscii(view: DataView, offset: number, value: string): void {
  for (let i = 0; i < value.length; i++) view.setUint8(offset + i, value.charCodeAt(i));
}

export function encodePcm16Wav(samples: Float32Array, sampleRate = OUTPUT_SAMPLE_RATE): Blob {
  const buffer = new ArrayBuffer(44 + samples.length * 2);
  const view = new DataView(buffer);
  writeAscii(view, 0, "RIFF");
  view.setUint32(4, 36 + samples.length * 2, true);
  writeAscii(view, 8, "WAVE");
  writeAscii(view, 12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeAscii(view, 36, "data");
  view.setUint32(40, samples.length * 2, true);
  for (let i = 0; i < samples.length; i++) {
    const value = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(44 + i * 2, value < 0 ? value * 0x8000 : value * 0x7fff, true);
  }
  return new Blob([buffer], { type: "audio/wav" });
}
