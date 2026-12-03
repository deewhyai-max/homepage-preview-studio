import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";

/**
 * Which encoder to run, in order of preference:
 *  1. FFMPEG_PATH, when the operator points at a specific binary;
 *  2. the ffmpeg shipped by the `ffmpeg-static` package, so a plain
 *     `npm install` is enough on a machine with nothing installed;
 *  3. `ffmpeg` from PATH (the container image installs it system-wide).
 */
export function ffmpegPath(env: NodeJS.ProcessEnv = process.env): string {
  const fromEnv = env["FFMPEG_PATH"];
  if (fromEnv) return fromEnv;

  try {
    const require = createRequire(import.meta.url);
    const bundled = require("ffmpeg-static");
    if (typeof bundled === "string" && bundled && existsSync(bundled)) return bundled;
  } catch {
    // Package not installed — fall through to the system binary.
  }

  return "ffmpeg";
}

/**
 * Cheap pre-flight so a missing encoder is reported before a recording starts,
 * instead of after minutes of scrolling.
 */
export function checkFfmpeg(env: NodeJS.ProcessEnv = process.env): { ok: boolean; path: string; message?: string } {
  const bin = ffmpegPath(env);
  const probe = spawnSync(bin, ["-version"], { encoding: "utf8", timeout: 15_000 });
  if (probe.error || probe.status !== 0) {
    return {
      ok: false,
      path: bin,
      message:
        `Could not run the video encoder ("${bin}"). ` +
        "Run `npm install` inside the worker folder, or install FFmpeg and set FFMPEG_PATH to its full path.",
    };
  }
  return { ok: true, path: bin };
}
