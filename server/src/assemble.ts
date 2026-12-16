// Evomedia.net evo.videostroll — https://github.com/evomedia-net/evo.videostroll
// Created by Kelly Michels · dev@evomedia.net
// Licensed under the MIT License. See LICENSE.

/**
 * Turns captured frames and the audio timeline into the deliverables, with
 * ffmpeg from ffmpeg-static so nothing needs installing by hand.
 *
 * Per step: frames -> a constant-30fps MP4 segment, one output frame per
 * thirtieth of a second showing the newest capture at that moment (see
 * framePlan), so a still page repeats one capture and a cursor glide steps
 * through many. Then segments
 * concatenate stream-copy (identical encoder settings), the WAV timeline muxes
 * in as AAC, and step boundaries become MP4 chapters.
 */
import { spawn } from "node:child_process";
import { copyFile, link, mkdtemp, rm, writeFile } from "node:fs/promises";
import { extname, join } from "node:path";
import ffmpegPath from "ffmpeg-static";
import type { Frame } from "./recorder.js";

export const FPS = 30;

export function ffmpegBinary(): string {
  if (!ffmpegPath) throw new Error("ffmpeg-static has no binary for this platform");
  return ffmpegPath;
}

export async function runFfmpeg(args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(ffmpegBinary(), ["-hide_banner", "-loglevel", "error", ...args], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve(out + err) : reject(new Error(`ffmpeg exited ${code}: ${err.trim().slice(-800)}`))));
  });
}

/** ffconcat needs forward slashes and escaped quotes even on Windows. */
function concatPath(p: string): string {
  return p.replace(/\\/g, "/").replace(/'/g, "'\\''");
}

export interface SegmentInput {
  frames: Frame[];
  startMs: number;
  endMs: number;
}

/**
 * Which captured frame is on screen at each output frame, at a constant
 * FPS, for the whole step: round((endMs - startMs) * FPS / 1000) entries.
 *
 * Output frame k shows the newest capture taken at or before its own time.
 * Before the first capture it shows the first capture: the screencast sends a
 * frame only when the page repaints, so the first one often lands hundreds of
 * milliseconds into the step, and the page looked like that already.
 *
 * WHY A FRAME PER OUTPUT FRAME, NOT ONE ENTRY PER CAPTURE WITH A DURATION.
 * That was the old way, through the concat demuxer's `duration` lines, and it
 * lost time twice. It held the first capture from its own timestamp, so the
 * lead-in was dropped. And the demuxer times still images in 1/25 s ticks, so
 * the many short holds of a cursor glide were rounded and collided, and the
 * fps filter ended each segment early. Every segment came out short, the
 * narration (padded to the full step) fell further behind the picture with
 * each step, and the closing -shortest mux cut the last line of speech: a
 * 16-step walkthrough lost 12.7 s of its 131.7 s (#78). A numbered sequence
 * read at a fixed -framerate has no timestamps to round.
 */
export function framePlan(seg: SegmentInput): string[] {
  if (seg.frames.length === 0) throw new Error("segment has no frames");
  const count = Math.max(1, Math.round(((seg.endMs - seg.startMs) * FPS) / 1000));
  const plan: string[] = [];
  let j = 0;
  for (let k = 0; k < count; k++) {
    const t = seg.startMs + (k * 1000) / FPS;
    while (j + 1 < seg.frames.length && seg.frames[j + 1].tsMs <= t) j++;
    plan.push(seg.frames[j].file);
  }
  return plan;
}

/**
 * Encode one step. Returns the segment's duration in ms, which is
 * endMs - startMs; the video is that long to the nearest frame.
 */
export async function encodeSegment(seg: SegmentInput, workDir: string, outMp4: string): Promise<number> {
  const plan = framePlan(seg);
  const durationMs = Math.max(1, seg.endMs - seg.startMs);
  const ext = extname(plan[0]) || ".jpg";
  const seq = await mkdtemp(join(workDir, "seq-"));
  try {
    // Hard links: the same capture repeated costs no disk. A volume that
    // refuses them gets copies.
    await Promise.all(plan.map(async (file, k) => {
      const to = join(seq, `${String(k).padStart(6, "0")}${ext}`);
      await link(file, to).catch(() => copyFile(file, to));
    }));
    await runFfmpeg([
      "-y",
      "-framerate", String(FPS), "-start_number", "0", "-i", join(seq, `%06d${ext}`),
      "-vf", "scale=trunc(iw/2)*2:trunc(ih/2)*2,format=yuv420p",
      "-r", String(FPS),
      "-c:v", "libx264", "-preset", "veryfast", "-crf", "23",
      "-an",
      outMp4,
    ]);
  } finally {
    await rm(seq, { recursive: true, force: true });
  }
  return durationMs;
}

export async function concatSegments(segments: string[], workDir: string, outMp4: string): Promise<void> {
  const list = join(workDir, "segments.ffconcat");
  await writeFile(list, ["ffconcat version 1.0", ...segments.map((s) => `file '${concatPath(s)}'`)].join("\n") + "\n", "utf8");
  await runFfmpeg(["-y", "-f", "concat", "-safe", "0", "-i", list, "-c", "copy", outMp4]);
}

export interface Chapter {
  title: string;
  startMs: number;
  endMs: number;
}

export async function writeChapters(chapters: Chapter[], file: string): Promise<void> {
  const esc = (s: string) => s.replace(/([=;#\\\n])/g, "\\$1");
  const body = chapters.map((c) => `[CHAPTER]\nTIMEBASE=1/1000\nSTART=${c.startMs}\nEND=${c.endMs}\ntitle=${esc(c.title)}\n`).join("\n");
  await writeFile(file, `;FFMETADATA1\n\n${body}`, "utf8");
}

export interface MuxOptions {
  video: string;
  audioWav: string;
  out: string;
  chaptersFile?: string;
  /** Burn a subtitle file into the frames (re-encodes video). */
  burnSubtitles?: string;
  title?: string;
}

export async function mux(o: MuxOptions): Promise<void> {
  const args = ["-y", "-i", o.video, "-i", o.audioWav];
  if (o.chaptersFile) args.push("-i", o.chaptersFile, "-map_metadata", "2");
  args.push("-map", "0:v:0", "-map", "1:a:0");
  if (o.burnSubtitles) {
    // ffmpeg's subtitles filter takes its own escaping of ':' and '\'.
    const sub = o.burnSubtitles.replace(/\\/g, "/").replace(/:/g, "\\:");
    args.push("-vf", `subtitles='${sub}'`, "-c:v", "libx264", "-preset", "veryfast", "-crf", "23");
  } else {
    args.push("-c:v", "copy");
  }
  args.push("-c:a", "aac", "-b:a", "128k", "-shortest", "-movflags", "+faststart");
  if (o.title) args.push("-metadata", `title=${o.title}`);
  args.push(o.out);
  await runFfmpeg(args);
}

/** Duration by parsing ffmpeg's own probe line; ffmpeg-static ships no ffprobe. */
export async function probeDurationMs(file: string): Promise<number> {
  const text = await new Promise<string>((resolve) => {
    const child = spawn(ffmpegBinary(), ["-hide_banner", "-i", file, "-f", "null", "-"], { stdio: ["ignore", "pipe", "pipe"] });
    let err = "";
    child.stderr.on("data", (d) => (err += d));
    child.on("close", () => resolve(err));
    child.on("error", () => resolve(err));
  });
  const m = /Duration:\s*(\d+):(\d+):(\d+)\.(\d+)/.exec(text);
  if (!m) throw new Error(`could not read duration of ${file}`);
  const [, h, mi, s, frac] = m;
  return ((+h * 60 + +mi) * 60 + +s) * 1000 + Math.round(+`0.${frac}` * 1000);
}
