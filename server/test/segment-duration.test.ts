/**
 * A segment lasts exactly as long as its step.
 *
 * The screencast sends a frame only when the page repaints, so a step's first
 * frame usually arrives some way into the step. Each segment used to start at
 * that frame and lose the gap before it, while the narration track was padded
 * to the full step. Picture and voice drifted apart a little more each step,
 * and the closing -shortest mux cut the end of the narration off: a 131.7 s
 * walkthrough came out 119.1 s long, with its last line of speech gone.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it } from "vitest";
import { encodeSegment, frameHolds, probeDurationMs, runFfmpeg } from "../src/assemble.js";

describe("frame holds", () => {
  it("holds the first frame from the step's start, not from when it arrived", () => {
    const holds = frameHolds({
      startMs: 10_000,
      endMs: 15_000,
      frames: [{ file: "a", tsMs: 10_800 }, { file: "b", tsMs: 12_000 }],
    });
    expect(holds.map((h) => h.holdS)).toEqual([2, 3]);
  });

  it("adds up to the whole step", () => {
    const seg = {
      startMs: 0,
      endMs: 7_250,
      frames: [700, 1_300, 1_340, 5_000].map((tsMs, i) => ({ file: `f${i}`, tsMs })),
    };
    const total = frameHolds(seg).reduce((s, h) => s + h.holdS, 0);
    expect(total).toBeCloseTo(7.25, 6);
  });
});

describe("an encoded segment", () => {
  const dirs: string[] = [];
  afterEach(async () => {
    for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
  });

  it("is as long as its step when the first frame arrives late", async () => {
    const dir = await mkdtemp(join(tmpdir(), "videostroll-seg-"));
    dirs.push(dir);
    const frame = join(dir, "frame.png");
    await runFfmpeg(["-y", "-f", "lavfi", "-i", "color=c=navy:s=320x180", "-frames:v", "1", frame]);
    // The first frame turns up 1.5 s into a 5 s step.
    const out = join(dir, "seg.mp4");
    const ms = await encodeSegment({ startMs: 0, endMs: 5_000, frames: [{ file: frame, tsMs: 1_500 }] }, dir, out);
    expect(ms).toBe(5_000);
    expect(Math.abs((await probeDurationMs(out)) - 5_000)).toBeLessThanOrEqual(1_000 / 30);
  }, 90_000);
});
