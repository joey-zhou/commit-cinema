import "./style.css";
import { exportSummaryPosterPng } from "../export/posterExporter.js";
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
import {
  buildGitHubActionYaml,
  buildShareUrl,
  extractDateInputValue,
  loadGitHubRepoTimeline,
  type GitHubLoadResult,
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
  private readonly ghRepoInput = document.getElementById("gh-repo-input") as HTMLInputElement | null;
  private readonly ghSinceInput = document.getElementById("gh-since-input") as HTMLInputElement | null;
  private readonly ghTokenInput = document.getElementById("gh-token-input") as HTMLInputElement | null;
  private readonly btnGhLoad = document.getElementById("btn-gh-load") as HTMLButtonElement | null;
  private readonly btnPoster16x9 = document.getElementById("btn-poster-16x9") as HTMLButtonElement | null;
  private readonly btnPoster9x16 = document.getElementById("btn-poster-9x16") as HTMLButtonElement | null;
  private readonly btnCopyLink = document.getElementById("btn-copy-link") as HTMLButtonElement | null;
  private readonly btnCopyYaml = document.getElementById("btn-copy-yaml") as HTMLButtonElement | null;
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
  private activeSince = "";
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
    const requestedSince = params.get("since");
    const requestedAspect = params.get("aspect");
    const validAspect: AspectRatio = requestedAspect === "9:16" ? "9:16" : "16:9";

    // Always probe loopback /api/timeline first so local CLI stays strictly offline with zero external requests.
    if (!requestedDemoId) {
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

    // Static showcase mode (GitHub Pages): enable online GitHub loader & bundled demos.
    this.isStaticMode = true;
    const normalizedDate = extractDateInputValue(requestedSince);
    this.activeSince = normalizedDate;
    if (this.ghSinceInput && normalizedDate) {
      this.ghSinceInput.value = normalizedDate;
    }

    try {
      const manifestRes = await fetch("./demos/manifest.json", { cache: "no-store" });
      if (manifestRes.ok) {
        this.demoManifest = (await manifestRes.json()) as DemoManifest;
      }
    } catch {
      this.demoManifest = null;
    }

    if (requestedRepo) {
      if (this.ghRepoInput) this.ghRepoInput.value = requestedRepo;
      this.showStatus(`Fetching ${requestedRepo} from GitHub…`);
      try {
        const ghResult = await loadGitHubRepoTimeline({
          repoInput: requestedRepo,
          since: normalizedDate || undefined,
          onProgress: (msg) => this.showStatus(msg),
        });
        this.activeGitHubRepo = ghResult.repoFullName;
        this.activeDemoId = null;
        if (this.ghRepoInput) this.ghRepoInput.value = ghResult.repoFullName;
        this.showOnlineToast(this.formatGitHubSummary(ghResult), false);
        return {
          config: {
            aspect: validAspect,
            theme: "obsidian",
            noWatermark: false,
            serverExportEnabled: false,
          },
          timeline: ghResult.payload,
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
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
        theme: "obsidian",
        noWatermark: false,
        serverExportEnabled: false,
      },
      timeline,
    };
  }

  private formatGitHubSummary(res: GitHubLoadResult): string {
    const sec = (res.elapsedMs / 1000).toFixed(1);
    const diffNote = res.treeSeeded
      ? `${res.detailedCommits} sampled diffs + repo tree`
      : `${res.detailedCommits} commit diffs`;
    const limitNote =
      res.rateLimitRemaining !== null ? ` · API left: ${res.rateLimitRemaining}` : "";
    return `Loaded ${res.repoFullName} (${res.commitsFetched} commits, ${diffNote}) in ${sec}s${limitNote}`;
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

  private syncStaticShareUrl(): void {
    if (!this.isStaticMode) return;
    const share = buildShareUrl(window.location.href, {
      repo: this.activeGitHubRepo ?? undefined,
      demo: this.activeGitHubRepo ? undefined : (this.activeDemoId ?? undefined),
      since: this.activeSince || undefined,
      aspect: this.config.aspect,
    });
    window.history.replaceState(null, "", share);
  }

  private async loadGitHubRepoFromForm(): Promise<void> {
    if (!this.isStaticMode || this.isExporting || this.isLoadingRepo) return;
    const repoInput = this.ghRepoInput?.value.trim() ?? "";
    if (!repoInput) {
      this.showOnlineToast('Enter a public GitHub repo (e.g. "78/xiaozhi-esp32").', true);
      this.ghRepoInput?.focus();
      return;
    }
    const sinceInput = this.ghSinceInput?.value.trim() ?? "";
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
        token: memoryToken || undefined,
        onProgress: (msg) => this.showStatus(msg),
      });

      this.timeline = ghResult.payload;
      this.activeGitHubRepo = ghResult.repoFullName;
      this.activeDemoId = null;
      this.activeSince = extractDateInputValue(sinceInput);
      if (this.ghRepoInput) this.ghRepoInput.value = ghResult.repoFullName;

      document.title = `commit-cinema — ${this.timeline.meta.repoName}`;
      this.sim = new CinemaSimulation(this.timeline, this.config.aspect);
      this.populateMilestoneTicks();
      this.renderDemoSwitcher();
      this.syncStaticShareUrl();
      this.sim.stepFrame();
      this.renderCurrentFrame();
      this.hideStatus();
      this.showOnlineToast(this.formatGitHubSummary(ghResult), false);
      this.setPlaying(true);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.hideStatus();
      this.showOnlineToast(msg, true);
      if (wasPlaying) this.setPlaying(true);
    } finally {
      this.isLoadingRepo = false;
      if (this.btnGhLoad) this.btnGhLoad.disabled = false;
    }
  }

  private async downloadPoster(aspect: AspectRatio): Promise<void> {
    if (this.isExporting) return;
    this.isExporting = true;
    const wasPlaying = this.playing;
    this.setPlaying(false);
    this.showStatus(`Rendering ${aspect} Year-in-Code poster…`);
    try {
      const poster = await exportSummaryPosterPng({
        timeline: this.timeline,
        aspect,
        theme: this.config.theme,
        noWatermark: this.config.noWatermark,
      });
      const safeRepo = this.timeline.meta.repoName.replace(/[^a-zA-Z0-9._-]+/g, "-") || "commit-cinema";
      const filename = `${safeRepo}-${aspect.replace(":", "x")}-year-in-code.png`;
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

    this.renderCurrentFrame();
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
      void this.loadGitHubRepoFromForm();
    });

    this.onlineToastClose?.addEventListener("click", () => {
      this.onlineToast?.classList.add("hidden");
      if (this.toastTimer !== null) {
        clearTimeout(this.toastTimer);
        this.toastTimer = null;
      }
    });

    this.btnPoster16x9?.addEventListener("click", () => {
      void this.downloadPoster("16:9");
    });

    this.btnPoster9x16?.addEventListener("click", () => {
      void this.downloadPoster("9:16");
    });

    this.btnCopyLink?.addEventListener("click", () => {
      const share = buildShareUrl(window.location.href, {
        repo: this.activeGitHubRepo ?? undefined,
        demo: this.activeGitHubRepo ? undefined : (this.activeDemoId ?? undefined),
        since: this.ghSinceInput?.value.trim() || this.activeSince || undefined,
        aspect: this.config.aspect,
      });
      void copyTextToClipboard(share).then((ok) => {
        flashButtonLabel(this.btnCopyLink, ok ? "Copied!" : "Failed");
      });
    });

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
      if (this.isExporting) return;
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
