/**
 * A segment lasts exactly as long as its step (#78).
 *
 * Segments used to come out short in two ways: the gap before a step's first
 * screencast frame was dropped, and the concat demuxer rounded the short
 * holds of a cursor glide to 1/25 s ticks. The narration track was padded to
 * the full step, so picture and voice drifted apart a little more each step,
 * and the closing -shortest mux cut the end of the narration off: a 131.7 s
 * walkthrough came out 119.1 s long, with its last line of speech gone.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it } from "vitest";
import { encodeSegment, framePlan, probeDurationMs, runFfmpeg } from "../src/assemble.js";

describe("frame plan", () => {
  it("has one entry per output frame for the whole step", () => {
    const plan = framePlan({ startMs: 10_000, endMs: 15_000, frames: [{ file: "a", tsMs: 10_800 }] });
    expect(plan).toHaveLength(150);
  });

  it("shows the first capture before it arrived, then the newest one at each moment", () => {
    const plan = framePlan({
      startMs: 0,
      endMs: 1_000,
      frames: [{ file: "a", tsMs: 400 }, { file: "b", tsMs: 500 }, { file: "c", tsMs: 510 }],
    });
    expect(plan[0]).toBe("a");          // 0 ms: nothing captured yet
    expect(plan[12]).toBe("a");         // 400 ms
    expect(plan[15]).toBe("b");         // 500 ms
    expect(plan[16]).toBe("c");         // 533 ms: b lasted under a frame
    expect(plan[29]).toBe("c");
  });
});

describe("an encoded segment", () => {
  const dirs: string[] = [];
  afterEach(async () => {
    for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
  });

  it("is as long as its step when the first frame arrives late and holds are short", async () => {
    const dir = await mkdtemp(join(tmpdir(), "videostroll-seg-"));
    dirs.push(dir);
    const a = join(dir, "a.png");
    const b = join(dir, "b.png");
    await runFfmpeg(["-y", "-f", "lavfi", "-i", "color=c=navy:s=320x180", "-frames:v", "1", a]);
    await runFfmpeg(["-y", "-f", "lavfi", "-i", "color=c=teal:s=320x180", "-frames:v", "1", b]);
    // The first capture turns up 1.5 s into a 5 s step, then a burst of
    // captures 20 ms apart, as a cursor glide produces.
    const frames = [{ file: a, tsMs: 1_500 }];
    for (let i = 0; i < 60; i++) frames.push({ file: i % 2 ? a : b, tsMs: 2_000 + i * 20 });
    const out = join(dir, "seg.mp4");
    const ms = await encodeSegment({ startMs: 0, endMs: 5_000, frames }, dir, out);
    expect(ms).toBe(5_000);
    expect(Math.abs((await probeDurationMs(out)) - 5_000)).toBeLessThanOrEqual(1_000 / 30);
  }, 90_000);
});
