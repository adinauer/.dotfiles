import * as http from "node:http";
import * as zlib from "node:zlib";
import * as path from "node:path";
import * as fsp from "node:fs/promises";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  type BenchmarkResult,
  type BenchmarkSample,
  type JvmVariantResult,
  type RelaySummary,
  type RunConfig,
  ensureDir,
  runPaths,
  summarizeSamples,
  truncateText,
} from "./state";
import { currentCommit } from "./worktree";
import { SCENARIOS_DIR } from "./scenario";

export interface RelayRuntime {
  port: number;
  summary: () => RelaySummary;
  close: () => Promise<void>;
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'"'"'`)}'`;
}

function sortedItemTypes(itemTypes: Record<string, number>): Record<string, number> {
  return Object.fromEntries(Object.entries(itemTypes).sort(([a], [b]) => a.localeCompare(b)));
}

function readLine(buffer: Buffer, start: number): { line: string; next: number } | null {
  if (start >= buffer.length) return null;
  const end = buffer.indexOf(0x0a, start);
  if (end < 0) return { line: buffer.slice(start).toString("utf8"), next: buffer.length };
  const lineEnd = end > start && buffer[end - 1] === 0x0d ? end - 1 : end;
  return { line: buffer.slice(start, lineEnd).toString("utf8"), next: end + 1 };
}

function parseEnvelopeItems(body: Buffer): string[] {
  const types: string[] = [];
  let cursor = readLine(body, 0)?.next ?? body.length; // envelope header

  while (cursor < body.length) {
    const headerLine = readLine(body, cursor);
    if (!headerLine || !headerLine.line.trim()) break;
    cursor = headerLine.next;

    let header: any = {};
    try {
      header = JSON.parse(headerLine.line);
    } catch {
      types.push("malformed");
      break;
    }

    types.push(String(header.type ?? "unknown"));
    const length = typeof header.length === "number" ? header.length : null;
    if (length == null || length < 0) break;
    cursor += length;
    if (body[cursor] === 0x0a) cursor += 1;
  }

  return types;
}

export async function startFakeRelay(): Promise<RelayRuntime> {
  let envelopes = 0;
  const itemTypes: Record<string, number> = {};

  const server = http.createServer((req, res) => {
    if (req.method !== "POST" || !/^\/api\/[^/]+\/envelope\/?$/.test(req.url ?? "")) {
      res.writeHead(404);
      res.end("not found");
      return;
    }

    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    req.on("end", () => {
      try {
        const raw = Buffer.concat(chunks);
        const encoding = String(req.headers["content-encoding"] ?? "").toLowerCase();
        const body = encoding.includes("gzip") ? zlib.gunzipSync(raw) : raw;
        envelopes += 1;
        for (const type of parseEnvelopeItems(body)) itemTypes[type] = (itemTypes[type] ?? 0) + 1;
        res.writeHead(200, { "content-type": "application/json" });
        res.end("{}");
      } catch (error: any) {
        res.writeHead(400, { "content-type": "text/plain" });
        res.end(error?.message || String(error));
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });

  const address = server.address();
  if (!address || typeof address === "string") throw new Error("fake Relay did not bind a TCP port");

  return {
    port: address.port,
    summary: () => ({ envelopes, itemTypes: sortedItemTypes(itemTypes) }),
    close: () => new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve()))),
  };
}

const JVM_MIN_WARMUPS = 10;
const JVM_QUIESCE_MS = 1_000;

const GRADLE_INIT_SCRIPT = `
allprojects { p ->
  if (p.path != ':sentry') return

  p.plugins.withId('java') {
    def sourceSets = p.extensions.getByName('sourceSets')
    def existing = sourceSets.findByName('autoresearchBenchmark')
    def ss = existing ?: sourceSets.create('autoresearchBenchmark') {
      java.srcDir new File(gradle.rootProject.projectDir, '.autoresearch/benchmark/src/main/java')
      compileClasspath += sourceSets.main.runtimeClasspath
      runtimeClasspath += output + compileClasspath
    }

    if (!p.tasks.findByName('autoresearchBenchmark')) {
      p.tasks.register('autoresearchBenchmark', JavaExec) {
        group = 'autoresearch'
        description = 'Run the autoresearch mixed Sentry Java SDK overhead benchmark.'
        dependsOn p.tasks.named('autoresearchBenchmarkClasses')
        mainClass = 'autoresearch.BenchmarkMain'
        classpath = ss.runtimeClasspath
        jvmArgs '-Xms512m', '-Xmx512m'
        systemProperty 'autoresearch.relay.port', p.findProperty('autoresearchRelayPort') ?: '0'
        systemProperty 'autoresearch.samples', p.findProperty('autoresearchSamples') ?: '30'
        systemProperty 'autoresearch.warmups', p.findProperty('autoresearchWarmups') ?: '10'
        systemProperty 'autoresearch.quiesce.ms', p.findProperty('autoresearchQuiesceMs') ?: '1000'
        systemProperty 'autoresearch.performance.enabled', p.findProperty('autoresearchPerformanceEnabled') ?: 'true'
      }
    }
  }
}
`;

const BENCHMARK_MAIN_TEMPLATE = path.join(
  SCENARIOS_DIR,
  "jvm-mixed",
  "harness-template",
  "src",
  "main",
  "java",
  "autoresearch",
  "BenchmarkMain.java",
);

export async function installBenchmarkHarness(root: string): Promise<void> {
  const paths = runPaths(root);
  await ensureDir(path.join(paths.benchmarkDir, "src", "main", "java", "autoresearch"));
  await fsp.writeFile(path.join(paths.benchmarkDir, "autoresearch.gradle"), GRADLE_INIT_SCRIPT.trimStart(), "utf8");
  const benchmarkMain = await fsp.readFile(BENCHMARK_MAIN_TEMPLATE, "utf8");
  await fsp.writeFile(path.join(paths.benchmarkDir, "src", "main", "java", "autoresearch", "BenchmarkMain.java"), benchmarkMain, "utf8");
}

function parseGradleBenchmarkJson(output: string): { samples: BenchmarkSample[]; median?: BenchmarkSample } {
  const line = output.split(/\r?\n/).find((l) => l.startsWith("AUTORESEARCH_RESULT_JSON="));
  if (!line) throw new Error("benchmark did not print AUTORESEARCH_RESULT_JSON");
  const parsed = JSON.parse(line.slice("AUTORESEARCH_RESULT_JSON=".length));
  if (!Array.isArray(parsed.samples) || parsed.samples.length === 0) throw new Error("benchmark JSON did not contain samples");
  return { samples: parsed.samples, median: parsed.median };
}

const JVM_VARIANTS: Array<{ id: string; name: string; performanceEnabled: boolean }> = [
  { id: "performance-disabled", name: "Performance disabled", performanceEnabled: false },
  { id: "performance-enabled", name: "Performance enabled", performanceEnabled: true },
];

function hashString(value: string): number {
  let hash = 2166136261;
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

function orderedJvmVariants(runKey: string): typeof JVM_VARIANTS {
  return [...JVM_VARIANTS].sort((a, b) => hashString(`${runKey}:${a.id}`) - hashString(`${runKey}:${b.id}`));
}

async function ensureJvmBaselineWorktree(pi: ExtensionAPI, root: string, config: RunConfig, signal?: AbortSignal): Promise<string> {
  const baselineRoot = path.join(path.dirname(root), "baseline-worktree-jvm");
  try {
    const commit = await currentCommit(pi, baselineRoot, signal);
    if (commit === config.baselineSha) return baselineRoot;
  } catch {
    // Recreate missing or invalid baseline worktrees below.
  }

  await pi.exec("git", ["-C", config.repo, "worktree", "remove", "--force", baselineRoot], { signal, timeout: 5 * 60 * 1000 }).catch(() => undefined);
  await fsp.rm(baselineRoot, { recursive: true, force: true });
  await ensureDir(path.dirname(baselineRoot));
  const result = await pi.exec("git", ["-C", config.repo, "worktree", "add", "--detach", baselineRoot, config.baselineSha], { signal, timeout: 5 * 60 * 1000 });
  if (result.code !== 0) {
    throw new Error(`Creating JVM paired baseline worktree failed\n${truncateText(result.stderr || result.stdout || "", 4000)}`);
  }
  return baselineRoot;
}

function sumBenchmarkSamples(samples: BenchmarkSample[]): BenchmarkSample {
  return samples.reduce<BenchmarkSample>((sum, sample) => ({
    allocatedBytes: sum.allocatedBytes + sample.allocatedBytes,
    gcCount: sum.gcCount + sample.gcCount,
    gcTimeMs: sum.gcTimeMs + sample.gcTimeMs,
    cpuTimeMs: sum.cpuTimeMs + sample.cpuTimeMs,
    wallTimeMs: sum.wallTimeMs + sample.wallTimeMs,
  }), { allocatedBytes: 0, gcCount: 0, gcTimeMs: 0, cpuTimeMs: 0, wallTimeMs: 0 });
}

function aggregateVariantSamples(variants: JvmVariantResult[]): BenchmarkSample[] {
  const count = Math.min(...variants.map((variant) => variant.samples.length));
  if (!Number.isFinite(count) || count <= 0) return [];
  return Array.from({ length: count }, (_, index) => sumBenchmarkSamples(variants.map((variant) => variant.samples[index]!)));
}

function aggregateRelaySummaries(variants: JvmVariantResult[]): RelaySummary {
  const itemTypes: Record<string, number> = {};
  let envelopes = 0;
  for (const variant of variants) {
    envelopes += variant.relay.envelopes;
    for (const [type, count] of Object.entries(variant.relay.itemTypes)) itemTypes[type] = (itemTypes[type] ?? 0) + count;
  }
  return { envelopes, itemTypes: sortedItemTypes(itemTypes) };
}

async function runBenchmarkVariant(
  pi: ExtensionAPI,
  root: string,
  config: RunConfig,
  variant: { id: string; name: string; performanceEnabled: boolean },
  warmups: number,
  signal?: AbortSignal,
  onUpdate?: (update: any) => void,
): Promise<JvmVariantResult> {
  const relay = await startFakeRelay();
  onUpdate?.({ content: [{ type: "text", text: `Fake Relay for ${variant.name} listening on 127.0.0.1:${relay.port}` }] });

  try {
    const gradleScript = path.join(root, ".autoresearch", "benchmark", "autoresearch.gradle");
    const cmd = [
      "./gradlew",
      "--init-script", shellQuote(gradleScript),
      ":sentry:autoresearchBenchmark",
      `-PautoresearchRelayPort=${relay.port}`,
      `-PautoresearchSamples=${config.samples}`,
      `-PautoresearchWarmups=${warmups}`,
      `-PautoresearchQuiesceMs=${JVM_QUIESCE_MS}`,
      `-PautoresearchPerformanceEnabled=${variant.performanceEnabled ? "true" : "false"}`,
      "--no-daemon",
      "--console=plain",
      "-q",
    ].join(" ");

    const result = await pi.exec("bash", ["-lc", `cd ${shellQuote(root)} && ${cmd}`], { signal, timeout: 20 * 60 * 1000 });
    const output = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
    if (result.code !== 0) {
      throw new Error(`${variant.name} Gradle benchmark failed with exit ${result.code}\n${truncateText(output)}`);
    }

    const parsed = parseGradleBenchmarkJson(output);
    const samples = parsed.samples;
    return {
      id: variant.id,
      name: variant.name,
      performanceEnabled: variant.performanceEnabled,
      metrics: parsed.median ?? summarizeSamples(samples),
      samples,
      relay: relay.summary(),
      rawOutput: truncateText(output, 6000),
    };
  } finally {
    await relay.close().catch(() => {});
  }
}

export async function runBenchmark(
  pi: ExtensionAPI,
  root: string,
  config: RunConfig,
  kind: "baseline" | "candidate",
  signal?: AbortSignal,
  onUpdate?: (update: any) => void,
): Promise<BenchmarkResult> {
  await installBenchmarkHarness(root);

  try {
    const effectiveWarmups = Math.max(config.warmups, JVM_MIN_WARMUPS);
    const runKey = `${config.runId}:${kind}:${Date.now()}`;
    const baselineRoot = kind === "candidate" ? await ensureJvmBaselineWorktree(pi, root, config, signal) : null;
    if (baselineRoot) await installBenchmarkHarness(baselineRoot);

    const variants: JvmVariantResult[] = [];
    for (const variant of orderedJvmVariants(runKey)) {
      const candidateFirst = baselineRoot != null && hashString(`${runKey}:${variant.id}:candidate-first`) % 2 === 0;
      let pairedBaseline: JvmVariantResult | null = null;
      let candidate: JvmVariantResult | null = null;

      const runBaseline = async () => {
        if (!baselineRoot) return;
        onUpdate?.({ content: [{ type: "text", text: `Running paired JVM baseline variant: ${variant.name}` }] });
        pairedBaseline = await runBenchmarkVariant(pi, baselineRoot, config, variant, effectiveWarmups, signal, onUpdate);
      };
      const runCandidate = async () => {
        onUpdate?.({ content: [{ type: "text", text: `Running JVM benchmark variant: ${variant.name} (${config.samples} samples, ${effectiveWarmups} warmups)` }] });
        candidate = await runBenchmarkVariant(pi, root, config, variant, effectiveWarmups, signal, onUpdate);
      };

      if (candidateFirst) {
        await runCandidate();
        await runBaseline();
      } else {
        await runBaseline();
        await runCandidate();
      }

      if (!candidate) throw new Error(`JVM benchmark variant did not run: ${variant.name}`);
      if (pairedBaseline) {
        candidate.pairedBaselineMetrics = pairedBaseline.metrics;
        candidate.pairedBaselineSamples = pairedBaseline.samples;
        candidate.pairedBaselineRelay = pairedBaseline.relay;
      }
      variants.push(candidate);
    }

    const commitSha = await currentCommit(pi, root, signal);
    const samples = aggregateVariantSamples(variants);
    const metrics = samples.length ? summarizeSamples(samples) : sumBenchmarkSamples(variants.map((variant) => variant.metrics));

    return {
      ok: true,
      kind,
      runId: config.runId,
      measuredAt: new Date().toISOString(),
      commitSha,
      metrics,
      samples,
      relay: aggregateRelaySummaries(variants),
      rawOutput: truncateText(variants.map((variant) => `AUTORESEARCH_VARIANT=${variant.id}\n${variant.rawOutput ?? ""}`).join("\n"), 12000),
      jvm: { variants },
    };
  } catch (error: any) {
    const commitSha = await currentCommit(pi, root, signal).catch(() => "unknown");
    return {
      ok: false,
      kind,
      runId: config.runId,
      measuredAt: new Date().toISOString(),
      commitSha,
      metrics: { allocatedBytes: 0, gcCount: 0, gcTimeMs: 0, cpuTimeMs: 0, wallTimeMs: 0 },
      samples: [],
      relay: { envelopes: 0, itemTypes: {} },
      error: error?.message || String(error),
    };
  }
}
