# Changelog

All notable changes to `commit-cinema` are documented in this file.

## [0.4.0] - 2027-01-01

### Added
- **Repo vs Repo Battle mode** in static web showcase (`Single | Battle` toggle and `?compare=ownerA/repoA,ownerB/repoB` deep link): side-by-side comparison of commit cadence, UTC peak activity hours (with rolling 3-hour peak windows), active file scale evolution, and Human vs AI collaboration split.
- **Battle PNG exports**: one-click **16:9 (1600×900)** Battle poster and **1270×760** Product Hunt / OG Battle social card export, plus PAT-free Battle share links.
- **Quick time-window presets** (`2026` / `30D` / `90D` / `Custom`) with UTC `until` date support and `?window=` URL preservation so the tool stays useful year-round.
- **Product Hunt / OG social card (`1270×760`)** PNG export in Single mode with eyebrow window badge, hero Human/AI ratio block, top modules, and activity waveform.
- **In-memory GitHub API session cache & quota guard**: LRU RAM-only cache (15 min TTL, never written to URL or `localStorage`), concurrent in-flight request deduplication, lean anonymous budgeting for Battle mode, pagination quota/page-cap truncation indicators, and live remaining-quota badge with reset countdown.

### Changed
- Bumped default GitHub Action snippet tag in README and Action YAML copy helper to `joey-zhou/commit-cinema@v0.4.0`.
- Updated `src/cli.ts` version output to `v0.4.0`.
- Preserved relative asset paths (`./assets/...`) in `dist-pages/index.html` for GitHub Pages and HuggingFace Static Space (`zzq980308/...`) compatibility.

## [0.3.0] - 2026-12-24

### Added
- Browser-side static GitHub repository loader (`?repo=owner/repo&since=...&aspect=...`) with optional RAM-only PAT support, one-click 16:9 / 9:16 poster export, share links, and Action YAML copy.
- Bundled `aider` and `mcp-ts-sdk` AI-collaborated demos.

## [0.2.0] - 2026-12-18

### Added
- Reusable composite GitHub Action (`action.yml`), CI workflow, `--author` / `--branch` filters, and 16:9 / 9:16 Year-in-Code PNG summary poster export.
