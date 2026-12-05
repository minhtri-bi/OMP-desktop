export const EXTERNAL_URL_RE = /^https?:\/\//i;
export const FILE_URI_RE = /^file:/i;

export interface ScannedMarkdownLink {
  start: number;
  end: number;
  label: string;
  destination: string;
  angleBracketed: boolean;
}

export function unescapeMarkdownDestination(dest: string): string {
  // Preserve native Windows separators (e.g. `docs\(draft).md`). Only unescape Markdown
  // backslash-escaped parentheses when `\)` appears.
  if (!dest.includes("\\)")) {
    return dest;
  }
  return dest.replace(/\\([()])/g, "$1");
}

export function decodeMarkdownFileTargetOnce(target: string): string {
  // Leave file:// URI decoding to the main-process resolver (unwrapFileUriIfPresent)
  // so percent-encoding is never decoded twice.
  if (FILE_URI_RE.test(target) || !target.includes("%")) {
    return target;
  }
  try {
    return decodeURIComponent(target);
  } catch {
    return target;
  }
}

/**
 * Returns true if `text[start]` ('[') opens a valid `[label](` Markdown link on the same line.
 */
function startsMarkdownLinkAt(text: string, start: number, lineEndIdx: number): boolean {
  if (start >= lineEndIdx || text[start] !== "[") {
    return false;
  }
  let depth = 1;
  for (let j = start + 1; j < lineEndIdx; j += 1) {
    const ch = text[j]!;
    if (ch === "\\" && j + 1 < lineEndIdx) {
      j += 1;
      continue;
    }
    if (ch === "[") {
      depth += 1;
    } else if (ch === "]") {
      depth -= 1;
      if (depth === 0) {
        return j > start + 1 && j + 1 < lineEndIdx && text[j + 1] === "(";
      }
    }
  }
  return false;
}

/**
 * Parses optional whitespace + optional Markdown link title ("..." or '...') + optional whitespace + ')'.
 * Returns the index of the closing ')' or -1 if invalid.
 */
function parseOptionalTitleAndCloseParen(text: string, start: number): number {
  const len = text.length;
  let p = start;
  while (p < len && (text[p] === " " || text[p] === "\t")) {
    p += 1;
  }
  if (p < len && text[p] === ")") {
    return p;
  }
  if (p < len && (text[p] === '"' || text[p] === "'")) {
    const quote = text[p]!;
    p += 1;
    while (p < len) {
      const ch = text[p]!;
      if (ch === "\r" || ch === "\n") {
        return -1;
      }
      if (ch === "\\" && p + 1 < len) {
        p += 2;
        continue;
      }
      if (ch === quote) {
        p += 1;
        break;
      }
      p += 1;
    }
    while (p < len && (text[p] === " " || text[p] === "\t")) {
      p += 1;
    }
    if (p < len && text[p] === ")") {
      return p;
    }
  }
  return -1;
}

/**
 * Linear-time single-line Markdown link scanner that handles angle-bracketed destinations,
 * optional quoted titles, unquoted spaced local file paths, Windows separators before
 * parenthesized filenames (`docs\(draft).md`), and nested balanced parentheses.
 */
export function scanMarkdownLinks(text: string): ScannedMarkdownLink[] {
  const results: ScannedMarkdownLink[] = [];
  const len = text.length;
  let i = 0;

  while (i < len) {
    if (text[i] !== "[") {
      i += 1;
      continue;
    }
    // Skip image links ![alt](src)
    if (i > 0 && text[i - 1] === "!") {
      i += 1;
      continue;
    }

    // Find matching closing ']' on the same line (tracking nested '[' / ']')
    let labelEnd = -1;
    let bracketDepth = 1;
    for (let j = i + 1; j < len; j += 1) {
      const ch = text[j]!;
      if (ch === "\r" || ch === "\n") {
        break;
      }
      if (ch === "\\" && j + 1 < len) {
        j += 1;
        continue;
      }
      if (ch === "[") {
        bracketDepth += 1;
      } else if (ch === "]") {
        bracketDepth -= 1;
        if (bracketDepth === 0) {
          labelEnd = j;
          break;
        }
      }
    }

    if (labelEnd === -1 || labelEnd === i + 1 || text[labelEnd + 1] !== "(") {
      i += 1;
      continue;
    }

    const label = text.slice(i + 1, labelEnd);
    let pos = labelEnd + 2;
    while (pos < len && (text[pos] === " " || text[pos] === "\t")) {
      pos += 1;
    }

    let destination: string | null = null;
    let closeParenIdx = -1;
    let angleBracketed = false;

    if (pos < len && text[pos] === "<") {
      angleBracketed = true;
      const gtIdx = text.indexOf(">", pos + 1);
      if (gtIdx !== -1) {
        const inner = text.slice(pos + 1, gtIdx);
        if (!inner.includes("\r") && !inner.includes("\n")) {
          const tailEnd = parseOptionalTitleAndCloseParen(text, gtIdx + 1);
          if (tailEnd !== -1) {
            destination = inner;
            closeParenIdx = tailEnd;
          }
        }
      }
    } else {
      const destStart = pos;
      let parenDepth = 0;
      let seenWhitespace = false;
      const lineEndIdx = (() => {
        const lf = text.indexOf("\n", destStart);
        const cr = text.indexOf("\r", destStart);
        if (lf === -1) return cr === -1 ? len : cr;
        if (cr === -1) return lf;
        return Math.min(lf, cr);
      })();

      while (pos < lineEndIdx) {
        const ch = text[pos]!;
        // Handle Markdown-escaped closing paren `\)` at depth 0 when another `)` exists later on the line,
        // without consuming Windows path separators like `docs\(draft).md` before `(`.
        if (
          ch === "\\" &&
          pos + 1 < lineEndIdx &&
          text[pos + 1] === ")" &&
          parenDepth === 0 &&
          text.indexOf(")", pos + 2) !== -1 &&
          text.indexOf(")", pos + 2) < lineEndIdx
        ) {
          pos += 2;
          continue;
        }
        if (ch === "(") {
          parenDepth += 1;
          pos += 1;
          continue;
        }
        if (ch === ")") {
          if (parenDepth === 0) {
            destination = text.slice(destStart, pos);
            closeParenIdx = pos;
            break;
          }
          parenDepth -= 1;
          pos += 1;
          continue;
        }
        if ((ch === " " || ch === "\t") && parenDepth === 0) {
          const tailEnd = parseOptionalTitleAndCloseParen(text, pos);
          if (tailEnd !== -1) {
            destination = text.slice(destStart, pos);
            closeParenIdx = tailEnd;
            break;
          }
          // External web URLs never contain raw unencoded spaces; abort instead of swallowing prose
          const prefixSoFar = text.slice(destStart, pos);
          if (EXTERNAL_URL_RE.test(prefixSoFar)) {
            break;
          }
          seenWhitespace = true;
          pos += 1;
          continue;
        }
        if (
          ch === "[" &&
          seenWhitespace &&
          parenDepth === 0 &&
          startsMarkdownLinkAt(text, pos, lineEndIdx)
        ) {
          // Do not swallow a subsequent Markdown link on the same line inside prose,
          // while still allowing literal brackets in spaced filenames (e.g. `docs/Release [Draft].md`).
          break;
        }
        pos += 1;
      }
    }

    if (destination !== null && destination.trim().length > 0 && closeParenIdx !== -1) {
      results.push({
        start: i,
        end: closeParenIdx + 1,
        label,
        destination,
        angleBracketed,
      });
      i = closeParenIdx + 1;
    } else {
      i += 1;
    }
  }

  return results;
}
