# OMP Desktop Design Map

This map captures the product architecture and Harness v2 control system for **OMP Desktop**. OMP (`--mode rpc-ui --approval-mode always-ask`, Protocol v2) is the sole agent runtime, and **Electron (`WebContentsView` + isolated session partitions)** is the accepted Windows-first workspace shell. See the [master roadmap](roadmap.md) for current delivery status (PR #1–#6) and stage gates through v1.0.

```mermaid
mindmap
  root((OMP Desktop))
    Workspace Shell
      Local folder tree and multi-workspace scope
      Quick file search and breadcrumbs
      Code editor, Git diff rail and ConPTY terminal
    Chat and Dialogs
      Standalone chat with explicit attachments
      Project chat bound to a fixed workspace
      Live streaming, abort and durable state
      Declarative approval, ask and form cards
    Right-hand Tab Pane
      Shared tab strip beside persistent chat
      PDF viewer with page navigation and zoom
      Code and text source viewer with line ranges
      Interactive HTML under isolated omp-preview origin
      Visible browser with dedicated external profile
    OMP Runtime Boundary
      JSONL RPC v2 adapter with 64 MiB chunking
      OMP-owned auth, models and approval cache
      Win32 Job Object zero-orphan supervision
      Multi-session worktrees and host tools bridge
    Hard Isolation
      Message-bound canonical Windows path checks
      Zero desktop bridge or preload in web views
      Default-blocked external network on local HTML
      Zero implicit file upload during preview
    Harness v2
      Guides: AGENTS.md, ADRs, Contracts, Sprint Contract
      Computational sensors: check-harness, check-arch, check-docs
      Inferential gates: Independent Evaluator and CI review
      Agent Reach read-only upstream and ecosystem radar
```

## Decision order & execution gates

1. **OMP runtime contract (Accepted):** Proved pinned OMP RPC v2 protocol and adapter boundary without duplicating OMP state ([`decisions/omp-runtime.md`](decisions/omp-runtime.md), [`contracts/omp-adapter.md`](contracts/omp-adapter.md), [`scripts/probe-omp-rpc.ps1`](../scripts/probe-omp-rpc.ps1)).
2. **Windows desktop & browser host (Accepted):** Selected **Electron (`WebContentsView` + isolated session partitions)** with zero preload in web views and default-blocked external network on local HTML previews ([`decisions/browser-host.md`](decisions/browser-host.md)).
3. **File-reference & preview contract (Accepted):** Frozen message-bound Windows canonical path resolution, case-insensitive tab deduplication, and `ACC-01`–`ACC-08` acceptance matrix ([`decisions/workspace-ux.md`](decisions/workspace-ux.md), [`contracts/file-reference-and-preview.md`](contracts/file-reference-and-preview.md)).
4. **Stage-gated execution & Harness v2:** Negotiate a [sprint contract](templates/sprint-contract.md) before coding each worktree slice, enforce computational sensors (`npm run check:all`) in the inner loop, pass the [independent evaluator checklist](templates/evaluator-checklist.md) before opening a PR, and advance stage by stage per [`docs/roadmap.md`](roadmap.md).

