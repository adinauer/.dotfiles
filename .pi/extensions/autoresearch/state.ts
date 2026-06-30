import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

export type Decision = "keep" | "discard" | "crash";

export interface ReferenceRunAttempt {
  attemptNumber: number;
  decision: Decision;
  summary: string;
  allocationDeltaPct: number | null;
  reasons: string[];
}

export interface ReferenceRunSummary {
  runId: string;
  path: string;
  attemptNumberOffset: number;
  experimentCount: number;
  firstAttemptNumber: number | null;
  lastAttemptNumber: number | null;
  bestCommitSha?: string;
  attempts: ReferenceRunAttempt[];
}

export type AndroidStartupMode = "first-run" | "secondary-clean";

export interface RunConfig {
  runId: string;
  repo: string;
  baselineRef: string;
  baselineSha: string;
  worktreePath: string;
  branchName: string;
  createdAt: string;
  batchLimit: number;
  batchSize?: number;
  samples: number;
  warmups: number;
  cpuWallRegressionThreshold: number;
  attemptNumberOffset: number;
  referenceRuns?: ReferenceRunSummary[];
  scenarioId?: string;
  scenarioName?: string;
  runnerType?: string;
  artifactRoot?: string;
  androidDeviceSerial?: string;
  androidDeviceModel?: string;
  androidRegressionTolerance?: number;
  androidFirstCaptureGuardTolerance?: number;
  androidBtraceEnabled?: boolean;
  androidBtraceDurationSeconds?: number;
  androidBtraceSampleIntervalNs?: number;
  androidInterleavedBaseline?: boolean;
  androidStartupMode?: AndroidStartupMode;
  userInstructions?: string;
}

export interface BenchmarkSample {
  allocatedBytes: number;
  gcCount: number;
  gcTimeMs: number;
  cpuTimeMs: number;
  wallTimeMs: number;
}

export interface RelaySummary {
  envelopes: number;
  itemTypes: Record<string, number>;
}

export interface ArtifactRef {
  relativePath: string;
  absolutePath: string;
}

export interface AndroidHotspot {
  name: string;
  durationMs: number;
}

export interface AndroidVariantSample {
  durationMs: number;
  firstCaptureMs: number;
  executorAfterCaptureDelayMs: number;
  trace?: ArtifactRef;
  rawOutput?: string;
}

export interface AndroidBtraceDiagnostic {
  ok: boolean;
  durationSeconds: number;
  sampleIntervalNs?: number;
  trace?: ArtifactRef;
  rawOutput?: string;
  error?: string;
}

export interface AndroidVariantResult {
  id: string;
  name: string;
  metricName: string;
  medianDurationMs: number;
  medianFirstCaptureMs: number;
  medianExecutorAfterCaptureDelayMs: number;
  baselineMedianDurationMs?: number;
  baselineMedianFirstCaptureMs?: number;
  baselineMedianExecutorAfterCaptureDelayMs?: number;
  medianDurationDeltaMs?: number;
  medianDurationDeltaPct?: number;
  pairedBaselineSamples?: AndroidVariantSample[];
  samples: AndroidVariantSample[];
  btrace?: AndroidBtraceDiagnostic;
  hotspots?: AndroidHotspot[];
}

export interface AndroidBenchmarkDetails {
  deviceSerial: string;
  deviceModel?: string;
  artifactRoot: string;
  variants: AndroidVariantResult[];
}

export interface JvmVariantResult {
  id: string;
  name: string;
  performanceEnabled: boolean;
  metrics: BenchmarkSample;
  samples: BenchmarkSample[];
  relay: RelaySummary;
  pairedBaselineMetrics?: BenchmarkSample;
  pairedBaselineSamples?: BenchmarkSample[];
  pairedBaselineRelay?: RelaySummary;
  rawOutput?: string;
}

export interface JvmBenchmarkDetails {
  variants: JvmVariantResult[];
}

export interface BenchmarkResult {
  ok: boolean;
  kind: "baseline" | "candidate";
  runId: string;
  measuredAt: string;
  commitSha: string;
  metrics: BenchmarkSample;
  samples: BenchmarkSample[];
  relay: RelaySummary;
  rawOutput?: string;
  error?: string;
  android?: AndroidBenchmarkDetails;
  jvm?: JvmBenchmarkDetails;
}

export interface BestState extends BenchmarkResult {
  bestCommitSha: string;
  experimentNumber: number;
  summary: string;
}

export interface CandidatePatch {
  baseCommitSha: string;
  contextLines: number;
  diff: string;
}

export interface CurrentResult extends BenchmarkResult {
  worktreeDirty: boolean;
  patch?: CandidatePatch;
}

export interface ExperimentRecord {
  type: "experiment";
  timestamp: string;
  runId: string;
  experimentNumber: number;
  attemptId?: string;
  attemptBranchName?: string;
  attemptCommitSha?: string;
  requestedDecision: Decision;
  effectiveDecision: Decision;
  summary: string;
  result: BenchmarkResult;
  comparison: Comparison;
  patch?: CandidatePatch;
  batchComplete: boolean;
}

export interface Comparison {
  valid: boolean;
  improved: boolean;
  guardrailsPassed: boolean;
  envelopeEquivalent: boolean;
  allocationDeltaPct: number | null;
  gcTimeDeltaPct: number | null;
  gcCountDeltaPct: number | null;
  cpuDeltaPct: number | null;
  wallDeltaPct: number | null;
  reasons: string[];
}

export function expandHome(value: string): string {
  if (value === "~") return os.homedir();
  if (value.startsWith("~/")) return path.join(os.homedir(), value.slice(2));
  return value;
}

export function defaultRunId(now = new Date()): string {
  const stamp = now.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
  return `${stamp.toLowerCase()}-${Math.random().toString(36).slice(2, 8)}`;
}

export function runPaths(root: string) {
  return {
    root,
    stateDir: path.join(root, ".autoresearch"),
    benchmarkDir: path.join(root, ".autoresearch", "benchmark"),
    config: path.join(root, ".autoresearch", "config.json"),
    baseline: path.join(root, ".autoresearch", "baseline.json"),
    current: path.join(root, ".autoresearch", "current.json"),
    best: path.join(root, ".autoresearch", "best.json"),
    log: path.join(root, "autoresearch.jsonl"),
    readme: path.join(root, "autoresearch.md"),
    ideas: path.join(root, "autoresearch.ideas.md"),
    report: path.join(root, "autoresearch-report.html"),
  };
}

export async function ensureDir(dir: string): Promise<void> {
  await fsp.mkdir(dir, { recursive: true });
}

export async function writeJson(file: string, value: unknown): Promise<void> {
  await ensureDir(path.dirname(file));
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  await fsp.writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  await fsp.rename(tmp, file);
}

export async function readJson<T>(file: string): Promise<T> {
  return JSON.parse(await fsp.readFile(file, "utf8")) as T;
}

export async function readJsonIfExists<T>(file: string): Promise<T | null> {
  try {
    return await readJson<T>(file);
  } catch (error: any) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
}

export async function appendJsonl(file: string, value: unknown): Promise<void> {
  await fsp.appendFile(file, `${JSON.stringify(value)}\n`, "utf8");
}

export function findRunRoot(cwd: string): string | null {
  let current = path.resolve(cwd);
  while (true) {
    if (fs.existsSync(path.join(current, ".autoresearch", "config.json"))) return current;
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

export async function loadRun(cwd: string): Promise<{ root: string; config: RunConfig }> {
  const root = findRunRoot(cwd);
  if (!root) throw new Error("No autoresearch run found. Start one with /autoresearch start or run from an experiment worktree.");
  return { root, config: await readJson<RunConfig>(runPaths(root).config) };
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

export function summarizeSamples(samples: BenchmarkSample[]): BenchmarkSample {
  return {
    allocatedBytes: median(samples.map((s) => s.allocatedBytes)),
    gcCount: median(samples.map((s) => s.gcCount)),
    gcTimeMs: median(samples.map((s) => s.gcTimeMs)),
    cpuTimeMs: median(samples.map((s) => s.cpuTimeMs)),
    wallTimeMs: median(samples.map((s) => s.wallTimeMs)),
  };
}

function pct(candidate: number, base: number): number | null {
  if (!Number.isFinite(candidate) || !Number.isFinite(base) || base === 0) return null;
  return ((candidate - base) / base) * 100;
}

function sameItemTypes(a: RelaySummary, b: RelaySummary): boolean {
  const keys = new Set([...Object.keys(a.itemTypes), ...Object.keys(b.itemTypes)]);
  for (const key of keys) {
    if ((a.itemTypes[key] ?? 0) !== (b.itemTypes[key] ?? 0)) return false;
  }
  return a.envelopes === b.envelopes;
}

function androidVariantMap(result: BenchmarkResult): Map<string, AndroidVariantResult> {
  return new Map((result.android?.variants ?? []).map((variant) => [variant.id, variant]));
}

function jvmVariantMap(result: BenchmarkResult): Map<string, JvmVariantResult> {
  return new Map((result.jvm?.variants ?? []).map((variant) => [variant.id, variant]));
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function normalizedPct(candidate: number, candidateBase: number, best: number, bestBase: number): number | null {
  if (!Number.isFinite(candidate) || !Number.isFinite(candidateBase) || !Number.isFinite(best) || !Number.isFinite(bestBase) || candidateBase === 0 || bestBase === 0) return null;
  return pct(candidate / candidateBase, best / bestBase);
}

function compareAndroidResult(candidate: BenchmarkResult, best: BenchmarkResult, baseline: BenchmarkResult, threshold: number, guardThreshold = threshold): Comparison {
  const reasons: string[] = [];
  if (!candidate.ok) reasons.push(candidate.error || "candidate did not produce valid Android metrics");

  const candidateVariants = androidVariantMap(candidate);
  const bestVariants = androidVariantMap(best);
  const baselineVariants = androidVariantMap(baseline);
  const variantIds = [...baselineVariants.keys()];

  let improvedAny = false;
  let regressed = false;
  const deltas: number[] = [];
  for (const id of variantIds) {
    const candidateVariant = candidateVariants.get(id);
    const bestVariant = bestVariants.get(id);
    if (!candidateVariant || !bestVariant) {
      reasons.push(`missing Android variant measurement: ${id}`);
      regressed = true;
      continue;
    }

    const delta = pct(candidateVariant.medianDurationMs, bestVariant.medianDurationMs);
    if (delta != null) deltas.push(delta);
    if (delta != null && delta < 0) improvedAny = true;
    if (delta != null && delta > threshold * 100) {
      regressed = true;
      reasons.push(`${candidateVariant.name} startup regressed by ${delta.toFixed(2)}%, beyond ${(threshold * 100).toFixed(1)}% tolerance`);
    }

    if (!isFiniteNumber(candidateVariant.medianFirstCaptureMs) || !isFiniteNumber(candidateVariant.medianExecutorAfterCaptureDelayMs)) {
      regressed = true;
      reasons.push(`${candidateVariant.name} missing post-start first capture guard metrics`);
      continue;
    }

    if (!isFiniteNumber(bestVariant.medianFirstCaptureMs) || !isFiniteNumber(bestVariant.medianExecutorAfterCaptureDelayMs)) {
      regressed = true;
      reasons.push(`${bestVariant.name} best run is missing post-start first capture guard metrics`);
      continue;
    }

    const firstCaptureDelta = pct(candidateVariant.medianFirstCaptureMs, bestVariant.medianFirstCaptureMs);
    if (firstCaptureDelta != null && firstCaptureDelta > guardThreshold * 100) {
      regressed = true;
      reasons.push(`${candidateVariant.name} first capture guard regressed by ${firstCaptureDelta.toFixed(2)}%, beyond ${(guardThreshold * 100).toFixed(1)}% tolerance`);
    }

    // Executor delay after capture is too noisy (2-3s range within a single experiment)
    // to use as a guardrail. Kept in raw data but not used for decisions.
  }

  const allocationDeltaPct = deltas.length ? deltas.reduce((sum, value) => sum + value, 0) / deltas.length : null;
  const envelopeEquivalent = candidate.ok;
  const guardrailsPassed = candidate.ok && !regressed;
  const improved = candidate.ok && improvedAny && !regressed;
  if (!improved && candidate.ok && reasons.length === 0) reasons.push("candidate did not improve any co-primary Android startup variant");

  return {
    valid: candidate.ok && variantIds.length > 0 && !variantIds.some((id) => !candidateVariants.has(id)),
    improved,
    guardrailsPassed,
    envelopeEquivalent,
    allocationDeltaPct,
    gcTimeDeltaPct: null,
    gcCountDeltaPct: null,
    cpuDeltaPct: null,
    wallDeltaPct: allocationDeltaPct,
    reasons,
  };
}

function compareJvmResult(candidate: BenchmarkResult, best: BenchmarkResult, baseline: BenchmarkResult, threshold: number): Comparison {
  const reasons: string[] = [];
  if (!candidate.ok) reasons.push(candidate.error || "candidate did not produce valid JVM metrics");

  const candidateVariants = jvmVariantMap(candidate);
  const bestVariants = jvmVariantMap(best);
  const baselineVariants = jvmVariantMap(baseline);
  const variantIds = [...baselineVariants.keys()];

  let improvedAny = false;
  let regressed = false;
  let envelopeEquivalent = candidate.ok;
  const allocationDeltas: number[] = [];
  const gcTimeDeltas: number[] = [];
  const gcCountDeltas: number[] = [];
  const cpuDeltas: number[] = [];
  const wallDeltas: number[] = [];

  for (const id of variantIds) {
    const candidateVariant = candidateVariants.get(id);
    const bestVariant = bestVariants.get(id);
    const baselineVariant = baselineVariants.get(id);
    if (!candidateVariant || !bestVariant || !baselineVariant) {
      reasons.push(`missing JVM variant measurement: ${id}`);
      regressed = true;
      envelopeEquivalent = false;
      continue;
    }

    const comparisonBaselineRelay = candidateVariant.pairedBaselineRelay ?? baselineVariant.relay;
    const variantEnvelopeEquivalent = sameItemTypes(candidateVariant.relay, comparisonBaselineRelay);
    if (!variantEnvelopeEquivalent) {
      envelopeEquivalent = false;
      reasons.push(`${candidateVariant.name} fake Relay envelope count or item types differ from baseline`);
    }

    const candidateBase = candidateVariant.pairedBaselineMetrics ?? baselineVariant.metrics;
    const bestBase = bestVariant.pairedBaselineMetrics ?? baselineVariant.metrics;
    const allocationDelta = normalizedPct(candidateVariant.metrics.allocatedBytes, candidateBase.allocatedBytes, bestVariant.metrics.allocatedBytes, bestBase.allocatedBytes);
    const gcTimeDelta = normalizedPct(candidateVariant.metrics.gcTimeMs, candidateBase.gcTimeMs, bestVariant.metrics.gcTimeMs, bestBase.gcTimeMs);
    const gcCountDelta = normalizedPct(candidateVariant.metrics.gcCount, candidateBase.gcCount, bestVariant.metrics.gcCount, bestBase.gcCount);
    const cpuDelta = normalizedPct(candidateVariant.metrics.cpuTimeMs, candidateBase.cpuTimeMs, bestVariant.metrics.cpuTimeMs, bestBase.cpuTimeMs);
    const wallDelta = normalizedPct(candidateVariant.metrics.wallTimeMs, candidateBase.wallTimeMs, bestVariant.metrics.wallTimeMs, bestBase.wallTimeMs);
    if (allocationDelta != null) allocationDeltas.push(allocationDelta);
    if (gcTimeDelta != null) gcTimeDeltas.push(gcTimeDelta);
    if (gcCountDelta != null) gcCountDeltas.push(gcCountDelta);
    if (cpuDelta != null) cpuDeltas.push(cpuDelta);
    if (wallDelta != null) wallDeltas.push(wallDelta);

    if ((cpuDelta != null && cpuDelta > threshold * 100) || (wallDelta != null && wallDelta > threshold * 100)) {
      regressed = true;
      reasons.push(`${candidateVariant.name} CPU or wall time regressed beyond ${(threshold * 100).toFixed(1)}% guardrail`);
    }

    const candidateAllocRatio = candidateBase.allocatedBytes === 0 ? null : candidateVariant.metrics.allocatedBytes / candidateBase.allocatedBytes;
    const bestAllocRatio = bestBase.allocatedBytes === 0 ? null : bestVariant.metrics.allocatedBytes / bestBase.allocatedBytes;
    const candidateGcCountRatio = candidateBase.gcCount === 0 ? null : candidateVariant.metrics.gcCount / candidateBase.gcCount;
    const bestGcCountRatio = bestBase.gcCount === 0 ? null : bestVariant.metrics.gcCount / bestBase.gcCount;
    const candidateGcTimeRatio = candidateBase.gcTimeMs === 0 ? null : candidateVariant.metrics.gcTimeMs / candidateBase.gcTimeMs;
    const bestGcTimeRatio = bestBase.gcTimeMs === 0 ? null : bestVariant.metrics.gcTimeMs / bestBase.gcTimeMs;
    const allocatedBetter = candidateAllocRatio != null && bestAllocRatio != null && candidateAllocRatio < bestAllocRatio;
    const gcBetter = (candidateGcCountRatio != null && bestGcCountRatio != null && candidateGcCountRatio < bestGcCountRatio)
      || (candidateGcTimeRatio != null && bestGcTimeRatio != null && candidateGcTimeRatio < bestGcTimeRatio);
    const allocationEqual = candidateAllocRatio != null && bestAllocRatio != null && candidateAllocRatio === bestAllocRatio;
    if (allocatedBetter || (allocationEqual && gcBetter)) improvedAny = true;
  }

  const average = (values: number[]) => values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null;
  const guardrailsPassed = candidate.ok && !regressed;
  const improved = candidate.ok && envelopeEquivalent && guardrailsPassed && improvedAny;
  if (!improved && candidate.ok && reasons.length === 0) reasons.push("candidate did not improve allocation/GC score over current best JVM variant");

  return {
    valid: candidate.ok && envelopeEquivalent && variantIds.length > 0 && !variantIds.some((id) => !candidateVariants.has(id)),
    improved,
    guardrailsPassed,
    envelopeEquivalent,
    allocationDeltaPct: average(allocationDeltas),
    gcTimeDeltaPct: average(gcTimeDeltas),
    gcCountDeltaPct: average(gcCountDeltas),
    cpuDeltaPct: average(cpuDeltas),
    wallDeltaPct: average(wallDeltas),
    reasons,
  };
}

export function compareResult(candidate: BenchmarkResult, best: BenchmarkResult, baseline: BenchmarkResult, threshold: number, androidFirstCaptureGuardThreshold = threshold): Comparison {
  if (candidate.android || best.android || baseline.android) {
    return compareAndroidResult(candidate, best, baseline, threshold, androidFirstCaptureGuardThreshold);
  }
  if (candidate.jvm || best.jvm || baseline.jvm) {
    return compareJvmResult(candidate, best, baseline, threshold);
  }

  const reasons: string[] = [];
  if (!candidate.ok) reasons.push(candidate.error || "candidate did not produce valid metrics");

  const envelopeEquivalent = candidate.ok && sameItemTypes(candidate.relay, baseline.relay);
  if (!envelopeEquivalent) reasons.push("fake Relay envelope count or item types differ from baseline");

  const cpuDeltaPct = pct(candidate.metrics.cpuTimeMs, best.metrics.cpuTimeMs);
  const wallDeltaPct = pct(candidate.metrics.wallTimeMs, best.metrics.wallTimeMs);
  const allocationDeltaPct = pct(candidate.metrics.allocatedBytes, best.metrics.allocatedBytes);
  const gcTimeDeltaPct = pct(candidate.metrics.gcTimeMs, best.metrics.gcTimeMs);
  const gcCountDeltaPct = pct(candidate.metrics.gcCount, best.metrics.gcCount);

  const guardrailsPassed =
    candidate.ok &&
    (cpuDeltaPct == null || cpuDeltaPct <= threshold * 100) &&
    (wallDeltaPct == null || wallDeltaPct <= threshold * 100);
  if (!guardrailsPassed) reasons.push(`CPU or wall time regressed beyond ${(threshold * 100).toFixed(1)}% guardrail`);

  const allocatedBetter = candidate.metrics.allocatedBytes < best.metrics.allocatedBytes;
  const gcBetter = candidate.metrics.gcCount < best.metrics.gcCount || candidate.metrics.gcTimeMs < best.metrics.gcTimeMs;
  const allocationEqual = candidate.metrics.allocatedBytes === best.metrics.allocatedBytes;
  const improved = candidate.ok && envelopeEquivalent && guardrailsPassed && (allocatedBetter || (allocationEqual && gcBetter));
  if (!improved && candidate.ok) reasons.push("candidate did not improve allocation/GC score over current best");

  return {
    valid: candidate.ok && envelopeEquivalent,
    improved,
    guardrailsPassed,
    envelopeEquivalent,
    allocationDeltaPct,
    gcTimeDeltaPct,
    gcCountDeltaPct,
    cpuDeltaPct,
    wallDeltaPct,
    reasons,
  };
}

export function formatMetricSummary(result: BenchmarkResult): string {
  if (!result.ok) return `crash: ${result.error ?? "unknown error"}`;
  if (result.android) {
    return result.android.variants
      .map((variant) => {
        const firstCapture = isFiniteNumber(variant.medianFirstCaptureMs) ? `${variant.medianFirstCaptureMs.toFixed(1)}ms` : "n/a";
        const executorDelay = isFiniteNumber(variant.medianExecutorAfterCaptureDelayMs) ? `${variant.medianExecutorAfterCaptureDelayMs.toFixed(1)}ms` : "n/a";
        const pairedBaseline = isFiniteNumber(variant.baselineMedianDurationMs)
          ? ` baseline=${variant.baselineMedianDurationMs.toFixed(1)}ms Δ=${(variant.medianDurationDeltaMs ?? variant.medianDurationMs - variant.baselineMedianDurationMs).toFixed(1)}ms`
          : "";
        return `${variant.id}=${variant.medianDurationMs.toFixed(1)}ms${pairedBaseline} capture=${firstCapture} executor=${executorDelay}`;
      })
      .join("  ") || "android=no variants";
  }
  if (result.jvm) {
    return result.jvm.variants
      .map((variant) => {
        const base = variant.pairedBaselineMetrics;
        const allocDelta = base ? ` Δ=${formatDelta(pct(variant.metrics.allocatedBytes, base.allocatedBytes))}` : "";
        return `${variant.id} alloc=${Math.round(variant.metrics.allocatedBytes).toLocaleString()}B${allocDelta} cpu=${variant.metrics.cpuTimeMs.toFixed(1)}ms wall=${variant.metrics.wallTimeMs.toFixed(1)}ms`;
      })
      .join("  ") || "jvm=no variants";
  }
  const m = result.metrics;
  return [
    `alloc=${Math.round(m.allocatedBytes).toLocaleString()}B`,
    `gc=${m.gcCount} / ${m.gcTimeMs.toFixed(1)}ms`,
    `cpu=${m.cpuTimeMs.toFixed(1)}ms`,
    `wall=${m.wallTimeMs.toFixed(1)}ms`,
    `envelopes=${result.relay.envelopes}`,
    `items=${Object.entries(result.relay.itemTypes).map(([k, v]) => `${k}:${v}`).join(",") || "none"}`,
  ].join("  ");
}

export function formatDelta(value: number | null): string {
  return value == null ? "n/a" : `${value >= 0 ? "+" : ""}${value.toFixed(2)}%`;
}

export function truncateText(value: string, max = 12000): string {
  if (value.length <= max) return value;
  return `${value.slice(0, max)}\n...[truncated ${value.length - max} chars]`;
}
