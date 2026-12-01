# Sprint Contract Template

> Negotiate and fill in this contract **before writing implementation code** in an assigned worktree. Record the matching ownership claim row in the primary checkout's local `.omp/STATUS.md` (never commit `.omp/STATUS.md`).

## 1. Identity & Scope

- **Stage / Slice:** `<e.g. Stage 3 / Slice 3B — CodeMirror 6 Source Editor>`
- **Owner:** `<agent-or-user>`
- **Base SHA:** `<40-char commit SHA from main>`
- **Branch & absolute worktree:** `<work/slice-name>` — `<C:\path\to\OMP-desktop\.worktrees\slice-name>`
- **Primary skill:** `<exact skill name from .omp/AGENTS.md>`
- **Specialist / fallback skills (if any):** `<e.g. agent-reach (read-only), accessibility>`

## 2. Goal & Non-Goals

- **Goal (1–2 sentences):** `<observable user or runtime outcome>`
- **Explicit non-goals:** `<what this slice deliberately leaves untouched>`

## 3. Ownership Boundaries

- **Literal `Write` paths:**
  - `<path/one>`
  - `<path/two>`
- **Read-only `Shared` contracts & ADRs:**
  - `<docs/decisions/...>`
  - `<docs/contracts/...>`
- **Integrator handoff required?** `No` / `Yes (describe shared contract or build file change)`

## 4. Behavioral Contract

- **Expected new behavior:**
  - `<concrete observable behavior 1>`
  - `<concrete observable behavior 2>`
- **Preserved existing behavior (must not regress):**
  - `<e.g. ACC-01..ACC-08 click-to-preview, case-insensitive dedup, default-blocked HTML network>`
- **Security invariants touched:**
  - [ ] Workspace path containment (`resolveMessageFileLink` / canonical realpath)
  - [ ] Zero desktop IPC bridge & zero preload in preview/browser `WebContentsView`
  - [ ] Zero untrusted `.innerHTML` / dynamic evaluation in shell renderer
  - [ ] Zero credential copying & zero implicit file upload (`ACC-08`)
  - [ ] Win32 Job Object / clean process & handle lifecycle

## 5. Verification Plan (Agreed Before Coding)

- **Inner-loop computational checks:**
  - `npm run check:all` (`check:harness-static` + `check:arch` + `check:docs` + `typecheck`)
  - `npm run build`
  - `npm test`
- **Targeted new regression / acceptance test(s):**
  - `<exact unit test file & test case name>`
  - `<exact ACC-xx / Playwright E2E scenario>`
- **Windows runtime & Devin Review stage-done gate:**
  - `.\scripts\check-harness.ps1`
  - `.\scripts\probe-omp-rpc.ps1` (when touching OMP runtime/adapter)
  - `npm run test:e2e` (or `xvfb-run -a npm run test:e2e` on Linux VM + Windows CI `Verify` evidence)
  - **Devin Review gate (mandatory):** `Devin Review` passes on the exact PR HEAD SHA with zero open bugs (`🔴`/`🟡`) and zero unaddressed valid `🔍` findings before this slice/stage can be considered `DONE`.
- **Rollback note:** `<how to revert cleanly if an unexpected regression surfaces>`
