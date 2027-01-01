import { attributeCommits, parseTrailers } from "../git/attribution.js";
import { compressTimeline } from "../timeline/compressor.js";
import type {
  AspectRatio,
  CinemaTheme,
  FileChangeStatus,
  GitTag,
  RawCommit,
  RawFileChange,
  TimelinePayload,
} from "../types.js";

const GITHUB_API_BASE = "https://api.github.com";
const OWNER_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const REPO_RE = /^[A-Za-z0-9._-]+$/;
const DATE_ONLY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const MAX_TREE_SEED_FILES = 1200;
const DETAIL_CONCURRENCY = 6;
// Reserve headroom so browsing one repo unauthenticated won't instantly exhaust GitHub's 60 req/hr IP cap.
const ANON_MIN_REMAINING_FOR_DETAILS = 22;
const ANON_DETAIL_RESERVE = 12;
const ANON_MAX_DETAILS = 10;
const ANON_LEAN_MAX_DETAILS = 4;
const ANON_PAGE_STOP_RESERVE = 8;
const AUTH_MIN_REMAINING_FOR_DETAILS = 200;
const AUTH_MAX_DETAILS = 60;
const CACHE_TTL_MS = 15 * 60 * 1000;
const MAX_CACHE_ENTRIES = 16;

export type TimeWindowPreset = "2026" | "30d" | "90d" | "custom";

export interface ResolvedTimeWindow {
  preset: TimeWindowPreset;
  since?: string;
  until?: string;
  label: string;
}

export interface GitHubRateLimitStatus {
  remaining: number | null;
  limit: number | null;
  resetAtMs: number | null;
  authenticated: boolean;
}

export interface ParsedGitHubRepo {
  owner: string;
  repo: string;
  fullName: string;
}

export interface GitHubLoadOptions {
  repoInput: string;
  since?: string;
  until?: string;
  /** Optional PAT strictly kept in memory and sent only in the Authorization header. */
  token?: string;
  durationSec?: number;
  /** Limit unauthenticated page/detail budget so Battle comparisons stay gentle on IP quota. */
  preferLeanQuota?: boolean;
  /** Bypass the in-memory session cache (e.g. explicit manual reload). */
  bypassCache?: boolean;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  onProgress?: (message: string) => void;
}

export interface GitHubLoadResult {
  payload: TimelinePayload;
  repoFullName: string;
  commitsFetched: number;
  detailedCommits: number;
  treeSeeded: boolean;
  rateLimitRemaining: number | null;
  rateLimitLimit: number | null;
  rateLimitResetAtMs: number | null;
  pagesFetched: number;
  truncatedByPageLimit: boolean;
  truncatedByQuota: boolean;
  fromCache: boolean;
  elapsedMs: number;
}

interface CacheEntry {
  cachedAt: number;
  result: GitHubLoadResult;
}

const timelineSessionCache = new Map<string, CacheEntry>();
const inflightRequests = new Map<string, Promise<GitHubLoadResult>>();
let lastRateLimitStatus: GitHubRateLimitStatus = {
  remaining: null,
  limit: null,
  resetAtMs: null,
  authenticated: false,
};

export function clearGitHubCache(): void {
  timelineSessionCache.clear();
  inflightRequests.clear();
  lastRateLimitStatus = {
    remaining: null,
    limit: null,
    resetAtMs: null,
    authenticated: false,
  };
}

export function getGitHubRateLimitStatus(): GitHubRateLimitStatus {
  return { ...lastRateLimitStatus };
}

interface GitHubCommitItem {
  sha: string;
  commit?: {
    message?: string;
    author?: { name?: string; email?: string; date?: string } | null;
    committer?: { name?: string; email?: string; date?: string } | null;
  };
  author?: { login?: string } | null;
  committer?: { login?: string } | null;
  files?: GitHubCommitFile[];
}

interface GitHubCommitFile {
  filename: string;
  previous_filename?: string;
  status?: string;
  additions?: number;
  deletions?: number;
}

interface GitHubTagItem {
  name?: string;
  commit?: { sha?: string };
}

interface GitHubTreeResponse {
  tree?: Array<{ path?: string; type?: string }>;
  truncated?: boolean;
}

/**
 * Parse `owner/repo`, GitHub HTTPS/SSH URLs, or sub-page URLs into normalized `{ owner, repo, fullName }`.
 */
export function parseGitHubRepoInput(input: string): ParsedGitHubRepo | null {
  const trimmed = input.trim();
  if (!trimmed) return null;

  let owner = "";
  let repo = "";

  const sshMatch = /^git@github\.com:([^/\s]+)\/([^/\s#?]+?)(?:\.git)?\/?$/i.exec(trimmed);
  if (sshMatch) {
    owner = sshMatch[1];
    repo = sshMatch[2];
  } else if (/^(?:https?:\/\/)?(?:www\.)?github\.com\//i.test(trimmed)) {
    const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
    try {
      const parsed = new URL(withScheme);
      if (parsed.hostname.toLowerCase() !== "github.com" && parsed.hostname.toLowerCase() !== "www.github.com") {
        return null;
      }
      const segments = parsed.pathname.split("/").filter(Boolean);
      if (segments.length < 2) return null;
      owner = segments[0];
      repo = segments[1].replace(/\.git$/i, "");
    } catch {
      return null;
    }
  } else if (!trimmed.includes("://")) {
    const segments = trimmed.replace(/^\/+|\/+$/g, "").split("/");
    if (segments.length !== 2) return null;
    owner = segments[0];
    repo = segments[1].replace(/\.git$/i, "");
  } else {
    return null;
  }

  if (!OWNER_RE.test(owner) || !REPO_RE.test(repo) || repo === "." || repo === "..") {
    return null;
  }

  return {
    owner,
    repo,
    fullName: `${owner}/${repo}`,
  };
}

/**
 * Normalize `?since=` / date-picker input into an ISO-8601 UTC timestamp for GitHub REST API.
 */
export function normalizeSinceParam(raw?: string | null): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;

  const dateMatch = DATE_ONLY_RE.exec(trimmed);
  if (dateMatch) {
    const iso = `${dateMatch[1]}-${dateMatch[2]}-${dateMatch[3]}T00:00:00Z`;
    const parsed = Date.parse(iso);
    if (!Number.isFinite(parsed)) return undefined;
    // Reject impossible calendar dates like 2026-02-31 that JS otherwise rolls over.
    const check = new Date(parsed).toISOString().slice(0, 10);
    return check === trimmed ? iso : undefined;
  }

  const parsed = Date.parse(trimmed);
  if (!Number.isFinite(parsed)) return undefined;
  return new Date(parsed).toISOString();
}

export function normalizeUntilParam(raw?: string | null): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;

  const dateMatch = DATE_ONLY_RE.exec(trimmed);
  if (dateMatch) {
    const iso = `${dateMatch[1]}-${dateMatch[2]}-${dateMatch[3]}T23:59:59Z`;
    const parsed = Date.parse(iso);
    if (!Number.isFinite(parsed)) return undefined;
    const check = new Date(parsed).toISOString().slice(0, 10);
    return check === trimmed ? iso : undefined;
  }

  const parsed = Date.parse(trimmed);
  if (!Number.isFinite(parsed)) return undefined;
  return new Date(parsed).toISOString();
}

export function extractDateInputValue(raw?: string | null): string {
  const iso = normalizeSinceParam(raw);
  return iso ? iso.slice(0, 10) : "";
}

function formatUtcDateOnly(date: Date): string {
  return date.toISOString().slice(0, 10);
}

/**
 * Resolve quick time-window presets into UTC date bounds used consistently by Single & Battle modes.
 */
export function resolveTimeWindow(
  preset: TimeWindowPreset,
  customSince?: string | null,
  customUntil?: string | null,
  now: Date = new Date(),
): ResolvedTimeWindow {
  if (preset === "2026") {
    return {
      preset: "2026",
      since: "2026-01-01",
      until: "2026-12-31",
      label: "2026 YEAR IN CODE",
    };
  }
  if (preset === "30d" || preset === "90d") {
    const days = preset === "30d" ? 30 : 90;
    const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - days));
    return {
      preset,
      since: formatUtcDateOnly(start),
      until: undefined,
      label: preset === "30d" ? "LAST 30 DAYS" : "LAST 90 DAYS",
    };
  }
  let since = extractDateInputValue(customSince) || undefined;
  let until = extractDateInputValue(customUntil) || undefined;
  if (since && until && since > until) {
    [since, until] = [until, since];
  }
  return {
    preset: "custom",
    since,
    until,
    label: since || until ? "CUSTOM WINDOW" : "RECENT EVOLUTION",
  };
}

export function parseTimeWindowPreset(raw?: string | null): TimeWindowPreset | null {
  const v = raw?.trim().toLowerCase();
  if (v === "2026" || v === "30d" || v === "90d" || v === "custom") return v;
  return null;
}

/**
 * Parse `?compare=ownerA/repoA,ownerB/repoB` into two normalized GitHub repository descriptors.
 */
export function parseCompareParam(raw?: string | null): [ParsedGitHubRepo, ParsedGitHubRepo] | null {
  if (!raw) return null;
  const parts = raw.split(",").map((s) => s.trim()).filter(Boolean);
  if (parts.length !== 2) return null;
  const left = parseGitHubRepoInput(parts[0]);
  const right = parseGitHubRepoInput(parts[1]);
  if (!left || !right) return null;
  return [left, right];
}

/**
 * Extract RFC 5988 `rel="next"` pagination URL from a GitHub API `Link` header.
 */
export function parseLinkNextUrl(linkHeader: string | null): string | null {
  if (!linkHeader) return null;
  const parts = linkHeader.split(",");
  for (const part of parts) {
    const match = /<([^>]+)>\s*;\s*rel="next"/i.exec(part.trim());
    if (match) {
      return match[1];
    }
  }
  return null;
}

export function formatGitHubApiError(
  status: number,
  headers: Headers,
  repoFullName: string,
  bodyMessage?: string,
): Error {
  const remaining = headers.get("x-ratelimit-remaining");
  const resetRaw = headers.get("x-ratelimit-reset");
  const retryAfterRaw = headers.get("retry-after");
  const msgLower = (bodyMessage ?? "").toLowerCase();

  if (status === 429 || (status === 403 && (remaining === "0" || msgLower.includes("rate limit")))) {
    let waitHint = "";
    if (retryAfterRaw && Number.isFinite(Number(retryAfterRaw))) {
      const mins = Math.max(1, Math.ceil(Number(retryAfterRaw) / 60));
      waitHint = ` (resets in ~${mins} min)`;
    } else if (resetRaw && Number.isFinite(Number(resetRaw))) {
      const diffMs = Number(resetRaw) * 1000 - Date.now();
      if (diffMs > 0) {
        const mins = Math.max(1, Math.ceil(diffMs / 60_000));
        waitHint = ` (resets in ~${mins} min)`;
      }
    }
    return new Error(
      `GitHub API rate limit reached${waitHint}. Paste an optional read-only PAT (kept in memory only) or run "npx commit-cinema ." locally with zero limits.`,
    );
  }

  if (status === 401) {
    return new Error("GitHub token was rejected (HTTP 401). Check your PAT or clear it for public repos.");
  }

  if (status === 404) {
    return new Error(
      `Repository "${repoFullName}" not found or private. For private repos, run "npx commit-cinema ." locally (100% offline).`,
    );
  }

  if (status === 409) {
    return new Error(`Repository "${repoFullName}" is empty (no commits yet).`);
  }

  return new Error(
    bodyMessage
      ? `GitHub API error (HTTP ${status}): ${bodyMessage}`
      : `GitHub API request failed (HTTP ${status}).`,
  );
}

/**
 * Build a shareable static-mode URL (strictly never includes any PAT/token).
 */
export function buildShareUrl(
  baseHref: string,
  options: {
    repo?: string;
    demo?: string;
    since?: string;
    until?: string;
    window?: TimeWindowPreset;
    aspect: AspectRatio;
  },
): string {
  const url = new URL(baseHref);
  url.search = "";
  url.hash = "";
  if (options.repo) {
    url.searchParams.set("repo", options.repo);
  } else if (options.demo) {
    url.searchParams.set("demo", options.demo);
  }
  if (options.window) {
    url.searchParams.set("window", options.window);
  }
  const sinceDate = extractDateInputValue(options.since);
  if (sinceDate) {
    url.searchParams.set("since", sinceDate);
  }
  const untilDate = extractDateInputValue(options.until);
  if (untilDate) {
    url.searchParams.set("until", untilDate);
  }
  url.searchParams.set("aspect", options.aspect);
  return url.toString();
}

/**
 * Build a shareable Battle comparison URL (strictly never includes any PAT/token).
 */
export function buildBattleShareUrl(
  baseHref: string,
  options: {
    repoA: string;
    repoB: string;
    window?: TimeWindowPreset;
    since?: string;
    until?: string;
    theme?: CinemaTheme;
  },
): string {
  const url = new URL(baseHref);
  url.search = "";
  url.hash = "";
  url.searchParams.set("compare", `${options.repoA},${options.repoB}`);
  if (options.window) {
    url.searchParams.set("window", options.window);
  }
  const sinceDate = extractDateInputValue(options.since);
  if (sinceDate) {
    url.searchParams.set("since", sinceDate);
  }
  const untilDate = extractDateInputValue(options.until);
  if (untilDate) {
    url.searchParams.set("until", untilDate);
  }
  if (options.theme) {
    url.searchParams.set("theme", options.theme);
  }
  return url.toString();
}

export function buildGitHubActionYaml(options: {
  since?: string;
  aspect: AspectRatio;
  theme: CinemaTheme;
}): string {
  const sinceDate = extractDateInputValue(options.since);
  const sinceLine = sinceDate ? `\n          since: ${sinceDate}` : "";
  return `name: Update Year-in-Code Poster
on:
  schedule:
    - cron: "0 0 * * 0"
  workflow_dispatch:

permissions:
  contents: write

jobs:
  poster:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0

      - uses: joey-zhou/commit-cinema@v0.4.0
        with:
          output: docs/assets/evolution-poster.png${sinceLine}
          aspect: "${options.aspect}"
          theme: ${options.theme}

      - name: Commit updated poster
        run: |
          git config user.name "github-actions[bot]"
          git config user.email "github-actions[bot]@users.noreply.github.com"
          git add docs/assets/evolution-poster.png
          git diff --staged --quiet || (git commit -m "docs: refresh commit-cinema poster" && git push)`;
}

function mapGitHubFileStatus(status?: string): FileChangeStatus {
  if (status === "added" || status === "copied") return "A";
  if (status === "removed") return "D";
  if (status === "renamed") return "R";
  return "M";
}

function convertGitHubFiles(files?: readonly GitHubCommitFile[]): RawFileChange[] {
  if (!files || files.length === 0) return [];
  const out: RawFileChange[] = [];
  for (const f of files) {
    if (!f.filename) continue;
    const entry: RawFileChange = {
      path: f.filename,
      status: mapGitHubFileStatus(f.status),
      additions: Number.isFinite(f.additions) ? Math.max(0, f.additions!) : 0,
      deletions: Number.isFinite(f.deletions) ? Math.max(0, f.deletions!) : 0,
      isBinary: false,
    };
    if (entry.status === "R" && f.previous_filename) {
      entry.previousPath = f.previous_filename;
    }
    out.push(entry);
  }
  return out;
}

function splitMessage(message: string): { subject: string; body: string } {
  const normalized = (message ?? "").replace(/\r\n?/g, "\n");
  const idx = normalized.indexOf("\n");
  if (idx === -1) {
    return { subject: normalized.trim(), body: "" };
  }
  return {
    subject: normalized.slice(0, idx).trim(),
    body: normalized.slice(idx + 1),
  };
}

function toUnixSeconds(iso?: string): number {
  if (!iso) return 0;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : 0;
}

function toRawCommit(item: GitHubCommitItem): RawCommit {
  const { subject, body } = splitMessage(item.commit?.message ?? "");
  const authorDate = item.commit?.author?.date ?? item.commit?.committer?.date;
  const authorName = item.commit?.author?.name?.trim() || item.author?.login || "Unknown";
  const authorEmail = item.commit?.author?.email?.trim() || "";
  const committerName = item.commit?.committer?.name?.trim() || item.committer?.login || authorName;
  const committerEmail = item.commit?.committer?.email?.trim() || authorEmail;

  return {
    hash: item.sha,
    shortHash: item.sha.slice(0, 8),
    timestamp: toUnixSeconds(authorDate),
    authorName,
    authorEmail,
    committerName,
    committerEmail,
    subject,
    body,
    trailers: parseTrailers(body),
    files: convertGitHubFiles(item.files),
  };
}

function sampleEvenly<T>(items: readonly T[], maxCount: number): T[] {
  if (items.length <= maxCount) return [...items];
  const out: T[] = [];
  const step = (items.length - 1) / Math.max(1, maxCount - 1);
  for (let i = 0; i < maxCount; i++) {
    out.push(items[Math.round(i * step)]);
  }
  return out;
}

function pickDetailCommitIndices(
  commits: readonly RawCommit[],
  taggedHashes: ReadonlySet<string>,
  budget: number,
  skipGenesis: boolean,
): number[] {
  if (budget <= 0 || commits.length === 0) return [];
  const selected = new Set<number>();

  const tryAdd = (idx: number): void => {
    if (selected.size >= budget) return;
    if (idx < 0 || idx >= commits.length) return;
    if (skipGenesis && idx === 0) return;
    selected.add(idx);
  };

  tryAdd(commits.length - 1);
  tryAdd(0);

  for (let i = commits.length - 1; i >= 0 && selected.size < budget; i--) {
    if (taggedHashes.has(commits[i].hash)) {
      tryAdd(i);
    }
  }

  // Spread remaining budget evenly across chronological history so module bursts pulse across the full clip.
  const remaining = budget - selected.size;
  if (remaining > 0) {
    const start = skipGenesis && commits.length > 1 ? 1 : 0;
    const span = Math.max(1, commits.length - 1 - start);
    for (let i = 0; i < remaining; i++) {
      const idx = start + Math.round(((i + 0.5) / remaining) * span);
      tryAdd(idx);
    }
  }

  return Array.from(selected).sort((a, b) => a - b);
}

function recordRateLimitHeaders(headers: Headers, authenticated: boolean): {
  remaining: number | null;
  limit: number | null;
  resetAtMs: number | null;
} {
  const remRaw = headers.get("x-ratelimit-remaining");
  const limRaw = headers.get("x-ratelimit-limit");
  const resetRaw = headers.get("x-ratelimit-reset");
  const remaining = remRaw !== null && Number.isFinite(Number(remRaw)) ? Number(remRaw) : null;
  const limit = limRaw !== null && Number.isFinite(Number(limRaw)) ? Number(limRaw) : null;
  const resetAtMs = resetRaw !== null && Number.isFinite(Number(resetRaw)) ? Number(resetRaw) * 1000 : null;

  if (remaining !== null || limit !== null || resetAtMs !== null) {
    lastRateLimitStatus = {
      remaining: remaining ?? lastRateLimitStatus.remaining,
      limit: limit ?? lastRateLimitStatus.limit,
      resetAtMs: resetAtMs ?? lastRateLimitStatus.resetAtMs,
      authenticated,
    };
  }
  return { remaining, limit, resetAtMs };
}

function storeCacheEntry(key: string, result: GitHubLoadResult): void {
  if (timelineSessionCache.has(key)) {
    timelineSessionCache.delete(key);
  }
  timelineSessionCache.set(key, { cachedAt: Date.now(), result });
  while (timelineSessionCache.size > MAX_CACHE_ENTRIES) {
    const oldestKey = timelineSessionCache.keys().next().value;
    if (oldestKey === undefined) break;
    timelineSessionCache.delete(oldestKey);
  }
}

/**
 * Fetch a public GitHub repository's commits, tags, and module structure directly in the browser.
 * Strictly intended for static GitHub Pages mode; never invoked by the local offline CLI.
 */
export async function loadGitHubRepoTimeline(
  options: GitHubLoadOptions,
): Promise<GitHubLoadResult> {
  const parsed = parseGitHubRepoInput(options.repoInput);
  if (!parsed) {
    throw new Error('Enter a valid "owner/repo" or GitHub repository URL.');
  }

  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const token = options.token?.trim() || "";
  const hasToken = token.length > 0;
  const sinceIso = normalizeSinceParam(options.since);
  const untilIso = normalizeUntilParam(options.until);
  const durationSec = options.durationSec ?? 20;
  // Never store the raw PAT in cache keys; only separate anonymous vs authenticated buckets.
  const cacheKey = `${parsed.fullName.toLowerCase()}|s=${sinceIso ?? ""}|u=${untilIso ?? ""}|d=${durationSec}|a=${hasToken ? "1" : "0"}`;

  if (!options.bypassCache) {
    const cached = timelineSessionCache.get(cacheKey);
    if (cached && Date.now() - cached.cachedAt < CACHE_TTL_MS) {
      // Refresh LRU insertion order.
      timelineSessionCache.delete(cacheKey);
      timelineSessionCache.set(cacheKey, cached);
      return { ...cached.result, fromCache: true, elapsedMs: 0 };
    }
    const existing = inflightRequests.get(cacheKey);
    if (existing) {
      const res = await existing;
      return { ...res, fromCache: true, elapsedMs: 0 };
    }
  }

  const runFetch = async (): Promise<GitHubLoadResult> => {
    const t0 = performance.now();
    const maxPages = hasToken ? 5 : options.preferLeanQuota ? 2 : 3;

    const headers: Record<string, string> = {
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
    };
    if (hasToken) {
      headers.Authorization = `Bearer ${token}`;
    }

    let rateLimitRemaining: number | null = null;
    let rateLimitLimit: number | null = null;
    let rateLimitResetAtMs: number | null = null;

    const requestJson = async <T>(url: string, allowMissing = false): Promise<{ data: T | null; headers: Headers }> => {
      const res = await fetchImpl(url, {
        headers,
        signal: options.signal,
      });
      const rl = recordRateLimitHeaders(res.headers, hasToken);
      if (rl.remaining !== null) rateLimitRemaining = rl.remaining;
      if (rl.limit !== null) rateLimitLimit = rl.limit;
      if (rl.resetAtMs !== null) rateLimitResetAtMs = rl.resetAtMs;

      if (!res.ok) {
        if (allowMissing && (res.status === 404 || res.status === 409)) {
          return { data: null, headers: res.headers };
        }
        let message: string | undefined;
        try {
          const errBody = (await res.json()) as { message?: string };
          message = typeof errBody?.message === "string" ? errBody.message : undefined;
        } catch {
          message = undefined;
        }
        throw formatGitHubApiError(res.status, res.headers, parsed.fullName, message);
      }
      const data = (await res.json()) as T;
      return { data, headers: res.headers };
    };

    // 1. Fetch recent commits (paginated newest-first, then reversed to chronological order).
    const apiCommits: GitHubCommitItem[] = [];
    const query = new URLSearchParams({ per_page: "100" });
    if (sinceIso) query.set("since", sinceIso);
    if (untilIso) query.set("until", untilIso);

    let nextUrl: string | null =
      `${GITHUB_API_BASE}/repos/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}/commits?${query.toString()}`;
    let pagesFetched = 0;
    let truncatedByPageLimit = false;
    let truncatedByQuota = false;

    for (let page = 1; page <= maxPages && nextUrl; page++) {
      if (page > 1 && !hasToken && rateLimitRemaining !== null && rateLimitRemaining <= ANON_PAGE_STOP_RESERVE) {
        truncatedByQuota = true;
        break;
      }
      options.onProgress?.(`Fetching commits for ${parsed.fullName} (page ${page}/${maxPages})…`);
      const { data, headers: resHeaders } = await requestJson<GitHubCommitItem[]>(nextUrl);
      pagesFetched++;
      if (!data || data.length === 0) {
        nextUrl = null;
        break;
      }
      apiCommits.push(...data);
      if (data.length < 100) {
        nextUrl = null;
        break;
      }
      nextUrl = parseLinkNextUrl(resHeaders.get("link"));
      if (page === maxPages && nextUrl) {
        truncatedByPageLimit = true;
      }
    }

    if (apiCommits.length === 0) {
      const rangeNote = sinceIso && untilIso
        ? ` between ${sinceIso.slice(0, 10)} and ${untilIso.slice(0, 10)}`
        : sinceIso
          ? ` since ${sinceIso.slice(0, 10)}`
          : untilIso
            ? ` until ${untilIso.slice(0, 10)}`
            : "";
      throw new Error(`No commits found in ${parsed.fullName}${rangeNote}.`);
    }

    const rawCommits = apiCommits.reverse().map(toRawCommit);
    const hashToTimestamp = new Map<string, number>();
    for (const c of rawCommits) {
      hashToTimestamp.set(c.hash, c.timestamp);
    }

    // 2. Fetch repository tags (1 request) when quota allows.
    const tags: GitTag[] = [];
    const taggedHashes = new Set<string>();
    if (hasToken || rateLimitRemaining === null || rateLimitRemaining > 4) {
      options.onProgress?.(`Loading tags for ${parsed.fullName}…`);
      const tagsRes = await requestJson<GitHubTagItem[]>(
        `${GITHUB_API_BASE}/repos/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}/tags?per_page=100`,
        true,
      );
      if (tagsRes.data) {
        for (const t of tagsRes.data) {
          const sha = t.commit?.sha;
          if (!t.name || !sha) continue;
          const ts = hashToTimestamp.get(sha);
          if (ts === undefined) continue;
          tags.push({ name: t.name, commitHash: sha, timestamp: ts });
          taggedHashes.add(sha);
        }
      }
    }

    // 3. Budget per-commit detail fetches tightly so unauthenticated visitors don't blow 60 req/hr.
    const detailBudget = (() => {
      const rem = rateLimitRemaining;
      if (hasToken) {
        if (rem !== null && rem < AUTH_MIN_REMAINING_FOR_DETAILS) {
          return Math.min(rawCommits.length, Math.max(0, rem - 20), 10);
        }
        return Math.min(rawCommits.length, AUTH_MAX_DETAILS);
      }
      if (rem === null || rem < ANON_MIN_REMAINING_FOR_DETAILS) {
        return 0;
      }
      const cap = options.preferLeanQuota ? ANON_LEAN_MAX_DETAILS : ANON_MAX_DETAILS;
      return Math.min(rawCommits.length, cap, rem - ANON_DETAIL_RESERVE);
    })();

    let treeSeeded = false;
    if (rawCommits.length > detailBudget && (hasToken || rateLimitRemaining === null || rateLimitRemaining > 5)) {
      options.onProgress?.(`Scanning architecture tree for ${parsed.fullName}…`);
      const treeRes = await requestJson<GitHubTreeResponse>(
        `${GITHUB_API_BASE}/repos/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}/git/trees/HEAD?recursive=1`,
        true,
      );
      const blobPaths = (treeRes.data?.tree ?? [])
        .filter((entry) => entry.type === "blob" && typeof entry.path === "string" && entry.path.length > 0)
        .map((entry) => entry.path!)
        .sort();

      if (blobPaths.length > 0) {
        const sampled = sampleEvenly(blobPaths, MAX_TREE_SEED_FILES);
        // Seed real repository structure on commit 0 so modules and poster counts stay grounded.
        rawCommits[0].files = sampled.map((path) => ({
          path,
          status: "A",
          additions: 0,
          deletions: 0,
          isBinary: false,
        }));
        treeSeeded = true;
      }
    }

    const detailIndices = pickDetailCommitIndices(rawCommits, taggedHashes, detailBudget, treeSeeded);
    let detailedCommits = 0;

    if (detailIndices.length > 0) {
      options.onProgress?.(`Loading ${detailIndices.length} commit diffs for ${parsed.fullName}…`);
      let cursor = 0;
      let stopDetails = false;

      const worker = async (): Promise<void> => {
        while (!stopDetails) {
          if (options.signal?.aborted) return;
          const pos = cursor++;
          if (pos >= detailIndices.length) return;
          if (!hasToken && rateLimitRemaining !== null && rateLimitRemaining <= ANON_DETAIL_RESERVE) {
            stopDetails = true;
            return;
          }
          const commitIdx = detailIndices[pos];
          const commit = rawCommits[commitIdx];
          try {
            const detailRes = await requestJson<GitHubCommitItem>(
              `${GITHUB_API_BASE}/repos/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}/commits/${encodeURIComponent(commit.hash)}`,
              true,
            );
            if (detailRes.data?.files) {
              commit.files = convertGitHubFiles(detailRes.data.files);
              detailedCommits++;
            }
          } catch {
            // Stop pulling optional diffs gracefully if rate limit tightens mid-batch.
            stopDetails = true;
            return;
          }
        }
      };

      const workers = Array.from({ length: Math.min(DETAIL_CONCURRENCY, detailIndices.length) }, () => worker());
      await Promise.all(workers);
    }

    const { commits: attributed, summary } = attributeCommits(rawCommits);
    const payload = compressTimeline(attributed, tags, summary, {
      repoName: parsed.fullName,
      durationSec,
    });

    const result: GitHubLoadResult = {
      payload,
      repoFullName: parsed.fullName,
      commitsFetched: rawCommits.length,
      detailedCommits,
      treeSeeded,
      rateLimitRemaining,
      rateLimitLimit,
      rateLimitResetAtMs,
      pagesFetched,
      truncatedByPageLimit,
      truncatedByQuota,
      fromCache: false,
      elapsedMs: Number((performance.now() - t0).toFixed(1)),
    };

    if (!options.signal?.aborted) {
      storeCacheEntry(cacheKey, result);
    }
    return result;
  };

  if (options.bypassCache) {
    return runFetch();
  }

  const promise = runFetch().finally(() => {
    inflightRequests.delete(cacheKey);
  });
  inflightRequests.set(cacheKey, promise);
  return promise;
}
