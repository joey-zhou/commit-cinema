import type { BattleComparison, BattleWinner, RepoBattleStats } from "../client/battle.js";
import { CINEMA_THEMES, type CinemaPalette } from "../renderer/themes.js";
import type { CinemaTheme } from "../types.js";
import {
  drawBackground,
  drawPanel,
  drawRoundedRect,
  FONT_MONO,
  FONT_SANS,
  formatNumber,
  formatUtcDate,
  truncateText,
} from "./posterExporter.js";

export type BattleExportVariant = "poster" | "social-card";

export interface BattleRenderOptions {
  theme: CinemaTheme;
  noWatermark: boolean;
  windowLabel?: string;
}

export interface BattleExportOptions extends BattleRenderOptions {
  comparison: BattleComparison;
  variant?: BattleExportVariant;
}

const LEFT_COLOR = "#38BDF8";
const LEFT_SOFT = "rgba(56, 189, 248, 0.22)";
const RIGHT_COLOR = "#F59E0B";
const RIGHT_SOFT = "rgba(245, 158, 11, 0.20)";
// Distinct palette for Human vs AI panel so AI violet never collides with Repo B amber.
const HUMAN_BAR_COLOR = "#93C5FD";
const AI_BAR_COLOR = "#A855F7";

function drawSeriesLine(
  ctx: CanvasRenderingContext2D,
  values: readonly number[],
  maxValue: number,
  x: number,
  y: number,
  w: number,
  h: number,
  strokeColor: string,
  fillColor: string,
  lineWidth: number,
): void {
  if (values.length === 0) return;
  const denom = Math.max(1, values.length - 1);
  const pts = values.map((v, i) => ({
    px: x + (i / denom) * w,
    py: y + h - (Math.min(maxValue, Math.max(0, v)) / Math.max(1, maxValue)) * h,
  }));

  ctx.save();
  ctx.beginPath();
  ctx.moveTo(pts[0].px, y + h);
  ctx.lineTo(pts[0].px, pts[0].py);
  for (let i = 1; i < pts.length; i++) {
    const prev = pts[i - 1];
    const curr = pts[i];
    const midX = (prev.px + curr.px) * 0.5;
    ctx.quadraticCurveTo(prev.px, prev.py, midX, (prev.py + curr.py) * 0.5);
  }
  const last = pts[pts.length - 1];
  ctx.lineTo(last.px, last.py);
  ctx.lineTo(last.px, y + h);
  ctx.closePath();
  ctx.fillStyle = fillColor;
  ctx.fill();

  ctx.beginPath();
  ctx.moveTo(pts[0].px, pts[0].py);
  for (let i = 1; i < pts.length; i++) {
    const prev = pts[i - 1];
    const curr = pts[i];
    const midX = (prev.px + curr.px) * 0.5;
    ctx.quadraticCurveTo(prev.px, prev.py, midX, (prev.py + curr.py) * 0.5);
  }
  ctx.lineTo(last.px, last.py);
  ctx.strokeStyle = strokeColor;
  ctx.lineWidth = lineWidth;
  ctx.lineJoin = "round";
  ctx.lineCap = "round";
  ctx.stroke();
  ctx.restore();
}

function drawBadge(
  ctx: CanvasRenderingContext2D,
  text: string,
  x: number,
  y: number,
  h: number,
  color: string,
  s: number,
): number {
  ctx.font = `700 ${Math.round(10.5 * s)}px ${FONT_MONO}`;
  const tw = ctx.measureText(text).width;
  const bw = Math.ceil(tw + 14 * s);
  drawRoundedRect(ctx, x, y, bw, h, h * 0.5);
  ctx.fillStyle = "rgba(255, 255, 255, 0.06)";
  ctx.fill();
  ctx.strokeStyle = color;
  ctx.globalAlpha = 0.72;
  ctx.lineWidth = 1;
  ctx.stroke();
  ctx.globalAlpha = 1;
  ctx.textAlign = "left";
  ctx.fillStyle = color;
  ctx.fillText(text, x + 7 * s, y + h * 0.69);
  return bw;
}

function drawRepoHeroCard(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  s: number,
  repo: RepoBattleStats,
  side: Exclude<BattleWinner, "tie">,
  comparison: BattleComparison,
  palette: CinemaPalette,
): void {
  const accent = side === "left" ? LEFT_COLOR : RIGHT_COLOR;
  drawPanel(ctx, x, y, w, h, 14 * s, palette);

  // Colored top accent bar
  ctx.save();
  drawRoundedRect(ctx, x, y, w, h, 14 * s);
  ctx.clip();
  ctx.fillStyle = accent;
  ctx.fillRect(x, y, w, Math.max(3, Math.round(4 * s)));
  ctx.restore();

  const pad = Math.round(20 * s);
  ctx.textAlign = "left";
  ctx.font = `700 ${Math.round(26 * s)}px ${FONT_SANS}`;
  ctx.fillStyle = palette.hudText;
  ctx.fillText(truncateText(ctx, repo.repoName, w - pad * 2), x + pad, y + Math.round(38 * s));

  // Verdict micro-badges
  const badges: string[] = [];
  if (comparison.verdict.fasterCadence === side) badges.push("FASTER");
  if (comparison.verdict.largerScale === side) badges.push("LARGER");
  if (comparison.verdict.higherAiRatio === side && repo.aiCommits > 0) badges.push("MORE AI");
  if (comparison.verdict.moreReleases === side && repo.releaseCount > 0) badges.push("MORE TAGS");

  let bx = x + pad;
  const by = y + Math.round(50 * s);
  const bh = Math.round(20 * s);
  for (const label of badges) {
    const bw = drawBadge(ctx, label, bx, by, bh, accent, s);
    bx += bw + Math.round(7 * s);
    if (bx > x + w - pad - 40) break;
  }

  // Bottom 4 compact stats inside the card
  const stats = [
    { label: "COMMITS", val: formatNumber(repo.totalCommits), color: accent },
    { label: "COMMITS/DAY", val: repo.commitsPerDay.toFixed(1), color: palette.hudText },
    { label: "PEAK FILES", val: formatNumber(repo.peakActiveNodes), color: palette.hudText },
    { label: "AI SHARE", val: `${(repo.aiRatio * 100).toFixed(1)}%`, color: repo.aiCommits > 0 ? AI_BAR_COLOR : palette.hudMuted },
  ];
  const statW = (w - pad * 2) / stats.length;
  const statY = y + h - Math.round(44 * s);
  stats.forEach((st, idx) => {
    const sx = x + pad + idx * statW;
    ctx.textAlign = "left";
    ctx.font = `600 ${Math.round(10.5 * s)}px ${FONT_MONO}`;
    ctx.fillStyle = palette.hudMuted;
    ctx.fillText(st.label, sx, statY);
    ctx.font = `700 ${Math.round(23 * s)}px ${FONT_MONO}`;
    ctx.fillStyle = st.color;
    ctx.fillText(st.val, sx, statY + Math.round(27 * s));
  });
}

function drawGridLines(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  rows: number,
): void {
  ctx.strokeStyle = "rgba(184, 204, 232, 0.12)";
  ctx.lineWidth = 1;
  for (let i = 0; i <= rows; i++) {
    const gy = Math.round(y + (i / rows) * h) + 0.5;
    ctx.beginPath();
    ctx.moveTo(x, gy);
    ctx.lineTo(x + w, gy);
    ctx.stroke();
  }
}

/**
 * Render the dark-cinema Repo vs Repo Battle dashboard to any Canvas2D context (live preview or PNG export).
 */
export function renderBattleCanvas(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  comparison: BattleComparison,
  options: BattleRenderOptions,
): void {
  const palette = CINEMA_THEMES[options.theme];
  const s = Math.min(width / 1600, height / 900);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";

  drawBackground(ctx, width, height, palette);

  const padX = Math.round(54 * s);
  const padY = Math.round(40 * s);
  const innerW = width - padX * 2;
  const { left, right } = comparison;

  // Header
  ctx.textAlign = "left";
  ctx.font = `700 ${Math.round(13.5 * s)}px ${FONT_MONO}`;
  ctx.fillStyle = LEFT_COLOR;
  const kicker = options.windowLabel
    ? `REPO VS REPO BATTLE · ${options.windowLabel}`
    : "REPO VS REPO BATTLE";
  ctx.fillText(kicker, padX, padY + Math.round(14 * s));

  ctx.textAlign = "right";
  ctx.font = `500 ${Math.round(14 * s)}px ${FONT_MONO}`;
  ctx.fillStyle = palette.hudMuted;
  const span = `${formatUtcDate(comparison.windowStartTs)}  →  ${formatUtcDate(comparison.windowEndTs)}`;
  ctx.fillText(span, width - padX, padY + Math.round(14 * s));

  // Hero VS cards
  const heroY = padY + Math.round(28 * s);
  const heroH = Math.round(150 * s);
  const vsGap = Math.round(74 * s);
  const cardW = (innerW - vsGap) * 0.5;
  drawRepoHeroCard(ctx, padX, heroY, cardW, heroH, s, left, "left", comparison, palette);
  drawRepoHeroCard(ctx, padX + cardW + vsGap, heroY, cardW, heroH, s, right, "right", comparison, palette);

  // Center glowing VS badge
  const vcx = width * 0.5;
  const vcy = heroY + heroH * 0.5;
  const vr = Math.round(27 * s);
  const vsGrad = ctx.createRadialGradient(vcx, vcy, 2, vcx, vcy, vr * 1.45);
  vsGrad.addColorStop(0, "rgba(168, 85, 247, 0.40)");
  vsGrad.addColorStop(1, "rgba(168, 85, 247, 0)");
  ctx.fillStyle = vsGrad;
  ctx.beginPath();
  ctx.arc(vcx, vcy, vr * 1.45, 0, Math.PI * 2);
  ctx.fill();

  ctx.beginPath();
  ctx.arc(vcx, vcy, vr, 0, Math.PI * 2);
  ctx.fillStyle = "#0B0F1B";
  ctx.fill();
  ctx.lineWidth = 1.6;
  ctx.strokeStyle = "rgba(182, 202, 232, 0.45)";
  ctx.stroke();

  ctx.textAlign = "center";
  ctx.font = `800 ${Math.round(18 * s)}px ${FONT_MONO}`;
  ctx.fillStyle = palette.hudText;
  ctx.fillText("VS", vcx, vcy + Math.round(6 * s));

  // Main 2×2 Analytics Grid
  const gridTop = heroY + heroH + Math.round(20 * s);
  const footerReserve = Math.round(44 * s);
  const gap = Math.round(18 * s);
  const rowH = (height - gridTop - footerReserve - gap) * 0.5;
  const colW = (innerW - gap) * 0.5;
  const cp = Math.round(20 * s);

  const drawChartHeader = (
    px: number,
    py: number,
    pw: number,
    title: string,
    legendLeft: string,
    legendRight: string,
    leftCol = LEFT_COLOR,
    rightCol = RIGHT_COLOR,
  ): void => {
    ctx.textAlign = "left";
    ctx.font = `700 ${Math.round(12.5 * s)}px ${FONT_MONO}`;
    ctx.fillStyle = palette.hudMuted;
    ctx.fillText(title, px + cp, py + Math.round(26 * s));

    ctx.textAlign = "right";
    ctx.font = `600 ${Math.round(11.5 * s)}px ${FONT_MONO}`;
    const rW = ctx.measureText(legendRight).width;
    ctx.fillStyle = rightCol;
    ctx.fillText(legendRight, px + pw - cp, py + Math.round(26 * s));
    ctx.fillStyle = leftCol;
    ctx.fillText(legendLeft, px + pw - cp - rW - Math.round(14 * s), py + Math.round(26 * s));
  };

  // 1. Commit Cadence (top-left)
  const c1x = padX;
  const c1y = gridTop;
  drawPanel(ctx, c1x, c1y, colW, rowH, 14 * s, palette);
  drawChartHeader(
    c1x,
    c1y,
    colW,
    "COMMIT CADENCE (SHARED TIMELINE)",
    `■ ${truncateText(ctx, left.repoName.split("/")[1] || left.repoName, 140)}`,
    `■ ${truncateText(ctx, right.repoName.split("/")[1] || right.repoName, 140)}`,
  );
  const chartX = c1x + cp;
  const chartY = c1y + Math.round(48 * s);
  const chartW = colW - cp * 2;
  const chartH = rowH - Math.round(88 * s);
  drawGridLines(ctx, chartX, chartY, chartW, chartH, 3);
  drawSeriesLine(ctx, left.cadenceSeries, comparison.maxCadence, chartX, chartY, chartW, chartH, LEFT_COLOR, LEFT_SOFT, 2.5 * s);
  drawSeriesLine(ctx, right.cadenceSeries, comparison.maxCadence, chartX, chartY, chartW, chartH, RIGHT_COLOR, RIGHT_SOFT, 2.5 * s);

  ctx.textAlign = "left";
  ctx.font = `500 ${Math.round(12 * s)}px ${FONT_MONO}`;
  ctx.fillStyle = LEFT_COLOR;
  ctx.fillText(`Peak day: ${formatNumber(left.peakDailyCommits)} commits (${left.activeDays} active d)`, chartX, c1y + rowH - Math.round(16 * s));
  ctx.textAlign = "right";
  ctx.fillStyle = RIGHT_COLOR;
  ctx.fillText(`Peak day: ${formatNumber(right.peakDailyCommits)} commits (${right.activeDays} active d)`, chartX + chartW, c1y + rowH - Math.round(16 * s));

  // 2. Peak Activity Hours UTC (top-right)
  const c2x = padX + colW + gap;
  const c2y = gridTop;
  drawPanel(ctx, c2x, c2y, colW, rowH, 14 * s, palette);
  drawChartHeader(
    c2x,
    c2y,
    colW,
    "PEAK ACTIVITY HOURS (UTC 00–23H)",
    `■ ${left.peakWindow.label}`,
    `■ ${right.peakWindow.label}`,
  );
  const hX = c2x + cp;
  const hY = c2y + Math.round(48 * s);
  const hW = colW - cp * 2;
  const hH = rowH - Math.round(92 * s);
  drawGridLines(ctx, hX, hY, hW, hH, 3);

  const slotW = hW / 24;
  const barW = Math.max(2, (slotW - 4 * s) * 0.48);
  for (let hr = 0; hr < 24; hr++) {
    const gx = hX + hr * slotW + 2 * s;
    const lh = (left.hourlyBuckets[hr] / comparison.maxHourCount) * hH;
    const rh = (right.hourlyBuckets[hr] / comparison.maxHourCount) * hH;
    ctx.fillStyle = hr === left.peakHourUtc ? "#7DD3FC" : "rgba(56, 189, 248, 0.72)";
    if (lh > 0.5) ctx.fillRect(gx, hY + hH - lh, barW, lh);
    ctx.fillStyle = hr === right.peakHourUtc ? "#FCD34D" : "rgba(245, 158, 11, 0.72)";
    if (rh > 0.5) ctx.fillRect(gx + barW + 1, hY + hH - rh, barW, rh);

    if (hr % 4 === 0 || hr === 23) {
      ctx.textAlign = "center";
      ctx.font = `500 ${Math.round(10.5 * s)}px ${FONT_MONO}`;
      ctx.fillStyle = palette.hudMuted;
      ctx.fillText(String(hr).padStart(2, "0"), gx + barW, hY + hH + Math.round(16 * s));
    }
  }
  ctx.textAlign = "left";
  ctx.font = `500 ${Math.round(12 * s)}px ${FONT_MONO}`;
  ctx.fillStyle = LEFT_COLOR;
  ctx.fillText(`Peak hour: ${String(left.peakHourUtc).padStart(2, "0")}:00 UTC`, hX, c2y + rowH - Math.round(14 * s));
  ctx.textAlign = "right";
  ctx.fillStyle = RIGHT_COLOR;
  ctx.fillText(`Peak hour: ${String(right.peakHourUtc).padStart(2, "0")}:00 UTC`, hX + hW, c2y + rowH - Math.round(14 * s));

  // 3. File Scale Evolution (bottom-left)
  const c3x = padX;
  const c3y = gridTop + rowH + gap;
  drawPanel(ctx, c3x, c3y, colW, rowH, 14 * s, palette);
  drawChartHeader(
    c3x,
    c3y,
    colW,
    "FILE SCALE EVOLUTION (ACTIVE FILES)",
    `■ ${formatNumber(left.peakActiveNodes)} peak`,
    `■ ${formatNumber(right.peakActiveNodes)} peak`,
  );
  const fX = c3x + cp;
  const fY = c3y + Math.round(48 * s);
  const fW = colW - cp * 2;
  const fH = rowH - Math.round(88 * s);
  drawGridLines(ctx, fX, fY, fW, fH, 3);
  drawSeriesLine(ctx, left.fileScaleSeries, comparison.maxFileScale, fX, fY, fW, fH, LEFT_COLOR, LEFT_SOFT, 2.5 * s);
  drawSeriesLine(ctx, right.fileScaleSeries, comparison.maxFileScale, fX, fY, fW, fH, RIGHT_COLOR, RIGHT_SOFT, 2.5 * s);

  ctx.textAlign = "left";
  ctx.font = `500 ${Math.round(12 * s)}px ${FONT_MONO}`;
  ctx.fillStyle = LEFT_COLOR;
  ctx.fillText(`Tracked paths: ${formatNumber(left.totalPaths)} · Releases: ${left.releaseCount}`, fX, c3y + rowH - Math.round(16 * s));
  ctx.textAlign = "right";
  ctx.fillStyle = RIGHT_COLOR;
  ctx.fillText(`Tracked paths: ${formatNumber(right.totalPaths)} · Releases: ${right.releaseCount}`, fX + fW, c3y + rowH - Math.round(16 * s));

  // 4. Human vs AI Collaboration (bottom-right)
  const c4x = padX + colW + gap;
  const c4y = gridTop + rowH + gap;
  drawPanel(ctx, c4x, c4y, colW, rowH, 14 * s, palette);
  drawChartHeader(
    c4x,
    c4y,
    colW,
    "HUMAN VS AI COLLABORATION",
    "■ Human",
    "■ AI-Assisted",
    HUMAN_BAR_COLOR,
    AI_BAR_COLOR,
  );

  const drawAiRow = (repo: RepoBattleStats, ry: number, accent: string): void => {
    const rw = colW - cp * 2;
    const rx = c4x + cp;
    ctx.textAlign = "left";
    ctx.font = `700 ${Math.round(15 * s)}px ${FONT_SANS}`;
    ctx.fillStyle = accent;
    ctx.fillText(truncateText(ctx, repo.repoName, rw * 0.52), rx, ry);

    ctx.textAlign = "right";
    ctx.font = `600 ${Math.round(13.5 * s)}px ${FONT_MONO}`;
    ctx.fillStyle = repo.aiCommits > 0 ? AI_BAR_COLOR : palette.hudMuted;
    ctx.fillText(
      `AI ${(repo.aiRatio * 100).toFixed(1)}% (${repo.aiCommits}/${repo.totalCommits})`,
      rx + rw,
      ry,
    );

    const barY = ry + Math.round(12 * s);
    const barH = Math.round(20 * s);
    drawRoundedRect(ctx, rx, barY, rw, barH, barH * 0.5);
    ctx.fillStyle = "rgba(255, 255, 255, 0.08)";
    ctx.fill();

    ctx.save();
    drawRoundedRect(ctx, rx, barY, rw, barH, barH * 0.5);
    ctx.clip();
    const humanW = rw * (1 - repo.aiRatio);
    ctx.fillStyle = HUMAN_BAR_COLOR;
    ctx.fillRect(rx, barY, humanW, barH);
    if (rw - humanW > 0.5) {
      const grad = ctx.createLinearGradient(rx + humanW, barY, rx + rw, barY);
      grad.addColorStop(0, AI_BAR_COLOR);
      grad.addColorStop(1, "#C084FC");
      ctx.fillStyle = grad;
      ctx.fillRect(rx + humanW, barY, rw - humanW, barH);
    }
    ctx.restore();

    const tools =
      repo.byTool.length > 0
        ? repo.byTool.slice(0, 4).map((t) => `${t.tool} (${t.count})`).join(" · ")
        : "No AI trailers detected in window";
    ctx.textAlign = "left";
    ctx.font = `500 ${Math.round(11.5 * s)}px ${FONT_MONO}`;
    ctx.fillStyle = palette.hudMuted;
    ctx.fillText(truncateText(ctx, `${repo.authorsCount} authors  ·  ${tools}`, rw), rx, barY + barH + Math.round(18 * s));
  };

  drawAiRow(left, c4y + Math.round(70 * s), LEFT_COLOR);
  drawAiRow(right, c4y + Math.round(176 * s), RIGHT_COLOR);

  // Footer watermark
  if (!options.noWatermark) {
    ctx.textAlign = "right";
    ctx.font = `600 ${Math.round(13 * s)}px ${FONT_MONO}`;
    ctx.fillStyle = palette.hudMuted;
    ctx.globalAlpha = 0.7;
    ctx.fillText(
      "commit-cinema · Zero-FFmpeg & browser-native · github.com/joey-zhou/commit-cinema",
      width - padX,
      height - Math.round(16 * s),
    );
    ctx.globalAlpha = 1;
  }
}

/**
 * Export a crisp 16:9 (1600×900) or Product Hunt / OG (1270×760) Repo vs Repo Battle PNG.
 */
export async function exportBattlePosterPng(options: BattleExportOptions): Promise<{
  buffer: ArrayBuffer;
  width: number;
  height: number;
}> {
  const isCard = options.variant === "social-card";
  const width = isCard ? 1270 : 1600;
  const height = isCard ? 760 : 900;

  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("2D Canvas unavailable for battle poster export.");

  renderBattleCanvas(ctx, width, height, options.comparison, {
    theme: options.theme,
    noWatermark: options.noWatermark,
    windowLabel: options.windowLabel,
  });

  const blob = await new Promise<Blob>((resolveBlob, rejectBlob) => {
    canvas.toBlob((b) => {
      if (b) resolveBlob(b);
      else rejectBlob(new Error("Failed to encode PNG battle poster blob."));
    }, "image/png");
  });
  return { buffer: await blob.arrayBuffer(), width, height };
}
