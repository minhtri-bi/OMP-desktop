import type { OpenTab, ShellContext } from "../state/shell-state";

export function renderSourceContent(ctx: ShellContext, tab: OpenTab): void {
  const { sourceViewerEl } = ctx.els;
  sourceViewerEl.innerHTML = "";
  const data = tab.sourceData;
  if (!data) return;

  const anchor = tab.descriptor?.anchor;
  const lines = data.content.split(/\r?\n/);
  let firstHighlighted: HTMLElement | null = null;

  lines.forEach((text, idx) => {
    const lineNo = idx + 1;
    const isHighlighted =
      anchor !== undefined &&
      lineNo >= anchor.startLine &&
      lineNo <= (anchor.endLine ?? anchor.startLine);

    const row = document.createElement("div");
    row.className = `source-line${isHighlighted ? " highlighted" : ""}`;
    row.dataset.line = String(lineNo);

    const gutter = document.createElement("span");
    gutter.className = "source-gutter";
    gutter.textContent = String(lineNo);

    const code = document.createElement("span");
    code.className = "source-code";
    code.textContent = text;

    row.append(gutter, code);
    sourceViewerEl.append(row);
    if (isHighlighted && !firstHighlighted) {
      firstHighlighted = row;
    }
  });

  if (firstHighlighted) {
    (firstHighlighted as HTMLElement).scrollIntoView({ block: "center" });
  }
}
