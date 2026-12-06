import type { ChatWorkspaceBinding } from "./contracts";

export interface SourceFileContent {
  canonicalPath: string;
  displayPath: string;
  language: string;
  content: string;
  lineCount: number;
  truncated: boolean;
  isBinary?: boolean;
  byteLength?: number;
  mtimeMs?: number;
  contentHash?: string;
}

export interface ImagePreviewData {
  kind: "image";
  canonicalPath: string;
  displayPath: string;
  mimeType: string;
  bytes: Uint8Array;
  byteLength: number;
}

export interface SpreadsheetSheetData {
  name: string;
  rows: string[][];
  totalRows: number;
  totalCols: number;
  truncatedRows: boolean;
  truncatedCols: boolean;
}

export interface SpreadsheetPreviewData {
  kind: "spreadsheet";
  canonicalPath: string;
  displayPath: string;
  format: "xlsx" | "csv" | "tsv";
  sheets: SpreadsheetSheetData[];
  byteLength: number;
  warning?: string;
}

export type DocxBlock =
  | { kind: "heading"; level: 1 | 2 | 3 | 4 | 5 | 6; text: string }
  | { kind: "paragraph"; text: string }
  | { kind: "list-item"; text: string; ordered: boolean }
  | { kind: "table"; rows: string[][] };

export interface DocxPreviewData {
  kind: "docx";
  canonicalPath: string;
  displayPath: string;
  blocks: DocxBlock[];
  truncated: boolean;
  byteLength: number;
  warning?: string;
}

export type PreviewAssetPayload = ImagePreviewData | SpreadsheetPreviewData | DocxPreviewData;

export interface WriteSourceFileRequest {
  canonicalPath: string;
  owningBinding: ChatWorkspaceBinding;
  content: string;
  expectedMtimeMs?: number;
  expectedContentHash?: string;
  forceOverwrite?: boolean;
}

export type WriteSourceFileErrorCode =
  | "CONFLICT"
  | "OUT_OF_WORKSPACE"
  | "UNSAFE_PATH_SYNTAX"
  | "STANDALONE_READ_ONLY"
  | "FILE_TOO_LARGE"
  | "MISSING_FILE"
  | "WRITE_FAILED";

export type WriteSourceFileResult =
  | {
      ok: true;
      canonicalPath: string;
      mtimeMs: number;
      contentHash: string;
      lineCount: number;
    }
  | {
      ok: false;
      code: WriteSourceFileErrorCode;
      message: string;
      diskMtimeMs?: number;
      diskContentHash?: string;
    };

export interface PreviewBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}
