import "./style.css";
import { exportBattlePosterPng, renderBattleCanvas, type BattleExportVariant } from "../export/battleExporter.js";
import { exportSummaryPosterPng, type PosterVariant } from "../export/posterExporter.js";
import {
  exportTimelineVideo,
  inferExportFormat,
  type ExportFormat,
  type ExportProgress,
} from "../export/webcodecsExporter.js";
import { CinemaHudRenderer } from "../renderer/hud.js";
import { CinemaSimulation, FIXED_DT } from "../renderer/layout.js";
import { WebGLCinemaEngine } from "../renderer/webglEngine.js";
import type {
  AspectRatio,
  CinemaTheme,
  CinemaViewConfig,
  TimelineApiResponse,
  TimelinePayload,
} from "../types.js";
import { buildBattleComparison, type BattleComparison } from "./battle.js";
import {
  buildBattleShareUrl,
  buildGitHubActionYaml,
  buildShareUrl,
  extractDateInputValue,
  getGitHubRateLimitStatus,
  loadGitHubRepoTimeline,
  parseCompareParam,
  parseTimeWindowPreset,
  resolveTimeWindow,
  type GitHubLoadResult,
  type TimeWindowPreset,
} from "./githubLoader.js";

interface DemoManifestEntry {
  id: string;
  label: string;
  file: string;
  commits: number;
  aiCommits: number;
}

interface DemoManifest {
  defaultId: string;
  demos: DemoManifestEntry[];
}

declare global {
  interface Window {
    __COMMIT_CINEMA__?: {
      seekToFrame: (frame: number) => void;
      setAspect: (aspect: AspectRatio) => void;
      setTheme: (theme: CinemaTheme) => void;
      setPlaying: (playing: boolean) => void;
      compositeFrameTo: (targetCtx: CanvasRenderingContext2D) => void;
      getState: () => {
        frame: number;
        totalFrames: number;
        fps: number;
        aspect: AspectRatio;
        theme: CinemaTheme;
        activeFiles: number;
        cumHuman: number;
        cumAi: number;
        beams: number;
      };
    };
  }
}

function getPreviewResolution(
  aspect: AspectRatio,
  frameEl: HTMLElement,
): { width: number; height: number } {
  const rect = frameEl.getBoundingClientRect();
  const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
  const maxW = aspect === "9:16" ? 1080 : 1920;
  const maxH = aspect === "9:16" ? 1920 : 1080;

  if (rect.width >= 100 && rect.height >= 100) {
    const targetRatio = aspect === "9:16" ? 9 / 16 : 16 / 9;
    const h = Math.min(maxH, Math.max(480, Math.round(rect.height * dpr)));
    const w = Math.min(maxW, Math.max(360, Math.round(h * targetRatio)));
    return { width: w, height: h };
  }
  return aspect === "9:16" ? { width: 720, height: 1280 } : { width: 1280, height: 720 };
}

function triggerBrowserDownload(buffer: ArrayBuffer, mimeType: string, filename: string): void {
  const blob = new Blob([buffer], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

async function copyTextToClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fallback below for restricted clipboard contexts.
  }
  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.style.position = "fixed";
  textarea.style.opacity = "0";
  document.body.appendChild(textarea);
  textarea.select();
  let ok = false;
  try {
    ok = document.execCommand("copy");
  } catch {
    ok = false;
  }
  textarea.remove();
  return ok;
}

function flashButtonLabel(btn: HTMLButtonElement | null, temporaryLabel: string): void {
  if (!btn) return;
  const original = btn.dataset.originalLabel ?? btn.textContent ?? "";
  btn.dataset.originalLabel = original;
  btn.textContent = temporaryLabel;
  setTimeout(() => {
    btn.textContent = original;
  }, 1600);
}

class CinemaApp {
  private readonly viewportFrame = document.getElementById("viewport-frame") as HTMLDivElement;
  private readonly glCanvas = document.getElementById("gl-canvas") as HTMLCanvasElement;
  private readonly hudCanvas = document.getElementById("hud-canvas") as HTMLCanvasElement;
  private readonly statusOverlay = document.getElementById("status-overlay") as HTMLDivElement;
  private readonly statusText = document.getElementById("status-text") as HTMLDivElement;
  private readonly progressWrap = document.getElementById("export-progress-wrap") as HTMLDivElement;
  private readonly progressFill = document.getElementById("export-progress-fill") as HTMLDivElement;
  private readonly progressDetail = document.getElementById("export-progress-detail") as HTMLSpanElement;
  private readonly btnCancelExport = document.getElementById("btn-cancel-export") as HTMLButtonElement;

  private readonly demoSwitcher = document.getElementById("demo-switcher") as HTMLDivElement;
  private readonly onlineBar = document.getElementById("online-bar") as HTMLDivElement | null;
  private readonly ghForm = document.getElementById("gh-form") as HTMLFormElement | null;
  private readonly singleRepoWrap = document.getElementById("single-repo-wrap") as HTMLDivElement | null;
  private readonly battleRepoWrap = document.getElementById("battle-repo-wrap") as HTMLDivElement | null;
  private readonly ghRepoInput = document.getElementById("gh-repo-input") as HTMLInputElement | null;
  private readonly battleRepoAInput = document.getElementById("battle-repo-a") as HTMLInputElement | null;
  private readonly battleRepoBInput = document.getElementById("battle-repo-b") as HTMLInputElement | null;
  private readonly ghSinceInput = document.getElementById("gh-since-input") as HTMLInputElement | null;
  private readonly ghUntilInput = document.getElementById("gh-until-input") as HTMLInputElement | null;
  private readonly ghTokenInput = document.getElementById("gh-token-input") as HTMLInputElement | null;
  private readonly apiQuotaBadge = document.getElementById("api-quota-badge") as HTMLSpanElement | null;
  private readonly btnGhLoad = document.getElementById("btn-gh-load") as HTMLButtonElement | null;
  private readonly singleActions = document.getElementById("single-actions") as HTMLDivElement | null;
  private readonly battleActions = document.getElementById("battle-actions") as HTMLDivElement | null;
  private readonly btnPoster16x9 = document.getElementById("btn-poster-16x9") as HTMLButtonElement | null;
  private readonly btnPoster9x16 = document.getElementById("btn-poster-9x16") as HTMLButtonElement | null;
  private readonly btnCardPh = document.getElementById("btn-card-ph") as HTMLButtonElement | null;
  private readonly btnCopyLink = document.getElementById("btn-copy-link") as HTMLButtonElement | null;
  private readonly btnCopyYaml = document.getElementById("btn-copy-yaml") as HTMLButtonElement | null;
  private readonly btnBattle16x9 = document.getElementById("btn-battle-16x9") as HTMLButtonElement | null;
  private readonly btnBattlePh = document.getElementById("btn-battle-ph") as HTMLButtonElement | null;
  private readonly btnBattleCopyLink = document.getElementById("btn-battle-copy-link") as HTMLButtonElement | null;
  private readonly battleStage = document.getElementById("battle-stage") as HTMLDivElement | null;
  private readonly battleCanvas = document.getElementById("battle-canvas") as HTMLCanvasElement | null;
  private readonly battleOverlay = document.getElementById("battle-overlay") as HTMLDivElement | null;
  private readonly battleStatusText = document.getElementById("battle-status-text") as HTMLDivElement | null;
  private readonly onlineToast = document.getElementById("online-toast") as HTMLDivElement | null;
  private readonly onlineToastText = document.getElementById("online-toast-text") as HTMLSpanElement | null;
  private readonly onlineToastClose = document.getElementById("online-toast-close") as HTMLButtonElement | null;
  private readonly btnLoadJson = document.getElementById("btn-load-json") as HTMLButtonElement | null;
  private readonly jsonFileInput = document.getElementById("json-file-input") as HTMLInputElement | null;
  private readonly linkGithub = document.getElementById("link-github") as HTMLAnchorElement | null;
  private readonly btnPlay = document.getElementById("btn-play") as HTMLButtonElement;
  private readonly playIcon = document.getElementById("play-icon") as HTMLSpanElement;
  private readonly btnRestart = document.getElementById("btn-restart") as HTMLButtonElement;
  private readonly scrubber = document.getElementById("scrubber") as HTMLInputElement;
  private readonly milestonesTrack = document.getElementById("scrubber-milestones") as HTMLDivElement;
  private readonly timeReadout = document.getElementById("time-readout") as HTMLSpanElement;
  private readonly fpsReadout = document.getElementById("fps-readout") as HTMLSpanElement;
  private readonly btnExport = document.getElementById("btn-export") as HTMLButtonElement;

  private sim!: CinemaSimulation;
  private glEngine!: WebGLCinemaEngine;
  private hudRenderer!: CinemaHudRenderer;
  private timeline!: TimelinePayload;
  private config!: CinemaViewConfig;

  private demoManifest: DemoManifest | null = null;
  private activeDemoId: string | null = null;
  private activeGitHubRepo: string | null = null;
  private viewMode: "single" | "battle" = "single";
  private activeWindow: TimeWindowPreset = "2026";
  private activeSince = "2026-01-01";
  private activeUntil = "2026-12-31";
  private pendingComparePair: [string, string] | null = null;
  private activeBattleRepos: [string, string] | null = null;
  private battleComparison: BattleComparison | null = null;
  private isStaticMode = false;
  private isLoadingRepo = false;
  private toastTimer: number | null = null;

  private exportFormat: ExportFormat = "mp4";
  private isExporting = false;
  private exportAbort: AbortController | null = null;

  private playing = true;
  private speed = 1;
  private rafId = 0;
  private lastRafTime = 0;
  private accumulator = 0;
  private fpsFrameCount = 0;
  private fpsSampleStart = 0;
  private measuredFps = 60;
  private isScrubbing = false;

  async init(): Promise<void> {
    this.showStatus("Loading repository timeline…");

    const params = new URLSearchParams(window.location.search);
    const autoExport = params.get("autoExport") === "1";

    try {
      const loaded = await this.loadInitialTimeline(params);
      this.timeline = loaded.timeline;
      this.config = loaded.config;

      const requestedFormat =
        this.config.serverExportFormat ?? inferExportFormat(this.config.serverExportFilename);
      this.exportFormat = requestedFormat;

      document.title = `commit-cinema — ${this.timeline.meta.repoName}`;

      this.sim = new CinemaSimulation(this.timeline, this.config.aspect);
      this.glEngine = new WebGLCinemaEngine(this.glCanvas, this.config.theme);
      this.hudRenderer = new CinemaHudRenderer(this.hudCanvas);

      this.applyFormat(this.exportFormat);
      this.applyAspect(this.config.aspect);
      this.applyTheme(this.config.theme);
      this.populateMilestoneTicks();
      this.renderDemoSwitcher();
      this.applyStaticUiVisibility();
      this.bindControls();
      this.exposeAutomationHook();

      this.sim.stepFrame();
      this.renderCurrentFrame();
      this.hideStatus();

      if (this.pendingComparePair) {
        const [repoA, repoB] = this.pendingComparePair;
        this.pendingComparePair = null;
        if (this.battleRepoAInput) this.battleRepoAInput.value = repoA;
        if (this.battleRepoBInput) this.battleRepoBInput.value = repoB;
        this.applyViewMode("battle", false);
        void this.loadBattleRepos(repoA, repoB);
      } else {
        this.updateQuotaBadge();
      }

      if (!this.isStaticMode) {
        window.addEventListener("pagehide", () => {
          navigator.sendBeacon?.("/api/shutdown");
        });
      }

      if (autoExport) {
        this.setPlaying(false);
        await this.runExport(true);
        return;
      }

      if (this.viewMode === "battle") {
        this.setPlaying(false);
      }

      this.lastRafTime = performance.now();
      this.fpsSampleStart = this.lastRafTime;
      this.rafId = requestAnimationFrame((now) => this.loop(now));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.showStatus(`Error: ${msg}`);
      if (autoExport) {
        await this.reportServerExportError(msg);
      }
    }
  }

  private async loadInitialTimeline(params: URLSearchParams): Promise<TimelineApiResponse> {
    const requestedDemoId = params.get("demo");
    const requestedRepo = params.get("repo");
    const requestedCompare = parseCompareParam(params.get("compare"));
    const requestedWindow = parseTimeWindowPreset(params.get("window"));
    const requestedSince = params.get("since");
    const requestedUntil = params.get("until");
    const requestedAspect = params.get("aspect");
    const requestedTheme = params.get("theme");
    const validAspect: AspectRatio = requestedAspect === "9:16" ? "9:16" : "16:9";
    const validTheme: CinemaTheme =
      requestedTheme === "cyber-amber" || requestedTheme === "nord-frost"
        ? requestedTheme
        : "obsidian";

    // Always probe loopback /api/timeline first so local CLI stays strictly offline with zero external requests.
    if (!requestedDemoId && !requestedCompare) {
      try {
        const res = await fetch("/api/timeline", { cache: "no-store" });
        const contentType = res.headers.get("content-type") ?? "";
        if (res.ok && contentType.includes("application/json")) {
          return (await res.json()) as TimelineApiResponse;
        }
      } catch {
        // Fallback to bundled static demos (e.g. GitHub Pages).
      }
    }

    // Static showcase mode (GitHub Pages): enable online GitHub loader, Battle mode, & bundled demos.
    this.isStaticMode = true;
    const initialPreset: TimeWindowPreset =
      requestedWindow ?? (requestedSince || requestedUntil ? "custom" : "2026");
    const resolvedWin = resolveTimeWindow(initialPreset, requestedSince, requestedUntil);
    this.activeWindow = resolvedWin.preset;
    this.activeSince = resolvedWin.since ?? "";
    this.activeUntil = resolvedWin.until ?? "";
    this.syncWindowUi();

    if (requestedCompare) {
      this.pendingComparePair = [requestedCompare[0].fullName, requestedCompare[1].fullName];
    }

    try {
      const manifestRes = await fetch("./demos/manifest.json", { cache: "no-store" });
      if (manifestRes.ok) {
        this.demoManifest = (await manifestRes.json()) as DemoManifest;
      }
    } catch {
      this.demoManifest = null;
    }

    if (requestedRepo && !requestedCompare) {
      if (this.ghRepoInput) this.ghRepoInput.value = requestedRepo;
      this.showStatus(`Fetching ${requestedRepo} from GitHub…`);
      try {
        const ghResult = await loadGitHubRepoTimeline({
          repoInput: requestedRepo,
          since: this.activeSince || undefined,
          until: this.activeUntil || undefined,
          onProgress: (msg) => this.showStatus(msg),
        });
        this.activeGitHubRepo = ghResult.repoFullName;
        this.activeDemoId = null;
        if (this.ghRepoInput) this.ghRepoInput.value = ghResult.repoFullName;
        this.updateQuotaBadge();
        this.showOnlineToast(this.formatGitHubSummary(ghResult), false);
        return {
          config: {
            aspect: validAspect,
            theme: validTheme,
            noWatermark: false,
            serverExportEnabled: false,
          },
          timeline: ghResult.payload,
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.updateQuotaBadge();
        this.showOnlineToast(msg, true);
      }
    }

    if (!this.demoManifest) {
      throw new Error("Could not connect to local CLI server or load ./demos/manifest.json.");
    }

    const chosen =
      this.demoManifest.demos.find((d) => d.id === requestedDemoId) ??
      this.demoManifest.demos.find((d) => d.id === this.demoManifest!.defaultId) ??
      this.demoManifest.demos[0];

    if (!chosen) {
      throw new Error("No demo timelines found in manifest.json.");
    }
    this.activeDemoId = chosen.id;

    const tlRes = await fetch(`./demos/${chosen.file}`, { cache: "no-store" });
    if (!tlRes.ok) {
      throw new Error(`Failed to load demo timeline: ${chosen.file}`);
    }
    const timeline = (await tlRes.json()) as TimelinePayload;

    return {
      config: {
        aspect: validAspect,
        theme: validTheme,
        noWatermark: false,
        serverExportEnabled: false,
      },
      timeline,
    };
  }

  private getActiveWindowLabel(): string {
    return resolveTimeWindow(this.activeWindow, this.activeSince, this.activeUntil).label;
  }

  private syncWindowUi(): void {
    document.querySelectorAll<HTMLButtonElement>("[data-window-btn]").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.windowBtn === this.activeWindow);
    });
    if (this.ghSinceInput) this.ghSinceInput.value = this.activeSince;
    if (this.ghUntilInput) {
      this.ghUntilInput.value = this.activeUntil;
      this.ghUntilInput.classList.toggle("hidden", this.activeWindow !== "custom");
    }
  }

  private applyWindowPreset(preset: TimeWindowPreset, reloadIfActive: boolean): void {
    const resolved = resolveTimeWindow(
      preset,
      this.ghSinceInput?.value,
      this.ghUntilInput?.value,
    );
    this.activeWindow = resolved.preset;
    this.activeSince = resolved.since ?? "";
    this.activeUntil = resolved.until ?? "";
    this.syncWindowUi();
    this.syncStaticShareUrl();

    if (!reloadIfActive || this.isLoadingRepo || this.isExporting) return;
    if (this.viewMode === "battle" && this.activeBattleRepos) {
      void this.loadBattleRepos(this.activeBattleRepos[0], this.activeBattleRepos[1]);
    } else if (this.viewMode === "single" && this.activeGitHubRepo) {
      void this.loadGitHubRepoFromForm();
    }
  }

  private updateQuotaBadge(): void {
    if (!this.apiQuotaBadge) return;
    const status = getGitHubRateLimitStatus();
    const hasInputToken = Boolean(this.ghTokenInput?.value.trim());

    this.apiQuotaBadge.classList.remove("quota-low", "quota-auth");

    if (status.remaining !== null) {
      const limitPart = status.limit !== null ? `/${status.limit}` : "";
      const tag = status.authenticated ? " · PAT" : "";
      this.apiQuotaBadge.textContent = `API ${status.remaining}${limitPart}${tag}`;
      if (status.authenticated) {
        this.apiQuotaBadge.classList.add("quota-auth");
      } else if (status.remaining <= 15) {
        this.apiQuotaBadge.classList.add("quota-low");
      }
      if (status.resetAtMs && status.resetAtMs > Date.now()) {
        const mins = Math.max(1, Math.ceil((status.resetAtMs - Date.now()) / 60_000));
        this.apiQuotaBadge.title = `GitHub API quota resets in ~${mins} min. Results are cached in RAM during this session.`;
      } else {
        this.apiQuotaBadge.title = "Results are cached in RAM during this session to save API quota.";
      }
      return;
    }

    if (hasInputToken) {
      this.apiQuotaBadge.textContent = "PAT RAM-only";
      this.apiQuotaBadge.classList.add("quota-auth");
      this.apiQuotaBadge.title = "PAT stays strictly in RAM and is never saved or shared in URLs.";
    } else {
      this.apiQuotaBadge.textContent = "Anon 60/hr";
      this.apiQuotaBadge.title =
        "Unauthenticated GitHub API limit is 60 req/hr per IP. Paste an optional PAT (RAM only) for 5,000 req/hr.";
    }
  }

  private formatGitHubSummary(res: GitHubLoadResult): string {
    const timing = res.fromCache ? "cached" : `${(res.elapsedMs / 1000).toFixed(1)}s`;
    const diffNote = res.treeSeeded
      ? `${res.detailedCommits} sampled diffs + repo tree`
      : `${res.detailedCommits} commit diffs`;
    const capFlags: string[] = [];
    if (res.truncatedByQuota) capFlags.push("quota guard");
    else if (res.truncatedByPageLimit) capFlags.push("page cap");
    const capNote = capFlags.length > 0 ? ` · ${capFlags.join(", ")}` : "";
    const limitNote =
      res.rateLimitRemaining !== null ? ` · API left: ${res.rateLimitRemaining}` : "";
    return `Loaded ${res.repoFullName} (${res.commitsFetched} commits, ${diffNote}${capNote}) · ${timing}${limitNote}`;
  }

  private showOnlineToast(message: string, isError: boolean): void {
    if (!this.onlineToast || !this.onlineToastText) return;
    if (this.toastTimer !== null) {
      clearTimeout(this.toastTimer);
      this.toastTimer = null;
    }
    this.onlineToastText.textContent = message;
    this.onlineToast.classList.toggle("error", isError);
    this.onlineToast.classList.remove("hidden");
    if (!isError) {
      this.toastTimer = window.setTimeout(() => {
        this.onlineToast?.classList.add("hidden");
        this.toastTimer = null;
      }, 6500);
    }
  }

  private buildCurrentShareUrl(): string {
    const includeDates = this.activeWindow === "2026" || this.activeWindow === "custom";
    if (this.viewMode === "battle" && this.activeBattleRepos) {
      return buildBattleShareUrl(window.location.href, {
        repoA: this.activeBattleRepos[0],
        repoB: this.activeBattleRepos[1],
        window: this.activeWindow,
        since: includeDates ? (this.activeSince || undefined) : undefined,
        until: includeDates ? (this.activeUntil || undefined) : undefined,
        theme: this.config.theme,
      });
    }
    return buildShareUrl(window.location.href, {
      repo: this.activeGitHubRepo ?? undefined,
      demo: this.activeGitHubRepo ? undefined : (this.activeDemoId ?? undefined),
      window: this.activeWindow,
      since: includeDates ? (this.activeSince || undefined) : undefined,
      until: includeDates ? (this.activeUntil || undefined) : undefined,
      aspect: this.config.aspect,
    });
  }

  private syncStaticShareUrl(): void {
    if (!this.isStaticMode) return;
    if (this.viewMode === "battle" && !this.activeBattleRepos) return;
    window.history.replaceState(null, "", this.buildCurrentShareUrl());
  }

  private applyViewMode(mode: "single" | "battle", ensureLoaded = true): void {
    this.viewMode = mode;
    const isBattle = mode === "battle";
    document.body.classList.toggle("battle-mode", isBattle);
    document.querySelectorAll<HTMLButtonElement>("[data-mode-btn]").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.modeBtn === mode);
    });
    this.singleRepoWrap?.classList.toggle("hidden", isBattle);
    this.battleRepoWrap?.classList.toggle("hidden", !isBattle);
    this.singleActions?.classList.toggle("hidden", isBattle);
    this.battleActions?.classList.toggle("hidden", !isBattle);
    this.viewportFrame.classList.toggle("hidden", isBattle);
    this.battleStage?.classList.toggle("hidden", !isBattle);
    if (this.btnGhLoad) {
      this.btnGhLoad.textContent = isBattle ? "Compare" : "Generate";
    }

    if (isBattle) {
      this.setPlaying(false);
      if (this.battleComparison) {
        this.renderBattleStage();
      } else if (ensureLoaded) {
        void this.loadBundledBattlePreview();
      }
      this.syncStaticShareUrl();
    } else {
      const { width, height } = getPreviewResolution(this.config.aspect, this.viewportFrame);
      this.glEngine.resize(width, height);
      this.hudRenderer.resize(width, height);
      this.renderCurrentFrame();
      this.syncStaticShareUrl();
      this.setPlaying(true);
    }
  }

  private async loadBundledBattlePreview(): Promise<void> {
    const demos = this.demoManifest?.demos ?? [];
    if (demos.length < 2) return;
    const leftDemo = demos.find((d) => d.id === "mcp-ts-sdk") ?? demos[0];
    const rightDemo = demos.find((d) => d.id === "aider") ?? demos[1];
    this.showBattleOverlay(`Loading bundled preview (${leftDemo.label} vs ${rightDemo.label})…`);
    try {
      const [leftRes, rightRes] = await Promise.all([
        fetch(`./demos/${leftDemo.file}`, { cache: "no-store" }),
        fetch(`./demos/${rightDemo.file}`, { cache: "no-store" }),
      ]);
      if (!leftRes.ok || !rightRes.ok) throw new Error("Failed to load demo comparison JSON.");
      const [leftPayload, rightPayload] = (await Promise.all([
        leftRes.json(),
        rightRes.json(),
      ])) as [TimelinePayload, TimelinePayload];
      this.battleComparison = buildBattleComparison(leftPayload, rightPayload, 24);
      this.activeBattleRepos = null;
      this.hideBattleOverlay();
      this.renderBattleStage();
      this.showOnlineToast(
        `Preview: ${leftDemo.label} vs ${rightDemo.label} — enter two public repos above to compare live.`,
        false,
      );
    } catch (err) {
      this.hideBattleOverlay();
      this.showOnlineToast(err instanceof Error ? err.message : String(err), true);
    }
  }

  private showBattleOverlay(text: string): void {
    if (this.battleStatusText) this.battleStatusText.textContent = text;
    this.battleOverlay?.classList.remove("hidden");
  }

  private hideBattleOverlay(): void {
    this.battleOverlay?.classList.add("hidden");
  }

  private renderBattleStage(): void {
    if (!this.battleCanvas || !this.battleStage || !this.battleComparison) return;
    const rect = this.battleStage.getBoundingClientRect();
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const width = Math.min(1920, Math.max(1270, Math.round((rect.width || 1280) * dpr)));
    const height = Math.round((width * 9) / 16);
    if (this.battleCanvas.width !== width || this.battleCanvas.height !== height) {
      this.battleCanvas.width = width;
      this.battleCanvas.height = height;
    }
    const ctx = this.battleCanvas.getContext("2d");
    if (!ctx) return;
    renderBattleCanvas(ctx, width, height, this.battleComparison, {
      theme: this.config.theme,
      noWatermark: this.config.noWatermark,
      windowLabel: this.activeBattleRepos ? this.getActiveWindowLabel() : "BUNDLED SHOWCASE",
    });
  }

  private async loadBattleRepos(repoAInput: string, repoBInput: string): Promise<void> {
    if (!this.isStaticMode || this.isExporting || this.isLoadingRepo) return;
    const repoA = repoAInput.trim();
    const repoB = repoBInput.trim();
    if (!repoA || !repoB) {
      this.showOnlineToast('Enter two public GitHub repos (e.g. "vuejs/core" and "facebook/react").', true);
      return;
    }
    const memoryToken = this.ghTokenInput?.value.trim() ?? "";
    const hasToken = memoryToken.length > 0;
    const sinceInput = this.activeSince || extractDateInputValue(this.ghSinceInput?.value);
    const untilInput = this.activeWindow === "custom"
      ? extractDateInputValue(this.ghUntilInput?.value)
      : this.activeUntil;

    this.isLoadingRepo = true;
    if (this.btnGhLoad) this.btnGhLoad.disabled = true;
    this.showBattleOverlay(`Comparing ${repoA} vs ${repoB}…`);

    try {
      const [resA, resB] = await Promise.all([
        loadGitHubRepoTimeline({
          repoInput: repoA,
          since: sinceInput || undefined,
          until: untilInput || undefined,
          token: memoryToken || undefined,
          preferLeanQuota: !hasToken,
          onProgress: (msg) => this.showBattleOverlay(msg),
        }),
        loadGitHubRepoTimeline({
          repoInput: repoB,
          since: sinceInput || undefined,
          until: untilInput || undefined,
          token: memoryToken || undefined,
          preferLeanQuota: !hasToken,
          onProgress: (msg) => this.showBattleOverlay(msg),
        }),
      ]);

      this.activeBattleRepos = [resA.repoFullName, resB.repoFullName];
      this.battleComparison = buildBattleComparison(resA.payload, resB.payload, 24);
      if (this.battleRepoAInput) this.battleRepoAInput.value = resA.repoFullName;
      if (this.battleRepoBInput) this.battleRepoBInput.value = resB.repoFullName;
      document.title = `commit-cinema — ${resA.repoFullName} vs ${resB.repoFullName}`;

      this.updateQuotaBadge();
      this.syncStaticShareUrl();
      this.hideBattleOverlay();
      this.renderBattleStage();

      const cacheTag =
        resA.fromCache && resB.fromCache
          ? " · cached"
          : resA.fromCache || resB.fromCache
            ? " · partial cache"
            : "";
      const rem = resB.rateLimitRemaining ?? resA.rateLimitRemaining;
      const remTag = rem !== null ? ` · API left: ${rem}` : "";
      this.showOnlineToast(
        `Battle ready: ${resA.repoFullName} (${resA.commitsFetched} commits) vs ${resB.repoFullName} (${resB.commitsFetched} commits)${cacheTag}${remTag}`,
        false,
      );
    } catch (err) {
      this.updateQuotaBadge();
      this.hideBattleOverlay();
      this.showOnlineToast(err instanceof Error ? err.message : String(err), true);
    } finally {
      this.isLoadingRepo = false;
      if (this.btnGhLoad) this.btnGhLoad.disabled = false;
    }
  }

  private async loadGitHubRepoFromForm(): Promise<void> {
    if (!this.isStaticMode || this.isExporting || this.isLoadingRepo) return;
    const repoInput = this.ghRepoInput?.value.trim() ?? "";
    if (!repoInput) {
      this.showOnlineToast('Enter a public GitHub repo (e.g. "78/xiaozhi-esp32").', true);
      this.ghRepoInput?.focus();
      return;
    }
    const sinceInput = extractDateInputValue(this.ghSinceInput?.value);
    const untilInput = this.activeWindow === "custom"
      ? extractDateInputValue(this.ghUntilInput?.value)
      : this.activeUntil;
    this.activeSince = sinceInput;
    this.activeUntil = untilInput;
    // Keep PAT strictly in memory for this request only — never persist or write to URL.
    const memoryToken = this.ghTokenInput?.value.trim() ?? "";

    this.isLoadingRepo = true;
    if (this.btnGhLoad) this.btnGhLoad.disabled = true;
    const wasPlaying = this.playing;
    this.setPlaying(false);
    this.showStatus(`Connecting to GitHub for ${repoInput}…`);

    try {
      const ghResult = await loadGitHubRepoTimeline({
        repoInput,
        since: sinceInput || undefined,
        until: untilInput || undefined,
        token: memoryToken || undefined,
        onProgress: (msg) => this.showStatus(msg),
      });

      this.timeline = ghResult.payload;
      this.activeGitHubRepo = ghResult.repoFullName;
      this.activeDemoId = null;
      if (this.ghRepoInput) this.ghRepoInput.value = ghResult.repoFullName;

      document.title = `commit-cinema — ${this.timeline.meta.repoName}`;
      this.sim = new CinemaSimulation(this.timeline, this.config.aspect);
      this.populateMilestoneTicks();
      this.renderDemoSwitcher();
      this.updateQuotaBadge();
      this.syncStaticShareUrl();
      this.sim.stepFrame();
      this.renderCurrentFrame();
      this.hideStatus();
      this.showOnlineToast(this.formatGitHubSummary(ghResult), false);
      this.setPlaying(true);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.updateQuotaBadge();
      this.hideStatus();
      this.showOnlineToast(msg, true);
      if (wasPlaying) this.setPlaying(true);
    } finally {
      this.isLoadingRepo = false;
      if (this.btnGhLoad) this.btnGhLoad.disabled = false;
    }
  }

  private async downloadPoster(aspect: AspectRatio, variant: PosterVariant = "poster"): Promise<void> {
    if (this.isExporting) return;
    this.isExporting = true;
    const wasPlaying = this.playing;
    this.setPlaying(false);
    const label = variant === "social-card" ? "1270×760 social card" : `${aspect} poster`;
    this.showStatus(`Rendering ${label}…`);
    try {
      const poster = await exportSummaryPosterPng({
        timeline: this.timeline,
        aspect,
        theme: this.config.theme,
        noWatermark: this.config.noWatermark,
        variant,
        windowLabel: this.activeGitHubRepo ? this.getActiveWindowLabel() : undefined,
      });
      const safeRepo = this.timeline.meta.repoName.replace(/[^a-zA-Z0-9._-]+/g, "-") || "commit-cinema";
      const suffix = variant === "social-card" ? "1270x760-card" : `${aspect.replace(":", "x")}-year-in-code`;
      const filename = `${safeRepo}-${suffix}.png`;
      triggerBrowserDownload(poster.buffer, "image/png", filename);
      this.hideStatus();
      this.showOnlineToast(`Downloaded ${filename}`, false);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.hideStatus();
      this.showOnlineToast(`Poster export failed: ${msg}`, true);
    } finally {
      this.isExporting = false;
      if (wasPlaying) this.setPlaying(true);
    }
  }

  private async downloadBattlePoster(variant: BattleExportVariant): Promise<void> {
    if (this.isExporting || !this.battleComparison) return;
    this.isExporting = true;
    const label = variant === "social-card" ? "1270×760 Battle card" : "16:9 Battle poster";
    this.showBattleOverlay(`Rendering ${label}…`);
    try {
      const result = await exportBattlePosterPng({
        comparison: this.battleComparison,
        theme: this.config.theme,
        noWatermark: this.config.noWatermark,
        variant,
        windowLabel: this.activeBattleRepos ? this.getActiveWindowLabel() : "BUNDLED SHOWCASE",
      });
      const slugA = this.battleComparison.left.repoName.replace(/[^a-zA-Z0-9._-]+/g, "-");
      const slugB = this.battleComparison.right.repoName.replace(/[^a-zA-Z0-9._-]+/g, "-");
      const suffix = variant === "social-card" ? "1270x760-battle-card" : "16x9-battle";
      const filename = `${slugA}-vs-${slugB}-${suffix}.png`;
      triggerBrowserDownload(result.buffer, "image/png", filename);
      this.hideBattleOverlay();
      this.showOnlineToast(`Downloaded ${filename}`, false);
    } catch (err) {
      this.hideBattleOverlay();
      this.showOnlineToast(
        `Battle export failed: ${err instanceof Error ? err.message : String(err)}`,
        true,
      );
    } finally {
      this.isExporting = false;
    }
  }

  private renderDemoSwitcher(): void {
    if (!this.demoManifest || this.demoManifest.demos.length <= 1) {
      this.demoSwitcher.classList.add("hidden");
      return;
    }

    this.demoSwitcher.classList.remove("hidden");
    this.demoSwitcher.innerHTML = "";

    for (const demo of this.demoManifest.demos) {
      const btn = document.createElement("button");
      btn.className = `seg-btn${demo.id === this.activeDemoId ? " active" : ""}`;
      btn.textContent = demo.label;
      btn.title = `${demo.commits} commits · ${demo.aiCommits} AI commits`;
      btn.addEventListener("click", () => {
        if (this.isExporting || demo.id === this.activeDemoId) return;
        void this.switchDemo(demo);
      });
      this.demoSwitcher.appendChild(btn);
    }
  }

  private async switchDemo(demo: DemoManifestEntry): Promise<void> {
    this.showStatus(`Loading ${demo.label}…`);
    try {
      const res = await fetch(`./demos/${demo.file}`, { cache: "no-store" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      this.timeline = (await res.json()) as TimelinePayload;
      this.activeDemoId = demo.id;
      this.activeGitHubRepo = null;
      document.title = `commit-cinema — ${this.timeline.meta.repoName}`;

      this.sim = new CinemaSimulation(this.timeline, this.config.aspect);
      this.populateMilestoneTicks();
      this.renderDemoSwitcher();
      this.syncStaticShareUrl();
      this.sim.stepFrame();
      this.renderCurrentFrame();
      this.hideStatus();
      this.setPlaying(true);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.showStatus(`Failed to load ${demo.label}: ${msg}`);
    }
  }

  private applyStaticUiVisibility(): void {
    // Only show GitHub online loader, quick share/YAML actions, and local JSON loader in static Pages mode.
    if (this.isStaticMode) {
      document.body.classList.add("static-mode");
      this.onlineBar?.classList.remove("hidden");
      this.btnLoadJson?.classList.remove("hidden");
      this.linkGithub?.classList.remove("hidden");
    }
  }

  private async loadLocalJsonFile(file: File): Promise<void> {
    if (this.isExporting) return;
    this.showStatus(`Loading ${file.name}…`);
    try {
      const text = await file.text();
      const parsed = JSON.parse(text) as TimelinePayload | TimelineApiResponse;
      const nextTimeline = "timeline" in parsed && parsed.timeline ? parsed.timeline : (parsed as TimelinePayload);
      if (!nextTimeline || nextTimeline.version !== 1 || !Array.isArray(nextTimeline.commits) || !nextTimeline.meta) {
        throw new Error("Invalid commit-cinema TimelinePayload JSON file.");
      }

      this.timeline = nextTimeline;
      this.activeDemoId = null;
      this.activeGitHubRepo = null;
      document.title = `commit-cinema — ${this.timeline.meta.repoName}`;
      this.sim = new CinemaSimulation(this.timeline, this.config.aspect);
      this.populateMilestoneTicks();
      this.renderDemoSwitcher();
      this.sim.stepFrame();
      this.renderCurrentFrame();
      this.hideStatus();
      this.setPlaying(true);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.showStatus(`Failed to load JSON: ${msg}`);
      setTimeout(() => this.hideStatus(), 3000);
    }
  }

  private showStatus(text: string, withProgress = false): void {
    this.statusText.textContent = text;
    this.progressWrap.classList.toggle("hidden", !withProgress);
    this.statusOverlay.classList.remove("hidden");
  }

  private hideStatus(): void {
    this.progressWrap.classList.add("hidden");
    this.statusOverlay.classList.add("hidden");
  }

  private applyFormat(format: ExportFormat): void {
    this.exportFormat = format;
    document.querySelectorAll<HTMLButtonElement>("[data-format-btn]").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.formatBtn === format);
    });
    const label = format.toUpperCase();
    this.btnExport.textContent = this.config.serverExportEnabled
      ? `Save ${label}`
      : `Export ${label}`;
  }

  private applyAspect(aspect: AspectRatio): void {
    this.config.aspect = aspect;
    this.viewportFrame.dataset.aspect = aspect;
    this.sim.setAspect(aspect, true);

    const { width, height } = getPreviewResolution(aspect, this.viewportFrame);
    this.glEngine.resize(width, height);
    this.hudRenderer.resize(width, height);

    document.querySelectorAll<HTMLButtonElement>("[data-aspect-btn]").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.aspectBtn === aspect);
    });

    this.renderCurrentFrame();
  }

  private applyTheme(theme: CinemaTheme): void {
    this.config.theme = theme;
    this.glEngine.setTheme(theme);

    document.querySelectorAll<HTMLButtonElement>("[data-theme-btn]").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.themeBtn === theme);
    });

    if (this.viewMode === "battle" && this.battleComparison) {
      this.renderBattleStage();
      this.syncStaticShareUrl();
    } else {
      this.renderCurrentFrame();
    }
  }

  private setPlaying(next: boolean): void {
    this.playing = next;
    this.playIcon.textContent = next ? "❚❚" : "▶";
    if (next) {
      if (this.sim.currentFrame >= this.sim.totalFrames) {
        this.sim.reset();
      }
      this.lastRafTime = performance.now();
      this.accumulator = 0;
    }
  }

  private populateMilestoneTicks(): void {
    this.milestonesTrack.innerHTML = "";
    const total = Math.max(1, this.timeline.meta.totalFrames - 1);
    const events = this.timeline.storyEvents?.length
      ? this.timeline.storyEvents
      : this.timeline.milestones.map((m) => ({
          kind: "release" as const,
          badge: "RELEASE",
          title: m.tag,
          detail: m.message ?? "",
          frame: m.frame,
        }));

    for (const ev of events) {
      const tick = document.createElement("div");
      tick.className = "milestone-tick";
      tick.style.left = `${(ev.frame / total) * 100}%`;
      tick.title = `${ev.badge}: ${ev.title}${ev.detail ? ` — ${ev.detail}` : ""}`;
      if (ev.kind === "ai-first") {
        tick.style.background = "#a855f7";
      } else if (ev.kind === "module-born") {
        tick.style.background = "#2dd4bf";
      }
      this.milestonesTrack.appendChild(tick);
    }
    this.scrubber.max = String(Math.max(1, this.timeline.meta.totalFrames - 1));
  }

  private bindControls(): void {
    this.btnPlay.addEventListener("click", () => {
      if (!this.isExporting) this.setPlaying(!this.playing);
    });

    this.btnRestart.addEventListener("click", () => {
      if (this.isExporting) return;
      this.sim.reset();
      this.sim.stepFrame();
      this.renderCurrentFrame();
      this.setPlaying(true);
    });

    this.scrubber.addEventListener("pointerdown", () => {
      this.isScrubbing = true;
    });
    window.addEventListener("pointerup", () => {
      this.isScrubbing = false;
    });

    this.scrubber.addEventListener("input", () => {
      if (this.isExporting) return;
      const targetFrame = Number.parseInt(this.scrubber.value, 10) || 0;
      this.sim.seekToFrame(targetFrame);
      this.renderCurrentFrame();
    });

    document.querySelectorAll<HTMLButtonElement>("[data-aspect-btn]").forEach((btn) => {
      btn.addEventListener("click", () => {
        if (this.isExporting) return;
        const val = btn.dataset.aspectBtn;
        if (val === "16:9" || val === "9:16") {
          this.applyAspect(val);
          this.syncStaticShareUrl();
        }
      });
    });

    document.querySelectorAll<HTMLButtonElement>("[data-theme-btn]").forEach((btn) => {
      btn.addEventListener("click", () => {
        if (this.isExporting) return;
        const val = btn.dataset.themeBtn;
        if (val === "obsidian" || val === "cyber-amber" || val === "nord-frost") {
          this.applyTheme(val);
        }
      });
    });

    document.querySelectorAll<HTMLButtonElement>("[data-speed-btn]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const nextSpeed = Number(btn.dataset.speedBtn);
        if (Number.isFinite(nextSpeed) && nextSpeed > 0) {
          this.speed = nextSpeed;
          document.querySelectorAll<HTMLButtonElement>("[data-speed-btn]").forEach((b) => {
            b.classList.toggle("active", b === btn);
          });
        }
      });
    });

    document.querySelectorAll<HTMLButtonElement>("[data-format-btn]").forEach((btn) => {
      btn.addEventListener("click", () => {
        if (this.isExporting) return;
        const val = btn.dataset.formatBtn;
        if (val === "mp4" || val === "webm" || val === "gif" || val === "png") {
          this.applyFormat(val);
        }
      });
    });

    this.btnExport.addEventListener("click", () => {
      if (!this.isExporting) {
        void this.runExport(false);
      }
    });

    this.btnCancelExport.addEventListener("click", () => {
      this.exportAbort?.abort();
    });

    this.ghForm?.addEventListener("submit", (e) => {
      e.preventDefault();
      if (this.viewMode === "battle") {
        void this.loadBattleRepos(
          this.battleRepoAInput?.value ?? "",
          this.battleRepoBInput?.value ?? "",
        );
      } else {
        void this.loadGitHubRepoFromForm();
      }
    });

    document.querySelectorAll<HTMLButtonElement>("[data-mode-btn]").forEach((btn) => {
      btn.addEventListener("click", () => {
        if (this.isExporting || this.isLoadingRepo) return;
        const val = btn.dataset.modeBtn;
        if ((val === "single" || val === "battle") && val !== this.viewMode) {
          this.applyViewMode(val, true);
        }
      });
    });

    document.querySelectorAll<HTMLButtonElement>("[data-window-btn]").forEach((btn) => {
      btn.addEventListener("click", () => {
        if (this.isExporting) return;
        const preset = parseTimeWindowPreset(btn.dataset.windowBtn);
        if (preset) {
          this.applyWindowPreset(preset, preset !== "custom");
        }
      });
    });

    this.ghSinceInput?.addEventListener("change", () => {
      this.activeWindow = "custom";
      this.activeSince = extractDateInputValue(this.ghSinceInput?.value);
      this.syncWindowUi();
    });

    this.ghUntilInput?.addEventListener("change", () => {
      this.activeWindow = "custom";
      this.activeUntil = extractDateInputValue(this.ghUntilInput?.value);
      this.syncWindowUi();
    });

    this.ghTokenInput?.addEventListener("input", () => {
      this.updateQuotaBadge();
    });

    this.onlineToastClose?.addEventListener("click", () => {
      this.onlineToast?.classList.add("hidden");
      if (this.toastTimer !== null) {
        clearTimeout(this.toastTimer);
        this.toastTimer = null;
      }
    });

    this.btnPoster16x9?.addEventListener("click", () => {
      void this.downloadPoster("16:9", "poster");
    });

    this.btnPoster9x16?.addEventListener("click", () => {
      void this.downloadPoster("9:16", "poster");
    });

    this.btnCardPh?.addEventListener("click", () => {
      void this.downloadPoster("16:9", "social-card");
    });

    this.btnBattle16x9?.addEventListener("click", () => {
      void this.downloadBattlePoster("poster");
    });

    this.btnBattlePh?.addEventListener("click", () => {
      void this.downloadBattlePoster("social-card");
    });

    const handleCopyShareLink = (btn: HTMLButtonElement | null): void => {
      if (this.viewMode === "battle" && !this.activeBattleRepos) {
        this.showOnlineToast("Compare two live GitHub repos first to generate a shareable Battle link.", true);
        return;
      }
      void copyTextToClipboard(this.buildCurrentShareUrl()).then((ok) => {
        flashButtonLabel(btn, ok ? "Copied!" : "Failed");
      });
    };

    this.btnCopyLink?.addEventListener("click", () => handleCopyShareLink(this.btnCopyLink));
    this.btnBattleCopyLink?.addEventListener("click", () => handleCopyShareLink(this.btnBattleCopyLink));

    this.btnCopyYaml?.addEventListener("click", () => {
      const yaml = buildGitHubActionYaml({
        since: this.ghSinceInput?.value.trim() || this.activeSince || undefined,
        aspect: this.config.aspect,
        theme: this.config.theme,
      });
      void copyTextToClipboard(yaml).then((ok) => {
        flashButtonLabel(this.btnCopyYaml, ok ? "Copied!" : "Failed");
      });
    });

    this.btnLoadJson?.addEventListener("click", () => {
      if (!this.isExporting) this.jsonFileInput?.click();
    });

    this.jsonFileInput?.addEventListener("change", () => {
      const file = this.jsonFileInput?.files?.[0];
      if (file) {
        void this.loadLocalJsonFile(file);
        this.jsonFileInput.value = "";
      }
    });

    // Support drag-and-drop of local `commit-cinema --json` files directly onto the stage.
    window.addEventListener("dragover", (e) => {
      if (!this.isStaticMode || this.isExporting) return;
      e.preventDefault();
      this.viewportFrame.classList.add("drag-over");
    });
    window.addEventListener("dragleave", (e) => {
      if (e.relatedTarget === null) {
        this.viewportFrame.classList.remove("drag-over");
      }
    });
    window.addEventListener("drop", (e) => {
      if (!this.isStaticMode || this.isExporting) return;
      e.preventDefault();
      this.viewportFrame.classList.remove("drag-over");
      const file = e.dataTransfer?.files?.[0];
      if (file && file.name.toLowerCase().endsWith(".json")) {
        void this.loadLocalJsonFile(file);
      }
    });

    window.addEventListener("keydown", (e) => {
      if (this.isExporting || this.viewMode === "battle") return;
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) {
        return;
      }
      if (e.code === "Space") {
        e.preventDefault();
        this.setPlaying(!this.playing);
      } else if (e.key === "r" || e.key === "R") {
        this.sim.reset();
        this.sim.stepFrame();
        this.renderCurrentFrame();
        this.setPlaying(true);
      }
    });

    window.addEventListener("resize", () => {
      if (this.isExporting) return;
      if (this.viewMode === "battle") {
        this.renderBattleStage();
        return;
      }
      const { width, height } = getPreviewResolution(this.config.aspect, this.viewportFrame);
      this.glEngine.resize(width, height);
      this.hudRenderer.resize(width, height);
      this.renderCurrentFrame();
    });
  }

  private async runExport(isAutoExport: boolean): Promise<void> {
    this.isExporting = true;
    const wasPlaying = this.playing;
    this.setPlaying(false);
    this.btnExport.disabled = true;
    this.exportAbort = new AbortController();

    const format = isAutoExport && this.config.serverExportFormat
      ? this.config.serverExportFormat
      : this.exportFormat;
    const formatUpper = format.toUpperCase();
    this.progressFill.style.width = "0%";
    this.progressDetail.textContent = "0%";
    this.showStatus(`Rendering ${formatUpper} (${this.config.aspect})…`, true);

    let lastServerPercent = -10;
    const onProgress = (p: ExportProgress): void => {
      this.progressFill.style.width = `${p.percent}%`;
      this.progressDetail.textContent = `${p.percent}% · ${p.frame}/${p.totalFrames} frames`;
      if (p.phase === "muxing") {
        this.statusText.textContent = `Muxing ${formatUpper} container…`;
      }
      if (isAutoExport && this.config.serverExportEnabled && p.percent >= lastServerPercent + 10) {
        lastServerPercent = p.percent;
        void fetch("/api/export-progress", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(p),
        }).catch(() => {});
      }
    };

    try {
      const result = await exportTimelineVideo({
        timeline: this.timeline,
        aspect: this.config.aspect,
        theme: this.config.theme,
        noWatermark: this.config.noWatermark,
        format,
        signal: this.exportAbort.signal,
        onProgress,
      });

      const mb = (result.buffer.byteLength / (1024 * 1024)).toFixed(2);
      const safeRepo = this.timeline.meta.repoName.replace(/[^a-zA-Z0-9._-]+/g, "-") || "commit-cinema";
      const aspectSlug = this.config.aspect.replace(":", "x");
      const filename = this.config.serverExportFilename ?? `${safeRepo}-${aspectSlug}.${result.extension}`;

      if (this.config.serverExportEnabled) {
        this.statusText.textContent = `Saving ${filename} (${mb} MB)…`;
        const uploadRes = await fetch("/api/export", {
          method: "POST",
          headers: {
            "Content-Type": result.mimeType,
            "X-Export-Format": result.format,
            "X-Export-Codec": result.codec,
          },
          body: result.buffer,
        });
        if (!uploadRes.ok) {
          throw new Error(`Local server rejected export upload (HTTP ${uploadRes.status})`);
        }
        this.statusText.textContent = `Saved ${filename} (${mb} MB)`;
      } else {
        triggerBrowserDownload(result.buffer, result.mimeType, filename);
        this.statusText.textContent = `Downloaded ${filename} (${mb} MB)`;
      }

      this.progressFill.style.width = "100%";
      this.progressDetail.textContent = `Done · ${mb} MB (${result.codec})`;

      if (!isAutoExport) {
        setTimeout(() => {
          this.hideStatus();
          if (wasPlaying) this.setPlaying(true);
        }, 1600);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (isAutoExport) {
        await this.reportServerExportError(msg);
        this.showStatus(`Export failed: ${msg}`);
      } else if (msg === "Export cancelled") {
        this.hideStatus();
        if (wasPlaying) this.setPlaying(true);
      } else {
        this.showStatus(`Export failed: ${msg}`);
        setTimeout(() => this.hideStatus(), 3500);
      }
    } finally {
      this.isExporting = false;
      this.exportAbort = null;
      this.btnExport.disabled = false;
    }
  }

  private async reportServerExportError(message: string): Promise<void> {
    if (!this.config?.serverExportEnabled) return;
    try {
      await fetch("/api/export-error", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ error: message }),
      });
    } catch {
      // Ignore network errors during shutdown.
    }
  }

  private exposeAutomationHook(): void {
    window.__COMMIT_CINEMA__ = {
      seekToFrame: (frame: number) => {
        this.setPlaying(false);
        this.sim.seekToFrame(frame);
        this.renderCurrentFrame();
      },
      setAspect: (aspect: AspectRatio) => this.applyAspect(aspect),
      setTheme: (theme: CinemaTheme) => this.applyTheme(theme),
      setPlaying: (playing: boolean) => this.setPlaying(playing),
      compositeFrameTo: (targetCtx: CanvasRenderingContext2D) => {
        targetCtx.drawImage(this.glCanvas, 0, 0);
        targetCtx.drawImage(this.hudCanvas, 0, 0);
      },
      getState: () => {
        const snap = this.sim.getSnapshot();
        return {
          frame: snap.frame,
          totalFrames: this.sim.totalFrames,
          fps: this.measuredFps,
          aspect: this.config.aspect,
          theme: this.config.theme,
          activeFiles: snap.activeFiles,
          cumHuman: snap.cumHuman,
          cumAi: snap.cumAi,
          beams: this.sim.beams.length,
        };
      },
    };
  }

  private loop(now: number): void {
    const rawDeltaSec = Math.min(0.1, Math.max(0, (now - this.lastRafTime) / 1000));
    this.lastRafTime = now;

    if (this.playing && !this.isScrubbing && !this.isExporting) {
      this.accumulator += rawDeltaSec * this.speed;
      let steps = 0;
      while (this.accumulator >= FIXED_DT && steps < 4) {
        if (this.sim.currentFrame >= this.sim.totalFrames) {
          this.sim.reset();
        }
        this.sim.stepFrame();
        this.accumulator -= FIXED_DT;
        steps++;
      }
      if (steps > 0) {
        this.renderCurrentFrame();
      }
    }

    this.fpsFrameCount++;
    const fpsElapsed = now - this.fpsSampleStart;
    if (fpsElapsed >= 400) {
      this.measuredFps = Math.round((this.fpsFrameCount * 1000) / fpsElapsed);
      this.fpsReadout.textContent = `${this.measuredFps} fps`;
      this.fpsFrameCount = 0;
      this.fpsSampleStart = now;
    }

    this.rafId = requestAnimationFrame((t) => this.loop(t));
  }

  private renderCurrentFrame(): void {
    const snap = this.sim.getSnapshot();
    this.glEngine.render(this.sim);
    this.hudRenderer.render(snap, {
      repoName: this.timeline.meta.repoName,
      aspect: this.config.aspect,
      theme: this.config.theme,
      noWatermark: this.config.noWatermark,
      activityBins: this.timeline.activityBins ?? [],
      storyEvents: this.timeline.storyEvents ?? [],
      totalFrames: this.timeline.meta.totalFrames,
    });

    if (!this.isScrubbing) {
      this.scrubber.value = String(snap.frame);
    }
    const dur = this.timeline.meta.durationSec.toFixed(1);
    const cur = snap.timeSec.toFixed(1).padStart(4, "0");
    this.timeReadout.textContent = `${cur}s / ${dur}s`;
  }

  dispose(): void {
    cancelAnimationFrame(this.rafId);
    this.glEngine?.dispose();
  }
}

const app = new CinemaApp();
void app.init();
