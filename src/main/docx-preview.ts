import type { DocxBlock, DocxPreviewData } from "../shared/contracts";
import { decodeXmlEntities, SafeZipArchive, scanXmlElements } from "./zip-reader";

export const MAX_DOCX_BLOCKS = 1_000;
export const MAX_DOCX_TABLE_ROWS = 200;
export const MAX_DOCX_TABLE_COLS = 30;

function parseOrderedNumIds(numberingXml: string | null): Set<string> {
  const ordered = new Set<string>();
  if (!numberingXml) return ordered;
  const abstractOrdered = new Set<string>();

  for (const abs of scanXmlElements(numberingXml, ["abstractNum"])) {
    const absId = abs.attrs["w:abstractNumId"] ?? abs.attrs.abstractNumId;
    if (!absId) continue;
    const numFmt = scanXmlElements(abs.innerXml, ["numFmt"])[0];
    const val = (numFmt?.attrs["w:val"] ?? numFmt?.attrs.val ?? "").toLowerCase();
    if (val && val !== "bullet" && val !== "none") {
      abstractOrdered.add(absId);
    }
  }

  for (const num of scanXmlElements(numberingXml, ["num"])) {
    const numId = num.attrs["w:numId"] ?? num.attrs.numId;
    const absRef = scanXmlElements(num.innerXml, ["abstractNumId"])[0];
    const absVal = absRef?.attrs["w:val"] ?? absRef?.attrs.val;
    if (numId && absVal && abstractOrdered.has(absVal)) {
      ordered.add(numId);
    }
  }
  return ordered;
}

function extractWordParagraphText(pInnerXml: string): string {
  const tokens = scanXmlElements(pInnerXml, ["t", "tab", "br", "cr"]);
  let out = "";
  for (const tok of tokens) {
    if (tok.tag === "t") {
      out += decodeXmlEntities(tok.innerXml);
    } else if (tok.tag === "tab") {
      out += "\t";
    } else {
      out += "\n";
    }
  }
  return out;
}

function detectHeadingLevel(styleVal: string): (1 | 2 | 3 | 4 | 5 | 6) | null {
  const lower = styleVal.trim().toLowerCase();
  if (lower === "title") return 1;
  if (lower === "subtitle") return 2;
  const match = /^heading\s*([1-6])$/i.exec(lower);
  if (match) {
    return Number.parseInt(match[1]!, 10) as 1 | 2 | 3 | 4 | 5 | 6;
  }
  return null;
}

export function parseDocxBuffer(
  buf: Buffer,
  canonicalPath: string,
  displayPath: string,
): DocxPreviewData {
  const archive = new SafeZipArchive(buf);
  const documentXml = archive.readEntryText("word/document.xml");
  if (!documentXml) {
    throw new Error("DOCX archive is missing word/document.xml.");
  }
  const orderedNumIds = parseOrderedNumIds(archive.readEntryText("word/numbering.xml"));
  const bodyNode = scanXmlElements(documentXml, ["body"])[0];
  const bodyXml = bodyNode ? bodyNode.innerXml : documentXml;
  const topNodes = scanXmlElements(bodyXml, ["p", "tbl"]);

  const blocks: DocxBlock[] = [];
  let truncated = false;

  for (const node of topNodes) {
    if (blocks.length >= MAX_DOCX_BLOCKS) {
      truncated = true;
      break;
    }

    if (node.tag === "tbl") {
      const rowNodes = scanXmlElements(node.innerXml, ["tr"]).slice(0, MAX_DOCX_TABLE_ROWS);
      const rows: string[][] = [];
      for (const tr of rowNodes) {
        const cellNodes = scanXmlElements(tr.innerXml, ["tc"]).slice(0, MAX_DOCX_TABLE_COLS);
        const cells = cellNodes.map((tc) => {
          const paras = scanXmlElements(tc.innerXml, ["p"]);
          return paras
            .map((p) => extractWordParagraphText(p.innerXml).trim())
            .filter(Boolean)
            .join("\n");
        });
        if (cells.length > 0) rows.push(cells);
      }
      if (rows.length > 0) {
        blocks.push({ kind: "table", rows });
      }
      continue;
    }

    const text = extractWordParagraphText(node.innerXml).trim();
    if (!text) continue;

    const pPr = scanXmlElements(node.innerXml, ["pPr"])[0];
    const pStyle = pPr ? scanXmlElements(pPr.innerXml, ["pStyle"])[0] : undefined;
    const styleVal = pStyle?.attrs["w:val"] ?? pStyle?.attrs.val ?? "";
    const headingLevel = detectHeadingLevel(styleVal);

    if (headingLevel) {
      blocks.push({ kind: "heading", level: headingLevel, text });
      continue;
    }

    const numPr = pPr ? scanXmlElements(pPr.innerXml, ["numPr"])[0] : undefined;
    if (numPr) {
      const numIdNode = scanXmlElements(numPr.innerXml, ["numId"])[0];
      const numId = numIdNode?.attrs["w:val"] ?? numIdNode?.attrs.val ?? "";
      blocks.push({ kind: "list-item", text, ordered: orderedNumIds.has(numId) });
      continue;
    }

    blocks.push({ kind: "paragraph", text });
  }

  return {
    kind: "docx",
    canonicalPath,
    displayPath,
    blocks,
    truncated,
    byteLength: buf.length,
  };
}
