interface ChunkAccumulator {
  chunkId: string;
  count: number;
  byteLength: number;
  nextIndex: number;
  buffers: Buffer[];
  totalBytes: number;
}

export class RpcV2FrameReassembler {
  private active: ChunkAccumulator | null = null;
  private maxReassembledBytes: number;
  private readonly utf8Decoder = new TextDecoder("utf-8", { fatal: true });

  constructor(maxReassembledBytes = 64 * 1024 * 1024) {
    this.maxReassembledBytes = maxReassembledBytes;
  }

  setMaxReassembledBytes(limit: number): void {
    if (limit > 0) {
      this.maxReassembledBytes = limit;
    }
  }

  pushRawFrame(frame: Record<string, unknown>):
    | { kind: "frame"; frame: Record<string, unknown> }
    | { kind: "pending" }
    | { kind: "error"; code: "CHUNK_PROTOCOL_ERROR" | "FRAME_OVERFLOW"; message: string } {
    if (frame.type !== "rpc_chunk") {
      if (this.active !== null) {
        this.active = null;
        return {
          kind: "error",
          code: "CHUNK_PROTOCOL_ERROR",
          message: "Received non-chunk frame while an rpc_chunk sequence was incomplete.",
        };
      }
      return { kind: "frame", frame };
    }

    const chunkId = frame.chunkId;
    const index = frame.index;
    const count = frame.count;
    const byteLength = frame.byteLength;
    const data = frame.data;

    if (
      typeof chunkId !== "string" ||
      !chunkId ||
      typeof index !== "number" ||
      !Number.isInteger(index) ||
      typeof count !== "number" ||
      !Number.isInteger(count) ||
      count <= 0 ||
      typeof byteLength !== "number" ||
      !Number.isInteger(byteLength) ||
      byteLength < 0 ||
      typeof data !== "string"
    ) {
      this.active = null;
      return {
        kind: "error",
        code: "CHUNK_PROTOCOL_ERROR",
        message: "Malformed rpc_chunk header fields.",
      };
    }

    if (byteLength > this.maxReassembledBytes) {
      this.active = null;
      return {
        kind: "error",
        code: "FRAME_OVERFLOW",
        message: `Declared rpc_chunk byteLength (${byteLength}) exceeds limit (${this.maxReassembledBytes}).`,
      };
    }

    if (this.active === null) {
      if (index !== 0) {
        return {
          kind: "error",
          code: "CHUNK_PROTOCOL_ERROR",
          message: `Expected initial chunk index 0, received ${index}.`,
        };
      }
      this.active = {
        chunkId,
        count,
        byteLength,
        nextIndex: 0,
        buffers: [],
        totalBytes: 0,
      };
    } else if (
      this.active.chunkId !== chunkId ||
      this.active.count !== count ||
      this.active.byteLength !== byteLength ||
      this.active.nextIndex !== index
    ) {
      this.active = null;
      return {
        kind: "error",
        code: "CHUNK_PROTOCOL_ERROR",
        message: "Interleaved or out-of-order rpc_chunk sequence.",
      };
    }

    const decoded = Buffer.from(data, "base64");
    this.active.buffers.push(decoded);
    this.active.totalBytes += decoded.length;
    this.active.nextIndex += 1;

    if (this.active.totalBytes > this.maxReassembledBytes) {
      this.active = null;
      return {
        kind: "error",
        code: "FRAME_OVERFLOW",
        message: "Reassembled rpc_chunk payload exceeded maxReassembledFrameBytes.",
      };
    }

    if (this.active.nextIndex < this.active.count) {
      return { kind: "pending" };
    }

    const completed = this.active;
    this.active = null;
    if (completed.totalBytes !== completed.byteLength) {
      return {
        kind: "error",
        code: "CHUNK_PROTOCOL_ERROR",
        message: `Reassembled byte length (${completed.totalBytes}) does not match declared byteLength (${completed.byteLength}).`,
      };
    }

    const combined = Buffer.concat(completed.buffers);
    let jsonText: string;
    try {
      jsonText = this.utf8Decoder.decode(combined);
    } catch {
      return {
        kind: "error",
        code: "CHUNK_PROTOCOL_ERROR",
        message: "Reassembled rpc_chunk payload is not valid UTF-8.",
      };
    }

    try {
      const parsed = JSON.parse(jsonText) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return {
          kind: "error",
          code: "CHUNK_PROTOCOL_ERROR",
          message: "Reassembled rpc_chunk payload did not parse to a JSON object.",
        };
      }
      return { kind: "frame", frame: parsed as Record<string, unknown> };
    } catch {
      return {
        kind: "error",
        code: "CHUNK_PROTOCOL_ERROR",
        message: "Reassembled rpc_chunk payload is invalid JSON.",
      };
    }
  }
}

export function drainStdoutJsonLines(buffer: string, onLine: (line: string) => void): string {
  let remaining = buffer;
  let newlineIndex = remaining.indexOf("\n");
  while (newlineIndex !== -1) {
    const line = remaining.slice(0, newlineIndex).replace(/\r$/, "");
    remaining = remaining.slice(newlineIndex + 1);
    if (line.trim().length > 0) {
      onLine(line);
    }
    newlineIndex = remaining.indexOf("\n");
  }
  return remaining;
}

export function parseAndReassembleJsonLine(
  reassembler: RpcV2FrameReassembler,
  line: string,
):
  | { kind: "frame"; frame: Record<string, unknown> }
  | { kind: "ignore" }
  | {
      kind: "error";
      code: "PARSE_ERROR" | "CHUNK_PROTOCOL_ERROR" | "FRAME_OVERFLOW";
      message: string;
      recoverable: boolean;
    } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return {
      kind: "error",
      code: "PARSE_ERROR",
      message: "Received invalid JSON frame from OMP stdout.",
      recoverable: true,
    };
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { kind: "ignore" };
  }

  const result = reassembler.pushRawFrame(parsed as Record<string, unknown>);
  if (result.kind === "pending") {
    return { kind: "ignore" };
  }
  if (result.kind === "error") {
    return {
      kind: "error",
      code: result.code,
      message: result.message,
      recoverable: result.code === "FRAME_OVERFLOW",
    };
  }
  return { kind: "frame", frame: result.frame };
}
