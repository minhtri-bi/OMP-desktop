import zlib from "node:zlib";

export const MAX_ZIP_ENTRIES = 2_000;
export const MAX_ENTRY_UNCOMPRESSED_BYTES = 16 * 1024 * 1024;
export const MAX_TOTAL_UNCOMPRESSED_BYTES = 32 * 1024 * 1024;

const SIG_EOCD = 0x06054b50;
const SIG_CENTRAL_DIR = 0x02014b50;
const SIG_LOCAL_HEADER = 0x04034b50;
const ZIP64_SENTINEL_32 = 0xffffffff;
const ZIP64_SENTINEL_16 = 0xffff;

export interface ZipEntryMeta {
  name: string;
  compressionMethod: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
}

export interface SafeZipLimits {
  maxEntries?: number;
  maxEntryBytes?: number;
  maxTotalBytes?: number;
}

function normalizeZipEntryName(rawName: string): string | null {
  if (!rawName || rawName.includes("\0")) return null;
  const normalized = rawName.replace(/\\/g, "/").replace(/^\/+/, "");
  if (!normalized) return null;
  const segments = normalized.split("/");
  if (segments.some((seg) => seg === "..")) {
    return null;
  }
  return normalized;
}

function findEocdOffset(buf: Buffer): number {
  const minOffset = Math.max(0, buf.length - 65_557);
  for (let i = buf.length - 22; i >= minOffset; i -= 1) {
    if (buf.readUInt32LE(i) === SIG_EOCD) {
      const commentLen = buf.readUInt16LE(i + 20);
      if (i + 22 + commentLen === buf.length) {
        return i;
      }
    }
  }
  return -1;
}

export class SafeZipArchive {
  private readonly entriesByExact = new Map<string, ZipEntryMeta>();
  private readonly entriesByLower = new Map<string, ZipEntryMeta>();
  private readonly maxEntryBytes: number;
  private readonly maxTotalBytes: number;
  private totalDecompressedBytes = 0;

  constructor(
    private readonly buf: Buffer,
    limits: SafeZipLimits = {},
  ) {
    const maxEntries = limits.maxEntries ?? MAX_ZIP_ENTRIES;
    this.maxEntryBytes = limits.maxEntryBytes ?? MAX_ENTRY_UNCOMPRESSED_BYTES;
    this.maxTotalBytes = limits.maxTotalBytes ?? MAX_TOTAL_UNCOMPRESSED_BYTES;

    if (buf.length < 22) {
      throw new Error("Invalid ZIP archive: file is too small.");
    }
    const eocdOffset = findEocdOffset(buf);
    if (eocdOffset === -1) {
      throw new Error("Invalid ZIP archive: end of central directory record not found.");
    }

    const totalEntries = buf.readUInt16LE(eocdOffset + 10);
    const cdSize = buf.readUInt32LE(eocdOffset + 12);
    const cdOffset = buf.readUInt32LE(eocdOffset + 16);

    if (
      totalEntries === ZIP64_SENTINEL_16 ||
      cdSize === ZIP64_SENTINEL_32 ||
      cdOffset === ZIP64_SENTINEL_32
    ) {
      throw new Error("Unsupported ZIP64 archive.");
    }
    if (totalEntries > maxEntries) {
      throw new Error(`ZIP archive exceeds maximum entry limit (${maxEntries}).`);
    }
    if (cdOffset + cdSize > eocdOffset) {
      throw new Error("Invalid ZIP archive: central directory bounds are corrupted.");
    }

    let cursor = cdOffset;
    const cdEnd = cdOffset + cdSize;
    for (let idx = 0; idx < totalEntries; idx += 1) {
      if (cursor + 46 > cdEnd) {
        throw new Error("Invalid ZIP archive: truncated central directory entry.");
      }
      if (buf.readUInt32LE(cursor) !== SIG_CENTRAL_DIR) {
        throw new Error("Invalid ZIP archive: corrupt central directory signature.");
      }
      const compressionMethod = buf.readUInt16LE(cursor + 10);
      const compressedSize = buf.readUInt32LE(cursor + 20);
      const uncompressedSize = buf.readUInt32LE(cursor + 24);
      const nameLen = buf.readUInt16LE(cursor + 28);
      const extraLen = buf.readUInt16LE(cursor + 30);
      const commentLen = buf.readUInt16LE(cursor + 32);
      const localHeaderOffset = buf.readUInt32LE(cursor + 42);

      const headerEnd = cursor + 46 + nameLen + extraLen + commentLen;
      if (headerEnd > cdEnd) {
        throw new Error("Invalid ZIP archive: central directory entry overflows bounds.");
      }
      if (
        compressedSize === ZIP64_SENTINEL_32 ||
        uncompressedSize === ZIP64_SENTINEL_32 ||
        localHeaderOffset === ZIP64_SENTINEL_32
      ) {
        throw new Error("Unsupported ZIP64 archive entry.");
      }

      const rawName = buf.subarray(cursor + 46, cursor + 46 + nameLen).toString("utf8");
      const safeName = normalizeZipEntryName(rawName);
      if (safeName && !safeName.endsWith("/")) {
        const meta: ZipEntryMeta = {
          name: safeName,
          compressionMethod,
          compressedSize,
          uncompressedSize,
          localHeaderOffset,
        };
        this.entriesByExact.set(safeName, meta);
        this.entriesByLower.set(safeName.toLowerCase(), meta);
      }
      cursor = headerEnd;
    }
  }

  listEntryNames(): string[] {
    return Array.from(this.entriesByExact.keys());
  }

  hasEntry(name: string): boolean {
    const clean = name.replace(/\\/g, "/").replace(/^\/+/, "");
    return this.entriesByExact.has(clean) || this.entriesByLower.has(clean.toLowerCase());
  }

  readEntryBuffer(name: string): Buffer | null {
    const clean = name.replace(/\\/g, "/").replace(/^\/+/, "");
    const meta = this.entriesByExact.get(clean) ?? this.entriesByLower.get(clean.toLowerCase());
    if (!meta) return null;

    if (meta.uncompressedSize > this.maxEntryBytes) {
      throw new Error(
        `Archive entry "${meta.name}" exceeds maximum decompressed size (${this.maxEntryBytes} bytes).`,
      );
    }
    const remainingTotal = this.maxTotalBytes - this.totalDecompressedBytes;
    if (remainingTotal <= 0 || meta.uncompressedSize > remainingTotal) {
      throw new Error("Archive exceeds total safe decompression budget.");
    }
    if (meta.localHeaderOffset + 30 > this.buf.length) {
      throw new Error(`Invalid ZIP archive: local header for "${meta.name}" is out of bounds.`);
    }
    if (this.buf.readUInt32LE(meta.localHeaderOffset) !== SIG_LOCAL_HEADER) {
      throw new Error(`Invalid ZIP archive: bad local header signature for "${meta.name}".`);
    }

    const localNameLen = this.buf.readUInt16LE(meta.localHeaderOffset + 26);
    const localExtraLen = this.buf.readUInt16LE(meta.localHeaderOffset + 28);
    const dataStart = meta.localHeaderOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + meta.compressedSize;
    if (dataEnd > this.buf.length || dataStart < 0) {
      throw new Error(`Invalid ZIP archive: entry "${meta.name}" data overflows archive.`);
    }

    const compressedSlice = this.buf.subarray(dataStart, dataEnd);
    const cap = Math.min(this.maxEntryBytes, remainingTotal);
    let out: Buffer;

    if (meta.compressionMethod === 0) {
      if (compressedSlice.length > cap) {
        throw new Error(`Archive entry "${meta.name}" exceeds safe size limit.`);
      }
      out = Buffer.from(compressedSlice);
    } else if (meta.compressionMethod === 8) {
      try {
        out = zlib.inflateRawSync(compressedSlice, { maxOutputLength: cap });
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code === "ERR_BUFFER_TOO_LARGE") {
          throw new Error(`Archive entry "${meta.name}" exceeded safe decompression cap (possible ZIP bomb).`);
        }
        throw new Error(
          `Failed to decompress "${meta.name}": ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    } else {
      throw new Error(`Unsupported ZIP compression method (${meta.compressionMethod}) in "${meta.name}".`);
    }

    this.totalDecompressedBytes += out.length;
    return out;
  }

  readEntryText(name: string): string | null {
    const data = this.readEntryBuffer(name);
    return data ? data.toString("utf8") : null;
  }
}

export function decodeXmlEntities(text: string): string {
  if (!text.includes("&")) return text;
  return text.replace(
    /&(?:#x([0-9a-fA-F]+)|#(\d+)|(amp|lt|gt|quot|apos));/g,
    (match, hex: string | undefined, dec: string | undefined, named: string | undefined) => {
      if (hex) {
        const cp = Number.parseInt(hex, 16);
        if (Number.isInteger(cp) && cp >= 0 && cp <= 0x10ffff) {
          try {
            return String.fromCodePoint(cp);
          } catch {
            return match;
          }
        }
        return match;
      }
      if (dec) {
        const cp = Number.parseInt(dec, 10);
        if (Number.isInteger(cp) && cp >= 0 && cp <= 0x10ffff) {
          try {
            return String.fromCodePoint(cp);
          } catch {
            return match;
          }
        }
        return match;
      }
      switch (named) {
        case "amp":
          return "&";
        case "lt":
          return "<";
        case "gt":
          return ">";
        case "quot":
          return '"';
        case "apos":
          return "'";
        default:
          return match;
      }
    },
  );
}

export function parseXmlAttrs(rawAttrs: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const attrRe = /([A-Za-z_][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  for (const m of rawAttrs.matchAll(attrRe)) {
    const key = m[1];
    const val = m[2] ?? m[3] ?? "";
    if (key) {
      attrs[key] = decodeXmlEntities(val);
    }
  }
  return attrs;
}

export interface XmlElementNode {
  tag: string;
  attrs: Record<string, string>;
  innerXml: string;
}

function findTagClose(xml: string, start: number): number {
  let quote: string | null = null;
  for (let i = start; i < xml.length; i += 1) {
    const ch = xml[i];
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === ">") {
      return i;
    }
  }
  return -1;
}

function stripXmlPrefix(name: string): string {
  const colonIdx = name.indexOf(":");
  return colonIdx === -1 ? name : name.slice(colonIdx + 1);
}

/**
 * Linear O(N) XML scanner that extracts balanced top-level occurrences of matching tag names
 * without nested tag duplication or regex backtracking. Supports optional namespace prefixes
 * when target tag names omit a prefix (e.g. target "row" matches both <row> and <x:row>).
 */
export function scanXmlElements(xml: string, targetTags: readonly string[]): XmlElementNode[] {
  const targets = new Set(targetTags);
  const matchesTarget = (tagName: string): boolean =>
    targets.has(tagName) || targets.has(stripXmlPrefix(tagName));
  const results: XmlElementNode[] = [];
  let i = 0;
  let activeTag: string | null = null;
  let activeAttrs: Record<string, string> = {};
  let activeInnerStart = 0;
  let activeDepth = 0;

  while (i < xml.length) {
    const lt = xml.indexOf("<", i);
    if (lt === -1) break;

    if (xml.startsWith("<!--", lt)) {
      const end = xml.indexOf("-->", lt + 4);
      i = end === -1 ? xml.length : end + 3;
      continue;
    }
    if (xml.startsWith("<![CDATA[", lt)) {
      const end = xml.indexOf("]]>", lt + 9);
      i = end === -1 ? xml.length : end + 3;
      continue;
    }
    if (xml.startsWith("<?", lt)) {
      const end = xml.indexOf("?>", lt + 2);
      i = end === -1 ? xml.length : end + 2;
      continue;
    }

    const gt = findTagClose(xml, lt + 1);
    if (gt === -1) break;

    const rawTag = xml.slice(lt + 1, gt).trim();
    const isClosing = rawTag.startsWith("/");
    const isSelfClosing = !isClosing && rawTag.endsWith("/");
    const headerBody = isClosing
      ? rawTag.slice(1).trim()
      : isSelfClosing
        ? rawTag.slice(0, -1).trim()
        : rawTag;
    const spaceIdx = headerBody.search(/[\s/]/);
    const tagName = spaceIdx === -1 ? headerBody : headerBody.slice(0, spaceIdx);
    const attrSlice = spaceIdx === -1 ? "" : headerBody.slice(spaceIdx + 1);

    if (activeTag === null) {
      if (!isClosing && matchesTarget(tagName)) {
        const attrs = parseXmlAttrs(attrSlice);
        if (isSelfClosing) {
          results.push({ tag: stripXmlPrefix(tagName), attrs, innerXml: "" });
        } else {
          activeTag = tagName;
          activeAttrs = attrs;
          activeInnerStart = gt + 1;
          activeDepth = 1;
        }
      }
    } else if (tagName === activeTag) {
      if (isClosing) {
        activeDepth -= 1;
        if (activeDepth === 0) {
          results.push({
            tag: stripXmlPrefix(activeTag),
            attrs: activeAttrs,
            innerXml: xml.slice(activeInnerStart, lt),
          });
          activeTag = null;
        }
      } else if (!isSelfClosing) {
        activeDepth += 1;
      }
    }

    i = gt + 1;
  }

  return results;
}
