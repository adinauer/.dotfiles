import * as http from "node:http";
import * as zlib from "node:zlib";
import * as path from "node:path";
import * as fsp from "node:fs/promises";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  type BenchmarkResult,
  type BenchmarkSample,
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
        systemProperty 'autoresearch.samples', p.findProperty('autoresearchSamples') ?: '5'
        systemProperty 'autoresearch.warmups', p.findProperty('autoresearchWarmups') ?: '1'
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

export async function runBenchmark(
  pi: ExtensionAPI,
  root: string,
  config: RunConfig,
  kind: "baseline" | "candidate",
  signal?: AbortSignal,
  onUpdate?: (update: any) => void,
): Promise<BenchmarkResult> {
  await installBenchmarkHarness(root);
  const relay = await startFakeRelay();
  onUpdate?.({ content: [{ type: "text", text: `Fake Relay listening on 127.0.0.1:${relay.port}` }] });

  try {
    const gradleScript = path.join(root, ".autoresearch", "benchmark", "autoresearch.gradle");
    const cmd = [
      "./gradlew",
      "--init-script", shellQuote(gradleScript),
      ":sentry:autoresearchBenchmark",
      `-PautoresearchRelayPort=${relay.port}`,
      `-PautoresearchSamples=${config.samples}`,
      `-PautoresearchWarmups=${config.warmups}`,
      "--no-daemon",
      "--console=plain",
      "-q",
    ].join(" ");

    const result = await pi.exec("bash", ["-lc", `cd ${shellQuote(root)} && ${cmd}`], { signal, timeout: 20 * 60 * 1000 });
    const output = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
    if (result.code !== 0) {
      throw new Error(`Gradle benchmark failed with exit ${result.code}\n${truncateText(output)}`);
    }

    const parsed = parseGradleBenchmarkJson(output);
    const commitSha = await currentCommit(pi, root, signal);
    const samples = parsed.samples;
    const metrics = parsed.median ?? summarizeSamples(samples);

    return {
      ok: true,
      kind,
      runId: config.runId,
      measuredAt: new Date().toISOString(),
      commitSha,
      metrics,
      samples,
      relay: relay.summary(),
      rawOutput: truncateText(output, 6000),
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
      relay: relay.summary(),
      error: error?.message || String(error),
    };
  } finally {
    await relay.close().catch(() => {});
  }
}
