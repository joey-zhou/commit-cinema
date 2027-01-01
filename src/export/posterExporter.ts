import { CINEMA_THEMES, type CinemaPalette } from "../renderer/themes.js";
import { extractModuleKey, resolveDominantModulePrefix } from "../timeline/compressor.js";
import type { AspectRatio, CinemaTheme, StoryEventKind, TimelinePayload } from "../types.js";

export const FONT_MONO = 'ui-monospace, "Cascadia Mono", "SFMono-Regular", Menlo, Consolas, monospace';
export const FONT_SANS = '"Segoe UI", system-ui, -apple-system, BlinkMacSystemFont, sans-serif';

export type PosterVariant = "poster" | "social-card";

export interface PosterExportOptions {
  timeline: TimelinePayload;
  aspect: AspectRatio;
  theme: CinemaTheme;
  noWatermark: boolean;
  /** "social-card" renders an exact 1270x760 Product Hunt / OG card; "poster" renders 16:9 (1600x900) or 9:16 (1080x1920). */
  variant?: PosterVariant;
  /** Optional eyebrow heading override (e.g. "LAST 30 DAYS", "LAST 90 DAYS"). */
  windowLabel?: string;
}

interface ModuleSummary {
  key: string;
  activeFiles: number;
  aiTouches: number;
  totalTouches: number;
}

export function formatUtcDate(unixSeconds: number): string {
  if (!unixSeconds || unixSeconds <= 0) return "---- -- --";
  const d = new Date(unixSeconds * 1000);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

export function formatNumber(n: number): string {
  return n.toLocaleString("en-US");
}

export function drawRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
): void {
  const radius = Math.min(r, w * 0.5, h * 0.5);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.arcTo(x + w, y, x + w, y + h, radius);
  ctx.arcTo(x + w, y + h, x, y + h, radius);
  ctx.arcTo(x, y + h, x, y, radius);
  ctx.arcTo(x, y, x + w, y, radius);
  ctx.closePath();
}

export function truncateText(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string {
  if (maxWidth <= 8) return "";
  if (ctx.measureText(text).width <= maxWidth) return text;
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (ctx.measureText(`${text.slice(0, mid)}…`).width <= maxWidth) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  return lo > 0 ? `${text.slice(0, lo)}…` : "…";
}

function colorForStoryEvent(kind: StoryEventKind, palette: CinemaPalette): string {
  switch (kind) {
    case "genesis":
      return palette.humanHex;
    case "release":
      return palette.aiAssistedHex;
    case "module-born":
      return "#2DD4BF";
    case "ai-first":
      return palette.aiAutoHex;
    case "surge":
      return "#818CF8";
  }
}

export function computeTopModules(timeline: TimelinePayload, maxCount = 6): ModuleSummary[] {
  const dominant = resolveDominantModulePrefix(timeline.paths);
  const activeFiles = new Set<string>();
  const touches = new Map<string, { total: number; ai: number }>();

  for (const c of timeline.commits) {
    for (const f of c.files) {
      const fp = timeline.paths[f.pathId];
      if (!fp) continue;
      if (f.status === "D") {
        activeFiles.delete(fp);
      } else {
        if (f.status === "R" && f.prevPathId !== undefined) {
          const prev = timeline.paths[f.prevPathId];
          if (prev) activeFiles.delete(prev);
        }
        activeFiles.add(fp);
      }
      const mk = extractModuleKey(fp, dominant);
      let entry = touches.get(mk);
      if (!entry) {
        entry = { total: 0, ai: 0 };
        touches.set(mk, entry);
      }
      entry.total++;
      if (c.kind !== "human") entry.ai++;
    }
  }

  const counts = new Map<string, number>();
  for (const fp of activeFiles) {
    const mk = extractModuleKey(fp, dominant);
    counts.set(mk, (counts.get(mk) ?? 0) + 1);
  }

  return Array.from(counts.entries())
    .filter(([key]) => key !== "(root)")
    .map(([key, active]) => {
      const t = touches.get(key);
      return {
        key,
        activeFiles: active,
        totalTouches: t?.total ?? active,
        aiTouches: t?.ai ?? 0,
      };
    })
    .sort((a, b) => b.activeFiles - a.activeFiles || b.totalTouches - a.totalTouches)
    .slice(0, maxCount);
}

function resolveReportHeading(startTs: number, endTs: number): string {
  if (!startTs || !endTs) return "CODEBASE EVOLUTION REPORT";
  const y0 = new Date(startTs * 1000).getUTCFullYear();
  const y1 = new Date(endTs * 1000).getUTCFullYear();
  return y0 === y1 ? `${y1} YEAR IN CODE` : `${y0}–${y1} CODEBASE EVOLUTION`;
}

export function drawBackground(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  palette: CinemaPalette,
): void {
  const grad = ctx.createRadialGradient(w * 0.55, h * 0.35, 40, w * 0.5, h * 0.5, Math.max(w, h) * 0.78);
  grad.addColorStop(0, palette.bgInnerHex);
  grad.addColorStop(1, palette.bgOuterHex);
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, w, h);

  // Subtle architectural dot grid
  ctx.fillStyle = "rgba(125, 166, 219, 0.08)";
  const step = Math.round(Math.min(w, h) * 0.045);
  for (let gx = step; gx < w; gx += step) {
    for (let gy = step; gy < h; gy += step) {
      ctx.fillRect(gx, gy, 1.5, 1.5);
    }
  }

  // Soft ambient corner glows (cool cyan top-left, electric amber bottom-right)
  const g1 = ctx.createRadialGradient(w * 0.12, h * 0.12, 10, w * 0.12, h * 0.12, w * 0.42);
  g1.addColorStop(0, "rgba(56, 189, 248, 0.10)");
  g1.addColorStop(1, "rgba(56, 189, 248, 0)");
  ctx.fillStyle = g1;
  ctx.fillRect(0, 0, w, h);

  const g2 = ctx.createRadialGradient(w * 0.88, h * 0.82, 10, w * 0.88, h * 0.82, w * 0.4);
  g2.addColorStop(0, "rgba(245, 158, 11, 0.09)");
  g2.addColorStop(1, "rgba(245, 158, 11, 0)");
  ctx.fillStyle = g2;
  ctx.fillRect(0, 0, w, h);
}

export function drawPanel(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
  palette: CinemaPalette,
): void {
  drawRoundedRect(ctx, x, y, w, h, r);
  ctx.fillStyle = palette.hudPanelBg;
  ctx.fill();
  ctx.lineWidth = 1.2;
  ctx.strokeStyle = palette.hudBorder;
  ctx.stroke();
}

function drawWaveformPanel(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  s: number,
  timeline: TimelinePayload,
  palette: CinemaPalette,
): void {
  drawPanel(ctx, x, y, w, h, 14 * s, palette);

  const pad = Math.round(22 * s);
  ctx.textAlign = "left";
  ctx.font = `600 ${Math.round(13 * s)}px ${FONT_MONO}`;
  ctx.fillStyle = palette.hudMuted;
  ctx.fillText("ACTIVITY WAVEFORM & KEY MILESTONES", x + pad, y + Math.round(28 * s));

  const bins = timeline.activityBins ?? [];
  const events = timeline.storyEvents ?? [];
  const totalFrames = Math.max(1, timeline.meta.totalFrames - 1);

  const trackX = x + pad;
  const trackW = w - pad * 2;
  const labelBandY = y + Math.round(58 * s);
  const bottomY = y + h - Math.round(22 * s);
  const maxBarH = Math.max(36 * s, bottomY - labelBandY - Math.round(12 * s));

  ctx.beginPath();
  ctx.moveTo(trackX, bottomY);
  ctx.lineTo(trackX + trackW, bottomY);
  ctx.strokeStyle = "rgba(184, 204, 232, 0.18)";
  ctx.lineWidth = 1;
  ctx.stroke();

  if (bins.length > 0) {
    let peak = 1;
    for (const b of bins) {
      const sum = b.humanCommits + b.aiCommits;
      if (sum > peak) peak = sum;
    }
    const gap = Math.max(1.5, 2.5 * s);
    const barW = Math.max(2, trackW / bins.length - gap);
    for (const b of bins) {
      const sum = b.humanCommits + b.aiCommits;
      if (sum <= 0) continue;
      const bx = trackX + b.progress * (trackW - barW);
      const totalH = Math.max(3 * s, Math.pow(sum / peak, 0.72) * maxBarH);
      const aiH = totalH * (b.aiCommits / sum);
      const humanH = totalH - aiH;

      if (humanH > 0.5) {
        ctx.fillStyle = "rgba(56, 189, 248, 0.78)";
        ctx.fillRect(bx, bottomY - humanH, barW, humanH);
      }
      if (aiH > 0.5) {
        ctx.fillStyle = palette.aiAssistedHex;
        ctx.fillRect(bx, bottomY - totalH, barW, aiH);
      }
    }
  }

  ctx.font = `600 ${Math.round(12 * s)}px ${FONT_MONO}`;
  const labelCandidates: Array<{
    mx: number;
    color: string;
    label: string;
    priority: number;
    order: number;
  }> = [];

  events.forEach((ev, idx) => {
    const ratio = Math.min(1, Math.max(0, ev.frame / totalFrames));
    const mx = trackX + ratio * trackW;
    const color = colorForStoryEvent(ev.kind, palette);

    ctx.beginPath();
    ctx.moveTo(mx, labelBandY);
    ctx.lineTo(mx, bottomY);
    ctx.strokeStyle = color;
    ctx.globalAlpha = 0.7;
    ctx.lineWidth = 1.4;
    ctx.stroke();
    ctx.globalAlpha = 1;

    ctx.beginPath();
    ctx.arc(mx, labelBandY, 3.2 * s, 0, Math.PI * 2);
    ctx.fillStyle = color;
    ctx.fill();

    const shortLabel =
      ev.kind === "genesis"
        ? "START"
        : ev.kind === "ai-first"
          ? "AI ERA"
          : ev.kind === "release"
            ? ev.title
            : ev.kind === "module-born"
              ? ev.title.split("/").pop() || ev.title
              : "SURGE";

    // Reserve label space for pivotal story turning points before secondary milestones.
    const priority =
      ev.kind === "ai-first" || ev.kind === "genesis"
        ? 0
        : ev.kind === "release"
          ? 1
          : 2;
    labelCandidates.push({ mx, color, label: shortLabel, priority, order: idx });
  });

  labelCandidates.sort((a, b) => a.priority - b.priority || a.order - b.order);
  const placed: Array<{ left: number; right: number }> = [];
  const labelGap = 6 * s;

  for (const item of labelCandidates) {
    const lw = ctx.measureText(item.label).width;
    const cx = Math.max(trackX + lw * 0.5, Math.min(trackX + trackW - lw * 0.5, item.mx));
    const left = cx - lw * 0.5;
    const right = cx + lw * 0.5;
    const collides = placed.some((box) => left < box.right + labelGap && right + labelGap > box.left);
    if (!collides) {
      ctx.textAlign = "center";
      ctx.fillStyle = item.color;
      ctx.fillText(item.label, cx, labelBandY - Math.round(9 * s));
      placed.push({ left, right });
    }
  }
}

function renderSocialCard1270(
  ctx: CanvasRenderingContext2D,
  timeline: TimelinePayload,
  palette: CinemaPalette,
  noWatermark: boolean,
  windowLabel?: string,
): void {
  const width = 1270;
  const height = 760;
  drawBackground(ctx, width, height, palette);

  const padX = 50;
  const padY = 40;
  const innerW = width - padX * 2;
  const attr = timeline.attribution;
  const topModules = computeTopModules(timeline, 4);

  // Header row with eyebrow badge, bold repo name, and compact Human/AI ratio hero card.
  const heading = windowLabel || resolveReportHeading(timeline.meta.startTs, timeline.meta.endTs);
  ctx.textAlign = "left";
  ctx.font = `700 12px ${FONT_MONO}`;
  const badgeW = Math.ceil(ctx.measureText(heading).width) + 20;
  drawRoundedRect(ctx, padX, padY, badgeW, 24, 12);
  ctx.fillStyle = "rgba(56, 189, 248, 0.14)";
  ctx.fill();
  ctx.strokeStyle = "rgba(56, 189, 248, 0.42)";
  ctx.lineWidth = 1;
  ctx.stroke();
  ctx.fillStyle = palette.humanHex;
  ctx.fillText(heading, padX + 10, padY + 16);

  ctx.font = `700 44px ${FONT_SANS}`;
  ctx.fillStyle = palette.hudText;
  ctx.fillText(truncateText(ctx, timeline.meta.repoName, innerW - 284), padX, padY + 72);

  const dateSpan = `${formatUtcDate(timeline.meta.startTs)}  →  ${formatUtcDate(timeline.meta.endTs)}`;
  ctx.font = `500 15px ${FONT_MONO}`;
  ctx.fillStyle = palette.hudMuted;
  ctx.fillText(dateSpan, padX, padY + 100);

  // Right hero ratio pill
  const heroW = 256;
  const heroH = 98;
  const heroX = width - padX - heroW;
  const heroY = padY + 4;
  drawPanel(ctx, heroX, heroY, heroW, heroH, 14, palette);
  const humanPct = (1 - attr.aiRatio) * 100;
  const aiPct = attr.aiRatio * 100;

  ctx.textAlign = "center";
  ctx.font = `600 11px ${FONT_MONO}`;
  ctx.fillStyle = palette.hudMuted;
  ctx.fillText("HUMAN", heroX + heroW * 0.25, heroY + 28);
  ctx.fillText("AI ASSIST", heroX + heroW * 0.75, heroY + 28);

  ctx.font = `700 30px ${FONT_MONO}`;
  ctx.fillStyle = palette.humanHex;
  ctx.fillText(`${humanPct.toFixed(1)}%`, heroX + heroW * 0.25, heroY + 68);
  ctx.fillStyle = attr.aiCommits > 0 ? palette.aiAssistedHex : palette.hudMuted;
  ctx.fillText(`${aiPct.toFixed(1)}%`, heroX + heroW * 0.75, heroY + 68);

  ctx.beginPath();
  ctx.moveTo(heroX + heroW * 0.5, heroY + 18);
  ctx.lineTo(heroX + heroW * 0.5, heroY + heroH - 18);
  ctx.strokeStyle = palette.hudBorder;
  ctx.lineWidth = 1;
  ctx.stroke();

  // KPI strip
  const kpiTop = padY + 122;
  const kpiGap = 14;
  const kpiCardW = (innerW - kpiGap * 3) / 4;
  const kpiCardH = 90;
  const kpis = [
    { label: "COMMITS", value: formatNumber(attr.totalCommits), color: palette.hudText },
    { label: "ACTIVE FILES", value: formatNumber(timeline.meta.peakActiveNodes), color: palette.humanHex },
    { label: "RELEASE TAGS", value: formatNumber(timeline.milestones.length), color: "#2DD4BF" },
    {
      label: "AI COMMITS",
      value: formatNumber(attr.aiCommits),
      color: attr.aiCommits > 0 ? palette.aiAssistedHex : palette.hudMuted,
    },
  ];
  kpis.forEach((kpi, idx) => {
    const kx = padX + idx * (kpiCardW + kpiGap);
    drawPanel(ctx, kx, kpiTop, kpiCardW, kpiCardH, 12, palette);
    ctx.textAlign = "left";
    ctx.font = `600 11.5px ${FONT_MONO}`;
    ctx.fillStyle = palette.hudMuted;
    ctx.fillText(kpi.label, kx + 18, kpiTop + 28);
    ctx.font = `700 34px ${FONT_MONO}`;
    ctx.fillStyle = kpi.color;
    ctx.fillText(kpi.value, kx + 18, kpiTop + 70);
  });

  // Human vs AI dual-color bar
  const barTop = kpiTop + kpiCardH + 16;
  const barH = 96;
  drawPanel(ctx, padX, barTop, innerW, barH, 12, palette);
  const bp = 20;
  const bw = innerW - bp * 2;

  ctx.textAlign = "left";
  ctx.font = `700 14px ${FONT_MONO}`;
  ctx.fillStyle = palette.humanHex;
  ctx.fillText(`HUMAN ${humanPct.toFixed(1)}% (${formatNumber(attr.humanCommits)})`, padX + bp, barTop + 31);
  ctx.textAlign = "right";
  ctx.fillStyle = attr.aiCommits > 0 ? palette.aiAssistedHex : palette.hudMuted;
  ctx.fillText(`AI ${aiPct.toFixed(1)}% (${formatNumber(attr.aiCommits)})`, padX + innerW - bp, barTop + 31);

  const trackY = barTop + 44;
  const trackH = 14;
  drawRoundedRect(ctx, padX + bp, trackY, bw, trackH, 7);
  ctx.fillStyle = "rgba(255, 255, 255, 0.08)";
  ctx.fill();

  ctx.save();
  drawRoundedRect(ctx, padX + bp, trackY, bw, trackH, 7);
  ctx.clip();
  const hw = bw * (1 - attr.aiRatio);
  ctx.fillStyle = palette.humanHex;
  ctx.fillRect(padX + bp, trackY, hw, trackH);
  if (bw - hw > 0.5) {
    const ag = ctx.createLinearGradient(padX + bp + hw, trackY, padX + bp + bw, trackY);
    ag.addColorStop(0, palette.aiAssistedHex);
    ag.addColorStop(1, palette.aiAutoHex);
    ctx.fillStyle = ag;
    ctx.fillRect(padX + bp + hw, trackY, bw - hw, trackH);
  }
  ctx.restore();

  const toolEntries = Object.entries(attr.byTool).sort((a, b) => b[1] - a[1]);
  ctx.textAlign = "left";
  ctx.font = `500 12.5px ${FONT_MONO}`;
  ctx.fillStyle = palette.hudMuted;
  const toolLine =
    toolEntries.length > 0
      ? `AI TOOLS:  ${toolEntries.map(([t, n]) => `${t} (${n})`).join("  ·  ")}`
      : "100% HUMAN AUTHORED IN THIS WINDOW";
  ctx.fillText(truncateText(ctx, toolLine, bw), padX + bp, barTop + barH - 16);

  // Lower 2-column row: Top 4 modules + Waveform
  const lowerTop = barTop + barH + 16;
  const lowerH = height - lowerTop - 44;
  const colGap = 16;
  const modW = Math.round(innerW * 0.41);
  const waveW = innerW - modW - colGap;

  drawPanel(ctx, padX, lowerTop, modW, lowerH, 12, palette);
  ctx.textAlign = "left";
  ctx.font = `600 12px ${FONT_MONO}`;
  ctx.fillStyle = palette.hudMuted;
  ctx.fillText("CORE ARCHITECTURE MODULES", padX + 20, lowerTop + 26);

  const maxFiles = Math.max(1, topModules[0]?.activeFiles ?? 1);
  const mRowStart = lowerTop + 48;
  const mRowH = Math.min(54, Math.floor((lowerH - 64) / Math.max(1, topModules.length)));
  const mBarW = modW - 40;
  topModules.forEach((mod, i) => {
    const ry = mRowStart + i * mRowH;
    ctx.textAlign = "left";
    ctx.font = `600 14px ${FONT_MONO}`;
    ctx.fillStyle = palette.hudText;
    ctx.fillText(truncateText(ctx, mod.key, mBarW * 0.7), padX + 20, ry + 15);
    ctx.textAlign = "right";
    ctx.font = `500 13px ${FONT_MONO}`;
    ctx.fillStyle = palette.hudMuted;
    ctx.fillText(`${formatNumber(mod.activeFiles)} files`, padX + modW - 20, ry + 15);

    const by = ry + 23;
    drawRoundedRect(ctx, padX + 20, by, mBarW, 7, 3.5);
    ctx.fillStyle = "rgba(255, 255, 255, 0.08)";
    ctx.fill();

    const fillW = Math.max(8, (mod.activeFiles / maxFiles) * mBarW);
    const aiFrac = mod.totalTouches > 0 ? Math.min(1, mod.aiTouches / mod.totalTouches) : 0;
    ctx.save();
    drawRoundedRect(ctx, padX + 20, by, fillW, 7, 3.5);
    ctx.clip();
    ctx.fillStyle = palette.humanHex;
    ctx.fillRect(padX + 20, by, fillW * (1 - aiFrac), 7);
    if (aiFrac > 0.01) {
      ctx.fillStyle = palette.aiAssistedHex;
      ctx.fillRect(padX + 20 + fillW * (1 - aiFrac), by, fillW * aiFrac, 7);
    }
    ctx.restore();
  });

  drawWaveformPanel(ctx, padX + modW + colGap, lowerTop, waveW, lowerH, 0.92, timeline, palette);

  if (!noWatermark) {
    ctx.textAlign = "right";
    ctx.font = `600 12.5px ${FONT_MONO}`;
    ctx.fillStyle = palette.hudMuted;
    ctx.globalAlpha = 0.72;
    ctx.fillText(
      "commit-cinema · Zero-FFmpeg · 100% Local · github.com/joey-zhou/commit-cinema",
      width - padX,
      height - 16,
    );
    ctx.globalAlpha = 1;
  }
}

/**
 * Render a crisp dark-cinema shareable codebase recap PNG poster (16:9, 9:16, or 1270×760 PH/OG card).
 */
export async function exportSummaryPosterPng(options: PosterExportOptions): Promise<{
  buffer: ArrayBuffer;
  width: number;
  height: number;
}> {
  const { timeline, aspect, theme, noWatermark, variant = "poster", windowLabel } = options;
  const palette = CINEMA_THEMES[theme];
  const isSocialCard = variant === "social-card";
  const isPortrait = !isSocialCard && aspect === "9:16";
  const width = isSocialCard ? 1270 : isPortrait ? 1080 : 1600;
  const height = isSocialCard ? 760 : isPortrait ? 1920 : 900;
  const s = isPortrait ? 1.05 : 1.0;

  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("2D Canvas unavailable for poster export.");
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";

  if (isSocialCard) {
    renderSocialCard1270(ctx, timeline, palette, noWatermark, windowLabel);
    const blob = await new Promise<Blob>((resolveBlob, rejectBlob) => {
      canvas.toBlob((b) => {
        if (b) resolveBlob(b);
        else rejectBlob(new Error("Failed to encode PNG social card blob."));
      }, "image/png");
    });
    return { buffer: await blob.arrayBuffer(), width, height };
  }

  drawBackground(ctx, width, height, palette);

  const padX = Math.round((isPortrait ? 64 : 68) * s);
  const padY = Math.round((isPortrait ? 76 : 56) * s);
  const innerW = width - padX * 2;
  const attr = timeline.attribution;
  const topModules = computeTopModules(timeline, 6);

  // Header band
  ctx.textAlign = "left";
  ctx.font = `700 ${Math.round(14 * s)}px ${FONT_MONO}`;
  ctx.fillStyle = palette.humanHex;
  ctx.fillText(windowLabel || resolveReportHeading(timeline.meta.startTs, timeline.meta.endTs), padX, padY + Math.round(14 * s));

  ctx.font = `700 ${Math.round((isPortrait ? 56 : 52) * s)}px ${FONT_SANS}`;
  ctx.fillStyle = palette.hudText;
  ctx.fillText(truncateText(ctx, timeline.meta.repoName, innerW * 0.72), padX, padY + Math.round(72 * s));

  const dateSpan = `${formatUtcDate(timeline.meta.startTs)}  →  ${formatUtcDate(timeline.meta.endTs)}`;
  ctx.font = `500 ${Math.round(18 * s)}px ${FONT_MONO}`;
  ctx.fillStyle = palette.hudMuted;
  ctx.fillText(dateSpan, padX, padY + Math.round(108 * s));

  // KPI cards row (4 cards in landscape, 2x2 grid in portrait)
  const kpiTop = padY + Math.round(136 * s);
  const kpiGap = Math.round(18 * s);
  const kpis = [
    { label: "TOTAL COMMITS", value: formatNumber(attr.totalCommits), color: palette.hudText },
    { label: "PEAK ACTIVE FILES", value: formatNumber(timeline.meta.peakActiveNodes), color: palette.humanHex },
    { label: "RELEASE TAGS", value: formatNumber(timeline.milestones.length), color: "#2DD4BF" },
    {
      label: "AI CO-AUTHORED",
      value: `${(attr.aiRatio * 100).toFixed(1)}%`,
      color: attr.aiCommits > 0 ? palette.aiAssistedHex : palette.hudMuted,
    },
  ];

  const kpiCols = isPortrait ? 2 : 4;
  const kpiCardW = (innerW - kpiGap * (kpiCols - 1)) / kpiCols;
  const kpiCardH = Math.round((isPortrait ? 132 : 106) * s);

  kpis.forEach((kpi, idx) => {
    const col = idx % kpiCols;
    const row = Math.floor(idx / kpiCols);
    const kx = padX + col * (kpiCardW + kpiGap);
    const ky = kpiTop + row * (kpiCardH + kpiGap);
    drawPanel(ctx, kx, ky, kpiCardW, kpiCardH, 14 * s, palette);

    ctx.textAlign = "left";
    ctx.font = `600 ${Math.round(12.5 * s)}px ${FONT_MONO}`;
    ctx.fillStyle = palette.hudMuted;
    ctx.fillText(kpi.label, kx + Math.round(20 * s), ky + Math.round(32 * s));

    ctx.font = `700 ${Math.round((isPortrait ? 42 : 38) * s)}px ${FONT_MONO}`;
    ctx.fillStyle = kpi.color;
    ctx.fillText(kpi.value, kx + Math.round(20 * s), ky + Math.round((isPortrait ? 94 : 80) * s));
  });

  const afterKpiY = kpiTop + (isPortrait ? 2 : 1) * kpiCardH + (isPortrait ? kpiGap : 0) + Math.round(22 * s);

  // Human vs AI Dual-Color Bar Panel
  const barPanelH = Math.round((isPortrait ? 160 : 124) * s);
  drawPanel(ctx, padX, afterKpiY, innerW, barPanelH, 14 * s, palette);

  const barPad = Math.round(24 * s);
  const barW = innerW - barPad * 2;
  const humanPct = (1 - attr.aiRatio) * 100;
  const aiPct = attr.aiRatio * 100;

  ctx.textAlign = "left";
  ctx.font = `700 ${Math.round(17 * s)}px ${FONT_MONO}`;
  ctx.fillStyle = palette.humanHex;
  ctx.fillText(`HUMAN ${humanPct.toFixed(1)}% (${formatNumber(attr.humanCommits)})`, padX + barPad, afterKpiY + Math.round(38 * s));

  ctx.textAlign = "right";
  ctx.fillStyle = attr.aiCommits > 0 ? palette.aiAssistedHex : palette.hudMuted;
  ctx.fillText(`AI ${aiPct.toFixed(1)}% (${formatNumber(attr.aiCommits)})`, padX + innerW - barPad, afterKpiY + Math.round(38 * s));

  const trackY = afterKpiY + Math.round(58 * s);
  const trackH = Math.round(16 * s);
  drawRoundedRect(ctx, padX + barPad, trackY, barW, trackH, trackH * 0.5);
  ctx.fillStyle = "rgba(255, 255, 255, 0.08)";
  ctx.fill();

  ctx.save();
  drawRoundedRect(ctx, padX + barPad, trackY, barW, trackH, trackH * 0.5);
  ctx.clip();
  const hw = barW * (1 - attr.aiRatio);
  ctx.fillStyle = palette.humanHex;
  ctx.fillRect(padX + barPad, trackY, hw, trackH);
  if (barW - hw > 0.5) {
    const ag = ctx.createLinearGradient(padX + barPad + hw, trackY, padX + barPad + barW, trackY);
    ag.addColorStop(0, palette.aiAssistedHex);
    ag.addColorStop(1, palette.aiAutoHex);
    ctx.fillStyle = ag;
    ctx.fillRect(padX + barPad + hw, trackY, barW - hw, trackH);
  }
  ctx.restore();

  const toolEntries = Object.entries(attr.byTool).sort((a, b) => b[1] - a[1]);
  ctx.textAlign = "left";
  ctx.font = `500 ${Math.round(14 * s)}px ${FONT_MONO}`;
  ctx.fillStyle = palette.hudMuted;
  const toolLine =
    toolEntries.length > 0
      ? `AI TOOLS DETECTED:  ${toolEntries.map(([t, n]) => `${t} (${n})`).join("   ·   ")}`
      : "100% HUMAN AUTHORED COMMITS";
  ctx.fillText(truncateText(ctx, toolLine, barW), padX + barPad, afterKpiY + barPanelH - Math.round(22 * s));

  // Bottom section: Top Modules + Activity Waveform (side-by-side in 16:9, stacked in 9:16)
  const lowerTop = afterKpiY + barPanelH + Math.round(22 * s);
  const footerReserve = Math.round((isPortrait ? 86 : 56) * s);
  const lowerH = height - lowerTop - footerReserve;

  const drawModulesCard = (mx: number, my: number, mw: number, mh: number): void => {
    drawPanel(ctx, mx, my, mw, mh, 14 * s, palette);
    const mp = Math.round(22 * s);
    ctx.textAlign = "left";
    ctx.font = `600 ${Math.round(13 * s)}px ${FONT_MONO}`;
    ctx.fillStyle = palette.hudMuted;
    ctx.fillText("CORE ARCHITECTURE MODULES", mx + mp, my + Math.round(28 * s));

    const maxFiles = Math.max(1, topModules[0]?.activeFiles ?? 1);
    const rowStart = my + Math.round(52 * s);
    const availH = mh - Math.round(68 * s);
    const rowH = Math.min(Math.round((isPortrait ? 60 : 46) * s), Math.floor(availH / Math.max(1, topModules.length)));
    const bw = mw - mp * 2;

    topModules.forEach((mod, i) => {
      const ry = rowStart + i * rowH;
      ctx.textAlign = "left";
      ctx.font = `600 ${Math.round(15 * s)}px ${FONT_MONO}`;
      ctx.fillStyle = palette.hudText;
      ctx.fillText(truncateText(ctx, mod.key, bw * 0.72), mx + mp, ry + Math.round(16 * s));

      ctx.textAlign = "right";
      ctx.font = `500 ${Math.round(14 * s)}px ${FONT_MONO}`;
      ctx.fillStyle = palette.hudMuted;
      ctx.fillText(`${formatNumber(mod.activeFiles)} files`, mx + mw - mp, ry + Math.round(16 * s));

      const by = ry + Math.round(24 * s);
      const bh = Math.round(7 * s);
      drawRoundedRect(ctx, mx + mp, by, bw, bh, bh * 0.5);
      ctx.fillStyle = "rgba(255, 255, 255, 0.07)";
      ctx.fill();

      const fillW = Math.max(8 * s, (mod.activeFiles / maxFiles) * bw);
      const aiFrac = mod.totalTouches > 0 ? Math.min(1, mod.aiTouches / mod.totalTouches) : 0;
      ctx.save();
      drawRoundedRect(ctx, mx + mp, by, fillW, bh, bh * 0.5);
      ctx.clip();
      ctx.fillStyle = palette.humanHex;
      ctx.fillRect(mx + mp, by, fillW * (1 - aiFrac), bh);
      if (aiFrac > 0.01) {
        ctx.fillStyle = palette.aiAssistedHex;
        ctx.fillRect(mx + mp + fillW * (1 - aiFrac), by, fillW * aiFrac, bh);
      }
      ctx.restore();
    });
  };

  if (isPortrait) {
    const modH = Math.round(lowerH * 0.44);
    const waveH = lowerH - modH - Math.round(22 * s);
    drawModulesCard(padX, lowerTop, innerW, modH);
    drawWaveformPanel(ctx, padX, lowerTop + modH + Math.round(22 * s), innerW, waveH, s, timeline, palette);
  } else {
    const gap = Math.round(22 * s);
    const modW = Math.round(innerW * 0.42);
    const waveW = innerW - modW - gap;
    drawModulesCard(padX, lowerTop, modW, lowerH);
    drawWaveformPanel(ctx, padX + modW + gap, lowerTop, waveW, lowerH, s, timeline, palette);
  }

  // Footer watermark
  if (!noWatermark) {
    ctx.textAlign = "right";
    ctx.font = `600 ${Math.round(14 * s)}px ${FONT_MONO}`;
    ctx.fillStyle = palette.hudMuted;
    ctx.globalAlpha = 0.65;
    ctx.fillText(
      "commit-cinema · 100% local & zero-FFmpeg · github.com/joey-zhou/commit-cinema",
      width - padX,
      height - Math.round(22 * s),
    );
    ctx.globalAlpha = 1;
  }

  const blob = await new Promise<Blob>((resolveBlob, rejectBlob) => {
    canvas.toBlob((b) => {
      if (b) resolveBlob(b);
      else rejectBlob(new Error("Failed to encode PNG poster blob."));
    }, "image/png");
  });

  const buffer = await blob.arrayBuffer();
  return { buffer, width, height };
}
