export interface AnsiTextSegment {
  text: string;
  fgClass?: string;
  bold?: boolean;
  dim?: boolean;
}

const ANSI_OSC_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const ANSI_CSI_RE = /\x1b\[([0-9;?]*)([A-Za-z])/g;

const FG_CLASS_BY_CODE: Record<number, string> = {
  30: "term-fg-black",
  31: "term-fg-red",
  32: "term-fg-green",
  33: "term-fg-yellow",
  34: "term-fg-blue",
  35: "term-fg-magenta",
  36: "term-fg-cyan",
  37: "term-fg-white",
  90: "term-fg-bright-black",
  91: "term-fg-red",
  92: "term-fg-green",
  93: "term-fg-yellow",
  94: "term-fg-blue",
  95: "term-fg-magenta",
  96: "term-fg-cyan",
  97: "term-fg-white",
};

/**
 * Declaratively parses SGR ANSI color/style codes into text segments safe for `.textContent`
 * rendering while stripping OSC/non-SGR CSI control sequences.
 */
export function parseAnsiText(raw: string): AnsiTextSegment[] {
  if (!raw) {
    return [];
  }
  const withoutOsc = raw.replace(ANSI_OSC_RE, "");
  const segments: AnsiTextSegment[] = [];

  let fgClass: string | undefined;
  let bold = false;
  let dim = false;
  let lastIndex = 0;

  ANSI_CSI_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = ANSI_CSI_RE.exec(withoutOsc)) !== null) {
    if (match.index > lastIndex) {
      const text = withoutOsc.slice(lastIndex, match.index);
      if (text) {
        segments.push({ text, fgClass, bold: bold || undefined, dim: dim || undefined });
      }
    }
    lastIndex = match.index + match[0].length;

    const paramsStr = match[1] ?? "";
    const command = match[2] ?? "";
    if (command !== "m") {
      continue;
    }

    const codes = paramsStr
      ? paramsStr.split(";").map((part) => (part === "" ? 0 : Number.parseInt(part, 10)))
      : [0];

    for (const code of codes) {
      if (Number.isNaN(code)) continue;
      if (code === 0) {
        fgClass = undefined;
        bold = false;
        dim = false;
      } else if (code === 1) {
        bold = true;
      } else if (code === 2) {
        dim = true;
      } else if (code === 22) {
        bold = false;
        dim = false;
      } else if (code === 39) {
        fgClass = undefined;
      } else if (code in FG_CLASS_BY_CODE) {
        fgClass = FG_CLASS_BY_CODE[code];
      }
    }
  }

  if (lastIndex < withoutOsc.length) {
    const tail = withoutOsc.slice(lastIndex);
    if (tail) {
      segments.push({ text: tail, fgClass, bold: bold || undefined, dim: dim || undefined });
    }
  }

  return segments;
}
