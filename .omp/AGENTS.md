# OMP Desktop Project Rules

## Product boundary

Build a Windows-first desktop workspace around the installed OMP runtime. OMP owns agent execution, providers, credentials, tools, and session history. The desktop owns folder selection, native file and browser panes, and presentation. Do not scrape TUI output, rebuild the agent loop, or copy OMP auth into the desktop.

Keep standalone chat independent of project folders. A project chat has an explicit workspace, and switching the visible project does not change an active chat's workspace. A working directory is not a sandbox. Embedded pages and document previews must not have access to desktop IPC, shell, or workspace files. Browser profiles belong outside project folders; do not borrow the user's personal browser. Do not let an unattended task grant itself permissions or send data outside the machine.

The first desktop interaction is [opening a file from chat](../README.md#core-interaction-open-files-from-chat). Resolve file links against the workspace recorded with the message. Preview in a tab beside the same chat, without implicitly attaching or uploading the file.

## Required skill routing

Before work, name the relevant skill in the assignment and read its exact `skill://<name>` entry. Reread the current repository rules in the assigned worktree. Choose one primary skill per stage; use a specialist only for a distinct need.

| Task | Skill to read |
| --- | --- |
| Resolve overlapping routes or an unclear skill choice | `omp-skill-router` |
| Research upstream `oh-my-pi` releases/RPC changes, ecosystem benchmarks, or community failure reports | `agent-reach` (read-only); prefer built-in web search/browse and `github` (`gh` CLI) for public docs/repos first, use `agent-reach` to fill platform gaps |
| Check OMP RPC, desktop framework, or browser API contracts | `documentation-lookup`; `contract-first` when freezing a shared interface |
| Track milestone dependencies, stage gates, or cross-file impact | `project-roadmap` + [`docs/roadmap.md`](../docs/roadmap.md) for progress; `graphify-local` for the code graph |
| Design or review chat, folder, editor, diff, or preview UI | `omp-ui-design-review`; `accessibility` when changing keyboard, focus, or screen-reader behavior |
| Ship a user-visible feature or extend PR regression checks | `omp-feature-regression-gate`; `tdd` when adding a behavior regression test first |
| Run pre-PR independent adversarial verification | `verification-before-completion` alongside [`docs/templates/evaluator-checklist.md`](../docs/templates/evaluator-checklist.md) |
| Verify Devin Review clearance & stage-done gate | `omp-ci-gate-verify` + `github` (verify `Devin Review` check + GraphQL review threads on exact PR HEAD) |
| Diagnose an unclear failure or a failed GitHub check | `omp-repro-debugging` for local reproduction; `omp-ci-gate-verify` for evidence from the exact GitHub run |
| Make a completion claim or hand off a branch | `verification-before-completion`; `omp-git-handoff` for commit scope and integration |

Use an allowed installed alternative if a skill or local OMP extension (`ompt`, `project_roadmap`, `graphify-local`, `agent-reach`, selective commit) is unavailable; record the substitution and use scoped `git add <owned-paths> && git commit` as the plain-Git fallback. Do not install skills, bypass a held or explicit-only route, or run a skill's bundled scripts without authorization. Keep `agent-reach` strictly **read-only** in research/planning stages — never bundle external scrapers into the OMP Desktop runtime, never access user browser credentials, and never exfiltrate workspace code. Report the skills actually used and the decisive check in the handoff. A skill is guidance, not permission or verification evidence.

## Harness v2 computational sensors & modularity rules

Guardrails live in deterministic runtime sensors, never only in prose:
- Run `npm run check:all` (`check:harness-static` + `check:arch` + `check:docs` + `typecheck`) on every worktree slice before requesting evaluation or opening a PR.
- Process boundaries (`ARCH-01`), zero non-empty `.innerHTML`/dynamic `eval` in renderer & preload (`ARCH-02`), hardened Electron `webPreferences` & zero-preload `WebContentsView` (`ARCH-03`), non-`yolo` default approval (`ARCH-04`), and file-size caps (`ARCH-05`: new `.ts` files `<= 500` lines; legacy files governed by the ratchet in [`scripts/check-arch.mjs`](../scripts/check-arch.mjs)) are enforced automatically.
- Pinned OMP release/SHA parity, `DesktopBridgeApi` ↔ `preload.ts` parity, IPC handler parity, and local documentation links (`DOC-01`–`DOC-04`) are enforced automatically by [`scripts/check-docs-sync.mjs`](../scripts/check-docs-sync.mjs).
- Whenever a review or CI bug class recurs, add or tighten a deterministic sensor/test so the harness prevents the class permanently.

## Mandatory Devin Review stage-done gate

A PR or roadmap stage is **NEVER complete (`DONE`)** based on local tests or self-review alone. Before any agent claims completion of a PR or marks a roadmap stage done, run `npm run check:pr-gate -- <PR#>` and confirm ALL of the following hold on the **exact latest PR HEAD SHA**:
1. Local checks (`npm run check:all`, `npm run build`, `npm test`) passed.
2. Remote Windows CI (`Verify` / `Windows harness` on `windows-2022`) passed on the exact PR HEAD SHA.
3. **Devin Review** completed analysis on the exact PR HEAD SHA with `pass` status, **zero open bugs (`🔴` / `🟡`)**, and **zero unaddressed valid `🔍` analysis findings** (any valid finding must be fixed with a regression test and re-checked by Devin).
4. Any Devin Autoapprover escalation is explicitly audited against actual code and signed off by the project owner before merging.

## Agent workflow

1. **Plan & claim:** Start from a named commit on `main`. Consult [`docs/roadmap.md`](../docs/roadmap.md) and draft a [sprint contract](../docs/templates/sprint-contract.md) agreeing on scope, frozen contracts, expected vs preserved behavior, and exact `ACC-xx` checks before editing code. Check the primary checkout's existing local `.omp/STATUS.md`, if present, and record owner, worktree, branch, base SHA, literal `Write` paths, and `Shared` dependencies. Treat Windows paths case-insensitively. Stop for an overlapping or ambiguous claim. The coordinator tracks live progress with `project_roadmap` in the dedicated worktree, not in a second progress file.
2. **Isolate checkout:** Use one branch and one linked checkout under the repository's ignored `.worktrees/` directory per implementation task. Verify the path is ignored and unused before creating it. Always launch `omp` from the worktree root—not a subdirectory—because OMP loads `<cwd>/.omp/config.yml` without walking ancestor directories. Never implement in `main` unless the project owner explicitly authorizes it. Pass the assignment, sprint contract, checkout path, and these rules to any delegated agent. A Git checkout does not restrict OS permissions.
3. **Freeze contracts first:** The integrator owns shared contracts, ADRs, harness sensors, and root build files. Agents do not change them without a separate handoff. Do not start a dependent assignment from an unpublished contract. Keep changes and their focused check together under one owner.
4. **Independent evaluation before handoff:** Compare committed, staged, unstaged, and untracked paths with the approved scope. Run `npm run check:all`, `npm run build`, `npm test`, and the task's exact behavior check in its worktree. Run a separate review pass against [`docs/templates/evaluator-checklist.md`](../docs/templates/evaluator-checklist.md) (Windows paths, WebContentsView isolation, Job Object/handle cleanup, cross-chat isolation, zero implicit upload) so the builder never grades its own work unchecked. For desktop UI, include evidence from the running Windows app / CI run, not only a build. Report base/head SHAs, changed paths, command and result, skills used, and blockers in the handoff/PR; keep `.omp/STATUS.md` as an ownership-only claim ledger.
5. **Scoped commit, PR & Devin Review gate:** Commit only verified, owned changes. Push the task branch to the approved origin and open or update one PR against `main` for the project owner. Wait for both **Windows CI (`Verify`)** and **Devin Review** to finish on the exact PR HEAD SHA, resolve every valid Devin finding with regression tests, and only then present the PR for owner merge. A worker report is not acceptance. Do not push directly to `main`, merge, change repository rules, force-push, or deploy without separate user authorization.

`task` subagents and `ompt` team workers are distinct. A team path reservation coordinates edits; it is not an OS sandbox or a Git worktree. Use the existing OMP approval flow. Do not write custom scripts to submit `/team` commands or approvals. See the root README and [`docs/roadmap.md`](../docs/roadmap.md) for dispatch and stage slices.

