import { existsSync } from "node:fs";
import { isAbsolute } from "node:path";
import { describe, expect, it } from "vitest";

import { checkFfmpeg, ffmpegPath } from "./ffmpeg.ts";

describe("ffmpegPath", () => {
  it("uses FFMPEG_PATH when the operator points at a binary", () => {
    expect(ffmpegPath({ FFMPEG_PATH: "C:\\tools\\ffmpeg.exe" })).toBe("C:\\tools\\ffmpeg.exe");
  });

  it("ignores an empty FFMPEG_PATH", () => {
    const resolved = ffmpegPath({ FFMPEG_PATH: "" });
    expect(resolved).not.toBe("");
  });

  it("resolves to a binary that is actually on disk", () => {
    const resolved = ffmpegPath({});
    expect(typeof resolved).toBe("string");
    // Either the bundled/absolute encoder, or the bare PATH fallback.
    if (resolved !== "ffmpeg") {
      expect(isAbsolute(resolved)).toBe(true);
      expect(existsSync(resolved)).toBe(true);
    }
  });
});

describe("checkFfmpeg", () => {
  it("reports a missing encoder instead of pretending it works", () => {
    const r = checkFfmpeg({ FFMPEG_PATH: "/nonexistent/ffmpeg-binary" });
    expect(r.ok).toBe(false);
    expect(r.message).toContain("/nonexistent/ffmpeg-binary");
    expect(r.message).toContain("npm install");
  });

  it("accepts the encoder the worker would actually run", () => {
    const r = checkFfmpeg();
    expect(r.ok).toBe(true);
    expect(r.path).toBe(ffmpegPath());
  });
});
