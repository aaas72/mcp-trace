import { readFile } from "node:fs/promises";
import { parseTraceLines, summarizeTrace } from "./inspect.js";
import type { TraceRecord } from "./types.js";

export interface MetricDelta {
  base: number;
  head: number;
  delta: number;
}

export interface EntryDiff {
  name: string;
  status: "unchanged" | "changed" | "added" | "removed";
  calls: MetricDelta;
  errors: MetricDelta;
  avgMs: MetricDelta;
  p95Ms: MetricDelta;
}

export interface TraceDiff {
  overall: {
    totalRecords: MetricDelta;
    errors: MetricDelta;
    avgLatencyMs: MetricDelta;
    p95LatencyMs: MetricDelta;
  };
  methods: EntryDiff[];
  tools: EntryDiff[];
  addedTools: string[];
  removedTools: string[];
}

interface BucketStats {
  calls: number;
  errors: number;
  avgMs: number;
  p95Ms: number;
}

function computeP95(samples: number[]): number {
  if (samples.length === 0) return 0;
  const sorted = [...samples].sort((a, b) => a - b);
  const idx = Math.min(Math.max(Math.ceil(0.95 * sorted.length) - 1, 0), sorted.length - 1);
  return sorted[idx]!;
}

function aggregateBy(
  records: TraceRecord[],
  keyFn: (r: TraceRecord) => string | undefined,
): Map<string, BucketStats> {
  const buckets = new Map<string, { calls: number; errors: number; totalMs: number; samples: number[] }>();
  for (const r of records) {
    if (r.direction !== "server->client") continue;
    const key = keyFn(r);
    if (!key) continue;
    const entry = buckets.get(key) ?? { calls: 0, errors: 0, totalMs: 0, samples: [] };
    entry.calls++;
    if (r.kind === "error") entry.errors++;
    if (typeof r.durationMs === "number") {
      entry.totalMs += r.durationMs;
      entry.samples.push(r.durationMs);
    }
    buckets.set(key, entry);
  }
  const result = new Map<string, BucketStats>();
  for (const [name, b] of buckets.entries()) {
    result.set(name, {
      calls: b.calls,
      errors: b.errors,
      avgMs: b.calls > 0 ? b.totalMs / b.calls : 0,
      p95Ms: computeP95(b.samples),
    });
  }
  return result;
}

function makeDelta(base: number, head: number): MetricDelta {
  return { base, head, delta: head - base };
}

function diffBuckets(
  baseMap: Map<string, BucketStats>,
  headMap: Map<string, BucketStats>,
): EntryDiff[] {
  const names = new Set([...baseMap.keys(), ...headMap.keys()]);
  const diffs: EntryDiff[] = [];
  for (const name of [...names].sort()) {
    const b = baseMap.get(name);
    const h = headMap.get(name);
    const calls = makeDelta(b?.calls ?? 0, h?.calls ?? 0);
    const errors = makeDelta(b?.errors ?? 0, h?.errors ?? 0);
    const avgMs = makeDelta(b?.avgMs ?? 0, h?.avgMs ?? 0);
    const p95Ms = makeDelta(b?.p95Ms ?? 0, h?.p95Ms ?? 0);
    let status: EntryDiff["status"];
    if (!b && h) {
      status = "added";
    } else if (b && !h) {
      status = "removed";
    } else if (calls.delta === 0 && errors.delta === 0 && avgMs.delta === 0 && p95Ms.delta === 0) {
      status = "unchanged";
    } else {
      status = "changed";
    }
    diffs.push({ name, status, calls, errors, avgMs, p95Ms });
  }
  return diffs;
}

export function diffTraces(baseRecords: TraceRecord[], headRecords: TraceRecord[]): TraceDiff {
  const baseSummary = summarizeTrace(baseRecords);
  const headSummary = summarizeTrace(headRecords);

  const baseMethods = aggregateBy(baseRecords, (r) => (typeof r.method === "string" ? r.method : undefined));
  const headMethods = aggregateBy(headRecords, (r) => (typeof r.method === "string" ? r.method : undefined));

  const baseTools = aggregateBy(baseRecords, (r) => (typeof r.toolName === "string" ? r.toolName : undefined));
  const headTools = aggregateBy(headRecords, (r) => (typeof r.toolName === "string" ? r.toolName : undefined));

  const methods = diffBuckets(baseMethods, headMethods);
  const tools = diffBuckets(baseTools, headTools);
  const addedTools = tools.filter((t) => t.status === "added").map((t) => t.name);
  const removedTools = tools.filter((t) => t.status === "removed").map((t) => t.name);

  return {
    overall: {
      totalRecords: makeDelta(baseSummary.totalRecords, headSummary.totalRecords),
      errors: makeDelta(baseSummary.errors, headSummary.errors),
      avgLatencyMs: makeDelta(baseSummary.avgLatencyMs, headSummary.avgLatencyMs),
      p95LatencyMs: makeDelta(baseSummary.p95LatencyMs, headSummary.p95LatencyMs),
    },
    methods,
    tools,
    addedTools,
    removedTools,
  };
}

function fmtSigned(n: number, decimals = 0): string {
  const sign = n > 0 ? "+" : "";
  return `${sign}${n.toFixed(decimals)}`;
}

export function formatDiff(diff: TraceDiff): string {
  const lines = [
    "MCP Trace Diff",
    `  Records:       ${diff.overall.totalRecords.base} -> ${diff.overall.totalRecords.head} (${fmtSigned(diff.overall.totalRecords.delta)})`,
    `  Errors:        ${diff.overall.errors.base} -> ${diff.overall.errors.head} (${fmtSigned(diff.overall.errors.delta)})`,
    `  Avg Latency:   ${diff.overall.avgLatencyMs.base.toFixed(1)}ms -> ${diff.overall.avgLatencyMs.head.toFixed(1)}ms (${fmtSigned(diff.overall.avgLatencyMs.delta, 1)}ms)`,
    `  P95 Latency:   ${diff.overall.p95LatencyMs.base.toFixed(1)}ms -> ${diff.overall.p95LatencyMs.head.toFixed(1)}ms (${fmtSigned(diff.overall.p95LatencyMs.delta, 1)}ms)`,
  ];

  if (diff.methods.length > 0) {
    lines.push("", "  Methods:");
    for (const m of diff.methods) {
      lines.push(
        `    - ${m.name} [${m.status}]: calls ${m.calls.base}->${m.calls.head} (${fmtSigned(m.calls.delta)}), errors ${m.errors.base}->${m.errors.head} (${fmtSigned(m.errors.delta)}), avg ${m.avgMs.base.toFixed(1)}->${m.avgMs.head.toFixed(1)}ms (${fmtSigned(m.avgMs.delta, 1)}ms), p95 ${m.p95Ms.base.toFixed(1)}->${m.p95Ms.head.toFixed(1)}ms (${fmtSigned(m.p95Ms.delta, 1)}ms)`,
      );
    }
  }

  if (diff.tools.length > 0) {
    lines.push("", "  Tools:");
    for (const t of diff.tools) {
      lines.push(
        `    - ${t.name} [${t.status}]: calls ${t.calls.base}->${t.calls.head} (${fmtSigned(t.calls.delta)}), errors ${t.errors.base}->${t.errors.head} (${fmtSigned(t.errors.delta)}), avg ${t.avgMs.base.toFixed(1)}->${t.avgMs.head.toFixed(1)}ms (${fmtSigned(t.avgMs.delta, 1)}ms), p95 ${t.p95Ms.base.toFixed(1)}->${t.p95Ms.head.toFixed(1)}ms (${fmtSigned(t.p95Ms.delta, 1)}ms)`,
      );
    }
  }

  if (diff.addedTools.length > 0) {
    lines.push("", `  Added Tools:   ${diff.addedTools.join(", ")}`);
  }
  if (diff.removedTools.length > 0) {
    lines.push("", `  Removed Tools: ${diff.removedTools.join(", ")}`);
  }

  return `${lines.join("\n")}\n`;
}

export async function diffTraceFiles(
  basePath: string,
  headPath: string,
  asJson = false,
): Promise<string> {
  const [baseContent, headContent] = await Promise.all([
    readFile(basePath, "utf8"),
    readFile(headPath, "utf8"),
  ]);
  const diff = diffTraces(parseTraceLines(baseContent), parseTraceLines(headContent));
  if (asJson) return `${JSON.stringify(diff, null, 2)}\n`;
  return formatDiff(diff);
}
