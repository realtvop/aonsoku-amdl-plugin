import { describe, expect, test } from "bun:test";
import { wrapperSource } from "../src/amdl/accounts";
import {
  alacRepairChoice,
  amdlVersionChoice,
  bitDepthChoice,
  coverFormatChoice,
  coverSizeChoice,
  flacChoice,
  lyricsChoice,
  lyricsExtrasChoice,
  previewChoice,
  qualityChoice,
  sampleRateChoice,
} from "../src/choices";

describe("select choices", () => {
  test("the words the app shows and 0.5's short values read the same", () => {
    expect(qualityChoice("Lossless")).toBe("alac");
    expect(qualityChoice("alac")).toBe("alac");
    expect(qualityChoice("Dolby Atmos")).toBe("atmos");
    expect(qualityChoice("Custom")).toBe("custom");
    expect(qualityChoice("Default")).toBeNull();
    expect(sampleRateChoice("44.1 kHz")).toBe(44100);
    expect(sampleRateChoice("192000")).toBe(192000);
    expect(sampleRateChoice("Default")).toBeNull();
    expect(sampleRateChoice("50 kHz")).toBeNull();
    expect(bitDepthChoice("16-bit")).toBe(16);
    expect(bitDepthChoice("24")).toBe(24);
    expect(flacChoice("FLAC (.flac)")).toBe(true);
    expect(flacChoice("ALAC (.m4a)")).toBe(false);
    expect(flacChoice(undefined)).toBe(false);
    expect(lyricsChoice("Synced by word")).toBe("word");
    expect(lyricsChoice("word")).toBe("word");
    expect(lyricsChoice("None")).toBe("none");
    expect(lyricsChoice(undefined)).toBe("line");
    expect(lyricsExtrasChoice("Translation and romanization")).toEqual([
      "translation",
      "pronunciation",
    ]);
    expect(lyricsExtrasChoice("Romanization")).toEqual(["pronunciation"]);
    expect(lyricsExtrasChoice("both")).toEqual([
      "translation",
      "pronunciation",
    ]);
    expect(lyricsExtrasChoice("None")).toEqual([]);
    expect(coverSizeChoice("1400 px")).toBe("1400x1400");
    expect(coverSizeChoice("3000x3000")).toBe("3000x3000");
    expect(coverSizeChoice("800 px")).toBeNull();
    expect(coverFormatChoice("PNG")).toBe("png");
    expect(alacRepairChoice("Remove clicks")).toBe("conceal");
    expect(alacRepairChoice("Keep bit-exact")).toBe("end_only");
    expect(previewChoice("30-second clip")).toBe("clip");
    expect(amdlVersionChoice("2.7 (experimental)")).toBe("2.7");
    expect(amdlVersionChoice("2.4 (experimental)")).toBe("2.7");
    expect(amdlVersionChoice("2.3")).toBe("2.3");
    expect(amdlVersionChoice(undefined)).toBe("2.3");
    expect(previewChoice("Whole song")).toBe("full");
    expect(wrapperSource("On this server")).toBe("local");
    expect(wrapperSource("Remote")).toBe("remote");
  });
});
