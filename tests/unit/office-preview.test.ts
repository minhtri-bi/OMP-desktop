import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import {
  detectBinaryBuffer,
  MAX_SPREADSHEET_COLS,
  MAX_SPREADSHEET_ROWS,
  parseDelimitedText,
  parseDocxBuffer,
  parseXlsxBuffer,
  readPreviewAssetFile,
} from "../../src/main/office-preview";
import { decodeXmlEntities, SafeZipArchive } from "../../src/main/zip-reader";

interface TestZipEntry {
  name: string;
  data: Buffer | string;
  compress?: boolean;
  spoofUncompressedSize?: number;
}

/**
 * Minimal pure-Node ZIP builder for deterministic OOXML/security tests.
 */
function buildTestZip(entries: readonly TestZipEntry[]): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, "utf8");
    const rawBuf = typeof entry.data === "string" ? Buffer.from(entry.data, "utf8") : entry.data;
    const compress = entry.compress ?? true;
    const method = compress ? 8 : 0;
    const payload = compress ? zlib.deflateRawSync(rawBuf) : rawBuf;
    const declaredUncompressed = entry.spoofUncompressedSize ?? rawBuf.length;

    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(0, 14); // crc unused by our reader
    local.writeUInt32LE(payload.length, 18);
    local.writeUInt32LE(declaredUncompressed, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    nameBuf.copy(local, 30);

    localParts.push(local, payload);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0, 14);
    central.writeUInt32LE(0, 16);
    central.writeUInt32LE(payload.length, 20);
    central.writeUInt32LE(declaredUncompressed, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);
    centralParts.push(central);

    offset += local.length + payload.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDir, eocd]);
}

const tempDirs: string[] = [];
function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-office-preview-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d && fs.existsSync(d)) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  }
});

describe("office-preview & zip-reader", () => {
  it("detects binary files via NUL bytes, magic headers, and control-byte ratios without false positives on UTF-8 Vietnamese/emoji text", () => {
    expect(detectBinaryBuffer(Buffer.from("Hello world!\nexport const x = 1;\n", "utf8"))).toBe(false);
    expect(detectBinaryBuffer(Buffer.from("Xin chào Việt Nam! 🚀 Tiếng Việt có dấu\n", "utf8"))).toBe(false);
    expect(detectBinaryBuffer(Buffer.alloc(0))).toBe(false);

    expect(detectBinaryBuffer(Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00]))).toBe(true); // PK\x03\x04
    expect(detectBinaryBuffer(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe(true); // PNG
    expect(detectBinaryBuffer(Buffer.from("abc\0def", "utf8"))).toBe(true); // NUL byte
    expect(detectBinaryBuffer(Buffer.from([0x01, 0x02, 0x03, 0x04, 0x05, 0x41]))).toBe(true); // control bytes
  });

  it("decodes XML entities once without double-unescaping", () => {
    expect(decodeXmlEntities("A &amp; B &lt;tag&gt; &quot;hi&quot; &apos;ok&apos; &#65; &#x42;")).toBe(
      `A & B <tag> "hi" 'ok' A B`,
    );
    expect(decodeXmlEntities("&amp;lt;script&amp;gt;")).toBe("&lt;script&gt;");
  });

  it("parses RFC 4180 CSV and TSV with quotes, escaped quotes, embedded newlines, BOM, and truncation caps", () => {
    const csv = `\uFEFFName,Notes,Amount\r\n"Alice ""A""","Line1\nLine2",1200\r\nBob,"Simple, value",350\r\n`;
    const parsed = parseDelimitedText(csv, ",", "budget.csv");
    expect(parsed.name).toBe("budget.csv");
    expect(parsed.totalRows).toBe(3);
    expect(parsed.totalCols).toBe(3);
    expect(parsed.truncatedRows).toBe(false);
    expect(parsed.truncatedCols).toBe(false);
    expect(parsed.rows[0]).toEqual(["Name", "Notes", "Amount"]);
    expect(parsed.rows[1]).toEqual(['Alice "A"', "Line1\nLine2", "1200"]);
    expect(parsed.rows[2]).toEqual(["Bob", "Simple, value", "350"]);

    const tsv = "ColA\tColB\nval1\tval2\n";
    const parsedTsv = parseDelimitedText(tsv, "\t", "data.tsv");
    expect(parsedTsv.rows).toEqual([
      ["ColA", "ColB"],
      ["val1", "val2"],
    ]);

    // Verify row & column caps
    const bigHeader = Array.from({ length: MAX_SPREADSHEET_COLS + 5 }, (_, i) => `C${i + 1}`).join(",");
    const bigLines = [bigHeader];
    for (let r = 0; r < MAX_SPREADSHEET_ROWS + 12; r += 1) {
      bigLines.push(Array.from({ length: MAX_SPREADSHEET_COLS + 5 }, (_, i) => `r${r}c${i}`).join(","));
    }
    const capped = parseDelimitedText(bigLines.join("\n"), ",", "big.csv");
    expect(capped.truncatedRows).toBe(true);
    expect(capped.truncatedCols).toBe(true);
    expect(capped.rows.length).toBe(MAX_SPREADSHEET_ROWS);
    expect(capped.rows[0]?.length).toBe(MAX_SPREADSHEET_COLS);
    expect(capped.totalRows).toBe(MAX_SPREADSHEET_ROWS + 13);
    expect(capped.totalCols).toBe(MAX_SPREADSHEET_COLS + 5);
  });

  it("parses multi-sheet OOXML .xlsx with shared strings, inline strings, booleans, formulas, and sparse cells", () => {
    const xlsxBuf = buildTestZip([
      {
        name: "xl/workbook.xml",
        data: `<?xml version="1.0" encoding="UTF-8"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets>
    <sheet name="Summary" sheetId="1" r:id="rId1"/>
    <sheet name="Details" sheetId="2" r:id="rId2"/>
  </sheets>
</workbook>`,
      },
      {
        name: "xl/_rels/workbook.xml.rels",
        data: `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Target="worksheets/sheet1.xml"/>
  <Relationship Id="rId2" Target="/xl/worksheets/sheet2.xml"/>
</Relationships>`,
      },
      {
        name: "xl/sharedStrings.xml",
        data: `<?xml version="1.0" encoding="UTF-8"?>
<sst>
  <si><t>Product</t></si>
  <si><r><t>Revenue </t></r><r><t>&amp; Tax</t></r><rPh><t>IGNORED</t></rPh></si>
  <si><t>Widget</t></si>
</sst>`,
      },
      {
        name: "xl/worksheets/sheet1.xml",
        data: `<?xml version="1.0" encoding="UTF-8"?>
<worksheet><sheetData>
  <row r="1">
    <c r="A1" t="s"><v>0</v></c>
    <c r="B1" t="s"><v>1</v></c>
    <c r="C1" t="inlineStr"><is><t>Active</t></is></c>
  </row>
  <row r="2">
    <c r="A2" t="s"><v>2</v></c>
    <c r="B2"><v>4200</v></c>
    <c r="C2" t="b"><v>1</v></c>
  </row>
  <row r="3">
    <c r="A3" t="str"><v>FormulaRow</v></c>
    <c r="B3"><f>SUM(B2:B2)</f></c>
  </row>
</sheetData></worksheet>`,
      },
      {
        name: "xl/worksheets/sheet2.xml",
        data: `<?xml version="1.0" encoding="UTF-8"?>
<worksheet><sheetData>
  <row r="1"><c r="A1" t="inlineStr"><is><t>Note</t></is></c><c r="C1" t="inlineStr"><is><t>SparseC1</t></is></c></row>
</sheetData></worksheet>`,
      },
    ]);

    const parsed = parseXlsxBuffer(xlsxBuf, "/ws/report.xlsx", "report.xlsx");
    expect(parsed.kind).toBe("spreadsheet");
    expect(parsed.format).toBe("xlsx");
    expect(parsed.sheets).toHaveLength(2);
    expect(parsed.sheets[0]?.name).toBe("Summary");
    expect(parsed.sheets[0]?.rows).toEqual([
      ["Product", "Revenue & Tax", "Active"],
      ["Widget", "4200", "TRUE"],
      ["FormulaRow", "=SUM(B2:B2)", ""],
    ]);
    expect(parsed.sheets[1]?.name).toBe("Details");
    expect(parsed.sheets[1]?.rows).toEqual([["Note", "", "SparseC1"]]);
  });

  it("parses .docx headings, paragraphs, ordered/bulleted lists, and tables without duplicating table paragraphs", () => {
    const docxBuf = buildTestZip([
      {
        name: "word/numbering.xml",
        data: `<?xml version="1.0" encoding="UTF-8"?>
<w:numbering xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:abstractNum w:abstractNumId="1"><w:lvl w:ilvl="0"><w:numFmt w:val="bullet"/></w:lvl></w:abstractNum>
  <w:abstractNum w:abstractNumId="2"><w:lvl w:ilvl="0"><w:numFmt w:val="decimal"/></w:lvl></w:abstractNum>
  <w:num w:numId="10"><w:abstractNumId w:val="1"/></w:num>
  <w:num w:numId="20"><w:abstractNumId w:val="2"/></w:num>
</w:numbering>`,
      },
      {
        name: "word/document.xml",
        data: `<?xml version="1.0" encoding="UTF-8"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Quarterly Brief</w:t></w:r></w:p>
    <w:p><w:r><w:t>Hello </w:t></w:r><w:r><w:t>&amp; Welcome</w:t></w:r></w:p>
    <w:p><w:pPr><w:numPr><w:numId w:val="10"/></w:numPr></w:pPr><w:r><w:t>Bullet item</w:t></w:r></w:p>
    <w:p><w:pPr><w:numPr><w:numId w:val="20"/></w:numPr></w:pPr><w:r><w:t>Numbered step</w:t></w:r></w:p>
    <w:tbl>
      <w:tr>
        <w:tc><w:p><w:r><w:t>Metric</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>Score</w:t></w:r></w:p></w:tc>
      </w:tr>
      <w:tr>
        <w:tc><w:p><w:r><w:t>Latency</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>12ms</w:t></w:r></w:p></w:tc>
      </w:tr>
    </w:tbl>
  </w:body>
</w:document>`,
      },
    ]);

    const parsed = parseDocxBuffer(docxBuf, "/ws/brief.docx", "brief.docx");
    expect(parsed.kind).toBe("docx");
    expect(parsed.truncated).toBe(false);
    expect(parsed.blocks).toEqual([
      { kind: "heading", level: 1, text: "Quarterly Brief" },
      { kind: "paragraph", text: "Hello & Welcome" },
      { kind: "list-item", text: "Bullet item", ordered: false },
      { kind: "list-item", text: "Numbered step", ordered: true },
      {
        kind: "table",
        rows: [
          ["Metric", "Score"],
          ["Latency", "12ms"],
        ],
      },
    ]);
  });

  it("blocks decompression bombs even when central-directory uncompressedSize is spoofed", () => {
    const compressiblePayload = Buffer.alloc(2 * 1024 * 1024, 0x41); // 2 MB of 'A' -> compresses to ~2 KB
    const bombZip = buildTestZip([
      {
        name: "word/document.xml",
        data: compressiblePayload,
        compress: true,
        spoofUncompressedSize: 128, // lie in ZIP header!
      },
    ]);

    const archive = new SafeZipArchive(bombZip, {
      maxEntryBytes: 64 * 1024,
      maxTotalBytes: 64 * 1024,
    });
    expect(() => archive.readEntryText("word/document.xml")).toThrow(/decompression cap|ZIP bomb/i);
  });

  it("rejects traversal entry names and reads valid image assets with exact MIME types", () => {
    const traversalZip = buildTestZip([
      { name: "../evil.xml", data: "nope" },
      { name: "ok.txt", data: "safe", compress: false },
    ]);
    const archive = new SafeZipArchive(traversalZip);
    expect(archive.listEntryNames()).toEqual(["ok.txt"]);
    expect(archive.readEntryText("ok.txt")).toBe("safe");

    const dir = makeTempDir();
    const pngPath = path.join(dir, "sample.png");
    const pngBytes = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
      "base64",
    );
    fs.writeFileSync(pngPath, pngBytes);
    const asset = readPreviewAssetFile(pngPath, "sample.png");
    expect(asset.kind).toBe("image");
    if (asset.kind === "image") {
      expect(asset.mimeType).toBe("image/png");
      expect(asset.byteLength).toBe(pngBytes.length);
      expect(Buffer.from(asset.bytes).equals(pngBytes)).toBe(true);
    }
  });
});
