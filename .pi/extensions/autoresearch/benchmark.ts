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

const BENCHMARK_MAIN = `
package autoresearch;

import com.sun.management.OperatingSystemMXBean;
import io.sentry.ISpan;
import io.sentry.ITransaction;
import io.sentry.Sentry;
import io.sentry.SentryLevel;
import io.sentry.SpanStatus;
import java.lang.management.GarbageCollectorMXBean;
import java.lang.management.ManagementFactory;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Locale;

public final class BenchmarkMain {
  private static final int EVENTS_PER_SAMPLE = 6;
  private static final int LOGS_PER_SAMPLE = 12;
  private static final long FLUSH_TIMEOUT_MS = 10_000L;

  private static final class Sample {
    long allocatedBytes;
    long gcCount;
    long gcTimeMs;
    double cpuTimeMs;
    double wallTimeMs;
  }

  public static void main(String[] args) throws Exception {
    int samples = Integer.parseInt(System.getProperty("autoresearch.samples", "5"));
    int warmups = Integer.parseInt(System.getProperty("autoresearch.warmups", "1"));
    int port = Integer.parseInt(System.getProperty("autoresearch.relay.port", "0"));
    if (port <= 0) throw new IllegalArgumentException("autoresearch.relay.port is required");

    enableAllocationCounters();

    for (int i = 0; i < warmups; i++) {
      runMeasuredWorkload(port, -1 - i);
      System.gc();
      Thread.sleep(100L);
    }

    List<Sample> results = new ArrayList<Sample>();
    for (int i = 0; i < samples; i++) {
      System.gc();
      Thread.sleep(100L);
      results.add(runMeasuredWorkload(port, i));
    }

    System.out.println("AUTORESEARCH_RESULT_JSON=" + toJson(results));
  }

  private static Sample runMeasuredWorkload(int port, int iteration) {
    Sample before = snapshot();
    long startWall = System.nanoTime();

    Sentry.init(options -> {
      options.setDsn("http://public:secret@127.0.0.1:" + port + "/1");
      options.setDebug(false);
      options.setEnableExternalConfiguration(false);
      options.setTracesSampleRate(1.0);
      options.getLogs().setEnabled(true);
      options.setRelease("autoresearch@" + iteration);
      options.setEnvironment("benchmark");
      options.setMaxBreadcrumbs(100);
    });

    for (int i = 0; i < 30; i++) {
      Sentry.addBreadcrumb("breadcrumb-" + iteration + "-" + i, "autoresearch");
      Sentry.setTag("tag" + (i % 5), "value-" + iteration + "-" + i);
      Sentry.setExtra("extra" + (i % 5), "payload-" + iteration + "-" + i);
    }

    for (int i = 0; i < EVENTS_PER_SAMPLE; i++) {
      Sentry.captureMessage("autoresearch message " + iteration + " / " + i, SentryLevel.INFO);
      Sentry.captureException(new IllegalStateException("autoresearch exception " + iteration + " / " + i));
    }

    ITransaction tx = Sentry.startTransaction("autoresearch.transaction", "benchmark");
    for (int i = 0; i < 8; i++) {
      ISpan span = tx.startChild("autoresearch.child", "child " + i);
      Sentry.captureMessage("span message " + iteration + " / " + i, SentryLevel.WARNING);
      span.finish(SpanStatus.OK);
    }
    tx.finish(SpanStatus.OK);

    for (int i = 0; i < LOGS_PER_SAMPLE; i++) {
      Sentry.logger().info("autoresearch log %s %s", String.valueOf(iteration), String.valueOf(i));
    }

    Sentry.flush(FLUSH_TIMEOUT_MS);
    Sample after = snapshot();
    long endWall = System.nanoTime();
    Sentry.close();

    Sample result = new Sample();
    result.allocatedBytes = Math.max(0L, after.allocatedBytes - before.allocatedBytes);
    result.gcCount = Math.max(0L, after.gcCount - before.gcCount);
    result.gcTimeMs = Math.max(0L, after.gcTimeMs - before.gcTimeMs);
    result.cpuTimeMs = Math.max(0.0d, after.cpuTimeMs - before.cpuTimeMs);
    result.wallTimeMs = (endWall - startWall) / 1_000_000.0d;
    return result;
  }

  private static void enableAllocationCounters() {
    java.lang.management.ThreadMXBean bean = ManagementFactory.getThreadMXBean();
    if (bean instanceof com.sun.management.ThreadMXBean) {
      com.sun.management.ThreadMXBean sunBean = (com.sun.management.ThreadMXBean) bean;
      if (sunBean.isThreadAllocatedMemorySupported() && !sunBean.isThreadAllocatedMemoryEnabled()) {
        sunBean.setThreadAllocatedMemoryEnabled(true);
      }
    }
  }

  private static Sample snapshot() {
    Sample s = new Sample();

    java.lang.management.ThreadMXBean threadBean = ManagementFactory.getThreadMXBean();
    if (threadBean instanceof com.sun.management.ThreadMXBean) {
      com.sun.management.ThreadMXBean sunThreadBean = (com.sun.management.ThreadMXBean) threadBean;
      if (sunThreadBean.isThreadAllocatedMemorySupported()) {
        long allocated = 0L;
        long[] threadIds = threadBean.getAllThreadIds();
        long[] threadAllocations = sunThreadBean.getThreadAllocatedBytes(threadIds);
        for (long value : threadAllocations) {
          if (value > 0L) allocated += value;
        }
        s.allocatedBytes = allocated;
      }
    }

    long gcCount = 0L;
    long gcTimeMs = 0L;
    for (GarbageCollectorMXBean gc : ManagementFactory.getGarbageCollectorMXBeans()) {
      long count = gc.getCollectionCount();
      long time = gc.getCollectionTime();
      if (count > 0) gcCount += count;
      if (time > 0) gcTimeMs += time;
    }
    s.gcCount = gcCount;
    s.gcTimeMs = gcTimeMs;

    java.lang.management.OperatingSystemMXBean osBean = ManagementFactory.getOperatingSystemMXBean();
    if (osBean instanceof OperatingSystemMXBean) {
      long cpuNanos = ((OperatingSystemMXBean) osBean).getProcessCpuTime();
      s.cpuTimeMs = cpuNanos <= 0 ? 0.0d : cpuNanos / 1_000_000.0d;
    }
    return s;
  }

  private static String toJson(List<Sample> samples) {
    StringBuilder out = new StringBuilder();
    out.append("{\\\"samples\\\":[");
    for (int i = 0; i < samples.size(); i++) {
      if (i > 0) out.append(',');
      appendSample(out, samples.get(i));
    }
    out.append("],\\\"median\\\":");
    appendSample(out, median(samples));
    out.append('}');
    return out.toString();
  }

  private static void appendSample(StringBuilder out, Sample s) {
    out.append('{')
      .append("\\\"allocatedBytes\\\":").append(s.allocatedBytes).append(',')
      .append("\\\"gcCount\\\":").append(s.gcCount).append(',')
      .append("\\\"gcTimeMs\\\":").append(s.gcTimeMs).append(',')
      .append("\\\"cpuTimeMs\\\":").append(String.format(Locale.ROOT, "%.3f", s.cpuTimeMs)).append(',')
      .append("\\\"wallTimeMs\\\":").append(String.format(Locale.ROOT, "%.3f", s.wallTimeMs))
      .append('}');
  }

  private static Sample median(List<Sample> samples) {
    Sample out = new Sample();
    out.allocatedBytes = Math.round(medianLong(samples, new LongGetter() { @Override public long get(Sample s) { return s.allocatedBytes; } }));
    out.gcCount = Math.round(medianLong(samples, new LongGetter() { @Override public long get(Sample s) { return s.gcCount; } }));
    out.gcTimeMs = Math.round(medianLong(samples, new LongGetter() { @Override public long get(Sample s) { return s.gcTimeMs; } }));
    out.cpuTimeMs = medianDouble(samples, new DoubleGetter() { @Override public double get(Sample s) { return s.cpuTimeMs; } });
    out.wallTimeMs = medianDouble(samples, new DoubleGetter() { @Override public double get(Sample s) { return s.wallTimeMs; } });
    return out;
  }

  private interface LongGetter { long get(Sample s); }
  private interface DoubleGetter { double get(Sample s); }

  private static double medianLong(List<Sample> samples, final LongGetter getter) {
    List<Long> values = new ArrayList<Long>();
    for (Sample s : samples) values.add(getter.get(s));
    Collections.sort(values);
    int mid = values.size() / 2;
    return values.size() % 2 == 1 ? values.get(mid) : (values.get(mid - 1) + values.get(mid)) / 2.0d;
  }

  private static double medianDouble(List<Sample> samples, final DoubleGetter getter) {
    List<Double> values = new ArrayList<Double>();
    for (Sample s : samples) values.add(getter.get(s));
    Collections.sort(values);
    int mid = values.size() / 2;
    return values.size() % 2 == 1 ? values.get(mid) : (values.get(mid - 1) + values.get(mid)) / 2.0d;
  }
}
`;

export async function installBenchmarkHarness(root: string): Promise<void> {
  const paths = runPaths(root);
  await ensureDir(path.join(paths.benchmarkDir, "src", "main", "java", "autoresearch"));
  await fsp.writeFile(path.join(paths.benchmarkDir, "autoresearch.gradle"), GRADLE_INIT_SCRIPT.trimStart(), "utf8");
  await fsp.writeFile(path.join(paths.benchmarkDir, "src", "main", "java", "autoresearch", "BenchmarkMain.java"), BENCHMARK_MAIN.trimStart(), "utf8");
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
