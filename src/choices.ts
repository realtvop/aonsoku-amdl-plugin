/**
 * The settings' and workflow's select choices, read back. The app shows a
 * choice as its value, so values are words ("Lossless", "192 kHz"); the
 * short values of 0.5 and earlier ("alac", "192000") still read the same.
 */
import type { Quality } from "./amdl/download";
import type { AmdlLine } from "./amdl/engine";

const key = (value: unknown) =>
  String(value ?? "")
    .trim()
    .toLowerCase();

const QUALITY: Record<string, Quality> = {
  alac: "alac",
  lossless: "alac",
  atmos: "atmos",
  "dolby atmos": "atmos",
  aac: "aac",
  custom: "custom",
};

/** A quality choice, or null for "Default" and anything unknown. */
export function qualityChoice(value: unknown): Quality | null {
  return QUALITY[key(value)] ?? null;
}

const SAMPLE_RATES = new Set([44100, 48000, 96000, 192000]);

/** "192 kHz", "44.1 kHz" or "192000" in Hz, or null. */
export function sampleRateChoice(value: unknown): number | null {
  const number = Number.parseFloat(key(value));
  if (!Number.isFinite(number)) return null;
  const hz = Math.round(number < 1000 ? number * 1000 : number);
  return SAMPLE_RATES.has(hz) ? hz : null;
}

/** "16-bit" or "16" is 16; anything else 24. */
export function bitDepthChoice(value: unknown): 16 | 24 {
  return Number.parseInt(key(value), 10) === 16 ? 16 : 24;
}

export function lyricsChoice(value: unknown): "line" | "word" | "none" {
  const choice = key(value);
  if (choice === "none") return "none";
  return choice === "word" || choice.endsWith("by word") ? "word" : "line";
}

export function lyricsExtrasChoice(
  value: unknown,
): ("translation" | "pronunciation")[] {
  const choice = key(value);
  const translation = choice.includes("translation") || choice === "both";
  const romanization =
    choice.includes("romanization") ||
    choice === "pronunciation" ||
    choice === "both";
  return [
    ...(translation ? (["translation"] as const) : []),
    ...(romanization ? (["pronunciation"] as const) : []),
  ];
}

/** "FLAC" saves lossless songs as FLAC; anything else as Apple's ALAC. */
export function flacChoice(value: unknown): boolean {
  return key(value).startsWith("flac");
}

const COVER_SIZES = new Set([5000, 3000, 1400, 600]);

/** "3000 px" or "3000x3000" as AMDL's "3000x3000", or null. */
export function coverSizeChoice(value: unknown): string | null {
  const size = Number.parseInt(key(value), 10);
  return COVER_SIZES.has(size) ? `${size}x${size}` : null;
}

export function coverFormatChoice(value: unknown): "jpg" | "png" {
  return key(value) === "png" ? "png" : "jpg";
}

/** "Remove clicks" (or "conceal") smooths damaged samples; else bit-exact. */
export function alacRepairChoice(value: unknown): "end_only" | "conceal" {
  const choice = key(value);
  return choice === "conceal" || choice === "remove clicks"
    ? "conceal"
    : "end_only";
}

/**
 * The AMDL line to run: 2.3 unless 2.7 is chosen. "2.4 (experimental)", its
 * choice up to 0.7, means 2.7 now.
 */
export function amdlVersionChoice(value: unknown): AmdlLine {
  return /^2\.[47]/.test(key(value)) ? "2.7" : "2.3";
}

export function previewChoice(value: unknown): "full" | "clip" {
  const choice = key(value);
  return choice === "clip" || choice.startsWith("30") ? "clip" : "full";
}
