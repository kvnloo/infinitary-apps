import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { hear } from "./listen";
import type { Style } from "./player";
import { AEOLIAN, MAJOR } from "./styles/kit";
import { FAIR_WINDS } from "./styles/nautical";
import { TAVERN_EMBERS } from "./styles/pirate";

// The ask for a style like a song (docs/ambient-music.md): a song from this
// computer teaches a style its tempo and whether its key is major or minor.
// Each fixture is thirty seconds of a shipped style the app's own player
// rendered at crew level 2 (tests/fixtures/sound/README.md), so what it should
// hear is that style's own tempo and scale.

/** A fixture's samples: 8-bit mu-law (ITU-T G.711), half the bytes of 16-bit, as ffmpeg writes it. */
function samplesOf(name: string): { samples: Float32Array; rate: number } {
  const wav = readFileSync(join(__dirname, "../../../../tests/fixtures/sound", name));
  const fmt = wav.indexOf("fmt ", 12, "latin1");
  expect(wav.readUInt16LE(fmt + 8)).toBe(7);
  const data = wav.indexOf("data", 12, "latin1");
  const bytes = wav.subarray(data + 8, data + 8 + wav.readUInt32LE(data + 4));
  const samples = Float32Array.from(bytes, (byte) => {
    const u = ~byte & 0xff;
    const magnitude = ((((u & 0x0f) << 3) + 0x84) << ((u >> 4) & 0x07)) - 0x84;
    return (u & 0x80 ? -magnitude : magnitude) / 32_768;
  });
  return { samples, rate: wav.readUInt32LE(fmt + 12) };
}

function isMinor(style: Style): boolean {
  expect([MAJOR, AEOLIAN]).toContain(style.scale);
  return style.scale === AEOLIAN;
}

describe("hearing a song", () => {
  it.each([
    ["fair-winds.wav", FAIR_WINDS],
    ["tavern-embers.wav", TAVERN_EMBERS],
  ])("hears %s at its style's tempo and in its style's mode", (file, style) => {
    const { samples, rate } = samplesOf(file);
    const heard = hear(samples, rate);
    expect(heard).not.toBeNull();
    expect(Math.abs((heard?.bpm ?? 0) - style.bpm)).toBeLessThanOrEqual(2);
    expect(heard?.minor).toBe(isMinor(style));
  });

  it("hears nothing in too little or in silence", () => {
    const { samples, rate } = samplesOf("fair-winds.wav");
    expect(hear(samples.subarray(0, rate * 3), rate)).toBeNull();
    expect(hear(new Float32Array(rate * 12), rate)).toBeNull();
  });
});
