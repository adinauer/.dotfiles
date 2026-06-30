import * as fsp from "node:fs/promises";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  type BenchmarkResult,
  type CandidatePatch,
  type ExperimentRecord,
  type RunConfig,
  formatDelta,
  formatMetricSummary,
  readJson,
  readJsonIfExists,
  runPaths,
} from "./state";
import { execGit } from "./worktree";

interface ReportAttempt {
  id: string;
  title: string;
  status: string;
  statusClass: string;
  record?: ExperimentRecord;
  result: BenchmarkResult;
  patch?: CandidatePatch;
  patchUnavailable?: string;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/\"/g, "&quot;");
}

function shortSha(value: string | undefined): string {
  return value ? value.slice(0, 12) : "n/a";
}

function formatBytes(value: number): string {
  return `${Math.round(value).toLocaleString()}B`;
}

function formatMs(value: number): string {
  return `${value.toFixed(3)}ms`;
}

function titleFromSummary(summary: string): string {
  let cleaned = summary.replace(/\s+/g, " ").trim();
  if (!cleaned) return "Candidate change";
  // Strip run-id prefix from combined reports: [20260602t04021] ...
  cleaned = cleaned.replace(/^\[[^\]]+\]\s*/, "");
  // Strip leading attempt id and parenthetical: AR-56 (redo of AR-50 ...): 
  cleaned = cleaned.replace(/^AR-\d+\s*(?:\([^)]*\))?:?\s*/i, "");
  if (!cleaned) return "Candidate change";
  const firstSentence = cleaned.match(/^(.+?[.!?])\s/)?.[1] ?? cleaned;
  return firstSentence.replace(/[.!?]$/, "").slice(0, 300);
}

function statusClass(status: string): string {
  if (status === "keep") return "kept";
  if (status === "discard") return "discarded";
  if (status === "crash") return "crashed";
  return status;
}

function pct(candidate: number, baseline: number): number | null {
  if (!Number.isFinite(candidate) || !Number.isFinite(baseline) || baseline === 0) return null;
  return ((candidate - baseline) / baseline) * 100;
}

function baselineDelta(attempt: ReportAttempt, baseline: BenchmarkResult, metric: keyof BenchmarkResult["metrics"]): string {
  if (!attempt.record) return "reference";
  return formatDelta(pct(attempt.result.metrics[metric], baseline.metrics[metric]));
}

function changedLineKey(file: string, rawLine: string): string | null {
  if (!file || (!rawLine.startsWith("+") && !rawLine.startsWith("-"))) return null;
  if (rawLine.startsWith("+++") || rawLine.startsWith("---")) return null;
  const sign = rawLine[0];
  const text = rawLine.slice(1).trim();
  if (!text) return null;
  return `${file}\t${sign}\t${text}`;
}

function collectChangedLineKeys(diff: string): Set<string> {
  const keys = new Set<string>();
  let file = "";
  for (const rawLine of diff.split(/\r?\n/)) {
    const fileMatch = rawLine.match(/^diff --git a\/(.+?) b\//);
    if (fileMatch) file = fileMatch[1] ?? "";
    const key = changedLineKey(file, rawLine);
    if (key) keys.add(key);
  }
  return keys;
}

function patchLineTable(diff: string, knownChanges?: Set<string>): string {
  if (!diff.trim()) return `<pre class="empty-patch"><code>No source diff captured for this attempt.</code></pre>`;

  let oldLine: number | null = null;
  let newLine: number | null = null;
  let file = "";
  const rows: string[] = [];
  let novelChangedLines = 0;
  let knownChangedLines = 0;

  for (const rawLine of diff.split(/\r?\n/)) {
    const fileMatch = rawLine.match(/^diff --git a\/(.+?) b\//);
    if (fileMatch) file = fileMatch[1] ?? "";

    const hunk = rawLine.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/);
    if (hunk) {
      oldLine = Number(hunk[1]);
      newLine = Number(hunk[2]);
      rows.push(`<tr class="hunk"><td></td><td></td><td>${escapeHtml(rawLine)}</td></tr>`);
      continue;
    }

    if (oldLine == null || newLine == null || rawLine.startsWith("diff --git") || rawLine.startsWith("index ") || rawLine.startsWith("--- ") || rawLine.startsWith("+++ ")) {
      rows.push(`<tr class="meta"><td></td><td></td><td>${escapeHtml(rawLine)}</td></tr>`);
      continue;
    }

    if (rawLine.startsWith("+")) {
      const known = knownChanges?.has(changedLineKey(file, rawLine) ?? "") ?? false;
      if (known) knownChangedLines += 1;
      else if (knownChanges) novelChangedLines += 1;
      rows.push(`<tr class="add ${knownChanges ? (known ? "known-change" : "novel-change") : ""}"><td></td><td>${newLine}</td><td>${escapeHtml(rawLine)}${known ? " <span class=\"line-note\">known</span>" : ""}</td></tr>`);
      newLine += 1;
      continue;
    }

    if (rawLine.startsWith("-")) {
      const known = knownChanges?.has(changedLineKey(file, rawLine) ?? "") ?? false;
      if (known) knownChangedLines += 1;
      else if (knownChanges) novelChangedLines += 1;
      rows.push(`<tr class="del ${knownChanges ? (known ? "known-change" : "novel-change") : ""}"><td>${oldLine}</td><td></td><td>${escapeHtml(rawLine)}${known ? " <span class=\"line-note\">known</span>" : ""}</td></tr>`);
      oldLine += 1;
      continue;
    }

    if (rawLine.startsWith("\\")) {
      rows.push(`<tr class="meta"><td></td><td></td><td>${escapeHtml(rawLine)}</td></tr>`);
      continue;
    }

    rows.push(`<tr class="ctx"><td>${oldLine}</td><td>${newLine}</td><td>${escapeHtml(rawLine)}</td></tr>`);
    oldLine += 1;
    newLine += 1;
  }

  const summary = knownChanges
    ? `<div class="focused-summary"><strong>${novelChangedLines}</strong> new changed lines, <strong>${knownChangedLines}</strong> known changed lines from earlier/referenced attempts.</div>`
    : "";
  return `${summary}<table class="diff-table"><thead><tr><th>old</th><th>new</th><th>patch</th></tr></thead><tbody>${rows.join("\n")}</tbody></table>`;
}

async function keptCandidateCommits(pi: ExtensionAPI, root: string, baselineSha: string, signal?: AbortSignal): Promise<string[]> {
  const result = await execGit(pi, root, ["log", "--reverse", "--format=%H%x00%s", `${baselineSha}..HEAD`], signal).catch(() => null);
  if (!result) return [];
  return result.stdout
    .split(/\r?\n/)
    .map((line) => {
      const [sha, subject] = line.split("\0");
      return subject?.startsWith("autoresearch:") ? sha : "";
    })
    .filter(Boolean);
}

async function commitPatch(pi: ExtensionAPI, root: string, commitSha: string, signal?: AbortSignal): Promise<CandidatePatch | undefined> {
  const contextLines = 12;
  const result = await execGit(pi, root, ["show", "--format=", `--unified=${contextLines}`, "--no-ext-diff", commitSha], signal).catch(() => null);
  if (!result?.stdout.trim()) return undefined;
  return { baseCommitSha: `${commitSha}^`, contextLines, diff: result.stdout };
}

async function readExperimentRecords(logPath: string): Promise<ExperimentRecord[]> {
  const text = await fsp.readFile(logPath, "utf8").catch((error: any) => {
    if (error?.code === "ENOENT") return "";
    throw error;
  });
  const records: ExperimentRecord[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line);
      if (parsed.type === "experiment") records.push(parsed as ExperimentRecord);
    } catch {
      // Ignore malformed historical log lines; the report should still render the valid records.
    }
  }
  return records;
}

async function knownChangesFromRun(pi: ExtensionAPI, root: string, signal?: AbortSignal): Promise<Set<string>> {
  const paths = runPaths(root);
  const config = await readJsonIfExists<RunConfig>(paths.config);
  if (!config) return new Set();

  const records = await readExperimentRecords(paths.log);
  const keptCommits = await keptCandidateCommits(pi, root, config.baselineSha, signal);
  const known = new Set<string>();

  for (const record of records) {
    const fallbackKeptCommitSha = record.effectiveDecision === "keep" ? keptCommits.shift() : undefined;
    const commitSha = record.attemptCommitSha ?? fallbackKeptCommitSha;
    const patch = record.patch?.diff?.trim() ? record.patch : commitSha ? await commitPatch(pi, root, commitSha, signal) : undefined;
    if (!patch?.diff) continue;
    for (const key of collectChangedLineKeys(patch.diff)) known.add(key);
  }

  return known;
}

async function knownChangesFromReferencedRuns(pi: ExtensionAPI, config: RunConfig, signal?: AbortSignal): Promise<Set<string>> {
  const known = new Set<string>();
  for (const run of config.referenceRuns ?? []) {
    try {
      for (const key of await knownChangesFromRun(pi, run.path, signal)) known.add(key);
    } catch {
      // Missing/old referenced runs should not prevent generating the current report.
    }
  }
  return known;
}

function artifactLink(absolutePath: string, label: string): string {
  return `<a href="${escapeHtml(encodeURI(`file://${absolutePath}`))}">${escapeHtml(label)}</a>`;
}

function renderAndroidDiagnostics(result: BenchmarkResult): string {
  if (!result.android) return "";
  const rows = result.android.variants.map((variant) => {
    const plainTraces = variant.samples
      .map((sample, index) => sample.trace ? artifactLink(sample.trace.absolutePath, `plain sample ${index + 1}`) : "")
      .filter(Boolean)
      .join(" · ") || "n/a";
    const btrace = variant.btrace?.ok && variant.btrace.trace
      ? artifactLink(variant.btrace.trace.absolutePath, `btrace ${variant.btrace.durationSeconds}s diagnostic`)
      : `btrace unavailable${variant.btrace?.error ? `: ${escapeHtml(variant.btrace.error)}` : ""}`;
    return `<tr><td>${escapeHtml(variant.name)}</td><td>${plainTraces}</td><td>${btrace}</td></tr>`;
  }).join("\n");
  return `<details class="artifacts"><summary>Android trace artifacts <span>plain traces score startup and first-capture guards; btrace is diagnostic-only</span></summary><table><thead><tr><th>Variant</th><th>Plain Perfetto traces</th><th>btrace Perfetto trace</th></tr></thead><tbody>${rows}</tbody></table></details>`;
}

function improvementText(candidate: number, base: number, unit: string): string {
  const diff = candidate - base;
  const pctVal = base !== 0 ? (diff / base) * 100 : 0;
  const absDiff = Math.abs(diff);
  const label = unit === "ms" ? `${absDiff.toFixed(2)} ms` : `${Math.round(absDiff).toLocaleString()}B`;
  if (Math.abs(pctVal) < 0.005) return `flat (${pctVal >= 0 ? "+" : ""}${pctVal.toFixed(2)}%)`;
  return diff < 0
    ? `${label} faster (\u2212${Math.abs(pctVal).toFixed(2)}%)`
    : `${label} slower (+${pctVal.toFixed(2)}%)`;
}

function renderComparisonTable(attempt: ReportAttempt, baseline: BenchmarkResult): string {
  if (attempt.status === "baseline") return "";
  const result = attempt.result;
  if (!result.android) return "";
  const baselineVariants = new Map((baseline.android?.variants ?? []).map((v) => [v.id, v]));
  const tables = result.android.variants.map((variant) => {
    const bv = baselineVariants.get(variant.id);
    if (!bv) return "";
    const rows: string[] = [];
    rows.push(`<tr><td>Cold-start duration (scored)</td><td>${bv.medianDurationMs.toFixed(2)} ms</td><td>${variant.medianDurationMs.toFixed(2)} ms</td><td>${improvementText(variant.medianDurationMs, bv.medianDurationMs, "ms")}</td></tr>`);
    if (Number.isFinite(variant.medianFirstCaptureMs) && Number.isFinite(bv.medianFirstCaptureMs)) {
      rows.push(`<tr><td>First-capture (guard)</td><td>${bv.medianFirstCaptureMs.toFixed(2)} ms</td><td>${variant.medianFirstCaptureMs.toFixed(2)} ms</td><td>${improvementText(variant.medianFirstCaptureMs, bv.medianFirstCaptureMs, "ms")}</td></tr>`);
    }
    if (variant.baselineMedianDurationMs != null) {
      rows.push(`<tr class="paired"><td>Paired baseline duration</td><td colspan="2">${variant.baselineMedianDurationMs.toFixed(2)} ms</td><td>\u0394 ${(variant.medianDurationDeltaMs ?? (variant.medianDurationMs - variant.baselineMedianDurationMs)).toFixed(2)} ms vs paired</td></tr>`);
    }
    return `<div class="comparison-table"><h4>${escapeHtml(variant.name)}</h4><table><thead><tr><th>Metric</th><th>Baseline</th><th>${escapeHtml(attempt.id)}</th><th>Improvement</th></tr></thead><tbody>${rows.join("")}</tbody></table></div>`;
  }).filter(Boolean);
  if (tables.length === 0) return "";
  return `<div class="comparison-tables">${tables.join("")}</div>`;
}

function renderMetrics(attempt: ReportAttempt, baseline: BenchmarkResult): string {
  const result = attempt.result;
  if (result.android) {
    const baselineVariants = new Map((baseline.android?.variants ?? []).map((variant) => [variant.id, variant]));
    return result.android.variants.map((variant) => {
      const baselineVariant = baselineVariants.get(variant.id);
      const delta = baselineVariant && baselineVariant.medianDurationMs
        ? `${((variant.medianDurationMs - baselineVariant.medianDurationMs) / baselineVariant.medianDurationMs * 100).toFixed(2)}%`
        : "n/a";
      const firstCapture = Number.isFinite(variant.medianFirstCaptureMs) ? `${variant.medianFirstCaptureMs.toFixed(1)}ms first capture` : "first capture n/a";
      const executorDelay = Number.isFinite(variant.medianExecutorAfterCaptureDelayMs) ? `${variant.medianExecutorAfterCaptureDelayMs.toFixed(1)}ms executor delay` : "executor delay n/a";
      return `<div><span>${escapeHtml(variant.name)}</span><strong>${variant.medianDurationMs.toFixed(1)}ms</strong><em>${escapeHtml(delta)} vs baseline · ${escapeHtml(variant.metricName)} · ${escapeHtml(firstCapture)} · ${escapeHtml(executorDelay)}</em></div>`;
    }).join("\n");
  }
  if (result.jvm) {
    const baselineVariants = new Map((baseline.jvm?.variants ?? []).map((variant) => [variant.id, variant]));
    return result.jvm.variants.map((variant) => {
      const baselineVariant = baselineVariants.get(variant.id);
      const baselineMetrics = variant.pairedBaselineMetrics ?? baselineVariant?.metrics;
      const allocationDelta = baselineMetrics ? formatDelta(pct(variant.metrics.allocatedBytes, baselineMetrics.allocatedBytes)) : "n/a";
      const cpuDelta = baselineMetrics ? formatDelta(pct(variant.metrics.cpuTimeMs, baselineMetrics.cpuTimeMs)) : "n/a";
      const wallDelta = baselineMetrics ? formatDelta(pct(variant.metrics.wallTimeMs, baselineMetrics.wallTimeMs)) : "n/a";
      const baselineLabel = variant.pairedBaselineMetrics ? "paired baseline" : "baseline";
      return `<div><span>${escapeHtml(variant.name)}</span><strong>${formatBytes(variant.metrics.allocatedBytes)}</strong><em>${escapeHtml(allocationDelta)} alloc vs ${escapeHtml(baselineLabel)} · CPU ${escapeHtml(cpuDelta)} · wall ${escapeHtml(wallDelta)} · GC ${variant.metrics.gcCount}/${variant.metrics.gcTimeMs.toFixed(1)}ms</em></div>`;
    }).join("\n");
  }
  return `
        <div><span>Allocation</span><strong>${formatBytes(result.metrics.allocatedBytes)}</strong><em>${baselineDelta(attempt, baseline, "allocatedBytes")} vs baseline</em></div>
        <div><span>CPU median</span><strong>${formatMs(result.metrics.cpuTimeMs)}</strong><em>${baselineDelta(attempt, baseline, "cpuTimeMs")} vs baseline</em></div>
        <div><span>Wall median</span><strong>${formatMs(result.metrics.wallTimeMs)}</strong><em>${baselineDelta(attempt, baseline, "wallTimeMs")} vs baseline</em></div>
        <div><span>GC</span><strong>${result.metrics.gcCount} / ${result.metrics.gcTimeMs.toFixed(1)}ms</strong><em>count ${baselineDelta(attempt, baseline, "gcCount")}, time ${baselineDelta(attempt, baseline, "gcTimeMs")} vs baseline</em></div>`;
}

interface BoxPlotStats {
  min: number;
  q1: number;
  median: number;
  q3: number;
  max: number;
  mean: number;
  values: number[];
}

function computeBoxPlot(values: number[]): BoxPlotStats | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const n = sorted.length;
  const mid = Math.floor(n / 2);
  const median = n % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
  const lowerHalf = sorted.slice(0, mid);
  const upperHalf = n % 2 ? sorted.slice(mid + 1) : sorted.slice(mid);
  const q1mid = Math.floor(lowerHalf.length / 2);
  const q1 = lowerHalf.length % 2 ? lowerHalf[q1mid]! : lowerHalf.length ? (lowerHalf[q1mid - 1]! + lowerHalf[q1mid]!) / 2 : median;
  const q3mid = Math.floor(upperHalf.length / 2);
  const q3 = upperHalf.length % 2 ? upperHalf[q3mid]! : upperHalf.length ? (upperHalf[q3mid - 1]! + upperHalf[q3mid]!) / 2 : median;
  const mean = values.reduce((s, v) => s + v, 0) / n;
  return { min: sorted[0]!, q1, median, q3, max: sorted[n - 1]!, mean, values: sorted };
}

interface ChartEntry {
  label: string;
  decision: string;
  candidate: BoxPlotStats | null;
  pairedBaseline: BoxPlotStats | null;
}

interface MetricDef {
  key: string;
  name: string;
  unit: string;
  candidateExtract: (variant: any) => number[];
  baselineExtract: (variant: any) => number[];
}

const ANDROID_METRICS: MetricDef[] = [
  { key: "duration", name: "Startup duration", unit: "ms",
    candidateExtract: (v) => v.samples?.map((s: any) => s.durationMs as number) ?? [],
    baselineExtract: (v) => v.pairedBaselineSamples?.map((s: any) => s.durationMs as number) ?? [] },
  { key: "firstCapture", name: "First capture", unit: "ms",
    candidateExtract: (v) => v.samples?.map((s: any) => s.firstCaptureMs as number).filter(Number.isFinite) ?? [],
    baselineExtract: (v) => v.pairedBaselineSamples?.map((s: any) => s.firstCaptureMs as number).filter(Number.isFinite) ?? [] },
];

const JVM_METRICS: MetricDef[] = [
  { key: "alloc", name: "Allocation", unit: "bytes",
    candidateExtract: (v) => v.samples?.map((s: any) => s.allocatedBytes as number) ?? [],
    baselineExtract: (v) => v.pairedBaselineSamples?.map((s: any) => s.allocatedBytes as number) ?? [] },
  { key: "cpu", name: "CPU time", unit: "ms",
    candidateExtract: (v) => v.samples?.map((s: any) => s.cpuTimeMs as number) ?? [],
    baselineExtract: (v) => v.pairedBaselineSamples?.map((s: any) => s.cpuTimeMs as number) ?? [] },
  { key: "wall", name: "Wall time", unit: "ms",
    candidateExtract: (v) => v.samples?.map((s: any) => s.wallTimeMs as number) ?? [],
    baselineExtract: (v) => v.pairedBaselineSamples?.map((s: any) => s.wallTimeMs as number) ?? [] },
  { key: "gcTime", name: "GC time", unit: "ms",
    candidateExtract: (v) => v.samples?.map((s: any) => s.gcTimeMs as number) ?? [],
    baselineExtract: (v) => v.pairedBaselineSamples?.map((s: any) => s.gcTimeMs as number) ?? [] },
];

function metricsForResult(result: BenchmarkResult): MetricDef[] {
  if (result.android) return ANDROID_METRICS;
  if (result.jvm) return JVM_METRICS;
  return [];
}

function buildChartEntries(attempts: ReportAttempt[], variantId: string, metric: MetricDef): ChartEntry[] {
  return attempts.map((attempt) => {
    const variant = attempt.result.android?.variants.find((v) => v.id === variantId)
      ?? attempt.result.jvm?.variants.find((v) => v.id === variantId);
    if (!variant) return { label: attempt.id, decision: attempt.status, candidate: null, pairedBaseline: null };
    return {
      label: attempt.id,
      decision: attempt.status,
      candidate: computeBoxPlot(metric.candidateExtract(variant)),
      pairedBaseline: computeBoxPlot(metric.baselineExtract(variant)),
    };
  });
}

function fmtVal(v: number, unit: string): string {
  if (unit === "bytes") return `${Math.round(v).toLocaleString()}B`;
  return `${v.toFixed(1)}${unit}`;
}

function boxTitle(label: string, bp: BoxPlotStats, unit: string): string {
  return `${label}\nMedian: ${fmtVal(bp.median, unit)}  Mean: ${fmtVal(bp.mean, unit)}\nQ1: ${fmtVal(bp.q1, unit)}  Q3: ${fmtVal(bp.q3, unit)}\nMin: ${fmtVal(bp.min, unit)}  Max: ${fmtVal(bp.max, unit)}\nSamples: ${bp.values.length}`;
}

let chartIdCounter = 0;

function renderDistributionChart(variantName: string, entries: ChartEntry[], unit: string): string {
  const allValues: number[] = [];
  for (const e of entries) {
    if (e.candidate) allValues.push(...e.candidate.values);
    if (e.pairedBaseline) allValues.push(...e.pairedBaseline.values);
  }
  if (allValues.length === 0) return "";

  const chartId = `dist-chart-${chartIdCounter++}`;
  const decisionColor = (d: string) => d === "keep" ? "#62e6a8" : d === "crash" ? "#ff718d" : d === "discard" ? "#ff718d" : "#69d7ff";

  const labels = entries.map((e) => e.label);
  const candidateData = entries.map((e) => e.candidate ? { min: e.candidate.min, q1: e.candidate.q1, median: e.candidate.median, q3: e.candidate.q3, max: e.candidate.max, mean: e.candidate.mean, items: e.candidate.values } : null);
  const baselineData = entries.map((e) => e.pairedBaseline ? { min: e.pairedBaseline.min, q1: e.pairedBaseline.q1, median: e.pairedBaseline.median, q3: e.pairedBaseline.q3, max: e.pairedBaseline.max, mean: e.pairedBaseline.mean, items: e.pairedBaseline.values } : null);
  const colors = entries.map((e) => decisionColor(e.decision));
  const hasBaseline = baselineData.some((d) => d !== null);

  const chartData = JSON.stringify({ labels, candidateData, baselineData, colors, hasBaseline, unit });

  return `
    <div class="dist-chart">
      <h3>${escapeHtml(variantName)}</h3>
      <div class="dist-chart-scroll"><canvas id="${chartId}"></canvas></div>
      <script type="application/json" id="${chartId}-data">${chartData}<\/script>
    </div>`;
}

function discoverVariants(attempts: ReportAttempt[]): { id: string; name: string }[] {
  const first = attempts.find((a) => a.result.android?.variants.length || a.result.jvm?.variants.length);
  if (!first) return [];
  return (first.result.android?.variants ?? first.result.jvm?.variants ?? []).map((v) => ({ id: v.id, name: v.name }));
}

function renderDistributionCharts(attempts: ReportAttempt[]): string {
  const variants = discoverVariants(attempts);
  const metrics = metricsForResult(attempts[0]?.result ?? {} as any);
  if (variants.length === 0 || metrics.length === 0) return "";

  const charts = variants.flatMap((variant) =>
    metrics.map((metric) => {
      const entries = buildChartEntries(attempts, variant.id, metric);
      return renderDistributionChart(`${variant.name} — ${metric.name}`, entries, metric.unit);
    })
  ).filter(Boolean);

  if (charts.length === 0) return "";
  return `
    <section class="hero" id="distributions">
      <div class="eyebrow">Sample distributions</div>
      <h2>Per-attempt sample spread</h2>
      <p class="lead">Box plots show IQR (box), median (line), mean (diamond), min/max (whiskers), and individual sample dots. Paired baseline shown alongside each candidate when interleaved measurement is enabled.</p>
      ${charts.join("\n")}
    </section>`;
}

function referencedAttemptIds(attempt: ReportAttempt): string[] {
  const text = (attempt.record?.summary ?? "") + " " + (attempt.record?.comparison?.reasons ?? []).join(" ");
  const ids = [...text.matchAll(/\bAR-\d+/gi)].map((m) => m[0].toUpperCase());
  const own = attempt.id.toUpperCase();
  return [...new Set(ids.filter((id) => id !== own))];
}

function renderAttemptCharts(attempt: ReportAttempt, baseline: BenchmarkResult, allAttempts: ReportAttempt[]): string {
  if (attempt.status === "baseline") return "";
  const metrics = metricsForResult(attempt.result);
  if (metrics.length === 0) return "";
  const variants = (attempt.result.android?.variants ?? attempt.result.jvm?.variants ?? []).map((v) => ({ id: v.id, name: v.name }));
  if (variants.length === 0) return "";

  const baselineAttempt: ReportAttempt = { id: "BASE", title: "Baseline", status: "baseline", statusClass: "baseline", result: baseline };
  const refIds = referencedAttemptIds(attempt);
  const refAttempts = refIds
    .map((id) => allAttempts.find((a) => a.id.toUpperCase() === id))
    .filter((a): a is ReportAttempt => !!a);
  const chartAttempts = [baselineAttempt, ...refAttempts, attempt];

  const charts = variants.flatMap((variant) =>
    metrics.map((metric) => {
      const entries = buildChartEntries(chartAttempts, variant.id, metric);
      return renderDistributionChart(`${variant.name} — ${metric.name}`, entries, metric.unit);
    })
  ).filter(Boolean);

  if (charts.length === 0) return "";
  return `<div class="attempt-charts">${charts.join("\n")}</div>`;
}

function renderAttempt(attempt: ReportAttempt, baseline: BenchmarkResult, knownChanges: Set<string>, allAttempts: ReportAttempt[]): string {
  const record = attempt.record;
  const result = attempt.result;
  const comparison = record?.comparison;
  const reasons = comparison?.reasons?.length ? comparison.reasons : [result.ok ? "Candidate passed validity checks." : result.error ?? "Candidate failed."];
  const patch = attempt.patch?.diff ?? "";
  const patchNote = attempt.patch
    ? `Base: ${shortSha(attempt.patch.baseCommitSha)} · ${attempt.patch.contextLines} context lines · patch table includes old/new line numbers.`
    : attempt.patchUnavailable ?? "Patch was not captured for this attempt.";

  return `
    <section class="attempt ${attempt.statusClass}" id="${attempt.id.toLowerCase()}">
      <header class="attempt-head">
        <div>
          <p class="kicker">${escapeHtml(attempt.id)} · ${escapeHtml(attempt.status)}</p>
          <h2>${escapeHtml(attempt.title)}</h2>
        </div>
        <span class="badge ${attempt.statusClass}">${escapeHtml(attempt.status)}</span>
      </header>

      <div class="metrics">
        ${renderMetrics(attempt, baseline)}
      </div>

      ${renderComparisonTable(attempt, baseline)}

      ${renderAttemptCharts(attempt, baseline, allAttempts)}

      <div class="explain-grid">
        <article><h3>What / why</h3><p>${escapeHtml(record?.summary ?? "Baseline reference measurement.")}</p></article>
        <article><h3>Outcome</h3><p>${escapeHtml(formatMetricSummary(result))}</p></article>
        <article><h3>Decision notes</h3><ul>${reasons.map((reason) => `<li>${escapeHtml(reason)}</li>`).join("")}</ul></article>
      </div>

      ${renderAndroidDiagnostics(result)}

      <details open>
        <summary>Patch with line numbers <span>${escapeHtml(patchNote)}</span></summary>
        <div class="patch-tabs" data-tabs="${attempt.id.toLowerCase()}">
          <div class="tab-buttons" role="tablist" aria-label="Patch views">
            <button type="button" class="tab-button active" data-tab-target="${attempt.id.toLowerCase()}-focused">Focused patch</button>
            <button type="button" class="tab-button" data-tab-target="${attempt.id.toLowerCase()}-full">Full patch vs baseline</button>
          </div>
          <div class="tab-panel active" id="${attempt.id.toLowerCase()}-focused">
            <p class="tab-help">Highlights changed lines not seen in referenced or earlier attempts; known lines are dimmed.</p>
            <div class="patch-scroll">${patchLineTable(patch, knownChanges)}</div>
          </div>
          <div class="tab-panel" id="${attempt.id.toLowerCase()}-full">
            <p class="tab-help">Complete candidate patch against the baseline.</p>
            <div class="patch-scroll">${patchLineTable(patch)}</div>
          </div>
        </div>
      </details>
    </section>`;
}

export async function generateHtmlReport(pi: ExtensionAPI, root: string, signal?: AbortSignal): Promise<string> {
  chartIdCounter = 0;
  const paths = runPaths(root);
  const config = await readJson<RunConfig>(paths.config);
  const baseline = await readJson<BenchmarkResult>(paths.baseline);
  const best = await readJsonIfExists<any>(paths.best);
  const records = await readExperimentRecords(paths.log);
  const keptCommits = await keptCandidateCommits(pi, root, config.baselineSha, signal);

  const attemptNumberOffset = config.attemptNumberOffset ?? 0;
  const attempts: ReportAttempt[] = [{
    id: "BASE",
    title: "Baseline",
    status: "baseline",
    statusClass: "baseline",
    result: baseline,
    patchUnavailable: `No patch. Baseline commit ${config.baselineSha}.`,
  }];

  for (const record of records) {
    const id = record.attemptId ?? `AR-${String(attemptNumberOffset + record.experimentNumber).padStart(2, "0")}`;
    const fallbackKeptCommitSha = record.effectiveDecision === "keep" ? keptCommits.shift() : undefined;
    const commitSha = record.attemptCommitSha ?? fallbackKeptCommitSha;
    const patch = record.patch?.diff?.trim() ? record.patch : commitSha ? await commitPatch(pi, root, commitSha, signal) : undefined;
    attempts.push({
      id,
      title: titleFromSummary(record.summary),
      status: record.effectiveDecision,
      statusClass: statusClass(record.effectiveDecision),
      record,
      result: record.result,
      patch,
      patchUnavailable: record.patch ? "Patch was empty for this attempt." : "Patch was not captured for this attempt.",
    });
  }

  const nav = attempts.map((attempt) => {
    const delta = baselineDelta(attempt, baseline, "allocatedBytes");
    return `<a class="nav-row ${attempt.statusClass}" href="#${attempt.id.toLowerCase()}"><span>${escapeHtml(attempt.id)}</span><strong>${escapeHtml(attempt.title)}</strong><em>${escapeHtml(attempt.status)} · ${escapeHtml(delta)} vs baseline</em></a>`;
  }).join("\n");

  const knownChanges = await knownChangesFromReferencedRuns(pi, config, signal);
  const renderedAttempts = attempts.map((attempt) => {
    const knownBeforeAttempt = new Set(knownChanges);
    const html = renderAttempt(attempt, baseline, knownBeforeAttempt, attempts);
    if (attempt.patch?.diff) {
      for (const key of collectChangedLineKeys(attempt.patch.diff)) knownChanges.add(key);
    }
    return html;
  });

  const referencedAttempts = (config.referenceRuns ?? []).flatMap((run) => run.attempts.map((attempt) => ({ run, attempt })));
  const referencedHtml = referencedAttempts.length
    ? `<section class="hero references" id="referenced-runs"><div class="eyebrow">Referenced previous attempts</div><h2>Already tried before this run</h2><p class="lead">The worker prompt includes these attempts and should prioritize new ideas instead of repeating them.</p><ul>${referencedAttempts.map(({ run, attempt }) => `<li><strong>AR-${String(attempt.attemptNumber).padStart(2, "0")}</strong> <span>${escapeHtml(run.runId)} · ${escapeHtml(attempt.decision)} · ${escapeHtml(formatDelta(attempt.allocationDeltaPct))}</span><br />${escapeHtml(attempt.summary)}</li>`).join("")}</ul></section>`
    : "";
  const generatedAt = new Date().toISOString();
  const bestSummary = best ? formatMetricSummary(best) : "No best result recorded yet.";
  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Autoresearch Report — ${escapeHtml(config.runId)}</title>
  <style>
    :root { --bg:#0b1020; --panel:#121a31; --panel2:#18223f; --text:#f8fbff; --muted:#aeb9d6; --line:rgba(255,255,255,.14); --green:#62e6a8; --red:#ff718d; --yellow:#f7d774; --blue:#69d7ff; --purple:#b08cff; }
    * { box-sizing: border-box; }
    html { scroll-behavior: smooth; }
    body { margin:0; color:var(--text); background: radial-gradient(circle at 20% 0%, rgba(105,215,255,.20), transparent 30rem), linear-gradient(180deg, #0b1020 0%, #0d1324 100%); font: 15px/1.55 Inter, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
    a { color:#bdecff; text-decoration:none; } a:hover { text-decoration:underline; }
    code, pre, table.diff-table { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace; }
    .layout { display:grid; grid-template-columns: 320px minmax(0, 1fr); min-height:100vh; }
    aside { position:sticky; top:0; height:100vh; overflow:auto; padding:22px; border-right:1px solid var(--line); background:rgba(7,10,20,.76); backdrop-filter: blur(16px); }
    aside h1 { margin:0 0 6px; font-size:22px; letter-spacing:-.03em; }
    aside p { margin:0 0 18px; color:var(--muted); font-size:13px; }
    .nav-row { display:grid; gap:2px; padding:11px 12px; margin:7px 0; border:1px solid transparent; border-radius:14px; color:var(--text); }
    .nav-row:hover { background:rgba(255,255,255,.06); border-color:var(--line); text-decoration:none; }
    .nav-row span { color:#d8f6ff; font-weight:900; font-family:ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
    .nav-row strong { font-size:13px; line-height:1.25; }
    .nav-row em { color:var(--muted); font-style:normal; font-size:12px; }
    main { width:min(1280px, calc(100% - 48px)); margin:0 auto; padding:44px 0 72px; }
    .hero, .attempt { border:1px solid var(--line); border-radius:24px; background:linear-gradient(180deg, rgba(18,26,49,.92), rgba(18,26,49,.70)); box-shadow:0 22px 70px rgba(0,0,0,.32); }
    .hero { padding:32px; margin-bottom:24px; }
    .eyebrow, .kicker { color:#d8f6ff; font-weight:900; letter-spacing:.08em; text-transform:uppercase; font-size:12px; }
    .hero h2 { margin:8px 0 12px; font-size:clamp(34px, 5vw, 62px); line-height:1; letter-spacing:-.055em; }
    .lead { max-width:900px; color:var(--muted); font-size:18px; }
    .quick-stats, .metrics, .explain-grid { display:grid; gap:14px; }
    .quick-stats { grid-template-columns:repeat(3, 1fr); margin-top:22px; }
    .metrics { grid-template-columns:repeat(4, 1fr); margin:20px 0; }
    .quick-stats div, .metrics div, article { padding:16px; border:1px solid var(--line); border-radius:16px; background:rgba(255,255,255,.04); }
    span, .quick-stats span, .metrics span { color:var(--muted); font-size:12px; display:block; }
    .quick-stats strong, .metrics strong { display:block; margin:3px 0; font-size:24px; letter-spacing:-.03em; }
    em { color:var(--muted); font-style:normal; font-size:12px; }
    .attempt { margin:24px 0; padding:26px; scroll-margin-top:24px; }
    .attempt-head { display:flex; align-items:flex-start; justify-content:space-between; gap:20px; margin-bottom:8px; }
    .attempt-head h2 { margin:5px 0 0; font-size:clamp(24px, 3vw, 38px); line-height:1.1; letter-spacing:-.04em; }
    .badge { display:inline-flex; padding:7px 11px; border-radius:999px; color:#07111f; font-weight:900; text-transform:uppercase; font-size:12px; }
    .badge.kept { background:var(--green); } .badge.discarded, .badge.crashed { background:var(--red); } .badge.baseline { background:var(--blue); }
    .explain-grid { grid-template-columns:1fr 1fr 1fr; margin-bottom:18px; }
    article h3 { margin:0 0 8px; font-size:15px; } article p { margin:0; color:var(--muted); } article ul { margin:0; padding-left:18px; color:var(--muted); }
    .references ul { margin:18px 0 0; padding-left:20px; color:var(--muted); } .references li { margin:10px 0; } .references strong { color:var(--text); } .references span { display:inline; margin-left:8px; }
    details { border:1px solid var(--line); border-radius:18px; overflow:hidden; background:rgba(2,5,14,.55); }
    details.artifacts { margin-bottom:18px; }
    details.artifacts table { width:100%; border-collapse:collapse; }
    details.artifacts th, details.artifacts td { padding:10px 12px; border-top:1px solid rgba(255,255,255,.08); text-align:left; vertical-align:top; }
    summary { cursor:pointer; padding:14px 18px; font-weight:850; background:rgba(255,255,255,.05); } summary span { display:inline; margin-left:8px; }
    .tab-buttons { display:flex; gap:8px; padding:12px 12px 0; background:rgba(255,255,255,.025); }
    .tab-button { appearance:none; border:1px solid var(--line); border-radius:999px; padding:8px 12px; color:var(--muted); background:rgba(255,255,255,.04); cursor:pointer; font-weight:800; }
    .tab-button.active { color:#07111f; background:var(--blue); border-color:transparent; }
    .tab-panel { display:none; } .tab-panel.active { display:block; }
    .tab-help, .focused-summary { margin:0; padding:10px 18px; color:var(--muted); background:rgba(255,255,255,.025); border-top:1px solid rgba(255,255,255,.06); }
    .focused-summary strong { color:var(--text); }
    .patch-scroll { overflow:auto; max-height:760px; }
    table.diff-table { width:100%; border-collapse:collapse; font-size:12px; line-height:1.45; }
    .diff-table th { position:sticky; top:0; z-index:1; padding:7px 10px; color:var(--muted); text-align:right; background:#11182d; border-bottom:1px solid var(--line); }
    .diff-table th:nth-child(3) { text-align:left; }
    .diff-table td { padding:0 10px; white-space:pre; vertical-align:top; }
    .diff-table td:nth-child(1), .diff-table td:nth-child(2) { width:62px; color:#7f8aa8; text-align:right; user-select:none; border-right:1px solid rgba(255,255,255,.08); }
    .diff-table td:nth-child(3) { min-width:720px; }
    tr.meta td, tr.hunk td { color:#b8c7f4; background:rgba(105,215,255,.07); font-weight:700; }
    tr.add td { background:rgba(98,230,168,.10); } tr.add td:nth-child(3) { color:#b7ffd9; }
    tr.del td { background:rgba(255,113,141,.10); } tr.del td:nth-child(3) { color:#ffc2ce; }
    tr.novel-change td { background:rgba(247,215,116,.20); } tr.novel-change td:nth-child(3) { color:#fff4c2; font-weight:800; }
    tr.known-change td { opacity:.46; background:rgba(255,255,255,.035); } tr.known-change td:nth-child(3) { color:#aeb9d6; }
    .line-note { display:inline; margin-left:10px; color:#7f8aa8; font-size:11px; font-weight:700; }
    tr.ctx td { color:#eef7ff; }
    .empty-patch { margin:0; padding:18px; color:var(--muted); }
    .dist-chart { margin:22px 0 0; } .dist-chart h3 { margin:0 0 8px; font-size:15px; }
    .attempt-charts { display:grid; grid-template-columns:repeat(2, 1fr); gap:14px; margin:14px 0; }
    .comparison-tables { display:grid; grid-template-columns:repeat(auto-fill, minmax(480px, 1fr)); gap:14px; margin:14px 0; }
    .comparison-table h4 { margin:0 0 8px; font-size:14px; color:#d8f6ff; }
    .comparison-table table { width:100%; border-collapse:collapse; font-size:13px; }
    .comparison-table th, .comparison-table td { padding:8px 12px; border:1px solid var(--line); text-align:left; }
    .comparison-table th { background:rgba(255,255,255,.05); color:var(--muted); font-weight:700; font-size:12px; }
    .comparison-table td:first-child { color:var(--muted); } .comparison-table td:nth-child(4) { font-weight:600; }
    .comparison-table tr.paired td { color:var(--muted); font-size:12px; opacity:.7; }
    .dist-chart-scroll { overflow-x:auto; padding-bottom:8px; min-height:350px; }
    .dist-legend { display:flex; flex-wrap:wrap; gap:14px; margin:8px 0 0; color:var(--muted); font-size:12px; } .dist-legend span { display:inline-flex; align-items:center; gap:5px; } .dist-legend svg { flex-shrink:0; vertical-align:middle; }
    @media (max-width: 980px) { .layout { grid-template-columns:1fr; } aside { position:relative; height:auto; } .quick-stats, .metrics, .explain-grid { grid-template-columns:1fr; } main { width:calc(100% - 28px); padding-top:18px; } }
  </style>
  <script src="https://cdn.jsdelivr.net/npm/chart.js@4/dist/chart.umd.min.js"></script>
  <script src="https://cdn.jsdelivr.net/npm/@sgratzl/chartjs-chart-boxplot@4/build/index.umd.min.js"></script>
</head>
<body>
  <div class="layout">
    <aside>
      <h1>Autoresearch Report</h1>
      <p>Run ${escapeHtml(config.runId)}<br />Generated ${escapeHtml(generatedAt)}</p>
      ${referencedAttempts.length ? `<a class="nav-row" href="#referenced-runs"><span>REF</span><strong>Previous attempts</strong><em>${referencedAttempts.length} referenced</em></a>` : ""}
      <nav aria-label="Attempt navigation">${nav}</nav>
    </aside>
    <main>
      <section class="hero" id="top">
        <div class="eyebrow">${escapeHtml(config.scenarioName ?? "Sentry Java SDK overhead experiments")}</div>
        <h2>Per-change results with measured outcome and patch context</h2>
        <p class="lead">This report is generated automatically from <code>autoresearch.jsonl</code>. All percentages in this report are relative to the original baseline, so attempts are directly comparable. Patch blocks use expanded unified diffs with per-line old/new line numbers. The focused patch tab highlights changed lines that are new compared with referenced and earlier attempts. Candidate attempt numbers continue after referenced prior runs.</p>
        <div class="quick-stats">
          <div><span>Scenario</span><strong>${escapeHtml(config.scenarioId ?? "jvm-mixed")}</strong><em>${escapeHtml(baseline.android ? `${config.runnerType ?? "android"}, startup=${config.androidStartupMode ?? "first-run"}` : config.runnerType ?? "jvm-gradle-fake-relay")}</em></div>
          <div><span>Baseline</span><strong>${escapeHtml(formatMetricSummary(baseline))}</strong><em>${config.artifactRoot ? `Artifacts: ${escapeHtml(config.artifactRoot)}` : ""}</em></div>
          <div><span>Current best</span><strong>${escapeHtml(bestSummary)}</strong></div>
          <div><span>Progress</span><strong>${records.length}/${config.batchLimit}</strong><em>${records.some((record) => record.batchComplete) ? "batch complete" : "batch in progress"}</em></div>
        </div>
      </section>
      ${renderDistributionCharts(attempts)}
      ${referencedHtml}
      ${renderedAttempts.join("\n")}
    </main>
  </div>
  <script>
    document.addEventListener('click', (event) => {
      const button = event.target.closest('.tab-button');
      if (!button) return;
      const tabs = button.closest('.patch-tabs');
      if (!tabs) return;
      tabs.querySelectorAll('.tab-button').forEach((item) => item.classList.toggle('active', item === button));
      const target = button.getAttribute('data-tab-target');
      tabs.querySelectorAll('.tab-panel').forEach((panel) => panel.classList.toggle('active', panel.id === target));
    });
  </script>
  <script>
    document.addEventListener('DOMContentLoaded', () => {
      document.querySelectorAll('canvas[id^="dist-chart-"]').forEach((canvas) => {
        const dataEl = document.getElementById(canvas.id + '-data');
        if (!dataEl) return;
        const d = JSON.parse(dataEl.textContent);
        const datasets = [];
        if (d.hasBaseline) {
          datasets.push({
            label: 'Paired baseline',
            data: d.baselineData.map((b) => b ? b.items : null),
            minStats: 'min',
            maxStats: 'max',
            backgroundColor: 'rgba(105,215,255,.15)',
            borderColor: 'rgba(105,215,255,.5)',
            borderWidth: 1,
            meanBackgroundColor: 'rgba(105,215,255,.6)',
            meanBorderColor: 'rgba(105,215,255,.6)',
            meanRadius: 4,
            medianColor: 'rgba(105,215,255,.8)',
            itemRadius: 2,
            itemBackgroundColor: 'rgba(105,215,255,.3)',
          });
        }
        datasets.push({
          label: 'Candidate',
          data: d.candidateData.map((c) => c ? c.items : null),
          minStats: 'min',
          maxStats: 'max',
          backgroundColor: d.colors.map((c) => c + '30'),
          borderColor: d.colors,
          borderWidth: 1.5,
          meanBackgroundColor: d.colors.map((c) => c + 'B0'),
          meanBorderColor: d.colors,
          meanRadius: 4,
          medianColor: d.colors,
          itemRadius: 3,
          itemBackgroundColor: d.colors.map((c) => c + '70'),
        });
        new Chart(canvas, {
          type: 'boxplot',
          data: { labels: d.labels, datasets },
          options: {
            responsive: true,
            maintainAspectRatio: false,
            interaction: { mode: 'nearest', axis: 'x', intersect: false },
            plugins: {
              legend: { display: d.hasBaseline, labels: { color: '#aeb9d6', font: { size: 11 } } },
              tooltip: {
                backgroundColor: '#18223f',
                titleColor: '#f8fbff',
                bodyColor: '#aeb9d6',
                borderColor: 'rgba(255,255,255,.14)',
                borderWidth: 1,
                padding: 12,
                callbacks: {
                  label: function(ctx) {
                    const raw = ctx.parsed || ctx.raw;
                    if (!raw || typeof raw !== 'object') return null;
                    if (raw.median == null && raw.min == null) return null;
                    const u = d.unit;
                    const fmt = (v) => v == null ? 'n/a' : u === 'ms' ? v.toFixed(1) + 'ms' : Math.round(v).toLocaleString() + 'B';
                    return [
                      ctx.dataset.label + ': ' + d.labels[ctx.dataIndex],
                      'Median: ' + fmt(raw.median) + '  Mean: ' + fmt(raw.mean),
                      'Q1: ' + fmt(raw.q1) + '  Q3: ' + fmt(raw.q3),
                      'Min: ' + fmt(raw.min) + '  Max: ' + fmt(raw.max),
                      'Samples: ' + (raw.items || []).length,
                    ];
                  }
                }
              }
            },
            scales: {
              x: { ticks: { color: '#aeb9d6', font: { size: 10 }, maxRotation: 45, minRotation: 25 }, grid: { color: 'rgba(255,255,255,.06)' } },
              y: { beginAtZero: false, ticks: { color: '#7f8aa8', font: { size: 11 }, callback: function(v) { return d.unit === 'ms' ? v + '' : (v/1000).toFixed(0) + 'K'; } }, grid: { color: 'rgba(255,255,255,.06)' } },
            },
          },
        });
      });
    });
  </script>
</body>
</html>
`;

  await fsp.writeFile(paths.report, html, "utf8");
  return paths.report;
}
