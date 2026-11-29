# Contributing to LVOVD

LVOVD — **Landon's Very Own Video Downloader** — is intentionally open for experimentation, bug fixes, cleanup, source-service expansion, and new yt-dlp features.

## Development setup

Read [the development contract](docs/development-contract.md) before making changes. Coding agents must also follow [AGENTS.md](AGENTS.md). The contract preserves the product decisions; the roadmap and stage documents track what is implemented.

### Rust desktop preview

Desktop migration PRs target `staging/v3-desktop`. Branch each stage from the latest accepted staging commit and keep one reviewable PR per stage. The released application stays on `master` until the complete migration is accepted and promotion is separately authorized.

Follow [desktop setup and current limitations](docs/desktop-foundation.md). Run `npm ci` and `npm run build:desktop` to compile, then open `target/debug/lvovd.exe` on Windows. The built app starts directly without a batch file or Node wrapper. `npm run dev:desktop` is an optional compile-and-run command for development. Do not open `desktop/index.html` or `desktop/dist/index.html` as the application: those are internal interface assets and cannot provide native operations in Chrome.

Normal builds omit the test driver. Debug builds resolve installed tools themselves; current preview release builds use packaged tools only. Finished v3.0 also requires explicitly approved custom tools/plugins through native settings; that management is not yet implemented. This preview is not the finished installer or portable distribution.

### v2.7 browser reference

1. Install Node.js 22 or newer.
2. Install FFmpeg and FFprobe and make sure both are available on PATH.
3. Run `npm start` or `node server.js`.
4. On first use, LVOVD downloads and SHA-256 verifies its project-local official yt-dlp binary; later starts reuse that verified cached copy.
5. Open `http://127.0.0.1:3000`.

LVOVD has no third-party Node runtime dependencies. Normal startup does not require installing browser-test tooling.

## Hosted CI

| Event | Jobs |
|---|---|
| Draft PR to desktop staging, or ordinary staging push | One Linux job validates parity, routing and changed lines. |
| Ready PR to desktop staging | The same job adds desktop Chromium tests, Rust library tests and formatting, or fast reference tests according to the changed files. Packaging changes also build and smoke-test the Windows ZIP. |
| Maintainer requests a ZIP | Apply the `build-windows-zip` label to the staging PR. This builds the current revision once. Remove and reapply the label to request a later build. |
| Pinned media recipe reaches staging | Seed Windows and both macOS media caches from the accepted recipe. |
| Ready promotion PR from this repository's desktop staging branch into `master` | Run the full reference suites, all four native playback jobs and the extended Windows ZIP acceptance. The required `Verify` check depends on all results. |

Require `Staging CI` and `Staging ZIP` from GitHub Actions on `staging/v3-desktop`. A skipped ZIP is expected for ordinary changes. Use the local build for quick Windows interface feedback. The staging workflow summary lists the selected checks. Packaging summaries show the cache key, hit or miss, elapsed build time and tested ZIP checksum. Measure ordinary staging duration on the next real PRs; the warm-run target is under five minutes.

For a staging maintenance run, dispatch `verify.yml` at ref `staging/v3-desktop` with `seed_media=true` or `windows_zip=true`. The PR label works while the desktop workflow exists only on staging. Cache misses still build and verify the pinned sources. The release Cargo cache stores dependencies separately from native debug builds.

## Validation

During draft development, run the smallest local check that exercises the change. For a layout or copy edit, check the affected screen at desktop and narrow widths. For a media decision, run the specific policy or generated-media case. For a native handoff, exercise one representative acquisition in the app and count transfers. Bundle related fixes into a push after the focused check passes.

Use a local review ZIP when checking packaging during draft development. Reuse the same built executable while diagnosing test automation. When a hosted check fails, inspect its failed step before scheduling another run. An evidence-only follow-up on a draft can cite the already-tested application revision.

For full reference validation before review, run:

```bash
npm run check
```

For media/workspace changes, install FFmpeg **and FFprobe** on PATH and run `npm run test:media`. This generated-media suite requires its tools; it does not silently skip missing prerequisites. Linux CI also installs `strace` and checks local file-open boundaries.

The small browser suite uses development-only Playwright, actual app endpoints, generated local fixtures, and the normal `server.js` security gate:

```bash
npm ci
npx playwright install --with-deps --only-shell chromium
npm run test:browser
git diff --check
```

Only Chromium is required, with one worker. The suite starts a separate server on `127.0.0.1:3017`; leave that port free. It requires FFmpeg/FFprobe and makes no media-provider requests. Tool installation downloads are separate. Headless assertions do not replace Windows/browser visual and playback acceptance.

Choose additional checks by changed behavior:

| Change | Required checks |
|---|---|
| Media policy, processing, ownership, or cancellation | `npm run test:media`; affected Rust tests; compare against released behavior |
| Interface or native adapter | Affected browser tests; inspect the changed workflow at desktop/narrow sizes; native tests when desktop behavior changes |
| Rust core or host | `npm run fmt:desktop`, `npm run check:desktop`, `npm run test:desktop:core`, `npm run test:desktop:host` |
| Desktop launch, permissions, protocol, or playback | Build with `node scripts/desktop.cjs build --features test-driver`, run `npm run test:desktop:native`, then rebuild without the driver; verify the normal native launch |
| Documentation or interface copy only | Check links/claims and inspect the affected presentation; do not add tests that merely freeze prose |
| Feature parity register or its validator/CI | `npm run check:parity`, `node --test test/feature-parity.test.js`, and `npm run check`; regenerate the table explicitly with `npm run parity:docs` after inventory edits |

Run `git diff --check`. Existing Linux/Windows gates remain required; native CI covers Windows, Linux, and both Mac architectures. Report each failing native gate rather than skipping it or calling Chromium a substitute. Full release acceptance remains broader than any individual change's checks.

Read [the parity register](docs/v3-feature-parity.md) before porting a workflow. CI validates references and evidence structure and compares existing capability IDs/reference facts with the PR base and previous head. `npm run check:parity:release` intentionally fails while capabilities remain unverified; stable v3+ npm or Cargo metadata enables that strict check automatically. Future release automation must run it, alongside real tests and artifact/security acceptance, before publication. A structurally valid register is not proof of feature parity.

Keep processing local. The browser reference must preserve its `127.0.0.1` boundary; the desktop production path must have no localhost application server. Do not apply the browser startup model to desktop work.

When adding yt-dlp features or support for additional source services, prefer exposing understandable concepts in the UI rather than raw yt-dlp format IDs or command-line flags.

## Licensing contributions

LVOVD v2.2.6 and later are distributed under the **Apache License 2.0**. Unless you explicitly state otherwise, a contribution intentionally submitted for inclusion in LVOVD is provided under the Apache License 2.0 terms described in [LICENSE](LICENSE). Preserve the project attribution in [NOTICE](NOTICE) when redistributing derivative works as required by that license.

## Public source-example hygiene

Do not include real media titles, media URLs, channel/account names, post/video IDs, or other identifiable source-content details in public issues, pull requests, commit messages, test fixtures, documentation, release notes, screenshots, or logs.

Use generic descriptions and synthetic examples instead. Service names and non-content-specific URL shapes are fine when needed to describe compatibility, but public artifacts should not create a breadcrumb trail to specific source media or accounts.

If a real source is needed to reproduce a problem, keep those identifying details out of the public GitHub record and describe the public report generically.

Please also preserve the project's responsibility-first stance: LVOVD should help users work with media they are authorized to download, not present itself as a way to bypass access controls or rights restrictions.
