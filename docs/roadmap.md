# OMP Desktop Roadmap

This roadmap is the version-controlled strategic plan for **OMP Desktop**, anchored to the actual repository state (`main` through merged PR #21) and calibrated against upstream [`can1357/oh-my-pi`](https://github.com/can1357/oh-my-pi) capabilities and ecosystem benchmarks.

> **Coordination note:** This file defines stage order, frozen-contract gates, worktree slice boundaries, and acceptance criteria (`ACC-xx`). Live per-session task ownership stays in the primary checkout's gitignored `.omp/STATUS.md`, and live coordinator progress receipts stay in gitignored `.omp/roadmap/`.
>
> **Global Stage-Done Gate (Mandatory):** No stage (from Gate 0 through Stage 6) may be declared `DONE` until **both** Windows CI (`Verify` on `windows-2022`) **and** **`Devin Review`** pass on the **exact final PR HEAD commit** (`npm run check:pr-gate -- <PR#>`) with zero open bugs (`🔴`/`🟡`), zero unaddressed valid `🔍` findings, and owner merge sign-off.

## North Star & Differentiator

**Windows-first, Antigravity-grade secure desktop workspace shell for OMP** — combining fast coding-loop ergonomics (folder explorer, editor, Git diff, terminal, worktree sessions) with a strictly isolated right-hand tab pane (PDF, source viewer, interactive local HTML with default-blocked external network and zero desktop IPC, and isolated browser tabs) where OMP remains the sole agent runtime.

## Delivery Flow Overview

```mermaid
flowchart LR
    S0["Stages 0-2\nHarness, ADRs, MVP,\nLive OMP (PR #1-#6) ✅"]
    S25A["Stage 2.5A\nHarness v2.1 Sensors\n& Devin Gate ✅"]
    S25B["Stage 2.5B\nShell Modularization\n(PR #7) ✅"]
    S3["Stage 3\nWorkspace Dev Loop\n(PR #8-#12) ✅"]
    S4["Stage 4\nOMP v19.4+ Upgrade,\nForm Parser & Worktrees\n(PR #13-#15) ✅"]
    S5["Stage 5\nVisible Browser Pro &\nNative Host Tools\n(PR #16-#18) ✅"]
    S6["Stage 6\nWindows Packaging,\nFuses Audit & v1.0 RC\n(PR #19-#21) ✅"]

    S0 --> S25A --> S25B --> S3 --> S4 --> S5 --> S6
```

---

## Completed Foundation (Shipped on `main`)

| Stage | Merged PRs / Commits | Locked Outcomes |
| --- | --- | --- |
| **Stage 0 — Harness Foundation** | PR #1, PR #2 | [`.omp/AGENTS.md`](../.omp/AGENTS.md), [`.omp/config.yml`](../.omp/config.yml), [`scripts/check-harness.ps1`](../scripts/check-harness.ps1), Windows `verify.yml` CI. |
| **Stage 1 — Decisions & Frozen Contracts** | PR #3 | [`docs/decisions/omp-runtime.md`](decisions/omp-runtime.md), [`docs/decisions/browser-host.md`](decisions/browser-host.md), [`docs/decisions/workspace-ux.md`](decisions/workspace-ux.md), [`docs/contracts/omp-adapter.md`](contracts/omp-adapter.md), [`docs/contracts/file-reference-and-preview.md`](contracts/file-reference-and-preview.md), [`scripts/probe-omp-rpc.ps1`](../scripts/probe-omp-rpc.ps1), [`tests/fixtures/`](../tests/fixtures/README.md). |
| **Stage 1.5 — Electron MVP & Hardening** | PR #4, PR #5 | Electron `WebContentsView` + isolated `omp-preview://` origin, PDF (`pdfjs-dist`), Source viewer (`#L-range`), Interactive HTML default-blocked network + per-tab toggle, Windows path resolver, reply link parser, Playwright Windows E2E (`ACC-01`–`ACC-08`). |
| **Stage 2 (Gate 0) — Live OMP & Durability** | PR #6 (`f5d1acc`) | Live OMP streaming + Stop/Abort, declarative zero-`innerHTML` approval/dialog cards (`confirm`, `select`, `input`/`secret`, `ask`, `open_url`), `NO_CONFIGURED_MODEL` onboarding, atomic durable state persistence with corrupt-primary backup guard (`state-store.ts`), Win32 Job Object supervision (`win32-job.ts`), standalone `.git` sentinel, `set_ask_dialog` startup ordering + early `select` fallback, and real-runtime session resume probe. |
| **Stage 2.5A — Harness v2.1 Sensors & Devin Gate** | `1747707`, `505e02d`, Harness v2.1 | Updated [`docs/design.md`](design.md), `docs/roadmap.md`, [`sprint-contract.md`](templates/sprint-contract.md), [`evaluator-checklist.md`](templates/evaluator-checklist.md), read-only `agent-reach` route, mandatory `Devin Review` stage-done gate (`HARNESS-05`), hardened computational sensors ([`check-harness-static.mjs`](../scripts/check-harness-static.mjs), [`check-arch.mjs`](../scripts/check-arch.mjs), [`check-docs-sync.mjs`](../scripts/check-docs-sync.mjs), [`check-pr-gate.mjs`](../scripts/check-pr-gate.mjs)), and unit test coverage. |
| **Stage 2.5B — Modular Shell Refactor & CSS Bundling** | PR #7 (`aec806c`) | Split all 6 legacy `> 500`-line TypeScript modules (`app.ts`, `main.ts`, `omp-adapter.ts`, `path-resolver.ts`, `dialog-cards.ts`, `link-parser.ts`) into 36 cohesive modules (`<= 485` lines max), emptied `LEGACY_LINE_CAPS` in [`scripts/check-arch.mjs`](../scripts/check-arch.mjs), and split `src/renderer/styles.css` into modular partials bundled via `esbuild` in [`scripts/build.mjs`](../scripts/build.mjs) with zero regressions. |
| **Stage 3 / Slice 3A — Quick File Search, Watcher & Cross-Project Folder Links** | PR #8 (`95b63a8`), PR #9 (`9bf4e6e`) | Resolved cross-project folder-link UX in [`docs/decisions/workspace-ux.md`](decisions/workspace-ux.md), froze [`docs/contracts/workspace-editor-and-diff.md`](contracts/workspace-editor-and-diff.md), shipped `Ctrl+P` Quick File Search (including `WebContentsView` focus interception & airspace restore), recursive workspace `FSWatcher` with live Explorer sync and non-destructive `Changed on disk` reload, scoped cross-project folder popover, and hardened TOCTOU/allowlist containment. |
| **Stage 3 / Slice 3B — CodeMirror 6 Code Editor, Atomic Save & Conflict Resolution** | PR #10 (`2cd194d`) | Upgraded source preview to CodeMirror 6 with syntax highlighting, per-tab cached `EditorState` & CRLF/LF preservation, `Ctrl+S` Save / Revert, validated Main-process atomic `.tmp` writes (`omp-desktop:write-source`) with `mtimeMs` + SHA-256 `contentHash` conflict detection (`Reload from Disk` / `Overwrite Disk`), read-only standalone/truncated guards, and `ACC-09` unit + Electron E2E tests. |
| **Stage 3 / Slice 3C — Git Changed-Files Review Rail & Inline Diff** | PR #11 (`94058b9`) | Added read-only Main Git service (`execFile("git")` with `--`, `GIT_CEILING_DIRECTORIES`, `GIT_OPTIONAL_LOCKS=0`, `-z` status, `512 KiB` diff cap), owning-chat `Changes` sidebar rail (`ACC-10`, isolated from Explorer workspace switching & disabled in standalone chats), declarative zero-`innerHTML` inline diff tabs, composer-only review comment insertion (`ACC-08`), and unit + Electron E2E coverage. |
| **Stage 3 / Slice 3D — Integrated Windows Terminal** | PR #12 (`a3a28e8`) | Froze [`docs/contracts/terminal-pty.md`](contracts/terminal-pty.md), added zero-native-addon `Win32JobObject`-supervised PowerShell terminal manager (`terminal-manager.ts`, `terminal-ipc.ts`, `terminal-ansi.ts`), declarative ANSI SGR terminal tab (`+ Terminal` disabled in standalone chats), and real Windows Electron `ACC-11` zero-orphan-process proof (70 unit tests, 7 E2E tests). |
| **Stage 4 / Slice 4A — Pinned OMP `v19.4.4` Upgrade & `clear_context`** | PR #13 (`4bfe045`) | Bumped pinned OMP binary + SHA-256 to `v19.4.4` in CI and [`omp-runtime.md`](decisions/omp-runtime.md), upgraded [`omp-adapter.md`](contracts/omp-adapter.md) to v1.1, verified pre-negotiation `set_ask_dialog`, `No models available.` stderr detection, and `clear_context` RPC + `/clear` slash command (`ACC-14`, 72 unit tests, 7 E2E tests, real `v19.4.4` Windows CI probe). |
| **Stage 4 / Slice 4B — Session Controls & Safe Declarative `<form>` Parser** | PR #14 (`ea38c78`) | Upgraded [`omp-adapter.md`](contracts/omp-adapter.md) to v1.2, shipped Model/Thinking/Approval status bar (`get_state`), `/clear` button, queued message steering (`steer`/`follow_up`/`remove`/`promote`), pure zero-`DOMParser`/zero-`innerHTML` allowlisted HTML `<form>` parser (`safe-form-parser.ts`) + declarative renderer (`dialog-form-card.ts`), and `ACC-13` unit + E2E XSS proof (75 unit tests, 8 E2E tests). |
| **Stage 4 / Slice 4C — Multi-Session & Git Worktree Mission Control** | PR #15 (`ab4b39a`) | Shipped per-chat preview tab isolation (`ACC-12`), live sidebar status badges (`Idle`/`Streaming`/`Approval`), fail-closed `.worktrees/` Git worktree service (`workspace-worktree.ts`) and declarative `+ Worktree` modal (`worktree-modal.ts`), and `ACC-12` unit + Electron E2E coverage (77 unit tests, 9 E2E tests). |
| **Stage 5 / Slice 5A — Visible Browser Pro** | PR #16 (`d991a3f`) | Shipped Browser Pro navigation toolbar (URL bar with bare `localhost:<port>` normalization, Back/Forward/Reload, isolated profile indicator `Isolated: browser-profiles`, per-tab detached DevTools toggle for browser & isolated HTML tabs), one-click localhost preview detection in terminal output and chat messages (`localhost-detector.ts`), and unit + Electron E2E coverage (80 unit tests, 10 E2E tests). |
| **Stage 5 / Slice 5B — Opt-in Native Host Tools (`set_host_tools`)** | PR #17 (`d51812b`) | Froze [`docs/contracts/host-tools-bridge.md`](contracts/host-tools-bridge.md) (v1.0), added OMP `v19.4.4` `set_host_tools` / `host_tool_call` / `host_tool_result` RPC bridge, strict per-chat opt-in toggle (`Host Tools: Off`/`On`, fail-closed `HOST_TOOLS_DISABLED`), 2-tool allowlist (`desktop_open_preview` bounded by `resolveMessageFileLink` and per-chat `desktop_list_open_tabs`), and `ACC-15` unit + Electron E2E coverage (83 unit tests, 11 E2E tests). |
| **Stage 5 / Slice 5C — Accessibility & Windows Z-Order Polish** | PR #18 (`42aa37f`) | Added shared modal/popover focus trap (`a11y-overlay.ts`), focus restoration, and guaranteed Windows `WebContentsView` airspace hide/restore across Quick Search (`Ctrl+P`/`Ctrl+K`), Breadcrumb Sibling Popover, Scoped Folder Popover, and Worktree Modal; added roving `tabindex` + `ArrowLeft`/`ArrowRight`/`Ctrl+Tab` keyboard tab navigation and `ACC-16` Electron E2E coverage (83 unit tests, 12 E2E tests). |
| **Stage 6 / Slice 6A — OMP CLI Discovery Wizard & Idle Hibernation** | PR #19 (`86d65a3`) | Added shell-free OMP CLI discovery & custom executable persistence (`omp-discovery.ts`, `state-store.ts`, `omp-setup-modal.ts`, `ACC-17`), idle background `WebContentsView` hibernation with transparent wake (`preview-hibernation.ts`, `ACC-18`), and startup/RAM telemetry budgets (`runtime-contracts.ts`, 87 unit tests, 13 E2E tests). |
| **Stage 6 / Slice 6B — Electron Fuses Hardening & Strict CSP Audit** | PR #20 (`39a2140`) | Accepted [`docs/decisions/packaging-and-fuses.md`](decisions/packaging-and-fuses.md), pinned `@electron/fuses@2.1.3`, added locked Electron Fuse v1 policy & audit CLI (`fuses-policy.mjs`, `check-fuses.mjs`, `npm run check:fuses`), tightened Main + `<meta>` shell CSP (`shell-security.ts`, `ARCH-06`), and added real PE Fuses + CSP unit tests (89 unit tests, 13 E2E tests). |
| **Stage 6 / Slice 6C — Windows NSIS & Portable Installers & `v1.0.0-rc.1`** | PR #21 (`f7a1316`) | Pinned `electron-builder@26.18.0`, bumped `1.0.0-rc.1`, configured Windows x64 NSIS Setup + Portable `.exe` with unpacked `koffi.node` and 7/7 locked Electron Fuses, wired CI unpacked RC packaging & audit (`verify.yml`), and hardened packaged shell loading via `omp-shell://app/` + packaged UI render smoke verification. |

---

## Active & Upcoming Stages

### Stage 3 — Workspace Dev Loop (Search, Editor, Git Diff, ConPTY Terminal) *(DONE — PR #8–#12)*
- **Goal:** Complete the *Ask → Inspect → Edit → Diff → Run → Review* workspace cycle without compromising workspace containment or process isolation.
- **Contracts:**
  - [`docs/contracts/workspace-editor-and-diff.md`](contracts/workspace-editor-and-diff.md) *(Frozen v1.0)*: workspace-contained search & file watching, validated workspace-contained saves, atomic writes, external modification conflict detection (when OMP edits an open file), and read-only Git status/diff inspection.
  - [`docs/contracts/terminal-pty.md`](contracts/terminal-pty.md) *(Frozen v1.0)*: Windows supervised terminal lifecycle bound to the same Win32 Job Object supervisor, locked to the selected project workspace root, and disabled in standalone chats.
- **Independent worktree slices:**
  1. **Slice 3A — Quick File Search (`Ctrl+P`), File Watcher & Cross-Project Folder-Link Resolution *(DONE — PR #8 `95b63a8`, PR #9 `9bf4e6e`)*:** Closed the remaining open UX item in [`docs/decisions/workspace-ux.md`](decisions/workspace-ux.md) and shipped workspace-scoped file search, live file watching, and cross-project scoped folder popovers.
  2. **Slice 3B — Code Editor (CodeMirror 6) in Shared Tab Strip *(DONE — PR #10 `2cd194d`)*:** Upgraded the source viewer to an editable CodeMirror 6 buffer with syntax highlighting, Save/Revert, atomic workspace writes, external change conflict banner, and preserved case-insensitive tab deduplication (`ACC-02`).
  3. **Slice 3C — Git Changed-Files Review Rail & Inline Diff *(DONE — PR #11 `94058b9`)*:** Shipped working-tree changed files scoped to the owning workspace, inline hunks, and targeted composer review comments (`ACC-10`).
  4. **Slice 3D — Integrated Windows Terminal *(DONE — PR #12 `a3a28e8`)*:** Project-scoped terminal tab supervised under the Win32 Job Object (`ACC-11`).
- **New acceptance tests:**
  - `ACC-09`: Editor save stays inside canonical workspace root (rejects symlink/path escapes) and surfaces external disk edits from OMP cleanly.
  - `ACC-10`: Git diff rail reflects Workspace A changes even when sidebar switches to Workspace B; standalone chat exposes zero Git repository state.
  - `ACC-11`: Closing OMP Desktop while a ConPTY child process is running leaves zero orphaned processes on Windows.

---

### Stage 4 — OMP `v19.4+` Runtime Upgrade, Safe Form Parser & Worktree Mission Control *(DONE — PR #13–#15)*
- **Goal:** Track upstream `can1357/oh-my-pi` advances without duplicating agent state, and add first-class parallel worktree session management.
- **Contracts updated (`contract-first` + `agent-reach` upstream verification):**
  - Updated [`docs/decisions/omp-runtime.md`](decisions/omp-runtime.md) and [`docs/contracts/omp-adapter.md`](contracts/omp-adapter.md) (`v1.2`) for pinned OMP `v19.4.4` (verified SHA-256).
- **Independent worktree slices:**
  1. **Slice 4A — Pinned OMP `v19.4.4` Upgrade & Startup Ordering *(DONE — PR #13 `4bfe045`)*:** Bumped pinned OMP release + SHA-256 in CI and ADR; verified `set_ask_dialog` immediately after `ready`; added `clear_context` RPC support, `/clear` command, and probe/E2E (`ACC-14`) coverage.
  2. **Slice 4B — Session Controls & Declarative `<form>` Parser *(DONE — PR #14 `ea38c78`)*:** Model/thinking/approval status bar (read via RPC `get_state`), queued message steering (`steer`/`followUp`/`remove`/`promote`), `/clear` button via `clear_context`, and an allowlisted AST/DOM declarative renderer for `extension_ui_request (method: "form")` (zero `innerHTML`, zero `DOMParser`, `ACC-13`).
  3. **Slice 4C — Multi-Session & Git Worktree Mission Control *(DONE — PR #15 `ab4b39a`)*:** Per-chat preview tab isolation (`ACC-12`), live status badges across parallel project chats (`Idle` / `Streaming` / `Approval`), and one-click creation of isolated `.worktrees/` project sessions.
- **New acceptance tests:**
  - `ACC-12`: Two concurrent project chats in separate workspaces keep streams, approval cards, and preview tabs completely isolated.
  - `ACC-13`: Untrusted `form` dialog payload containing `<script>`, `onerror=`, or `javascript:` is neutralized while valid inputs still submit cleanly.
  - `ACC-14`: `/clear` invokes `clear_context` without losing workspace binding or open preview tabs.

---

### Stage 5 — Visible Browser Pro, Localhost Preview & Native Host Tools *(DONE — PR #16–#18)*
- **Goal:** Maximize OMP Desktop's signature advantage: a full-featured isolated browser pane and a safe RPC Host Tools bridge allowing OMP to open and focus previews cleanly.
- **Contract:** [`docs/contracts/host-tools-bridge.md`](contracts/host-tools-bridge.md) *(Frozen v1.0)* (`set_host_tools` allowlist, opt-in per-chat gate, and strict delegation through `resolveMessageFileLink`).
- **Independent worktree slices:**
  1. **Slice 5A — Visible Browser Pro *(DONE — PR #16 `d991a3f`)*:** Full URL bar, Back/Forward/Reload, isolated profile indicator (`%LOCALAPPDATA%\OMPDesktop\browser-profiles\`), per-tab DevTools, and one-click `localhost:<port>` preview detection.
  2. **Slice 5B — Opt-in Native Host Tools (`set_host_tools`) *(DONE — PR #17 `d51812b`)*:** Expose `desktop_open_preview` and `desktop_list_open_tabs` so OMP can navigate the right-hand pane directly while remaining 100% bounded by the Main-process path resolver.
  3. **Slice 5C — Accessibility & Windows Z-Order Polish *(DONE — PR #18 `42aa37f`)*:** Complete keyboard navigation, modal/popover focus traps, and verified Windows `WebContentsView` airspace/overlay handling.
- **New acceptance tests:**
  - `ACC-15`: `desktop_open_preview` rejects out-of-workspace/UNC/symlink paths and focuses the expected right-hand tab for valid workspace paths.
  - `ACC-16`: Shell modals, command palette, and breadcrumb popovers remain fully visible and interactive while a `WebContentsView` tab is active on Windows.

---

### Stage 6 — Windows Packaging, Electron Fuses Audit & v1.0 Release Candidate *(Owner-Authorized Unsigned RC)*
- **Authorization scope:** Explicit owner approval granted for unsigned local RC packaging (`@electron/fuses`, `electron-builder` NSIS + Portable `.exe`) without Authenticode signing or GitHub Release publishing (publishing and signing remain gated per [`.omp/AGENTS.md`](../.omp/AGENTS.md)).
- **Decision ADR:** [`docs/decisions/packaging-and-fuses.md`](decisions/packaging-and-fuses.md) *(Accepted)* — locked Electron Fuse v1 policy, strict shell CSP (`ARCH-06`), `koffi` `asarUnpack`, and unsigned local RC policy.
- **Independent worktree slices:**
  1. **Slice 6A — First-Run `omp` CLI Discovery Wizard, Idle `WebContentsView` Hibernation & Telemetry *(DONE — PR #19 `86d65a3`)*:** Discover/verify/persist local `omp` executable (`ACC-17`), hibernate idle background `WebContentsView` instances to reclaim RAM with transparent wake (`ACC-18`), and expose startup/RAM telemetry budgets.
  2. **Slice 6B — Electron Fuses Hardening & Strict CSP Audit *(DONE — PR #20 `39a2140`)*:** Accepted [`docs/decisions/packaging-and-fuses.md`](decisions/packaging-and-fuses.md), enforced locked Electron Fuse v1 policy (`RunAsNode=false`, `EnableNodeCliInspectArguments=false`, `OnlyLoadAppFromAsar=true`, etc.), tightened Main + `<meta>` CSP, and added `ARCH-06` + binary Fuses audit tests (`ACC-19`).
  3. **Slice 6C — Windows NSIS & Portable Installers & `v1.0.0-rc.1` *(DONE — PR #21 `f7a1316`)*:** Configured `electron-builder` with `koffi` `asarUnpack` and mandatory `afterPack` Fuses lock/audit, verified real packaged Windows `.exe` binaries (`RunAsNode=false` runtime probe, packaged `omp-shell://app/` UI render smoke probe, and NSIS/Portable installers), and wired CI unpacked packaging verification.
- **New acceptance tests:**
  - `ACC-17`: Missing `omp` CLI surfaces setup indicator and discovery wizard; saving a verified executable persists cleanly across probes.
  - `ACC-18`: Idle background `WebContentsView` hibernates to 0 active views after idle threshold and wakes transparently when re-focused, with live startup/RAM telemetry.
  - `ACC-19`: Packaged Windows binary enforces all required Electron Fuses (`RunAsNode=false`, `OnlyLoadAppFromAsar=true`, etc.) and strict shell CSP (`ARCH-06`).

---

## Ecosystem & Upstream Tracking Notes (Agent Reach Radar)

Checked against upstream `can1357/oh-my-pi` and peer GUIs at the start of Stage 2.5:

| Signal | Source | Architectural Action in OMP Desktop |
| --- | --- | --- |
| Upstream `oh-my-pi` moved from `v19.1.1` → `v19.4.4` | `can1357/oh-my-pi` releases & `docs/rpc.md` | Kept `v19.1.1` stable through Stage 3; bumping to pinned `v19.4.4` (`clear_context`, `session_start` `set_ask_dialog`, `No models available.` stderr handling) in Slice 4A and scheduling `set_host_tools` for Slice 5B. |
| Official `Tern` GUI is macOS-only / closed beta | Community reports (`r/PiCodingAgent`) | Double down on Windows-first quality, ConPTY, Win32 Job Objects, and Windows path security. |
| `OmpDeck` focuses on Rust/egui TSP TUI fidelity; `Pi Desktop` focuses on multi-engine IDE tools | `lavinhoque33/omp-deck`, `pi-desktop.com` | Adopt the best dev-loop ergonomics (CodeMirror 6, Git diff review rail, worktree mission control) while protecting OMP Desktop's unique Antigravity-grade isolated HTML/PDF/Browser side pane. |
