import type { OpenTab, ShellContext } from "../state/shell-state";
import { formatByteSize, formatImageDimensionsLabel, renderImagePreview } from "./media-preview";

const MIN_IMAGE_ZOOM = 0.25;
const MAX_IMAGE_ZOOM = 4.0;
const IMAGE_ZOOM_STEP = 0.25;

export function renderMediaToolbar(ctx: ShellContext, tab: OpenTab): void {
  const { els, state } = ctx;

  if (tab.kind === "image") {
    const left = document.createElement("div");
    left.className = "toolbar-group";

    const dims = document.createElement("span");
    dims.className = "toolbar-label";
    dims.dataset.testid = "image-dimensions";
    dims.textContent = formatImageDimensionsLabel(tab);
    left.append(dims);

    const right = document.createElement("div");
    right.className = "toolbar-group";

    const zoomOutBtn = document.createElement("button");
    zoomOutBtn.type = "button";
    zoomOutBtn.className = "btn btn-subtle";
    zoomOutBtn.dataset.testid = "image-zoom-out";
    zoomOutBtn.textContent = "-";

    const zoomLabel = document.createElement("span");
    zoomLabel.className = "toolbar-label";
    zoomLabel.dataset.testid = "image-zoom-indicator";
    const curZoom = tab.imageZoom ?? "fit";
    zoomLabel.textContent = curZoom === "fit" ? "Fit" : `${Math.round(curZoom * 100)}%`;

    const zoomInBtn = document.createElement("button");
    zoomInBtn.type = "button";
    zoomInBtn.className = "btn btn-subtle";
    zoomInBtn.dataset.testid = "image-zoom-in";
    zoomInBtn.textContent = "+";

    const fitBtn = document.createElement("button");
    fitBtn.type = "button";
    fitBtn.className = curZoom === "fit" ? "btn btn-primary" : "btn btn-subtle";
    fitBtn.dataset.testid = "image-zoom-fit";
    fitBtn.textContent = "Fit";

    const actualBtn = document.createElement("button");
    actualBtn.type = "button";
    actualBtn.className = curZoom === 1 ? "btn btn-primary" : "btn btn-subtle";
    actualBtn.dataset.testid = "image-zoom-100";
    actualBtn.textContent = "100%";

    const setZoom = (next: number | "fit"): void => {
      tab.imageZoom = next;
      renderImagePreview(ctx, tab);
      ctx.renderToolbar(tab);
    };

    zoomOutBtn.addEventListener("click", () => {
      const base = typeof tab.imageZoom === "number" ? tab.imageZoom : 1.0;
      setZoom(Math.max(MIN_IMAGE_ZOOM, Number((base - IMAGE_ZOOM_STEP).toFixed(2))));
    });
    zoomInBtn.addEventListener("click", () => {
      const base = typeof tab.imageZoom === "number" ? tab.imageZoom : 1.0;
      setZoom(Math.min(MAX_IMAGE_ZOOM, Number((base + IMAGE_ZOOM_STEP).toFixed(2))));
    });
    fitBtn.addEventListener("click", () => setZoom("fit"));
    actualBtn.addEventListener("click", () => setZoom(1.0));

    right.append(zoomOutBtn, zoomLabel, zoomInBtn, fitBtn, actualBtn);

    if (tab.imageData?.mimeType === "image/svg+xml" && tab.descriptor && tab.owningBinding) {
      const srcBtn = document.createElement("button");
      srcBtn.type = "button";
      srcBtn.className = "btn btn-subtle";
      srcBtn.dataset.testid = "image-view-source-btn";
      srcBtn.textContent = "View Source";
      srcBtn.addEventListener("click", () => {
        if (!tab.descriptor || !tab.owningBinding) return;
        void ctx.openFileReference({
          chatId: state.activeChatId,
          messageId: "view-source",
          isRestoredMessage: false,
          owningBinding: tab.owningBinding,
          rawTarget: tab.descriptor.canonicalPath,
          preferSourceView: true,
        });
      });
      right.append(srcBtn);
    }

    els.previewToolbarEl.append(left, right);
    return;
  }

  if (tab.kind === "spreadsheet") {
    const data = tab.spreadsheetData;
    const sheet = data?.sheets[tab.activeSheetIndex ?? 0];
    const left = document.createElement("div");
    left.className = "toolbar-group";

    const info = document.createElement("span");
    info.className = "toolbar-label";
    info.dataset.testid = "spreadsheet-meta";
    const fmt = (data?.format ?? "sheet").toUpperCase();
    info.textContent = sheet
      ? `${fmt} · ${sheet.name} · ${sheet.totalRows} rows × ${sheet.totalCols} cols`
      : fmt;
    left.append(info);

    if (sheet && (sheet.truncatedRows || sheet.truncatedCols)) {
      const badge = document.createElement("span");
      badge.className = "readonly-badge";
      badge.dataset.testid = "spreadsheet-truncated-badge";
      badge.textContent = "Truncated";
      left.append(badge);
    }

    const right = document.createElement("div");
    right.className = "toolbar-group";
    if ((data?.format === "csv" || data?.format === "tsv") && tab.descriptor && tab.owningBinding) {
      const srcBtn = document.createElement("button");
      srcBtn.type = "button";
      srcBtn.className = "btn btn-subtle";
      srcBtn.dataset.testid = "spreadsheet-view-source-btn";
      srcBtn.textContent = "Edit Source";
      srcBtn.addEventListener("click", () => {
        if (!tab.descriptor || !tab.owningBinding) return;
        void ctx.openFileReference({
          chatId: state.activeChatId,
          messageId: "view-source",
          isRestoredMessage: false,
          owningBinding: tab.owningBinding,
          rawTarget: tab.descriptor.canonicalPath,
          preferSourceView: true,
        });
      });
      right.append(srcBtn);
    }

    els.previewToolbarEl.append(left, right);
    return;
  }

  if (tab.kind === "docx") {
    const data = tab.docxData;
    const left = document.createElement("div");
    left.className = "toolbar-group";

    const info = document.createElement("span");
    info.className = "toolbar-label";
    info.dataset.testid = "docx-meta";
    info.textContent = data
      ? `DOCX · ${data.blocks.length} blocks · ${formatByteSize(data.byteLength)}`
      : "DOCX";
    left.append(info);

    if (data?.truncated) {
      const badge = document.createElement("span");
      badge.className = "readonly-badge";
      badge.dataset.testid = "docx-truncated-badge";
      badge.textContent = "Truncated";
      left.append(badge);
    }

    els.previewToolbarEl.append(left);
  }
}
