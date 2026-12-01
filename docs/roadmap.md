# OMP Desktop Roadmap

This roadmap is the version-controlled strategic plan for **OMP Desktop**, anchored to the actual repository state (`main` through PR #5 + open PR #6) and calibrated against upstream [`can1357/oh-my-pi`](https://github.com/can1357/oh-my-pi) capabilities and ecosystem benchmarks.

> **Coordination note:** This file defines stage order, frozen-contract gates, worktree slice boundaries, and acceptance criteria (`ACC-xx`). Live per-session task ownership stays in the primary checkout's gitignored `.omp/STATUS.md`, and live coordinator progress receipts stay in gitignored `.omp/roadmap/`.
>
> **Global Stage-Done Gate (Mandatory):** No stage (from Gate 0 through Stage 6) may be declared `DONE` until **both** Windows CI (`Verify` on `windows-2022`) **and** **`Devin Review`** pass on the **exact final PR HEAD commit** with zero open bugs (`🔴`/`🟡`), zero unaddressed valid `🔍` findings, and owner merge sign-off.

## North Star & Differentiator

**Windows-first, Antigravity-grade secure desktop workspace shell for OMP** — combining fast coding-loop ergonomics (folder explorer, editor, Git diff, terminal, worktree sessions) with a strictly isolated right-hand tab pane (PDF, source viewer, interactive local HTML with default-blocked external network and zero desktop IPC, and isolated browser tabs) where OMP remains the sole agent runtime.

## Delivery Flow Overview

```mermaid
flowchart LR
    S0["Stages 0-1.5\nHarness, ADRs, Electron MVP,\nHardening (PR #1-#5) ✅"]
    G0["Gate 0\nClose & Merge PR #6\n(Live OMP + Job Object) 🟡"]
    S25["Stage 2.5\nHarness v2 Sensors &\nShell Modularization"]
    S3["Stage 3\nWorkspace Dev Loop\n(Search, Editor, Diff, ConPTY)"]
    S4["Stage 4\nOMP v19.4+ Upgrade,\nForm Parser & Worktrees"]
    S5["Stage 5\nVisible Browser Pro &\nNative Host Tools"]
    S6["Stage 6\nWindows Packaging,\nFuses Audit & v1.0 RC"]

    S0 --> G0 --> S25 --> S3 --> S4 --> S5 --> S6
```

---

## Completed Foundation (Shipped on `main`)

| Stage | Merged PRs | Locked Outcomes |
| --- | --- | --- |
| **Stage 0 — Harness Foundation** | PR #1, PR #2 | [`.omp/AGENTS.md`](../.omp/AGENTS.md), [`.omp/config.yml`](../.omp/config.yml), [`scripts/check-harness.ps1`](../scripts/check-harness.ps1), Windows `verify.yml` CI. |
| **Stage 1 — Decisions & Frozen Contracts** | PR #3 | [`docs/decisions/omp-runtime.md`](decisions/omp-runtime.md), [`docs/decisions/browser-host.md`](decisions/browser-host.md), [`docs/decisions/workspace-ux.md`](decisions/workspace-ux.md), [`docs/contracts/omp-adapter.md`](contracts/omp-adapter.md), [`docs/contracts/file-reference-and-preview.md`](contracts/file-reference-and-preview.md), [`scripts/probe-omp-rpc.ps1`](../scripts/probe-omp-rpc.ps1), [`tests/fixtures/`](../tests/fixtures/README.md). |
| **Stage 1.5 — Electron MVP & Hardening** | PR #4, PR #5 | Electron `WebContentsView` + isolated `omp-preview://` origin, PDF (`pdfjs-dist`), Source viewer (`#L-range`), Interactive HTML default-blocked network + per-tab toggle, Windows path resolver, reply link parser, Playwright Windows E2E (`ACC-01`–`ACC-08`). |

---

## Active Gate & Upcoming Stages

### Gate 0 — Land PR #6 (`work/stage2-live-omp`)
- **Status:** Open PR #6 with green `windows-2022` `Verify` workflow.
- **Scope:** Live OMP streaming + Stop/Abort, declarative zero-`innerHTML` approval/dialog cards (`confirm`, `select`, `input`/`secret`, `ask`, `open_url`), `NO_CONFIGURED_MODEL` onboarding card, atomic durable state persistence (`state-store.ts`), Win32 Job Object supervision (`win32-job.ts`), standalone `.git` sentinel, and real-runtime session resume probe.
- **Exit gate:**
  - Owner reviews and signs off on Win32 Job Object zero-orphan behavior.
  - Track upstream `set_ask_dialog` startup ordering nuance (`session_start` processes `set_ask_dialog` while queuing `negotiate_protocol` — either polish before merge or land in Stage 4A).
  - Merge PR #6 into `main` with all Windows CI checks green.

---

### Stage 2.5 — Harness v2 Sensors & Modular Shell Refactor
- **Why now:** Before adding Editor, Git Diff, and Terminal, large files (`src/renderer/app.ts`, `src/main/main.ts`, `src/main/omp-adapter.ts`) must be guarded by automated architecture/security sensors and split into cohesive modules (`<= 500` lines each).
- **Slice 2.5A — Harness v2, Living Docs & Computational Sensors (Landed)**
  - Updated [`docs/design.md`](design.md), added `docs/roadmap.md`, [`docs/templates/sprint-contract.md`](templates/sprint-contract.md), and [`docs/templates/evaluator-checklist.md`](templates/evaluator-checklist.md).
  - Upgraded [`.omp/AGENTS.md`](../.omp/AGENTS.md) with read-only `agent-reach` research routing and the Pre-PR Independent Evaluator Gate.
  - Added cross-platform computational sensors (`npm run check:all`): [`scripts/check-harness-static.mjs`](../scripts/check-harness-static.mjs), [`scripts/check-arch.mjs`](../scripts/check-arch.mjs), and [`scripts/check-docs-sync.mjs`](../scripts/check-docs-sync.mjs), verified by unit tests and wired into [`.github/workflows/verify.yml`](../.github/workflows/verify.yml).
- **Slice 2.5B — Main & Renderer Modularization (`work/modularize-shell`)** *(after PR #6 merges)*
  - Split `src/renderer/app.ts` into `src/renderer/state/*` and `src/renderer/views/*` (sidebar, explorer, chat-pane, tab-strip, source-viewer, breadcrumbs).
  - Split `src/main/main.ts` into `src/main/ipc/*` and `src/main/session-registry.ts`.
  - Lower legacy file-size ratchet caps in [`scripts/check-arch.mjs`](../scripts/check-arch.mjs) down to `<= 500` lines per module.
- **Exit gate:** Zero behavior regressions across unit tests + `ACC-01`–`ACC-08` + Stage 2 E2E; `npm run check:all` green.

---

### Stage 3 — Workspace Dev Loop (Search, Editor, Git Diff, ConPTY Terminal)
- **Goal:** Complete the *Ask → Inspect → Edit → Diff → Run → Review* workspace cycle without compromising workspace containment or process isolation.
- **Contracts to freeze first (`contract-first`):**
  - `docs/contracts/workspace-editor-and-diff.md`: validated workspace-contained saves, atomic writes, external modification conflict detection (when OMP edits an open file), and read-only Git status/diff inspection.
  - `docs/contracts/terminal-pty.md`: Windows ConPTY lifecycle bound to the same Win32 Job Object supervisor, locked to the selected project workspace root, and disabled in standalone chats.
- **Independent worktree slices:**
  1. **Slice 3A — Quick File Search (`Ctrl+P`), File Watcher & Cross-Project Folder-Link Resolution:** Close the remaining open UX item in [`docs/decisions/workspace-ux.md`](decisions/workspace-ux.md) and add fast workspace-scoped file search.
  2. **Slice 3B — Code Editor (CodeMirror 6) in Shared Tab Strip:** Upgrade the source viewer to an editable buffer with syntax highlighting, Save/Revert, external change banner, and preserved case-insensitive tab deduplication (`ACC-02`).
  3. **Slice 3C — Git Changed-Files Review Rail & Inline Diff:** Show working-tree changed files scoped to the owning workspace, inspect inline hunks, and send targeted review comments into the chat composer.
  4. **Slice 3D — Integrated Windows Terminal (ConPTY):** Project-scoped terminal tab/drawer supervised under the Win32 Job Object.
- **New acceptance tests:**
  - `ACC-09`: Editor save stays inside canonical workspace root (rejects symlink/path escapes) and surfaces external disk edits from OMP cleanly.
  - `ACC-10`: Git diff rail reflects Workspace A changes even when sidebar switches to Workspace B; standalone chat exposes zero Git repository state.
  - `ACC-11`: Closing OMP Desktop while a ConPTY child process is running leaves zero orphaned processes on Windows.

---

### Stage 4 — OMP `v19.4+` Runtime Upgrade, Safe Form Parser & Worktree Mission Control
- **Goal:** Track upstream `can1357/oh-my-pi` advances without duplicating agent state, and add first-class parallel worktree session management.
- **Contracts to update first (`contract-first` + `agent-reach` upstream verification):**
  - Update [`docs/decisions/omp-runtime.md`](decisions/omp-runtime.md) and [`docs/contracts/omp-adapter.md`](contracts/omp-adapter.md) (`v1.1`) for the target OMP release (`v19.4.0+`, verified SHA-256).
- **Independent worktree slices:**
  1. **Slice 4A — Pinned OMP `v19.4+` Upgrade & Startup Ordering:** Bump pinned OMP release + SHA-256 in CI and ADR; send `set_ask_dialog` immediately after `ready` so `session_start` hooks support structured Ask; add `clear_context` RPC support and probe coverage.
  2. **Slice 4B — Session Controls & Declarative `<form>` Parser:** Model/thinking/approval status bar (read via RPC `get_state`), queued message steering (`steer`/`followUp`/`remove`/`promote`), `/clear` button via `clear_context`, and an allowlisted AST/DOM declarative renderer for `extension_ui_request (method: "form")` (zero `innerHTML`).
  3. **Slice 4C — Multi-Session & Git Worktree Mission Control:** Live status badges across parallel project chats (`Idle` / `Streaming` / `Waiting for Approval`) and one-click creation of isolated `.worktrees/` project sessions.
- **New acceptance tests:**
  - `ACC-12`: Two concurrent project chats in separate workspaces keep streams, approval cards, and preview tabs completely isolated.
  - `ACC-13`: Untrusted `form` dialog payload containing `<script>`, `onerror=`, or `javascript:` is neutralized while valid inputs still submit cleanly.
  - `ACC-14`: `/clear` invokes `clear_context` without losing workspace binding or open preview tabs.

---

### Stage 5 — Visible Browser Pro, Localhost Preview & Native Host Tools
- **Goal:** Maximize OMP Desktop's signature advantage: a full-featured isolated browser pane and a safe RPC Host Tools bridge allowing OMP to open and focus previews cleanly.
- **Contract to freeze first:** `docs/contracts/host-tools-bridge.md` (`set_host_tools` allowlist, approval rules, and strict delegation through `resolveMessageFileLink`).
- **Independent worktree slices:**
  1. **Slice 5A — Visible Browser Pro:** Full URL bar, Back/Forward/Reload, isolated profile indicator (`%LOCALAPPDATA%\OMPDesktop\browser-profiles\`), per-tab DevTools, and one-click `localhost:<port>` preview detection.
  2. **Slice 5B — Opt-in Native Host Tools (`set_host_tools`):** Expose `desktop_open_preview` and `desktop_list_open_tabs` so OMP can navigate the right-hand pane directly while remaining 100% bounded by the Main-process path resolver.
  3. **Slice 5C — Accessibility & Windows Z-Order Polish:** Complete keyboard navigation, modal/popover focus traps, and verified Windows `WebContentsView` airspace/overlay handling.
- **New acceptance tests:**
  - `ACC-15`: `desktop_open_preview` rejects out-of-workspace/UNC/symlink paths and focuses the expected right-hand tab for valid workspace paths.
  - `ACC-16`: Shell modals, command palette, and breadcrumb popovers remain fully visible and interactive while a `WebContentsView` tab is active on Windows.

---

### Stage 6 — Windows Packaging, Electron Fuses Audit & v1.0 Release Candidate
- **Requires separate owner authorization** (packaging, signing, publishing, and deployment remain gated per [`.omp/AGENTS.md`](../.omp/AGENTS.md)).
- **Scope:**
  - Electron Fuses hardening (disable `RunAsNode` and `EnableNodeCliInspectArguments`; enforce `OnlyLoadAppFromAsar` and strict CSP).
  - Idle `WebContentsView` hibernation and startup/RAM telemetry budget.
  - Windows NSIS & Portable installers plus first-run `omp` CLI discovery wizard.

---

## Ecosystem & Upstream Tracking Notes (Agent Reach Radar)

Checked against upstream `can1357/oh-my-pi` and peer GUIs at the start of Stage 2.5:

| Signal | Source | Architectural Action in OMP Desktop |
| --- | --- | --- |
| Upstream `oh-my-pi` moved from `v19.1.1` → `v19.4.0` | `can1357/oh-my-pi` releases & `docs/rpc.md` | Keep `v19.1.1` stable through Gate 0 & Stage 2.5; schedule `v19.4+` upgrade (`clear_context`, `session_start` `set_ask_dialog`, `set_host_tools`) for Stage 4A/5B. |
| Official `Tern` GUI is macOS-only / closed beta | Community reports (`r/PiCodingAgent`) | Double down on Windows-first quality, ConPTY, Win32 Job Objects, and Windows path security. |
| `OmpDeck` focuses on Rust/egui TSP TUI fidelity; `Pi Desktop` focuses on multi-engine IDE tools | `lavinhoque33/omp-deck`, `pi-desktop.com` | Adopt the best dev-loop ergonomics (CodeMirror 6, Git diff review rail, worktree mission control) while protecting OMP Desktop's unique Antigravity-grade isolated HTML/PDF/Browser side pane. |
