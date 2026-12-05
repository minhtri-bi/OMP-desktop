import fs from "node:fs";
import path from "node:path";
import type {
  ImagePreviewData,
  PreviewAssetPayload,
  SpreadsheetPreviewData,
  SpreadsheetSheetData,
} from "../shared/contracts";
import { parseDocxBuffer } from "./docx-preview";
import { decodeXmlEntities, SafeZipArchive, scanXmlElements } from "./zip-reader";

export { MAX_DOCX_BLOCKS, MAX_DOCX_TABLE_COLS, MAX_DOCX_TABLE_ROWS, parseDocxBuffer } from "./docx-preview";

export const MAX_IMAGE_BYTES = 25 * 1024 * 1024;
export const MAX_OFFICE_BYTES = 25 * 1024 * 1024;
export const MAX_SPREADSHEET_ROWS = 500;
export const MAX_SPREADSHEET_COLS = 50;
export const MAX_SPREADSHEET_SHEETS = 20;

const IMAGE_MIME_MAP: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".bmp": "image/bmp",
  ".ico": "image/x-icon",
  ".svg": "image/svg+xml",
};

export function imageMimeTypeForPath(filePath: string): string | null {
  const ext = path.extname(filePath).toLowerCase();
  return IMAGE_MIME_MAP[ext] ?? null;
}

const BINARY_MAGIC_PREFIXES: ReadonlyArray<readonly number[]> = [
  [0x50, 0x4b, 0x03, 0x04], // ZIP / OOXML / JAR
  [0x50, 0x4b, 0x05, 0x06], // Empty ZIP
  [0x50, 0x4b, 0x07, 0x08], // Spanned ZIP
  [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], // PNG
  [0xff, 0xd8, 0xff], // JPEG
  [0x47, 0x49, 0x46, 0x38, 0x37, 0x61], // GIF87a
  [0x47, 0x49, 0x46, 0x38, 0x39, 0x61], // GIF89a
  [0x25, 0x50, 0x44, 0x46, 0x2d], // %PDF-
  [0x7f, 0x45, 0x4c, 0x46], // ELF
  [0x1f, 0x8b], // GZIP
  [0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c], // 7z
  [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1], // OLE2 (legacy doc/xls/ppt)
  [0x00, 0x61, 0x73, 0x6d], // WASM
];

function startsWithBytes(buf: Buffer, prefix: readonly number[]): boolean {
  if (buf.length < prefix.length) return false;
  for (let i = 0; i < prefix.length; i += 1) {
    if (buf[i] !== prefix[i]) return false;
  }
  return true;
}

export function detectBinaryBuffer(buf: Buffer): boolean {
  const sampleLen = Math.min(buf.length, 8_192);
  if (sampleLen === 0) return false;

  for (const magic of BINARY_MAGIC_PREFIXES) {
    if (startsWithBytes(buf, magic)) return true;
  }

  let controlCount = 0;
  for (let i = 0; i < sampleLen; i += 1) {
    const byte = buf[i]!;
    if (byte === 0x00) {
      return true;
    }
    if (byte < 0x09 || (byte > 0x0d && byte < 0x20)) {
      controlCount += 1;
    }
  }
  return controlCount / sampleLen > 0.3;
}

export function parseDelimitedText(
  rawText: string,
  delimiter: "," | "\t",
  sheetName: string,
): SpreadsheetSheetData {
  const text = rawText.charCodeAt(0) === 0xfeff ? rawText.slice(1) : rawText;
  const rows: string[][] = [];
  let totalRows = 0;
  let totalCols = 0;
  let truncatedRows = false;
  let truncatedCols = false;

  let curRow: string[] = [];
  let curField = "";
  let inQuotes = false;
  let i = 0;

  const commitRow = (): void => {
    totalRows += 1;
    if (curRow.length > totalCols) totalCols = curRow.length;
    if (curRow.length > MAX_SPREADSHEET_COLS) truncatedCols = true;
    if (rows.length < MAX_SPREADSHEET_ROWS) {
      rows.push(curRow.slice(0, MAX_SPREADSHEET_COLS));
    } else {
      truncatedRows = true;
    }
    curRow = [];
  };

  while (i < text.length) {
    const ch = text[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          curField += '"';
          i += 2;
        } else {
          inQuotes = false;
          i += 1;
        }
      } else {
        curField += ch;
        i += 1;
      }
      continue;
    }

    if (ch === '"' && curField.length === 0) {
      inQuotes = true;
      i += 1;
    } else if (ch === delimiter) {
      curRow.push(curField);
      curField = "";
      i += 1;
    } else if (ch === "\r" || ch === "\n") {
      curRow.push(curField);
      curField = "";
      commitRow();
      if (ch === "\r" && text[i + 1] === "\n") {
        i += 2;
      } else {
        i += 1;
      }
    } else {
      curField += ch;
      i += 1;
    }
  }

  if (curField.length > 0 || curRow.length > 0) {
    curRow.push(curField);
    commitRow();
  }

  const colCount = Math.min(totalCols, MAX_SPREADSHEET_COLS);
  for (const row of rows) {
    while (row.length < colCount) row.push("");
  }

  return {
    name: sheetName,
    rows,
    totalRows,
    totalCols,
    truncatedRows,
    truncatedCols,
  };
}

function columnLettersToIndex(letters: string): number {
  let idx = 0;
  for (let i = 0; i < letters.length; i += 1) {
    const code = letters.charCodeAt(i);
    if (code >= 65 && code <= 90) {
      idx = idx * 26 + (code - 64);
    } else if (code >= 97 && code <= 122) {
      idx = idx * 26 + (code - 96);
    }
  }
  return Math.max(0, idx - 1);
}

function extractInlineTextRuns(xml: string): string {
  const withoutPhonetic = xml.replace(/<(?:\w+:)?rPh\b[\s\S]*?<\/(?:\w+:)?rPh>/g, "");
  const runs = scanXmlElements(withoutPhonetic, ["t"]);
  return runs.map((node) => decodeXmlEntities(node.innerXml)).join("");
}

function parseSharedStringsXml(xml: string | null): string[] {
  if (!xml) return [];
  const items = scanXmlElements(xml, ["si"]);
  return items.map((si) => extractInlineTextRuns(si.innerXml));
}

function resolveWorkbookSheetTargets(archive: SafeZipArchive): Array<{ name: string; path: string }> {
  const relsXml = archive.readEntryText("xl/_rels/workbook.xml.rels");
  const relMap = new Map<string, string>();
  if (relsXml) {
    for (const rel of scanXmlElements(relsXml, ["Relationship"])) {
      const id = rel.attrs.Id;
      const target = rel.attrs.Target;
      if (id && target) {
        const clean = target.replace(/\\/g, "/");
        const resolved = clean.startsWith("/")
          ? clean.replace(/^\/+/, "")
          : path.posix.normalize(path.posix.join("xl", clean));
        relMap.set(id, resolved);
      }
    }
  }

  const workbookXml = archive.readEntryText("xl/workbook.xml");
  const sheets: Array<{ name: string; path: string }> = [];
  if (workbookXml) {
    let fallbackIndex = 1;
    for (const sh of scanXmlElements(workbookXml, ["sheet"])) {
      if (sheets.length >= MAX_SPREADSHEET_SHEETS) break;
      const name = sh.attrs.name || `Sheet${fallbackIndex}`;
      const rId = sh.attrs["r:id"] ?? sh.attrs.id ?? "";
      const targetPath = relMap.get(rId) ?? `xl/worksheets/sheet${fallbackIndex}.xml`;
      if (archive.hasEntry(targetPath)) {
        sheets.push({ name, path: targetPath });
      }
      fallbackIndex += 1;
    }
  }

  if (sheets.length > 0) return sheets;

  return archive
    .listEntryNames()
    .filter((name) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(name))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
    .slice(0, MAX_SPREADSHEET_SHEETS)
    .map((entryPath, idx) => ({ name: `Sheet${idx + 1}`, path: entryPath }));
}

function parseWorksheetXml(
  xml: string,
  sheetName: string,
  sharedStrings: readonly string[],
): SpreadsheetSheetData {
  const rowNodes = scanXmlElements(xml, ["row"]);
  const rows: string[][] = [];
  let totalRows = 0;
  let totalCols = 0;
  let truncatedRows = false;
  let truncatedCols = false;

  for (let rowIdx = 0; rowIdx < rowNodes.length; rowIdx += 1) {
    const rowNode = rowNodes[rowIdx]!;
    const explicitRowNum = Number.parseInt(rowNode.attrs.r ?? "", 10);
    const effectiveRowNum =
      Number.isSafeInteger(explicitRowNum) && explicitRowNum >= 1 ? explicitRowNum : rowIdx + 1;
    totalRows = Math.max(totalRows, effectiveRowNum);

    const cellNodes = scanXmlElements(rowNode.innerXml, ["c"]);
    const cellValues = new Map<number, string>();
    let seqCol = 0;

    for (const cell of cellNodes) {
      const refMatch = /^([A-Za-z]+)\d+$/.exec(cell.attrs.r ?? "");
      const colIdx = refMatch ? columnLettersToIndex(refMatch[1]!) : seqCol;
      seqCol = colIdx + 1;
      if (colIdx + 1 > totalCols) totalCols = colIdx + 1;
      if (colIdx >= MAX_SPREADSHEET_COLS) {
        truncatedCols = true;
        continue;
      }

      const cellType = cell.attrs.t ?? "";
      let value = "";
      if (cellType === "inlineStr") {
        value = extractInlineTextRuns(cell.innerXml);
      } else {
        const vNode = scanXmlElements(cell.innerXml, ["v"])[0];
        const rawVal = vNode ? decodeXmlEntities(vNode.innerXml) : "";
        if (cellType === "s") {
          const ssIdx = Number.parseInt(rawVal, 10);
          value = Number.isInteger(ssIdx) && ssIdx >= 0 ? (sharedStrings[ssIdx] ?? "") : "";
        } else if (cellType === "b") {
          value = rawVal === "1" ? "TRUE" : rawVal === "0" ? "FALSE" : rawVal;
        } else if (rawVal) {
          value = rawVal;
        } else {
          const fNode = scanXmlElements(cell.innerXml, ["f"])[0];
          if (fNode && fNode.innerXml.trim()) {
            value = `=${decodeXmlEntities(fNode.innerXml.trim())}`;
          }
        }
      }
      cellValues.set(colIdx, value);
    }

    if (effectiveRowNum > MAX_SPREADSHEET_ROWS) {
      truncatedRows = true;
      continue;
    }

    while (rows.length < effectiveRowNum - 1) {
      rows.push([]);
    }
    const maxColInRow = Math.min(totalCols, MAX_SPREADSHEET_COLS);
    const builtRow: string[] = [];
    for (let c = 0; c < maxColInRow; c += 1) {
      builtRow.push(cellValues.get(c) ?? "");
    }
    rows[effectiveRowNum - 1] = builtRow;
  }

  const normalizedCols = Math.min(totalCols, MAX_SPREADSHEET_COLS);
  for (let r = 0; r < rows.length; r += 1) {
    const row = rows[r] ?? [];
    while (row.length < normalizedCols) row.push("");
    rows[r] = row;
  }

  return {
    name: sheetName,
    rows,
    totalRows,
    totalCols,
    truncatedRows,
    truncatedCols,
  };
}

export function parseXlsxBuffer(
  buf: Buffer,
  canonicalPath: string,
  displayPath: string,
): SpreadsheetPreviewData {
  const archive = new SafeZipArchive(buf);
  const sharedStrings = parseSharedStringsXml(archive.readEntryText("xl/sharedStrings.xml"));
  const targets = resolveWorkbookSheetTargets(archive);
  if (targets.length === 0) {
    throw new Error("Workbook does not contain any readable worksheets.");
  }

  const sheets: SpreadsheetSheetData[] = [];
  for (const target of targets) {
    const sheetXml = archive.readEntryText(target.path);
    if (!sheetXml) continue;
    sheets.push(parseWorksheetXml(sheetXml, target.name, sharedStrings));
  }

  if (sheets.length === 0) {
    throw new Error("Workbook worksheets could not be read.");
  }

  return {
    kind: "spreadsheet",
    canonicalPath,
    displayPath,
    format: "xlsx",
    sheets,
    byteLength: buf.length,
  };
}

export function readPreviewAssetFile(safePath: string, displayPath: string): PreviewAssetPayload {
  const stat = fs.statSync(safePath);
  const ext = path.extname(safePath).toLowerCase();

  const imageMime = imageMimeTypeForPath(safePath);
  if (imageMime) {
    if (stat.size > MAX_IMAGE_BYTES) {
      throw new Error("Image exceeds maximum preview size limit (25 MB).");
    }
    const buf = fs.readFileSync(safePath);
    const result: ImagePreviewData = {
      kind: "image",
      canonicalPath: safePath,
      displayPath,
      mimeType: imageMime,
      bytes: new Uint8Array(buf),
      byteLength: stat.size,
    };
    return result;
  }

  if (ext === ".csv" || ext === ".tsv") {
    if (stat.size > MAX_OFFICE_BYTES) {
      throw new Error("Spreadsheet exceeds maximum preview size limit (25 MB).");
    }
    const buf = fs.readFileSync(safePath);
    const delimiter = ext === ".tsv" ? "\t" : ",";
    const sheet = parseDelimitedText(buf.toString("utf8"), delimiter, path.basename(displayPath));
    return {
      kind: "spreadsheet",
      canonicalPath: safePath,
      displayPath,
      format: ext === ".tsv" ? "tsv" : "csv",
      sheets: [sheet],
      byteLength: stat.size,
    };
  }

  if (ext === ".xlsx") {
    if (stat.size > MAX_OFFICE_BYTES) {
      throw new Error("Workbook exceeds maximum preview size limit (25 MB).");
    }
    return parseXlsxBuffer(fs.readFileSync(safePath), safePath, displayPath);
  }

  if (ext === ".docx") {
    if (stat.size > MAX_OFFICE_BYTES) {
      throw new Error("Document exceeds maximum preview size limit (25 MB).");
    }
    return parseDocxBuffer(fs.readFileSync(safePath), safePath, displayPath);
  }

  throw new Error(`Unsupported rich preview file extension: ${ext || "(none)"}`);
}
