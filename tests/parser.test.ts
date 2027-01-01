import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildBattleShareUrl,
  buildGitHubActionYaml,
  buildShareUrl,
  clearGitHubCache,
  getGitHubRateLimitStatus,
  loadGitHubRepoTimeline,
  normalizeSinceParam,
  normalizeUntilParam,
  parseCompareParam,
  parseGitHubRepoInput,
  parseLinkNextUrl,
  resolveTimeWindow,
} from "../src/client/githubLoader.js";
import {
  GitLogStreamParser,
  parseGitRepository,
  parseTrailers,
} from "../src/git/parser.js";

function encodeSyntheticRecord(opts: {
  hash: string;
  ts: number;
  authorName: string;
  authorEmail: string;
  subject: string;
  body?: string;
  rawEntries?: string[];
  numstatEntries?: string[];
}): Buffer {
  const parts: string[] = [
    `\x1e${opts.hash}`,
    String(opts.ts),
    opts.authorName,
    opts.authorEmail,
    opts.authorName,
    opts.authorEmail,
    opts.subject,
    opts.body ?? "",
  ];

  const diffTokens: string[] = [];
  if (opts.rawEntries && opts.rawEntries.length > 0) {
    diffTokens.push(...opts.rawEntries);
  }
  if (opts.numstatEntries && opts.numstatEntries.length > 0) {
    diffTokens.push(...opts.numstatEntries);
  }
  if (diffTokens.length > 0) {
    diffTokens[0] = `\n${diffTokens[0]}`;
  }

  return Buffer.from(`${[...parts, ...diffTokens].join("\0")}\0`, "utf8");
}

describe("GitLogStreamParser & parseTrailers", () => {
  it("parses tricky filenames, UTF-8 chunk splits, renames, binary files, empty commits, and giant bodies", () => {
    const giantBody = [
      "Refactor core pipeline.",
      "x".repeat(90_000),
      "Co-Authored-By: Claude Opus 4 <noreply@anthropic.com>",
    ].join("\n\n");

    const weirdPath = `目录/含空格 "引号" 与\t制表符 {a => b}.ts`;
    const oldRenamePath = "src/旧 模块/old name.ts";
    const newRenamePath = "src/新 模块/new => name.ts";

    const streamBuf = Buffer.concat([
      encodeSyntheticRecord({
        hash: "1111111111111111111111111111111111111111",
        ts: 1700000000,
        authorName: "Alice",
        authorEmail: "alice@example.com",
        subject: "feat: 添加中文与特殊字符文件",
        body: giantBody,
        rawEntries: [
          ":000000 100644 0000000 aaaaaaa A",
          weirdPath,
          ":000000 100644 0000000 bbbbbbb A",
          "assets/logo.png",
        ],
        numstatEntries: [`42\t3\t${weirdPath}`, "-\t-\tassets/logo.png"],
      }),
      encodeSyntheticRecord({
        hash: "2222222222222222222222222222222222222222",
        ts: 1700000100,
        authorName: "Bob",
        authorEmail: "bob@example.com",
        subject: "chore: empty milestone commit",
      }),
      encodeSyntheticRecord({
        hash: "3333333333333333333333333333333333333333",
        ts: 1700000200,
        authorName: "Alice",
        authorEmail: "alice@example.com",
        subject: "refactor: rename Chinese path",
        rawEntries: [
          ":100644 100644 ccccccc ddddddd R095",
          oldRenamePath,
          newRenamePath,
          ":100644 000000 bbbbbbb 0000000 D",
          "assets/logo.png",
        ],
        numstatEntries: [
          "5\t2\t",
          oldRenamePath,
          newRenamePath,
          "-\t-\tassets/logo.png",
        ],
      }),
    ]);

    // Feed tiny 7-byte slices to force multi-byte UTF-8 sequences and tokens across chunk boundaries.
    const parser = new GitLogStreamParser({ keepBody: true });
    const commits = [];
    for (let offset = 0; offset < streamBuf.length; offset += 7) {
      commits.push(...parser.push(streamBuf.subarray(offset, offset + 7)));
    }
    commits.push(...parser.flush());

    expect(commits).toHaveLength(3);

    expect(commits[0].shortHash).toBe("11111111");
    expect(commits[0].subject).toBe("feat: 添加中文与特殊字符文件");
    expect(commits[0].body.length).toBeLessThan(20_000);
    expect(commits[0].trailers).toEqual([
      { key: "Co-Authored-By", value: "Claude Opus 4 <noreply@anthropic.com>" },
    ]);
    expect(commits[0].files).toEqual([
      {
        path: weirdPath,
        status: "A",
        additions: 42,
        deletions: 3,
        isBinary: false,
      },
      {
        path: "assets/logo.png",
        status: "A",
        additions: 0,
        deletions: 0,
        isBinary: true,
      },
    ]);

    expect(commits[1].files).toEqual([]);

    expect(commits[2].files).toEqual([
      {
        path: newRenamePath,
        previousPath: oldRenamePath,
        status: "R",
        additions: 5,
        deletions: 2,
        isBinary: false,
      },
      {
        path: "assets/logo.png",
        status: "D",
        additions: 0,
        deletions: 0,
        isBinary: true,
      },
    ]);
  });

  it("extracts trailers from squash-merge bodies while ignoring URLs", () => {
    const body = [
      "* feat: initial parser",
      "See https://example.com/pr/12",
      "- Co-Authored-By: Cursor <cursoragent@cursor.com>",
      "",
      "More notes here.",
      "",
      "Signed-off-by: Alice <alice@example.com>",
      "Co-Authored-By: Cursor <cursoragent@cursor.com>",
    ].join("\n");

    expect(parseTrailers(body)).toEqual([
      { key: "Co-Authored-By", value: "Cursor <cursoragent@cursor.com>" },
      { key: "Signed-off-by", value: "Alice <alice@example.com>" },
    ]);
  });

  it("parses a real temporary Git repository end-to-end with Chinese paths, renames, tags, and filters", async () => {
    const repoDir = mkdtempSync(join(tmpdir(), "cc-parser-e2e-"));
    try {
      const git = (args: string[], dateIso?: string): void => {
        execFileSync("git", args, {
          cwd: repoDir,
          env: {
            ...process.env,
            ...(dateIso
              ? { GIT_AUTHOR_DATE: dateIso, GIT_COMMITTER_DATE: dateIso }
              : {}),
          },
          stdio: "ignore",
        });
      };

      git(["init", "-b", "main"]);
      git(["config", "user.name", "JoeyZhou"]);
      git(["config", "user.email", "joey@example.com"]);

      mkdirSync(join(repoDir, "src", "核心"), { recursive: true });
      writeFileSync(join(repoDir, "src", "核心", "模块 A.ts"), "export const a = 1;\n");
      writeFileSync(join(repoDir, "bin.dat"), Buffer.from([0, 255, 0, 12, 34]));
      git(["add", "."]);
      git(["commit", "-m", "feat: init repo"], "2026-01-05T10:00:00Z");
      git(["tag", "v0.1.0"]);

      git(
        ["commit", "--allow-empty", "-m", "chore: empty checkpoint"],
        "2026-02-10T10:00:00Z",
      );

      renameSync(
        join(repoDir, "src", "核心", "模块 A.ts"),
        join(repoDir, "src", "核心", "模块 B.ts"),
      );
      rmSync(join(repoDir, "bin.dat"));
      git(["add", "-A"]);
      git(
        [
          "commit",
          "-m",
          "refactor: rename module\n\nCo-Authored-By: Claude <noreply@anthropic.com>",
        ],
        "2026-03-15T10:00:00Z",
      );
      git(
        ["tag", "-a", "v1.0.0", "-m", "First major release"],
        "2026-03-15T10:05:00Z",
      );

      const full = await parseGitRepository(repoDir, { lineStats: "always" });
      expect(full.usedLineStats).toBe(true);
      expect(full.commits).toHaveLength(3);
      expect(full.commits[0].files.map((f) => f.path).sort()).toEqual([
        "bin.dat",
        "src/核心/模块 A.ts",
      ]);
      expect(full.commits[1].files).toEqual([]);
      expect(full.commits[2].files).toContainEqual({
        path: "src/核心/模块 B.ts",
        previousPath: "src/核心/模块 A.ts",
        status: "R",
        additions: 0,
        deletions: 0,
        isBinary: false,
      });
      expect(full.commits[2].files).toContainEqual({
        path: "bin.dat",
        status: "D",
        additions: 0,
        deletions: 0,
        isBinary: true,
      });
      expect(full.commits[2].trailers).toEqual([
        { key: "Co-Authored-By", value: "Claude <noreply@anthropic.com>" },
      ]);

      // Annotated tag must peel to the third commit's hash rather than the tag object hash.
      expect(full.tags).toHaveLength(2);
      expect(full.tags[0].name).toBe("v0.1.0");
      expect(full.tags[0].commitHash).toBe(full.commits[0].hash);
      expect(full.tags[1].name).toBe("v1.0.0");
      expect(full.tags[1].commitHash).toBe(full.commits[2].hash);
      expect(full.tags[1].message).toBe("First major release");

      // --max-commits returns the latest N commits in chronological (--reverse) order.
      const latestTwo = await parseGitRepository(repoDir, {
        maxCommits: 2,
        lineStats: "never",
      });
      expect(latestTwo.usedLineStats).toBe(false);
      expect(latestTwo.commits.map((c) => c.subject)).toEqual([
        "chore: empty checkpoint",
        "refactor: rename module",
      ]);

      const sinceFeb = await parseGitRepository(repoDir, {
        since: "2026-02-01T00:00:00Z",
        until: "2026-03-01T00:00:00Z",
      });
      expect(sinceFeb.commits.map((c) => c.subject)).toEqual([
        "chore: empty checkpoint",
      ]);

      // Verify --branch and --author filters on a second branch with a distinct author.
      git(["checkout", "-b", "feature/personal"]);
      git(["config", "user.name", "Alice Chen"]);
      git(["config", "user.email", "alice@example.com"]);
      writeFileSync(join(repoDir, "src", "feature.ts"), "export const f = true;\n");
      git(["add", "."]);
      git(["commit", "-m", "feat: add personal feature"], "2026-04-01T10:00:00Z");
      git(["checkout", "main"]);

      const branchOnly = await parseGitRepository(repoDir, {
        branch: "feature/personal",
      });
      expect(branchOnly.commits).toHaveLength(4);
      expect(branchOnly.commits[3].subject).toBe("feat: add personal feature");

      const aliceOnly = await parseGitRepository(repoDir, {
        branch: "feature/personal",
        author: "alice@example",
      });
      expect(aliceOnly.commits.map((c) => c.subject)).toEqual([
        "feat: add personal feature",
      ]);

      await expect(
        parseGitRepository(repoDir, { branch: "nonexistent-branch" }),
      ).rejects.toThrow("Unknown Git branch or ref");
      await expect(
        parseGitRepository(repoDir, { branch: "--all" }),
      ).rejects.toThrow("Invalid Git branch/ref");
    } finally {
      rmSync(repoDir, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 });
    }
  });

  it("handles unborn empty repositories cleanly and rejects non-git directories", async () => {
    const emptyRepo = mkdtempSync(join(tmpdir(), "cc-empty-repo-"));
    const nonRepo = mkdtempSync(join(tmpdir(), "cc-non-repo-"));
    try {
      execFileSync("git", ["init", "-b", "main"], { cwd: emptyRepo, stdio: "ignore" });
      const parsed = await parseGitRepository(emptyRepo);
      expect(parsed.commits).toEqual([]);
      expect(parsed.tags).toEqual([]);

      await expect(parseGitRepository(nonRepo)).rejects.toThrow("Not a Git repository");
    } finally {
      rmSync(emptyRepo, { recursive: true, force: true });
      rmSync(nonRepo, { recursive: true, force: true });
    }
  });
});

describe("GitHub REST online loader", () => {
  it("parses GitHub repo inputs, normalizes since dates, parses Link pagination, and strips tokens from share URLs", () => {
    expect(parseGitHubRepoInput("78/xiaozhi-esp32")).toEqual({
      owner: "78",
      repo: "xiaozhi-esp32",
      fullName: "78/xiaozhi-esp32",
    });
    expect(parseGitHubRepoInput("https://github.com/anomalyco/opencode.git")).toEqual({
      owner: "anomalyco",
      repo: "opencode",
      fullName: "anomalyco/opencode",
    });
    expect(parseGitHubRepoInput("https://github.com/openai/codex/tree/main/codex-rs")).toEqual({
      owner: "openai",
      repo: "codex",
      fullName: "openai/codex",
    });
    expect(parseGitHubRepoInput("git@github.com:joey-zhou/commit-cinema.git")).toEqual({
      owner: "joey-zhou",
      repo: "commit-cinema",
      fullName: "joey-zhou/commit-cinema",
    });
    expect(parseGitHubRepoInput("https://gitlab.com/foo/bar")).toBeNull();
    expect(parseGitHubRepoInput("only-one-segment")).toBeNull();
    expect(parseGitHubRepoInput("owner/..")).toBeNull();
    expect(parseGitHubRepoInput("")).toBeNull();

    expect(normalizeSinceParam("2026-01-01")).toBe("2026-01-01T00:00:00Z");
    expect(normalizeSinceParam("2026-02-31")).toBeUndefined();
    expect(normalizeSinceParam("not-a-date")).toBeUndefined();

    expect(
      parseLinkNextUrl(
        '<https://api.github.com/repositories/1/commits?per_page=100&page=2>; rel="next", <https://api.github.com/repositories/1/commits?per_page=100&page=5>; rel="last"',
      ),
    ).toBe("https://api.github.com/repositories/1/commits?per_page=100&page=2");
    expect(parseLinkNextUrl('<https://api.github.com/prev>; rel="prev"')).toBeNull();

    const share = buildShareUrl("https://joey-zhou.github.io/commit-cinema/?token=secret#frag", {
      repo: "78/xiaozhi-esp32",
      since: "2026-01-01",
      aspect: "9:16",
    });
    expect(share).toBe(
      "https://joey-zhou.github.io/commit-cinema/?repo=78%2Fxiaozhi-esp32&since=2026-01-01&aspect=9%3A16",
    );

    const yaml = buildGitHubActionYaml({
      since: "2026-01-01",
      aspect: "9:16",
      theme: "cyber-amber",
    });
    expect(yaml).toContain("joey-zhou/commit-cinema@v0.4.0");
    expect(yaml).toContain("since: 2026-01-01");
    expect(yaml).toContain('aspect: "9:16"');
    expect(yaml).toContain("theme: cyber-amber");

    expect(normalizeUntilParam("2026-12-31")).toBe("2026-12-31T23:59:59Z");
    expect(normalizeUntilParam("2026-02-31")).toBeUndefined();

    const refNow = new Date("2027-01-01T10:00:00Z");
    expect(resolveTimeWindow("2026", null, null, refNow)).toEqual({
      preset: "2026",
      since: "2026-01-01",
      until: "2026-12-31",
      label: "2026 YEAR IN CODE",
    });
    expect(resolveTimeWindow("30d", null, null, refNow).since).toBe("2026-12-02");
    expect(resolveTimeWindow("90d", null, null, refNow).since).toBe("2026-10-03");
    // Reversed custom bounds must normalize to chronological order.
    expect(resolveTimeWindow("custom", "2026-11-01", "2026-05-01", refNow)).toEqual({
      preset: "custom",
      since: "2026-05-01",
      until: "2026-11-01",
      label: "CUSTOM WINDOW",
    });

    expect(parseCompareParam("vuejs/core, facebook/react")?.map((r) => r.fullName)).toEqual([
      "vuejs/core",
      "facebook/react",
    ]);
    expect(parseCompareParam("only-one/repo")).toBeNull();
    expect(parseCompareParam("a/b,c/..")).toBeNull();

    const battleUrl = buildBattleShareUrl(
      "https://joey-zhou.github.io/commit-cinema/?token=secret#frag",
      {
        repoA: "vuejs/core",
        repoB: "facebook/react",
        window: "90d",
        theme: "obsidian",
      },
    );
    expect(battleUrl).toBe(
      "https://joey-zhou.github.io/commit-cinema/?compare=vuejs%2Fcore%2Cfacebook%2Freact&window=90d&theme=obsidian",
    );
    expect(battleUrl).not.toContain("secret");
  });

  it("caches responses in memory, deduplicates concurrent fetches, separates anon vs auth buckets, and stops pagination on low quota", async () => {
    clearGitHubCache();
    let callCount = 0;
    const makeJsonRes = (body: unknown, headers: Record<string, string> = {}): Response =>
      new Response(JSON.stringify(body), {
        status: 200,
        headers: { "Content-Type": "application/json", ...headers },
      });

    const slowFetch: typeof fetch = async (input) => {
      callCount++;
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/commits?")) {
        await new Promise((r) => setTimeout(r, 15));
        const page1 = Array.from({ length: 100 }, (_, i) => ({
          sha: `c${String(i).padStart(39, "0")}`,
          commit: {
            message: `feat: c${i}`,
            author: { name: "Dev", email: "dev@example.com", date: "2026-12-01T12:00:00Z" },
            committer: { name: "Dev", email: "dev@example.com", date: "2026-12-01T12:00:00Z" },
          },
        }));
        return makeJsonRes(page1, {
          "x-ratelimit-remaining": "6",
          "x-ratelimit-limit": "60",
          link: '<https://api.github.com/repos/acme/cache/commits?per_page=100&page=2>; rel="next"',
        });
      }
      if (url.includes("/tags?")) return makeJsonRes([], { "x-ratelimit-remaining": "5", "x-ratelimit-limit": "60" });
      return makeJsonRes({ tree: [] }, { "x-ratelimit-remaining": "4", "x-ratelimit-limit": "60" });
    };

    const [first, second] = await Promise.all([
      loadGitHubRepoTimeline({
        repoInput: "acme/cache",
        since: "2026-01-01",
        until: "2026-12-31",
        fetchImpl: slowFetch,
      }),
      loadGitHubRepoTimeline({
        repoInput: "acme/cache",
        since: "2026-01-01",
        until: "2026-12-31",
        fetchImpl: slowFetch,
      }),
    ]);

    expect(callCount).toBe(2); // 1 commits page (stopped by quota guard) + 1 tags (tree skipped at rem=5), deduped across both callers
    expect(first.truncatedByQuota).toBe(true);
    expect(first.fromCache).toBe(false);
    expect(second.fromCache).toBe(true);
    expect(getGitHubRateLimitStatus().remaining).toBe(5);
    expect(getGitHubRateLimitStatus().limit).toBe(60);

    // Repeating the request hits session cache with 0 extra fetches.
    const third = await loadGitHubRepoTimeline({
      repoInput: "acme/cache",
      since: "2026-01-01",
      until: "2026-12-31",
      fetchImpl: slowFetch,
    });
    expect(third.fromCache).toBe(true);
    expect(callCount).toBe(2);

    // Authenticated requests use a separate cache bucket without storing the raw PAT string.
    const authRes = await loadGitHubRepoTimeline({
      repoInput: "acme/cache",
      since: "2026-01-01",
      until: "2026-12-31",
      token: "ghp_testOnlyInMemory",
      fetchImpl: slowFetch,
    });
    expect(authRes.fromCache).toBe(false);
    expect(callCount).toBeGreaterThan(2);
  });

  it("fetches paginated commits, matches tags, reuses AI attribution, and seeds tree paths under low rate limit", async () => {
    clearGitHubCache();
    const requestedUrls: string[] = [];
    const seenAuthHeaders: Array<string | null> = [];

    const makeJsonRes = (body: unknown, headers: Record<string, string> = {}, status = 200): Response =>
      new Response(JSON.stringify(body), {
        status,
        headers: { "Content-Type": "application/json", ...headers },
      });

    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      requestedUrls.push(url);
      const auth = new Headers(init?.headers).get("authorization");
      seenAuthHeaders.push(auth);

      if (url.includes("/commits?per_page=100") && !url.includes("page=2")) {
        const page1 = Array.from({ length: 100 }, (_, idx) => ({
          sha: `a${String(idx).padStart(39, "0")}`,
          commit: {
            message: idx === 0 ? "feat: latest AI commit\n\nCo-Authored-By: Claude <noreply@anthropic.com>" : `chore: commit ${idx}`,
            author: { name: "Alice", email: "alice@example.com", date: "2026-12-20T00:00:00Z" },
            committer: { name: "Alice", email: "alice@example.com", date: "2026-12-20T00:00:00Z" },
          },
        }));
        return makeJsonRes(page1, {
          "x-ratelimit-remaining": "18",
          link: '<https://api.github.com/repos/acme/demo/commits?per_page=100&page=2>; rel="next"',
        });
      }
      if (url.includes("page=2")) {
        return makeJsonRes(
          [
            {
              sha: `b${"0".repeat(39)}`,
              commit: {
                message: "feat: genesis",
                author: { name: "Bob", email: "bob@example.com", date: "2026-01-02T00:00:00Z" },
                committer: { name: "Bob", email: "bob@example.com", date: "2026-01-02T00:00:00Z" },
              },
            },
          ],
          { "x-ratelimit-remaining": "17" },
        );
      }
      if (url.includes("/tags?")) {
        return makeJsonRes(
          [{ name: "v1.0.0", commit: { sha: `a${"0".repeat(39)}` } }],
          { "x-ratelimit-remaining": "16" },
        );
      }
      if (url.includes("/git/trees/HEAD")) {
        return makeJsonRes(
          {
            tree: [
              { path: "src/index.ts", type: "blob" },
              { path: "src/core", type: "tree" },
              { path: "src/core/engine.ts", type: "blob" },
            ],
          },
          { "x-ratelimit-remaining": "15" },
        );
      }
      return makeJsonRes({}, {}, 404);
    };

    const result = await loadGitHubRepoTimeline({
      repoInput: "https://github.com/acme/demo",
      since: "2026-01-01",
      fetchImpl: mockFetch,
    });

    expect(result.repoFullName).toBe("acme/demo");
    expect(result.commitsFetched).toBe(101);
    expect(result.detailedCommits).toBe(0);
    expect(result.treeSeeded).toBe(true);
    expect(result.rateLimitRemaining).toBe(15);
    expect(seenAuthHeaders.every((h) => h === null)).toBe(true);
    // Chronological order: genesis first, latest AI commit last.
    expect(result.payload.commits[0].subject).toBe("feat: genesis");
    expect(result.payload.commits[100].subject).toBe("feat: latest AI commit");
    expect(result.payload.attribution.aiCommits).toBe(1);
    expect(result.payload.attribution.byTool).toEqual({ Claude: 1 });
    expect(result.payload.milestones.map((m) => m.tag)).toEqual(["v1.0.0"]);
    expect(result.payload.paths).toEqual(["src/core/engine.ts", "src/index.ts"]);
    expect(requestedUrls.some((u) => u.includes("since=2026-01-01T00%3A00%3A00Z"))).toBe(true);
  });

  it("handles rate limits, 401 token rejection, and 404 missing/private repositories cleanly", async () => {
    const resetSoon = String(Math.floor(Date.now() / 1000) + 180);
    const makeErrFetch = (status: number, headers: Record<string, string>, message: string): typeof fetch =>
      async () =>
        new Response(JSON.stringify({ message }), {
          status,
          headers: { "Content-Type": "application/json", ...headers },
        });

    await expect(
      loadGitHubRepoTimeline({
        repoInput: "acme/demo",
        fetchImpl: makeErrFetch(403, { "x-ratelimit-remaining": "0", "x-ratelimit-reset": resetSoon }, "API rate limit exceeded"),
      }),
    ).rejects.toThrow(/rate limit reached/i);

    await expect(
      loadGitHubRepoTimeline({
        repoInput: "acme/demo",
        fetchImpl: makeErrFetch(429, { "retry-after": "120" }, "Too many requests"),
      }),
    ).rejects.toThrow(/~2 min/);

    await expect(
      loadGitHubRepoTimeline({
        repoInput: "acme/private-repo",
        fetchImpl: makeErrFetch(404, {}, "Not Found"),
      }),
    ).rejects.toThrow(/not found or private/i);

    let capturedAuth: string | null = null;
    await expect(
      loadGitHubRepoTimeline({
        repoInput: "acme/demo",
        token: "ghp_memoryOnlyTestToken",
        fetchImpl: async (_input, init) => {
          capturedAuth = new Headers(init?.headers).get("authorization");
          return new Response(JSON.stringify({ message: "Bad credentials" }), { status: 401 });
        },
      }),
    ).rejects.toThrow(/HTTP 401/);
    expect(capturedAuth).toBe("Bearer ghp_memoryOnlyTestToken");
  });
});
