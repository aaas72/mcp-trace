import { watch } from "node:fs";
import { open, stat } from "node:fs/promises";
import type { TraceRecord } from "./types.js";

export function matchesTailFilter(record: TraceRecord, filterTerm?: string): boolean {
  if (!filterTerm) return true;
  const query = filterTerm.toLowerCase();
  return (
    (typeof record.method === "string" && record.method.toLowerCase().includes(query))
    || (typeof record.toolName === "string" && record.toolName.toLowerCase().includes(query))
  );
}

export function formatTailLine(record: TraceRecord): string {
  const arrow = record.direction === "client->server" ? "->" : "<-";
  const ts = record.ts ? `[${record.ts}] ` : "";
  const idPart = record.id !== undefined && record.id !== null ? ` #${String(record.id)}` : "";
  const method = typeof record.method === "string" ? record.method : "";
  const tool = typeof record.toolName === "string" && record.toolName.length > 0
    ? `(${record.toolName})`
    : "";
  const label = method || tool ? ` ${method}${tool}` : "";
  const duration = typeof record.durationMs === "number" ? ` (${record.durationMs.toFixed(1)}ms)` : "";
  const errPart = record.kind === "error"
    ? ` [${record.errorCode ?? "err"}] ${record.errorMessage ?? record.payload?.error?.message ?? "error"}`
    : "";
  return `${ts}${arrow} ${record.kind}${idPart}${label}${duration}${errPart}`;
}

export class IncrementalTraceReader {
  private offset: number;
  private remainder = "";

  constructor(initialOffset = 0) {
    this.offset = initialOffset;
  }

  getOffset(): number {
    return this.offset;
  }

  async readAppended(filePath: string): Promise<TraceRecord[]> {
    let size: number;
    try {
      const info = await stat(filePath);
      size = info.size;
    } catch {
      return [];
    }

    if (size < this.offset) {
      // File was truncated/rotated; reset to beginning.
      this.offset = 0;
      this.remainder = "";
    }

    if (size === this.offset) {
      return [];
    }

    const bytesToRead = size - this.offset;
    const buffer = Buffer.alloc(bytesToRead);
    const fh = await open(filePath, "r");
    try {
      const { bytesRead } = await fh.read(buffer, 0, bytesToRead, this.offset);
      this.offset += bytesRead;
      const chunk = this.remainder + buffer.subarray(0, bytesRead).toString("utf8");
      const lines = chunk.split(/\r?\n/);
      this.remainder = lines.pop() ?? "";

      const records: TraceRecord[] = [];
      for (const raw of lines) {
        const line = raw.trim();
        if (!line) continue;
        try {
          const parsed: unknown = JSON.parse(line);
          if (parsed && typeof parsed === "object" && "direction" in parsed && "kind" in parsed) {
            records.push(parsed as TraceRecord);
          }
        } catch {
          // Skip malformed lines.
        }
      }
      return records;
    } finally {
      await fh.close();
    }
  }
}

export interface TailOptions {
  filterTerm?: string;
  write?: (line: string) => void;
  signal?: AbortSignal;
  pollIntervalMs?: number;
  fromStart?: boolean;
}

export async function tailTraceFile(
  filePath: string,
  options: TailOptions = {},
): Promise<void> {
  const {
    filterTerm,
    write = (line: string) => { process.stdout.write(`${line}\n`); },
    signal,
    pollIntervalMs = 200,
    fromStart = false,
  } = options;

  let initialOffset = 0;
  if (!fromStart) {
    try {
      const info = await stat(filePath);
      initialOffset = info.size;
    } catch {
      initialOffset = 0;
    }
  }

  const reader = new IncrementalTraceReader(initialOffset);
  let draining = false;

  const drain = async () => {
    if (draining) return;
    draining = true;
    try {
      const records = await reader.readAppended(filePath);
      for (const r of records) {
        if (matchesTailFilter(r, filterTerm)) {
          write(formatTailLine(r));
        }
      }
    } finally {
      draining = false;
    }
  };

  if (fromStart) {
    await drain();
  }

  if (signal?.aborted) return;

  await new Promise<void>((resolve) => {
    let watcher: ReturnType<typeof watch> | undefined;
    try {
      watcher = watch(filePath, () => {
        void drain();
      });
      watcher.on("error", () => {
        // Fallback polling continues if watcher errors.
      });
    } catch {
      // File may not exist yet; polling will pick it up.
    }

    const timer = setInterval(() => {
      void drain();
    }, pollIntervalMs);

    const cleanup = () => {
      clearInterval(timer);
      watcher?.close();
      resolve();
    };

    if (signal) {
      signal.addEventListener("abort", cleanup, { once: true });
    }
  });
}
