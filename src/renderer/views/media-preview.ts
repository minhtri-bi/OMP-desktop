import type { DocxBlock } from "../../shared/contracts";
import type { OpenTab, ShellContext } from "../state/shell-state";
import { buildMarkdownPreviewFragment } from "./markdown-preview";

export function formatByteSize(bytes: number): string {
  if (bytes < 1_024) return `${bytes} B`;
  if (bytes < 1_024 * 1_024) return `${(bytes / 1_024).toFixed(1)} KB`;
  return `${(bytes / (1_024 * 1_024)).toFixed(2)} MB`;
}

export function revokeTabMediaResources(tab: OpenTab | undefined): void {
  if (tab?.imageData?.blobUrl) {
    URL.revokeObjectURL(tab.imageData.blobUrl);
    tab.imageData.blobUrl = "";
  }
}

export function formatImageDimensionsLabel(tab: OpenTab): string {
  const data = tab.imageData;
  if (!data) return "Image";
  const format = data.mimeType.replace(/^image\//, "").replace("+xml", "").toUpperCase();
  const dims =
    data.naturalWidth && data.naturalHeight
      ? `${data.naturalWidth} × ${data.naturalHeight} · `
      : "";
  return `${dims}${format} · ${formatByteSize(data.byteLength)}`;
}

function applyImageZoomStyle(img: HTMLImageElement, tab: OpenTab): void {
  const zoom = tab.imageZoom ?? "fit";
  if (zoom === "fit") {
    img.className = "image-preview-img image-fit";
    img.style.removeProperty("width");
    return;
  }
  img.className = "image-preview-img image-zoomed";
  const baseWidth = tab.imageData?.naturalWidth || img.naturalWidth || 480;
  img.style.width = `${Math.max(16, Math.round(baseWidth * zoom))}px`;
}

export function renderImagePreview(ctx: ShellContext, tab: OpenTab): void {
  const root = document.createElement("div");
  const isFit = (tab.imageZoom ?? "fit") === "fit";
  root.className = isFit ? "image-viewer image-viewer-fit" : "image-viewer";
  root.dataset.testid = "image-viewer";

  const data = tab.imageData;
  if (!data || !data.blobUrl) {
    const empty = document.createElement("p");
    empty.className = "media-notice-sub";
    empty.textContent = "Image preview could not be loaded.";
    root.append(empty);
    ctx.els.mediaPreviewEl.replaceChildren(root);
    return;
  }

  const stage = document.createElement("div");
  stage.className = "image-stage";

  const frame = document.createElement("div");
  frame.className = "image-frame";

  const img = document.createElement("img");
  img.alt = tab.title;
  img.dataset.testid = "image-preview-img";
  img.src = data.blobUrl;
  applyImageZoomStyle(img, tab);

  img.addEventListener("load", () => {
    if (!tab.imageData) return;
    tab.imageData.naturalWidth = img.naturalWidth;
    tab.imageData.naturalHeight = img.naturalHeight;
    applyImageZoomStyle(img, tab);
    if (ctx.state.activeTabKey === tab.tabKey) {
      const dimsEl = ctx.els.previewToolbarEl.querySelector<HTMLElement>(
        '[data-testid="image-dimensions"]',
      );
      if (dimsEl) {
        dimsEl.textContent = formatImageDimensionsLabel(tab);
      }
    }
  });

  img.addEventListener("error", () => {
    ctx.showError("IMAGE_LOAD_ERROR", `Could not decode image "${tab.title}".`);
  });

  frame.append(img);
  stage.append(frame);
  root.append(stage);
  ctx.els.mediaPreviewEl.replaceChildren(root);
}

export function renderSpreadsheetPreview(ctx: ShellContext, tab: OpenTab): void {
  const root = document.createElement("div");
  root.className = "spreadsheet-viewer";
  root.dataset.testid = "spreadsheet-viewer";

  const data = tab.spreadsheetData;
  if (!data || data.sheets.length === 0) {
    const empty = document.createElement("div");
    empty.className = "media-notice-card";
    empty.textContent = "No readable rows found in this spreadsheet.";
    root.append(empty);
    ctx.els.mediaPreviewEl.replaceChildren(root);
    return;
  }

  const sheetIdx = Math.max(0, Math.min(tab.activeSheetIndex ?? 0, data.sheets.length - 1));
  tab.activeSheetIndex = sheetIdx;
  const sheet = data.sheets[sheetIdx]!;

  if (sheet.truncatedRows || sheet.truncatedCols) {
    const notice = document.createElement("div");
    notice.className = "spreadsheet-truncation-banner";
    notice.dataset.testid = "spreadsheet-truncation-banner";
    const parts: string[] = [];
    if (sheet.truncatedRows) {
      parts.push(`showing first ${sheet.rows.length} of ${sheet.totalRows} rows`);
    }
    if (sheet.truncatedCols) {
      parts.push(`showing first ${sheet.rows[0]?.length ?? 50} of ${sheet.totalCols} columns`);
    }
    notice.textContent = `Preview capped for speed (${parts.join("; ")}).`;
    root.append(notice);
  }

  const tableWrap = document.createElement("div");
  tableWrap.className = "spreadsheet-table-wrap";

  if (sheet.rows.length === 0) {
    const emptySheet = document.createElement("div");
    emptySheet.className = "media-notice-card";
    emptySheet.textContent = `Sheet "${sheet.name}" is empty.`;
    tableWrap.append(emptySheet);
  } else {
    const table = document.createElement("table");
    table.className = "spreadsheet-table";
    table.dataset.testid = "spreadsheet-table";

    const headerRow = sheet.rows[0] ?? [];
    const colCount = Math.max(1, headerRow.length);

    const thead = document.createElement("thead");
    const headTr = document.createElement("tr");
    const cornerTh = document.createElement("th");
    cornerTh.className = "sheet-row-num sheet-corner";
    cornerTh.scope = "col";
    cornerTh.textContent = "1";
    headTr.append(cornerTh);

    for (let c = 0; c < colCount; c += 1) {
      const th = document.createElement("th");
      th.scope = "col";
      th.textContent = headerRow[c] ?? "";
      headTr.append(th);
    }
    thead.append(headTr);

    const tbody = document.createElement("tbody");
    for (let r = 1; r < sheet.rows.length; r += 1) {
      const row = sheet.rows[r]!;
      const tr = document.createElement("tr");

      const numTh = document.createElement("th");
      numTh.className = "sheet-row-num";
      numTh.scope = "row";
      numTh.textContent = String(r + 1);
      tr.append(numTh);

      for (let c = 0; c < colCount; c += 1) {
        const td = document.createElement("td");
        td.textContent = row[c] ?? "";
        tr.append(td);
      }
      tbody.append(tr);
    }

    table.append(thead, tbody);
    tableWrap.append(table);
  }

  root.append(tableWrap);

  const sheetBar = document.createElement("div");
  sheetBar.className = "spreadsheet-sheet-tabs";
  sheetBar.role = "tablist";
  sheetBar.dataset.testid = "spreadsheet-sheet-tabs";

  data.sheets.forEach((sh, idx) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.role = "tab";
    btn.className = idx === sheetIdx ? "sheet-tab-btn active" : "sheet-tab-btn";
    btn.setAttribute("aria-selected", String(idx === sheetIdx));
    btn.dataset.testid = `sheet-tab-${idx}`;
    btn.textContent = sh.name;
    btn.addEventListener("click", () => {
      if (tab.activeSheetIndex === idx) return;
      tab.activeSheetIndex = idx;
      renderSpreadsheetPreview(ctx, tab);
      if (ctx.state.activeTabKey === tab.tabKey) {
        ctx.renderToolbar(tab);
      }
    });
    sheetBar.append(btn);
  });

  root.append(sheetBar);
  ctx.els.mediaPreviewEl.replaceChildren(root);
}

function appendDocxBlocks(parent: HTMLElement, blocks: readonly DocxBlock[]): void {
  let i = 0;
  while (i < blocks.length) {
    const block = blocks[i]!;
    if (block.kind === "heading") {
      const h = document.createElement(`h${block.level}`);
      h.className = `docx-h docx-h${block.level}`;
      h.textContent = block.text;
      parent.append(h);
      i += 1;
    } else if (block.kind === "paragraph") {
      const p = document.createElement("p");
      p.className = "docx-p";
      p.textContent = block.text;
      parent.append(p);
      i += 1;
    } else if (block.kind === "list-item") {
      const ordered = block.ordered;
      const list = document.createElement(ordered ? "ol" : "ul");
      list.className = "docx-list";
      while (i < blocks.length) {
        const cur = blocks[i]!;
        if (cur.kind !== "list-item" || cur.ordered !== ordered) break;
        const li = document.createElement("li");
        li.textContent = cur.text;
        list.append(li);
        i += 1;
      }
      parent.append(list);
    } else if (block.kind === "table") {
      const wrap = document.createElement("div");
      wrap.className = "docx-table-wrap";
      const table = document.createElement("table");
      table.className = "docx-table";
      const tbody = document.createElement("tbody");
      block.rows.forEach((row, rIdx) => {
        const tr = document.createElement("tr");
        for (const cell of row) {
          const el = document.createElement(rIdx === 0 ? "th" : "td");
          el.textContent = cell;
          tr.append(el);
        }
        tbody.append(tr);
      });
      table.append(tbody);
      wrap.append(table);
      parent.append(wrap);
      i += 1;
    }
  }
}

export function renderDocxPreview(ctx: ShellContext, tab: OpenTab): void {
  const root = document.createElement("div");
  root.className = "docx-viewer";
  root.dataset.testid = "docx-viewer";

  const page = document.createElement("article");
  page.className = "docx-page";

  const data = tab.docxData;
  if (!data || data.blocks.length === 0) {
    const empty = document.createElement("p");
    empty.className = "media-notice-sub";
    empty.textContent = "No readable text blocks found in this Word document.";
    page.append(empty);
  } else {
    appendDocxBlocks(page, data.blocks);
    if (data.truncated) {
      const note = document.createElement("p");
      note.className = "media-truncation-note";
      note.textContent = `Preview capped at ${data.blocks.length} document blocks.`;
      page.append(note);
    }
  }

  root.append(page);
  ctx.els.mediaPreviewEl.replaceChildren(root);
}

export function renderMarkdownLivePreview(ctx: ShellContext, tab: OpenTab): void {
  const root = document.createElement("div");
  root.className = "markdown-viewer";
  root.dataset.testid = "markdown-preview";

  const page = document.createElement("article");
  page.className = "markdown-page";
  const content = tab.draftContent ?? tab.sourceData?.content ?? "";
  page.append(
    buildMarkdownPreviewFragment(content, {
      onOpenExternalUrl: (url) => {
        void ctx.openBrowserTab(url);
      },
    }),
  );

  root.append(page);
  ctx.els.mediaPreviewEl.replaceChildren(root);
}

export function renderBinaryFileNotice(ctx: ShellContext, tab: OpenTab): void {
  const root = document.createElement("div");
  root.className = "binary-notice-wrap";
  root.dataset.testid = "binary-file-notice";

  const card = document.createElement("div");
  card.className = "media-notice-card";

  const badge = document.createElement("span");
  badge.className = "readonly-badge";
  badge.textContent = "Binary file · read-only";

  const title = document.createElement("h3");
  title.className = "media-notice-title";
  title.textContent = tab.title;

  const sub = document.createElement("p");
  sub.className = "media-notice-sub";
  const sizeLabel =
    tab.sourceData?.byteLength !== undefined
      ? ` (${formatByteSize(tab.sourceData.byteLength)})`
      : "";
  sub.textContent = `This file${sizeLabel} contains binary data and is not displayed in the text editor to avoid corrupt output.`;

  card.append(badge, title, sub);
  root.append(card);
  ctx.els.mediaPreviewEl.replaceChildren(root);
}
