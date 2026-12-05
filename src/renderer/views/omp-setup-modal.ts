import type { OmpDiscoveryResult, RuntimeTelemetrySnapshot } from "../../shared/contracts";
import { getActiveTab, type ShellContext } from "../state/shell-state";
import { installModalFocusTrap } from "./a11y-overlay";

let trapCleanup: (() => void) | null = null;
let previouslyFocusedEl: HTMLElement | null = null;

export function updateRuntimeBadgeFromDiscovery(
  ctx: ShellContext,
  discovery: OmpDiscoveryResult,
): void {
  const badge = ctx.els.runtimeBadgeEl;
  if (!badge) return;
  if (discovery.found) {
    badge.classList.remove("status-pill-warn");
    const isLgbt = discovery.runtimeKind === "lgbt";
    badge.dataset.runtimeKind = isLgbt ? "lgbt" : "omp";
    if (isLgbt) {
      badge.textContent = discovery.version
        ? `LGBT · OMP v${discovery.version} · RPC v2 · always-ask`
        : "LGBT · OMP RPC v2 · always-ask";
    } else {
      badge.textContent = discovery.version
        ? `OMP v${discovery.version} · RPC v2 · always-ask`
        : "OMP RPC v2 · always-ask";
    }
  } else {
    badge.classList.add("status-pill-warn");
    badge.dataset.runtimeKind = "none";
    badge.textContent = "OMP CLI not found · Setup";
  }
}

export async function closeOmpSetupModal(
  ctx: ShellContext,
  options?: { restoreIsolatedView?: boolean },
): Promise<void> {
  if (trapCleanup) {
    trapCleanup();
    trapCleanup = null;
  }
  const host = ctx.els.ompSetupModalEl;
  if (host.classList.contains("hidden")) {
    previouslyFocusedEl = null;
    return;
  }
  host.classList.add("hidden");
  host.innerHTML = "";
  if (options?.restoreIsolatedView !== false) {
    const activeTab = getActiveTab(ctx.state);
    if (activeTab && (activeTab.kind === "html-isolated-browser" || activeTab.kind === "browser")) {
      await ctx.activateTab(ctx.state.activeTabKey);
    } else {
      await ctx.syncActiveIsolatedViewBounds();
    }
    previouslyFocusedEl?.focus();
  }
  previouslyFocusedEl = null;
}

export async function openOmpSetupModal(ctx: ShellContext): Promise<void> {
  const { els, api } = ctx;
  previouslyFocusedEl = document.activeElement instanceof HTMLElement ? document.activeElement : null;

  ctx.hideSiblingPopover();
  await ctx.closeQuickSearch({ restoreIsolatedView: false });
  await ctx.closeScopedFolderPopover({ restoreIsolatedView: false });
  await ctx.closeWorktreeModal({ restoreIsolatedView: false });
  delete els.isolatedViewHostEl.dataset.viewReady;
  await api.hideIsolatedViews();

  const [initialDiscovery, initialTelemetry] = await Promise.all([
    api.discoverOmpCli(),
    api.getRuntimeTelemetry(),
  ]);
  updateRuntimeBadgeFromDiscovery(ctx, initialDiscovery);

  const host = els.ompSetupModalEl;
  host.innerHTML = "";
  host.classList.remove("hidden");

  const card = document.createElement("div");
  card.className = "overlay-card";

  const header = document.createElement("div");
  header.className = "overlay-header";
  const title = document.createElement("h3");
  title.className = "overlay-title";
  title.textContent = "OMP CLI Discovery & Runtime Telemetry";

  const closeBtn = document.createElement("button");
  closeBtn.type = "button";
  closeBtn.className = "icon-btn";
  closeBtn.dataset.testid = "omp-setup-close-btn";
  closeBtn.setAttribute("aria-label", "Close OMP setup dialog");
  closeBtn.textContent = "\u00d7";
  closeBtn.addEventListener("click", () => {
    void closeOmpSetupModal(ctx);
  });
  header.append(title, closeBtn);

  const body = document.createElement("div");
  body.className = "worktree-form-body";

  const statusLine = document.createElement("div");
  statusLine.className = "worktree-path-preview";
  statusLine.dataset.testid = "omp-discovery-status";

  const runtimeModeLine = document.createElement("div");
  runtimeModeLine.className = "worktree-field-label";
  runtimeModeLine.dataset.testid = "omp-discovery-runtime";

  const pathLine = document.createElement("div");
  pathLine.className = "worktree-field-label";
  pathLine.dataset.testid = "omp-discovery-path";

  const form = document.createElement("form");
  form.className = "worktree-form-body";

  const inputLabel = document.createElement("label");
  inputLabel.className = "worktree-field-label";
  inputLabel.textContent = "Custom OMP executable path (.exe)";

  const pathInput = document.createElement("input");
  pathInput.type = "text";
  pathInput.className = "quick-search-input";
  pathInput.dataset.testid = "omp-path-input";
  pathInput.placeholder = "C:\\Path\\To\\omp.exe";
  pathInput.autocomplete = "off";
  pathInput.spellcheck = false;

  const errorEl = document.createElement("p");
  errorEl.className = "dialog-form-error hidden";
  errorEl.dataset.testid = "omp-setup-error";

  const btnRow = document.createElement("div");
  btnRow.className = "overlay-footer-actions";

  const rescanBtn = document.createElement("button");
  rescanBtn.type = "button";
  rescanBtn.className = "btn btn-subtle";
  rescanBtn.dataset.testid = "omp-rescan-btn";
  rescanBtn.textContent = "Rescan";

  const browseBtn = document.createElement("button");
  browseBtn.type = "button";
  browseBtn.className = "btn btn-subtle";
  browseBtn.dataset.testid = "omp-browse-btn";
  browseBtn.textContent = "Browse...";

  const clearBtn = document.createElement("button");
  clearBtn.type = "button";
  clearBtn.className = "btn btn-subtle";
  clearBtn.dataset.testid = "omp-path-clear-btn";
  clearBtn.textContent = "Clear Override";

  const saveBtn = document.createElement("button");
  saveBtn.type = "submit";
  saveBtn.className = "btn btn-primary";
  saveBtn.dataset.testid = "omp-path-save-btn";
  saveBtn.textContent = "Verify & Save";

  btnRow.append(rescanBtn, browseBtn, clearBtn, saveBtn);
  form.append(inputLabel, pathInput, errorEl, btnRow);

  const telemetryBox = document.createElement("div");
  telemetryBox.className = "worktree-path-preview";
  telemetryBox.dataset.testid = "omp-telemetry-box";

  const startupEl = document.createElement("div");
  startupEl.dataset.testid = "telemetry-startup-ms";
  const ramEl = document.createElement("div");
  ramEl.dataset.testid = "telemetry-ram-mb";
  const viewsEl = document.createElement("div");
  viewsEl.dataset.testid = "telemetry-views-summary";
  telemetryBox.append(startupEl, ramEl, viewsEl);

  const hint = document.createElement("p");
  hint.className = "worktree-field-label";
  hint.textContent =
    "Auto-detects local LGBT runtime (lgbt.cmd) first with fallback to plain omp.exe. Clear any custom override to resume automatic LGBT/OMP detection, or install omp-windows-x64.exe and run `omp /login`.";

  const renderState = (d: OmpDiscoveryResult, t: RuntimeTelemetrySnapshot): void => {
    updateRuntimeBadgeFromDiscovery(ctx, d);
    const isLgbt = d.found && d.runtimeKind === "lgbt";
    statusLine.textContent = d.found
      ? isLgbt
        ? `Found LGBT runtime (OMP ${d.version ?? "detected"}) via ${d.source}`
        : `Found OMP (${d.version ?? "detected"}) via ${d.source}`
      : `OMP CLI not found — ${d.error ?? "configure executable path below"}`;
    runtimeModeLine.textContent = d.found
      ? isLgbt
        ? `Runtime mode: LGBT (launcher: ${d.launcherPath ?? "auto"}, ${d.argsPrefix?.length ?? 0} launch arg(s))`
        : "Runtime mode: OMP (standard CLI)"
      : "Runtime mode: unavailable";
    pathLine.textContent = d.executablePath
      ? `Resolved binary: ${d.executablePath}`
      : `Checked ${d.candidatesChecked.length} candidate(s).`;
    if (d.savedPath) {
      pathInput.value = d.savedPath;
    } else if (!isLgbt && d.executablePath && !pathInput.value) {
      pathInput.value = d.executablePath;
    }
    const startupLabel = t.startupDurationMs !== null ? `${t.startupDurationMs} ms` : "measuring";
    startupEl.textContent = `Startup: ${startupLabel} (budget <= ${t.budgets.startupMs} ms, ${t.withinStartupBudget ? "OK" : "OVER"})`;
    ramEl.textContent = `Memory RSS: total ${t.totalProcessRssMb} MB / main ${t.mainProcessRssMb} MB (budget <= ${t.budgets.ramMb} MB, ${t.withinRamBudget ? "OK" : "OVER"})`;
    viewsEl.textContent = `Isolated views: ${t.activeIsolatedViews} active · ${t.hibernatedIsolatedViews} hibernated (idle threshold ${t.idleHibernationMs} ms)`;
  };

  renderState(initialDiscovery, initialTelemetry);

  rescanBtn.addEventListener("click", async () => {
    errorEl.classList.add("hidden");
    const [d, t] = await Promise.all([api.discoverOmpCli(), api.getRuntimeTelemetry()]);
    renderState(d, t);
  });

  browseBtn.addEventListener("click", async () => {
    const picked = await api.browseOmpExecutable();
    if (picked) {
      pathInput.value = picked;
      errorEl.classList.add("hidden");
    }
  });

  clearBtn.addEventListener("click", async () => {
    errorEl.classList.add("hidden");
    const res = await api.saveOmpExecutablePath(null);
    if (res.ok) {
      pathInput.value = "";
      const t = await api.getRuntimeTelemetry();
      renderState(res.discovery, t);
    }
  });

  form.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const candidate = pathInput.value.trim();
    if (!candidate) {
      errorEl.textContent = "Enter an absolute local path to the OMP executable.";
      errorEl.classList.remove("hidden");
      return;
    }
    saveBtn.disabled = true;
    errorEl.classList.add("hidden");
    try {
      const res = await api.saveOmpExecutablePath(candidate);
      if (!res.ok) {
        errorEl.textContent = res.error;
        errorEl.classList.remove("hidden");
      } else {
        const t = await api.getRuntimeTelemetry();
        renderState(res.discovery, t);
      }
    } finally {
      saveBtn.disabled = false;
    }
  });

  body.append(statusLine, runtimeModeLine, pathLine, form, telemetryBox, hint);
  card.append(header, body);
  host.append(card);

  host.onclick = (ev) => {
    if (ev.target === host) {
      void closeOmpSetupModal(ctx);
    }
  };
  trapCleanup = installModalFocusTrap(card, () => {
    void closeOmpSetupModal(ctx);
  });
  pathInput.focus();
}
