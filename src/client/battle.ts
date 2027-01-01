import type { TimelinePayload } from "../types.js";

export type BattleWinner = "left" | "right" | "tie";

export interface PeakWindowSummary {
  startHour: number;
  endHour: number;
  commits: number;
  label: string;
}

export interface RepoBattleStats {
  repoName: string;
  totalCommits: number;
  humanCommits: number;
  aiCommits: number;
  aiRatio: number;
  byTool: Array<{ tool: string; count: number }>;
  authorsCount: number;
  releaseCount: number;
  peakActiveNodes: number;
  totalPaths: number;
  startTs: number;
  endTs: number;
  activeDays: number;
  commitsPerDay: number;
  peakDailyCommits: number;
  hourlyBuckets: number[];
  peakHourUtc: number;
  peakWindow: PeakWindowSummary;
  cadenceSeries: number[];
  fileScaleSeries: number[];
}

export interface BattleVerdict {
  fasterCadence: BattleWinner;
  largerScale: BattleWinner;
  higherAiRatio: BattleWinner;
  moreReleases: BattleWinner;
}

export interface BattleComparison {
  left: RepoBattleStats;
  right: RepoBattleStats;
  bucketCount: number;
  windowStartTs: number;
  windowEndTs: number;
  maxCadence: number;
  maxFileScale: number;
  maxHourCount: number;
  verdict: BattleVerdict;
}

function compareMetric(a: number, b: number, epsilon = 1e-6): BattleWinner {
  if (Math.abs(a - b) <= epsilon) return "tie";
  return a > b ? "left" : "right";
}

function formatHour(h: number): string {
  return `${String(((h % 24) + 24) % 24).padStart(2, "0")}:00`;
}

/**
 * Find the highest-output 3-hour rolling UTC window (wrapping midnight 22:00-01:00).
 */
export function findBestThreeHourWindow(hourlyBuckets: readonly number[]): PeakWindowSummary {
  let bestStart = 0;
  let bestSum = -1;
  for (let h = 0; h < 24; h++) {
    const sum =
      (hourlyBuckets[h] ?? 0) +
      (hourlyBuckets[(h + 1) % 24] ?? 0) +
      (hourlyBuckets[(h + 2) % 24] ?? 0);
    if (sum > bestSum) {
      bestSum = sum;
      bestStart = h;
    }
  }
  const endHour = (bestStart + 3) % 24;
  return {
    startHour: bestStart,
    endHour,
    commits: Math.max(0, bestSum),
    label: `${formatHour(bestStart)}–${formatHour(endHour)} UTC`,
  };
}

function buildSharedSeries(
  payload: TimelinePayload,
  windowStartTs: number,
  windowEndTs: number,
  bucketCount: number,
): { cadenceSeries: number[]; fileScaleSeries: number[] } {
  const cadenceSeries = new Array<number>(bucketCount).fill(0);
  const fileScaleSeries = new Array<number>(bucketCount).fill(0);
  const span = Math.max(1, windowEndTs - windowStartTs);

  const commits = [...payload.commits].sort((a, b) => a.ts - b.ts);
  const activeFiles = new Set<number>();
  let commitCursor = 0;

  for (let i = 0; i < bucketCount; i++) {
    const bucketEndTs =
      i === bucketCount - 1
        ? Number.POSITIVE_INFINITY
        : windowStartTs + ((i + 1) / bucketCount) * span;

    while (commitCursor < commits.length && commits[commitCursor].ts <= bucketEndTs) {
      const c = commits[commitCursor++];
      const norm = Math.min(1, Math.max(0, (c.ts - windowStartTs) / span));
      const bIdx = Math.min(bucketCount - 1, Math.floor(norm * bucketCount));
      cadenceSeries[bIdx]++;

      for (const f of c.files) {
        if (f.status === "D") {
          activeFiles.delete(f.pathId);
        } else {
          if (f.status === "R" && f.prevPathId !== undefined) {
            activeFiles.delete(f.prevPathId);
          }
          activeFiles.add(f.pathId);
        }
      }
    }
    fileScaleSeries[i] = activeFiles.size;
  }

  return { cadenceSeries, fileScaleSeries };
}

function computeSingleRepoStats(
  payload: TimelinePayload,
  windowStartTs: number,
  windowEndTs: number,
  bucketCount: number,
): RepoBattleStats {
  const hourlyBuckets = new Array<number>(24).fill(0);
  const dailyCounts = new Map<string, number>();

  for (const c of payload.commits) {
    if (!c.ts || c.ts <= 0) continue;
    const d = new Date(c.ts * 1000);
    hourlyBuckets[d.getUTCHours()]++;
    const dayKey = d.toISOString().slice(0, 10);
    dailyCounts.set(dayKey, (dailyCounts.get(dayKey) ?? 0) + 1);
  }

  let peakHourUtc = 0;
  let peakHourCount = -1;
  for (let h = 0; h < 24; h++) {
    if (hourlyBuckets[h] > peakHourCount) {
      peakHourCount = hourlyBuckets[h];
      peakHourUtc = h;
    }
  }

  let peakDailyCommits = 0;
  for (const count of dailyCounts.values()) {
    if (count > peakDailyCommits) peakDailyCommits = count;
  }

  const startTs = payload.meta.startTs || payload.commits[0]?.ts || 0;
  const endTs = payload.meta.endTs || payload.commits[payload.commits.length - 1]?.ts || startTs;
  const spanDays = Math.max(1, (endTs - startTs) / 86_400);
  const attr = payload.attribution;
  const { cadenceSeries, fileScaleSeries } = buildSharedSeries(
    payload,
    windowStartTs,
    windowEndTs,
    bucketCount,
  );

  return {
    repoName: payload.meta.repoName,
    totalCommits: attr.totalCommits,
    humanCommits: attr.humanCommits,
    aiCommits: attr.aiCommits,
    aiRatio: attr.aiRatio,
    byTool: Object.entries(attr.byTool)
      .map(([tool, count]) => ({ tool, count }))
      .sort((a, b) => b.count - a.count),
    authorsCount: payload.authors.length,
    releaseCount: payload.milestones.length,
    peakActiveNodes: payload.meta.peakActiveNodes,
    totalPaths: payload.paths.length,
    startTs,
    endTs,
    activeDays: dailyCounts.size,
    commitsPerDay: attr.totalCommits / spanDays,
    peakDailyCommits,
    hourlyBuckets,
    peakHourUtc,
    peakWindow: findBestThreeHourWindow(hourlyBuckets),
    cadenceSeries,
    fileScaleSeries,
  };
}

/**
 * Compute side-by-side cadence, UTC peak activity hours, file scale evolution, and Human vs AI metrics.
 */
export function buildBattleComparison(
  leftPayload: TimelinePayload,
  rightPayload: TimelinePayload,
  bucketCount = 24,
): BattleComparison {
  const safeBuckets = Math.max(6, Math.min(60, Math.round(bucketCount)));
  const starts = [
    leftPayload.meta.startTs || leftPayload.commits[0]?.ts || 0,
    rightPayload.meta.startTs || rightPayload.commits[0]?.ts || 0,
  ].filter((t) => t > 0);
  const ends = [
    leftPayload.meta.endTs || leftPayload.commits[leftPayload.commits.length - 1]?.ts || 0,
    rightPayload.meta.endTs || rightPayload.commits[rightPayload.commits.length - 1]?.ts || 0,
  ].filter((t) => t > 0);

  const windowStartTs = starts.length > 0 ? Math.min(...starts) : 0;
  const windowEndTs = ends.length > 0 ? Math.max(...ends) : windowStartTs;

  const left = computeSingleRepoStats(leftPayload, windowStartTs, windowEndTs, safeBuckets);
  const right = computeSingleRepoStats(rightPayload, windowStartTs, windowEndTs, safeBuckets);

  const maxCadence = Math.max(1, ...left.cadenceSeries, ...right.cadenceSeries);
  const maxFileScale = Math.max(1, ...left.fileScaleSeries, ...right.fileScaleSeries);
  const maxHourCount = Math.max(1, ...left.hourlyBuckets, ...right.hourlyBuckets);

  return {
    left,
    right,
    bucketCount: safeBuckets,
    windowStartTs,
    windowEndTs,
    maxCadence,
    maxFileScale,
    maxHourCount,
    verdict: {
      fasterCadence: compareMetric(left.commitsPerDay, right.commitsPerDay, 0.01),
      largerScale: compareMetric(left.peakActiveNodes, right.peakActiveNodes, 0),
      higherAiRatio: compareMetric(left.aiRatio, right.aiRatio, 0.0005),
      moreReleases: compareMetric(left.releaseCount, right.releaseCount, 0),
    },
  };
}
