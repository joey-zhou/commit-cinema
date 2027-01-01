import { describe, expect, it } from "vitest";
import { buildBattleComparison, findBestThreeHourWindow } from "../src/client/battle.js";
import {
  computeFrameTimestampUs,
  getExportDimensions,
  inferExportFormat,
  negotiateEncoderConfig,
} from "../src/export/webcodecsExporter.js";
import { findLocalChromiumBrowser } from "../src/server/headlessExport.js";
import type { TimelinePayload } from "../src/types.js";

describe("Zero-FFmpeg Exporter & Headless Browser Discovery", () => {
  it("infers export formats and enforces even pixel dimensions for H.264/VP9 compatibility", () => {
    expect(inferExportFormat("demo.mp4")).toBe("mp4");
    expect(inferExportFormat("REEL.WEBM")).toBe("webm");
    expect(inferExportFormat("./docs/assets/demo.gif")).toBe("gif");
    expect(inferExportFormat("./recap-poster.png")).toBe("png");
    expect(inferExportFormat(undefined)).toBe("mp4");

    expect(getExportDimensions("16:9", "mp4")).toEqual({ width: 1920, height: 1080 });
    expect(getExportDimensions("9:16", "mp4")).toEqual({ width: 1080, height: 1920 });
    expect(getExportDimensions("16:9", "gif")).toEqual({ width: 680, height: 382 });
    expect(getExportDimensions("9:16", "gif")).toEqual({ width: 382, height: 680 });
    expect(getExportDimensions("16:9", "png")).toEqual({ width: 1600, height: 900 });
    expect(getExportDimensions("9:16", "png")).toEqual({ width: 1080, height: 1920 });

    // Odd custom dimensions must round up to even integers required by YUV420 encoders.
    expect(getExportDimensions("16:9", "mp4", { width: 1281, height: 721 })).toEqual({
      width: 1282,
      height: 722,
    });

    // Deterministic 60fps microsecond timestamps across a 15s (900-frame) video.
    expect(computeFrameTimestampUs(0, 60)).toBe(0);
    expect(computeFrameTimestampUs(60, 60)).toBe(1_000_000);
    expect(computeFrameTimestampUs(900, 60)).toBe(15_000_000);
  });

  it("negotiates WebCodecs encoder profiles with graceful fallback from H.264 to VP9", async () => {
    const hwPreferred = await negotiateEncoderConfig(
      "mp4",
      1920,
      1080,
      60,
      10_000_000,
      async (cfg) => ({ supported: cfg.codec === "avc1.640028" && cfg.hardwareAcceleration === "prefer-hardware" }),
    );
    expect(hwPreferred.format).toBe("mp4");
    expect(hwPreferred.muxerCodec).toBe("avc");
    expect(hwPreferred.encoderConfig.codec).toBe("avc1.640028");

    // When H.264 is unavailable (e.g. open-source Chromium without proprietary codecs), fallback to VP9 WebM.
    const vp9Fallback = await negotiateEncoderConfig(
      "mp4",
      1920,
      1080,
      60,
      10_000_000,
      async (cfg) => ({ supported: cfg.codec.startsWith("vp09") }),
    );
    expect(vp9Fallback.format).toBe("webm");
    expect(vp9Fallback.muxerCodec).toBe("V_VP9");

    await expect(
      negotiateEncoderConfig("mp4", 1920, 1080, 60, 10_000_000, async () => ({ supported: false })),
    ).rejects.toThrow("No supported WebCodecs video encoder found");
  });

  it("discovers local Chromium/Chrome/Edge binaries across platforms and honors CHROME_PATH override", () => {
    const envHit = findLocalChromiumBrowser({
      platform: "linux",
      env: { CHROME_PATH: "/custom/bin/chromium" },
      exists: (p) => p === "/custom/bin/chromium",
    });
    expect(envHit).toBe("/custom/bin/chromium");

    const winEdgeHit = findLocalChromiumBrowser({
      platform: "win32",
      env: {
        ProgramFiles: "C:\\Program Files",
        "ProgramFiles(x86)": "C:\\Program Files (x86)",
      },
      exists: (p) => p.endsWith("msedge.exe"),
    });
    expect(winEdgeHit).toContain("msedge.exe");

    const missing = findLocalChromiumBrowser({
      platform: "darwin",
      env: {},
      exists: () => false,
    });
    expect(missing).toBeNull();
  });

  it("computes Repo vs Repo Battle metrics with midnight wrap-around peak hours and active file evolution", () => {
    const hourly = new Array<number>(24).fill(0);
    hourly[23] = 5;
    hourly[0] = 6;
    hourly[1] = 4;
    expect(findBestThreeHourWindow(hourly)).toEqual({
      startHour: 23,
      endHour: 2,
      commits: 15,
      label: "23:00–02:00 UTC",
    });

    const makePayload = (
      repoName: string,
      commits: TimelinePayload["commits"],
      paths: string[],
      aiCommits: number,
      tags: number,
    ): TimelinePayload => ({
      version: 1,
      meta: {
        repoName,
        durationSec: 20,
        fps: 60,
        totalFrames: 1200,
        startTs: commits[0].ts,
        endTs: commits[commits.length - 1].ts,
        folded: false,
        foldDepth: null,
        maxActiveNodes: 1000,
        peakActiveNodes: paths.length,
        peakRawNodes: paths.length,
        totalFilesTouched: paths.length,
      },
      authors: ["Alice"],
      paths,
      commits,
      milestones: Array.from({ length: tags }, (_, i) => ({
        tag: `v${i + 1}.0.0`,
        commitHash: `h${i}`,
        commitIndex: 0,
        ts: commits[0].ts,
        t: 0,
        frame: 0,
      })),
      storyEvents: [],
      activityBins: [],
      attribution: {
        totalCommits: commits.length,
        humanCommits: commits.length - aiCommits,
        aiAssistedCommits: aiCommits,
        aiAutonomousCommits: 0,
        aiCommits,
        aiRatio: aiCommits / commits.length,
        byTool: aiCommits > 0 ? { Claude: aiCommits } : {},
        dailyCurve: [],
      },
    });

    const day0 = Math.floor(Date.parse("2026-10-01T14:00:00Z") / 1000);
    const day10 = Math.floor(Date.parse("2026-10-11T15:00:00Z") / 1000);
    const left = makePayload(
      "org/alpha",
      [
        {
          hash: "a1",
          ts: day0,
          t: 0,
          frame: 0,
          authorId: 0,
          kind: "human",
          subject: "init",
          files: [
            { pathId: 0, status: "A", additions: 10, deletions: 0 },
            { pathId: 1, status: "A", additions: 5, deletions: 0 },
          ],
          cumHuman: 1,
          cumAi: 0,
        },
        {
          hash: "a2",
          ts: day10,
          t: 10,
          frame: 600,
          authorId: 0,
          kind: "ai-assisted",
          aiTool: "Claude",
          subject: "rename and delete",
          files: [
            { pathId: 2, prevPathId: 0, status: "R", additions: 1, deletions: 1 },
            { pathId: 1, status: "D", additions: 0, deletions: 5 },
          ],
          cumHuman: 1,
          cumAi: 1,
        },
      ],
      ["src/a.ts", "src/b.ts", "src/a-renamed.ts"],
      1,
      2,
    );
    const right = makePayload(
      "org/beta",
      [
        {
          hash: "b1",
          ts: day0,
          t: 0,
          frame: 0,
          authorId: 0,
          kind: "human",
          subject: "init",
          files: [{ pathId: 0, status: "A", additions: 10, deletions: 0 }],
          cumHuman: 1,
          cumAi: 0,
        },
        {
          hash: "b2",
          ts: day0 + 3600,
          t: 2,
          frame: 120,
          authorId: 0,
          kind: "human",
          subject: "add",
          files: [{ pathId: 1, status: "A", additions: 10, deletions: 0 }],
          cumHuman: 2,
          cumAi: 0,
        },
        {
          hash: "b3",
          ts: day10,
          t: 10,
          frame: 600,
          authorId: 0,
          kind: "human",
          subject: "add more",
          files: [{ pathId: 2, status: "A", additions: 10, deletions: 0 }],
          cumHuman: 3,
          cumAi: 0,
        },
      ],
      ["a.ts", "b.ts", "c.ts"],
      0,
      1,
    );

    const cmp = buildBattleComparison(left, right, 10);
    expect(cmp.left.fileScaleSeries[0]).toBe(2);
    expect(cmp.left.fileScaleSeries[9]).toBe(1); // renamed 0->2 and deleted 1 leaves only 1 active file
    expect(cmp.right.fileScaleSeries[0]).toBe(2);
    expect(cmp.right.fileScaleSeries[9]).toBe(3);
    expect(cmp.verdict.fasterCadence).toBe("right");
    expect(cmp.verdict.higherAiRatio).toBe("left");
    expect(cmp.verdict.moreReleases).toBe("left");
    expect(cmp.verdict.largerScale).toBe("tie");
  });
});
