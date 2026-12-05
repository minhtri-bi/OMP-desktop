export interface MarkdownRenderCallbacks {
  onOpenExternalUrl?: (url: string) => void;
}

const SAFE_EXTERNAL_URL_RE = /^https?:\/\/[^\s]+$/i;

function appendInlineNodes(
  parent: HTMLElement,
  text: string,
  callbacks: MarkdownRenderCallbacks,
): void {
  // Single-pass inline tokenizer: code spans, links, bold+italic, bold, italic, strikethrough.
  const tokenRe =
    /`([^`\n]+)`|\[([^\]]+)\]\(([^)\s]+)\)|\*\*\*([^*\n]+)\*\*\*|\*\*([^*\n]+)\*\*|__([^_\n]+)__|~~([^~\n]+)~~|\*([^*\n]+)\*|_([^_\n]+)_/g;

  let lastIndex = 0;
  for (const match of text.matchAll(tokenRe)) {
    const start = match.index ?? 0;
    if (start > lastIndex) {
      parent.append(document.createTextNode(text.slice(lastIndex, start)));
    }

    const [
      full,
      codeText,
      linkLabel,
      linkHref,
      boldItalicText,
      boldStarText,
      boldUnderText,
      strikeText,
      italicStarText,
      italicUnderText,
    ] = match;

    if (codeText !== undefined) {
      const codeEl = document.createElement("code");
      codeEl.className = "md-inline-code";
      codeEl.textContent = codeText;
      parent.append(codeEl);
    } else if (linkLabel !== undefined && linkHref !== undefined) {
      if (SAFE_EXTERNAL_URL_RE.test(linkHref) && callbacks.onOpenExternalUrl) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "md-link-btn";
        btn.title = linkHref;
        btn.textContent = linkLabel;
        btn.addEventListener("click", () => {
          callbacks.onOpenExternalUrl?.(linkHref);
        });
        parent.append(btn);
      } else {
        const span = document.createElement("span");
        span.className = "md-link-inert";
        span.title = linkHref;
        span.textContent = linkLabel;
        parent.append(span);
      }
    } else if (boldItalicText !== undefined) {
      const strong = document.createElement("strong");
      const em = document.createElement("em");
      em.textContent = boldItalicText;
      strong.append(em);
      parent.append(strong);
    } else if (boldStarText !== undefined || boldUnderText !== undefined) {
      const strong = document.createElement("strong");
      strong.textContent = boldStarText ?? boldUnderText ?? "";
      parent.append(strong);
    } else if (strikeText !== undefined) {
      const del = document.createElement("del");
      del.textContent = strikeText;
      parent.append(del);
    } else if (italicStarText !== undefined || italicUnderText !== undefined) {
      const em = document.createElement("em");
      em.textContent = italicStarText ?? italicUnderText ?? "";
      parent.append(em);
    } else {
      parent.append(document.createTextNode(full));
    }

    lastIndex = start + full.length;
  }

  if (lastIndex < text.length) {
    parent.append(document.createTextNode(text.slice(lastIndex)));
  }
}

function splitTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  return trimmed.split("|").map((cell) => cell.trim());
}

function isTableSeparatorLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes("|") && !trimmed.includes("-")) return false;
  const cells = splitTableRow(trimmed);
  return cells.length > 0 && cells.every((c) => /^:?-{3,}:?$/.test(c));
}

function isFenceOpen(line: string): { marker: "`" | "~"; length: number; lang: string } | null {
  const match = /^ {0,3}(`{3,}|~{3,})([^`]*)$/.exec(line);
  if (!match) return null;
  const fence = match[1]!;
  return {
    marker: fence[0] as "`" | "~",
    length: fence.length,
    lang: (match[2] ?? "").trim(),
  };
}

function isBlockStarter(line: string, nextLine: string | undefined): boolean {
  const trimmed = line.trim();
  if (!trimmed) return true;
  if (/^ {0,3}#{1,6}(?:\s|$)/.test(line)) return true;
  if (isFenceOpen(line)) return true;
  if (/^ {0,3}(?:[-*_]\s*){3,}$/.test(trimmed)) return true;
  if (/^ {0,3}>\s?/.test(line)) return true;
  if (/^ {0,3}[-*+]\s+/.test(line)) return true;
  if (/^ {0,3}\d+[.)]\s+/.test(line)) return true;
  if (line.includes("|") && nextLine !== undefined && isTableSeparatorLine(nextLine)) return true;
  return false;
}

/**
 * Safe declarative Markdown DOM builder using createElement() + textContent only.
 * Zero innerHTML, zero DOMParser, zero raw HTML injection.
 */
export function buildMarkdownPreviewFragment(
  markdownText: string,
  callbacks: MarkdownRenderCallbacks = {},
): DocumentFragment {
  const frag = document.createDocumentFragment();
  const lines = markdownText.replace(/\r\n/g, "\n").split("\n");
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!;
    const trimmed = line.trim();

    if (!trimmed) {
      i += 1;
      continue;
    }

    // Fenced code block
    const fence = isFenceOpen(line);
    if (fence) {
      const codeLines: string[] = [];
      i += 1;
      const closeRe = new RegExp(`^ {0,3}${fence.marker}{${fence.length},}\\s*$`);
      while (i < lines.length && !closeRe.test(lines[i]!)) {
        codeLines.push(lines[i]!);
        i += 1;
      }
      if (i < lines.length) i += 1;

      const wrap = document.createElement("div");
      wrap.className = "md-code-wrap";
      if (fence.lang) {
        const langBadge = document.createElement("div");
        langBadge.className = "md-code-lang";
        langBadge.textContent = fence.lang;
        wrap.append(langBadge);
      }
      const pre = document.createElement("pre");
      pre.className = "md-code-block";
      const code = document.createElement("code");
      code.textContent = codeLines.join("\n");
      pre.append(code);
      wrap.append(pre);
      frag.append(wrap);
      continue;
    }

    // ATX Heading
    const headingMatch = /^ {0,3}(#{1,6})\s+(.*?)(?:\s+#+\s*)?$/.exec(line);
    if (headingMatch) {
      const level = headingMatch[1]!.length as 1 | 2 | 3 | 4 | 5 | 6;
      const h = document.createElement(`h${level}`);
      h.className = `md-h md-h${level}`;
      appendInlineNodes(h, headingMatch[2]!.trim(), callbacks);
      frag.append(h);
      i += 1;
      continue;
    }

    // Horizontal rule
    if (/^ {0,3}(?:[-*_]\s*){3,}$/.test(trimmed)) {
      const hr = document.createElement("hr");
      hr.className = "md-hr";
      frag.append(hr);
      i += 1;
      continue;
    }

    // GFM Table
    if (line.includes("|") && i + 1 < lines.length && isTableSeparatorLine(lines[i + 1]!)) {
      const headerCells = splitTableRow(line);
      i += 2;
      const bodyRows: string[][] = [];
      while (i < lines.length && lines[i]!.trim() && lines[i]!.includes("|")) {
        bodyRows.push(splitTableRow(lines[i]!));
        i += 1;
      }

      const wrap = document.createElement("div");
      wrap.className = "md-table-wrap";
      const table = document.createElement("table");
      table.className = "md-table";
      const thead = document.createElement("thead");
      const headTr = document.createElement("tr");
      for (const hCell of headerCells) {
        const th = document.createElement("th");
        appendInlineNodes(th, hCell, callbacks);
        headTr.append(th);
      }
      thead.append(headTr);

      const tbody = document.createElement("tbody");
      for (const row of bodyRows) {
        const tr = document.createElement("tr");
        const colCount = Math.max(headerCells.length, row.length);
        for (let c = 0; c < colCount; c += 1) {
          const td = document.createElement("td");
          appendInlineNodes(td, row[c] ?? "", callbacks);
          tr.append(td);
        }
        tbody.append(tr);
      }
      table.append(thead, tbody);
      wrap.append(table);
      frag.append(wrap);
      continue;
    }

    // Blockquote
    if (/^ {0,3}>\s?/.test(line)) {
      const quoteLines: string[] = [];
      while (i < lines.length && /^ {0,3}>\s?/.test(lines[i]!)) {
        quoteLines.push(lines[i]!.replace(/^ {0,3}>\s?/, ""));
        i += 1;
      }
      const bq = document.createElement("blockquote");
      bq.className = "md-blockquote";
      bq.append(buildMarkdownPreviewFragment(quoteLines.join("\n"), callbacks));
      frag.append(bq);
      continue;
    }

    // Unordered list
    if (/^ {0,3}[-*+]\s+/.test(line)) {
      const ul = document.createElement("ul");
      ul.className = "md-list";
      while (i < lines.length && /^ {0,3}[-*+]\s+/.test(lines[i]!)) {
        const li = document.createElement("li");
        const itemText = lines[i]!.replace(/^ {0,3}[-*+]\s+/, "");
        appendInlineNodes(li, itemText, callbacks);
        ul.append(li);
        i += 1;
      }
      frag.append(ul);
      continue;
    }

    // Ordered list
    if (/^ {0,3}\d+[.)]\s+/.test(line)) {
      const ol = document.createElement("ol");
      ol.className = "md-list";
      while (i < lines.length && /^ {0,3}\d+[.)]\s+/.test(lines[i]!)) {
        const li = document.createElement("li");
        const itemText = lines[i]!.replace(/^ {0,3}\d+[.)]\s+/, "");
        appendInlineNodes(li, itemText, callbacks);
        ol.append(li);
        i += 1;
      }
      frag.append(ol);
      continue;
    }

    // Paragraph (join contiguous non-block lines)
    const paraLines: string[] = [trimmed];
    i += 1;
    while (i < lines.length && !isBlockStarter(lines[i]!, lines[i + 1])) {
      paraLines.push(lines[i]!.trim());
      i += 1;
    }
    const p = document.createElement("p");
    p.className = "md-p";
    appendInlineNodes(p, paraLines.join(" "), callbacks);
    frag.append(p);
  }

  return frag;
}
