# Independent Evaluator Checklist (Pre-PR Gate)

> Run this checklist in a **clean review pass** (separate from implementation context whenever possible) **before pushing a PR or declaring a task complete**. Do not grade leniently: any failed security, lifecycle, or scope invariant blocks handoff until fixed and re-verified.

## 1. Windows Path & Workspace Scope Containment
- [ ] Every file read, write, preview, diff, or folder-reveal path passes through Main-process canonical validation (`src/main/path-resolver.ts`).
- [ ] Message links resolve against the **message's owning `ChatWorkspaceBinding`**, never the currently selected sidebar workspace.
- [ ] Standalone chats enforce the explicit `attachedCanonicalPaths` allowlist and keep `parentBrowsingAllowed = false`.
- [ ] Unsafe Windows syntax (UNC `\\server\share`, `\\?\`, `\\.\`, drive-relative `C:foo`, NTFS ADS `:stream`, reserved DOS names `CON`/`NUL`/`PRN`/`AUX`/`COM1`–`LPT9`, prefix collisions, and NTFS symlink/junction escapes) fails closed with zero unintended file access.
- [ ] Restored messages distinguish `STALE_LINK` from live `MISSING_FILE` without falling back to another file.

## 2. Electron & Untrusted Web Isolation
- [ ] Every `BrowserWindow` and `WebContentsView` enforces `sandbox: true`, `contextIsolation: true`, `nodeIntegration: false`, and `webSecurity: true`.
- [ ] Preview and browser `WebContentsView` instances use separate non-shell session partitions with **zero `preload` script** and **zero IPC bridge**.
- [ ] Local interactive HTML previews remain served from scoped non-`file://` origins with external network requests **blocked by default** (per-tab opt-in only).
- [ ] Shell renderer code contains **zero non-empty `.innerHTML`**, `.outerHTML`, `.insertAdjacentHTML`, `eval`, or `new Function` calls on assistant output, tool output, or OMP `form` markup.

## 3. Process, Stream & Handle Lifecycle (Windows-First)
- [ ] Every spawned child process (`omp.exe`, future ConPTY shells) is guarded by the Win32 Job Object (`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`) on Windows, and pre-spawn/setup failures close any allocated handle cleanly.
- [ ] Shutdown drains `stdout` to EOF after closing `stdin` with bounded timeout so child processes cannot deadlock on a full pipe.
- [ ] Abort/Stop during startup or mid-stream settles cleanly, leaves no zombie adapter, and preserves partial streamed output without dispatching canceled prompts.

## 4. Cross-Chat, Multi-Workspace & Persistence Safety
- [ ] Switching chats or workspaces preserves each chat's transcript, composer draft, pending approval/dialog inputs, and radio-button group isolation (`chatId`-scoped names).
- [ ] State persistence uses atomic writes and never overwrites a recoverable backup with a corrupt primary file.
- [ ] Workspace IDs and offline workspace mappings cannot collide when opening new folders.

## 5. Runtime Boundary & Privacy
- [ ] OMP remains the sole owner of providers, credentials, tools, approval cache, and agent execution (no TUI scraping, no credential copying).
- [ ] Default approval mode remains `--approval-mode always-ask` (never implicitly `yolo`).
- [ ] Previewing a file emits zero provider prompts or implicit attachment uploads (`ACC-08`).

## 6. Scope, Modularity & Harness Hygiene
- [ ] `git status` and `git diff --name-only` match the claimed literal `Write` paths (zero stray, generated, or `.omp/STATUS.md` / `.omp/roadmap/` artifacts).
- [ ] New `.ts` files stay within the modularity cap (`<= 500` lines) and respect process boundaries (`npm run check:arch` green).
- [ ] Docs, ADRs, preload methods, and Main IPC handlers are synchronized (`npm run check:docs` green).

## 7. Decisive Evidence (Not Summaries)
- [ ] Executed `npm run check:all`, `npm run build`, `npm test`, and E2E acceptance suite against the exact head commit.
- [ ] Verified Windows CI `Verify` workflow run ID and conclusion for the exact PR head SHA.
- [ ] Recorded exact commands, results, tested commit SHA, skills actually used, and any remaining limitations or blockers in the PR description.

## 8. Devin Review Gate (Mandatory for Stage Completion)
- [ ] Executed `npm run check:pr-gate -- <PR#>` against the exact latest PR HEAD SHA.
- [ ] `Devin Review` check completed with `pass` on the **exact latest PR HEAD SHA** (not an earlier commit).
- [ ] Audited every Devin Review thread (`🔴` bug, `🟡` warning, `🔍` analysis) directly against HEAD code; zero open bugs and zero unaddressed valid analysis findings remain.
- [ ] Any Devin Autoapprover escalation is explicitly verified against code and signed off by the project owner.
- [ ] Stage is NOT marked `DONE` until both Windows CI (`Verify`) and `Devin Review` clear the final HEAD commit and the PR is merged into `main`.

