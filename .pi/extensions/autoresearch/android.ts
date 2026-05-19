import * as path from "node:path";
import * as fsp from "node:fs/promises";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  type AndroidVariantResult,
  type BenchmarkResult,
  type BenchmarkSample,
  type RunConfig,
  ensureDir,
  expandHome,
  summarizeSamples,
  truncateText,
} from "./state";
import { startFakeRelay } from "./benchmark";
import { currentCommit } from "./worktree";
import type { ScenarioDefinition } from "./scenario";

interface AndroidDevice {
  serial: string;
  model?: string;
}

interface VariantRuntime {
  id: string;
  name: string;
  metricName: string;
  packageName: string;
  assembleTask: string;
  apkPath: string;
}

const VARIANTS: VariantRuntime[] = [
  {
    id: "manual-cold-start",
    name: "Manual cold start",
    metricName: "main-thread SentryAndroid.init duration",
    packageName: "io.sentry.autoresearch.androidinit.manual",
    assembleTask: ":app:assembleManualDebug",
    apkPath: "app/build/outputs/apk/manual/debug/app-manual-debug.apk",
  },
  {
    id: "auto-provider-cold-start",
    name: "Auto-provider cold start",
    metricName: "provider/init-path duration",
    packageName: "io.sentry.autoresearch.androidinit.autoprovider",
    assembleTask: ":app:assembleAutoProviderDebug",
    apkPath: "app/build/outputs/apk/autoProvider/debug/app-autoProvider-debug.apk",
  },
];

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'"'"'`)}'`;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function execChecked(pi: ExtensionAPI, command: string, args: string[], signal?: AbortSignal, timeout = 10 * 60 * 1000) {
  const result = await pi.exec(command, args, { signal, timeout });
  if (result.code !== 0) {
    throw new Error(`${command} ${args.join(" ")} failed\n${truncateText(result.stderr || result.stdout || "", 4000)}`);
  }
  return result;
}

async function adb(pi: ExtensionAPI, serial: string | null, args: string[], signal?: AbortSignal, timeout?: number) {
  return execChecked(pi, "adb", serial ? ["-s", serial, ...args] : args, signal, timeout);
}

async function adbOutput(pi: ExtensionAPI, serial: string | null, args: string[], signal?: AbortSignal, timeout?: number): Promise<string> {
  const result = await adb(pi, serial, args, signal, timeout);
  return result.stdout ?? "";
}

async function adbExists(pi: ExtensionAPI, signal?: AbortSignal): Promise<void> {
  await execChecked(pi, "adb", ["version"], signal, 30_000);
}

function parseDevices(output: string): AndroidDevice[] {
  return output
    .split(/\r?\n/)
    .slice(1)
    .map((line) => line.trim())
    .filter((line) => line && line.includes("device"))
    .map((line) => {
      const [serial, ...parts] = line.split(/\s+/);
      const modelPart = parts.find((part) => part.startsWith("model:"));
      return { serial: serial!, model: modelPart?.slice("model:".length) };
    });
}

export async function selectAndroidDevice(pi: ExtensionAPI, ctx: any, pinnedSerial?: string): Promise<AndroidDevice> {
  await adbExists(pi, ctx.signal);
  const output = await adbOutput(pi, null, ["devices", "-l"], ctx.signal, 30_000);
  const devices = parseDevices(output);
  if (pinnedSerial) {
    const selected = devices.find((device) => device.serial === pinnedSerial);
    if (!selected) throw new Error(`Pinned Android device ${pinnedSerial} is not connected. adb devices -l:\n${output}`);
    return selected;
  }
  if (devices.length === 0) throw new Error(`No connected Android device or emulator. Start one and verify with adb devices -l.`);
  if (devices.length === 1) return devices[0]!;

  const items = devices.map((device) => `${device.serial}${device.model ? ` (${device.model})` : ""}`);
  const choice = await ctx.ui.select("Android device for autoresearch?", items);
  if (!choice) throw new Error("Android device selection cancelled.");
  const serial = choice.split(" ")[0]!;
  return devices.find((device) => device.serial === serial)!;
}

async function copyDir(src: string, dest: string): Promise<void> {
  await fsp.rm(dest, { recursive: true, force: true });
  await ensureDir(dest);
  await fsp.cp(src, dest, { recursive: true });
}

async function readSentryVersion(root: string): Promise<string> {
  const text = await fsp.readFile(path.join(root, "gradle.properties"), "utf8");
  const match = text.match(/^versionName=(.+)$/m);
  if (!match) throw new Error("Could not read versionName from gradle.properties");
  return match[1]!.trim();
}

async function publishSdk(pi: ExtensionAPI, root: string, mavenRepo: string, signal?: AbortSignal): Promise<void> {
  await ensureDir(mavenRepo);
  const cmd = `cd ${shellQuote(root)} && ./gradlew publishToMavenLocal -Dmaven.repo.local=${shellQuote(mavenRepo)} --no-daemon --console=plain -q`;
  const result = await pi.exec("bash", ["-lc", cmd], { signal, timeout: 45 * 60 * 1000 });
  if (result.code !== 0) {
    throw new Error(`Publishing Sentry Android artifacts failed\n${truncateText(`${result.stdout ?? ""}\n${result.stderr ?? ""}`, 8000)}`);
  }
}

async function buildHarness(pi: ExtensionAPI, root: string, harnessDir: string, mavenRepo: string, sentryVersion: string, dsn: string, signal?: AbortSignal): Promise<void> {
  const tasks = VARIANTS.map((variant) => variant.assembleTask).join(" ");
  const cmd = [
    `cd ${shellQuote(harnessDir)}`,
    `export AUTORESEARCH_MAVEN_REPO=${shellQuote(mavenRepo)}`,
    `export AUTORESEARCH_SENTRY_VERSION=${shellQuote(sentryVersion)}`,
    `export AUTORESEARCH_DSN=${shellQuote(dsn)}`,
    `${shellQuote(path.join(root, "gradlew"))} ${tasks} --no-daemon --console=plain -q`,
  ].join(" && ");
  const result = await pi.exec("bash", ["-lc", cmd], { signal, timeout: 30 * 60 * 1000 });
  if (result.code !== 0) {
    throw new Error(`Building Android init harness failed\n${truncateText(`${result.stdout ?? ""}\n${result.stderr ?? ""}`, 8000)}`);
  }
}

async function configureRelayReachability(pi: ExtensionAPI, serial: string, port: number, signal?: AbortSignal): Promise<string> {
  if (serial.startsWith("emulator-")) return `http://public:secret@10.0.2.2:${port}/1`;
  await adb(pi, serial, ["reverse", `tcp:${port}`, `tcp:${port}`], signal, 30_000);
  return `http://public:secret@127.0.0.1:${port}/1`;
}

async function installApks(pi: ExtensionAPI, serial: string, harnessDir: string, signal?: AbortSignal): Promise<void> {
  for (const variant of VARIANTS) {
    await adb(pi, serial, ["install", "-r", path.join(harnessDir, variant.apkPath)], signal, 5 * 60 * 1000);
  }
}

function parseResultFromLogcat(output: string, expectedVariant: string): { durationMs: number; metricName: string; raw: string } | null {
  const lines = output.split(/\r?\n/).filter((line) => line.includes("AUTORESEARCH_RESULT_JSON="));
  for (const line of lines.reverse()) {
    const json = line.slice(line.indexOf("AUTORESEARCH_RESULT_JSON=") + "AUTORESEARCH_RESULT_JSON=".length).trim();
    try {
      const parsed = JSON.parse(json);
      if (parsed.variant === expectedVariant && Number.isFinite(Number(parsed.durationMs))) {
        return { durationMs: Number(parsed.durationMs), metricName: String(parsed.metricName ?? "duration"), raw: line };
      }
    } catch {
      // Keep scanning older logcat lines.
    }
  }
  return null;
}

async function waitForResult(pi: ExtensionAPI, serial: string, variantId: string, signal?: AbortSignal): Promise<{ durationMs: number; metricName: string; raw: string }> {
  for (let i = 0; i < 30; i++) {
    const output = await adbOutput(pi, serial, ["logcat", "-d", "-s", "Autoresearch:I", "*:S"], signal, 30_000);
    const parsed = parseResultFromLogcat(output, variantId);
    if (parsed) return parsed;
    await sleep(500);
  }
  const output = await adbOutput(pi, serial, ["logcat", "-d", "-s", "Autoresearch:I", "*:S"], signal, 30_000).catch(() => "");
  throw new Error(`Timed out waiting for ${variantId} AUTORESEARCH_RESULT_JSON. logcat:\n${truncateText(output, 4000)}`);
}

function safeArtifactName(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
}

async function runVariantSample(
  pi: ExtensionAPI,
  serial: string,
  variant: VariantRuntime,
  artifactRoot: string,
  artifactGroup: string,
  sampleIndex: number,
  signal?: AbortSignal,
): Promise<{ durationMs: number; metricName: string; traceRelative: string; traceAbsolute: string; raw: string }> {
  const sampleName = sampleIndex < 0 ? `warmup-${Math.abs(sampleIndex)}` : `sample-${sampleIndex + 1}`;
  const traceRelative = path.join("traces", artifactGroup, variant.id, `${sampleName}.perfetto-trace`);
  const traceAbsolute = path.join(artifactRoot, traceRelative);
  await ensureDir(path.dirname(traceAbsolute));

  const deviceTrace = `/data/misc/perfetto-traces/autoresearch-${safeArtifactName(artifactGroup)}-${variant.id}-${sampleName}.perfetto-trace`;
  await adb(pi, serial, ["logcat", "-c"], signal, 30_000);
  await adb(pi, serial, ["shell", "am", "force-stop", variant.packageName], signal, 30_000);
  await adb(pi, serial, ["shell", "rm", "-f", deviceTrace], signal, 30_000).catch(() => undefined);

  const perfetto = pi.exec("adb", ["-s", serial, "shell", "perfetto", "-o", deviceTrace, "-t", "8s", "sched", "freq", "idle", "am", "wm", "view", "gfx", "dalvik", "app"], { signal, timeout: 15_000 });
  await sleep(500);

  await adb(pi, serial, ["shell", "am", "start", "-W", "-n", `${variant.packageName}/io.sentry.autoresearch.androidinit.MainActivity`], signal, 60_000);
  const parsed = await waitForResult(pi, serial, variant.id, signal);
  const perfettoResult = await perfetto;
  if (perfettoResult.code !== 0) {
    throw new Error(`Perfetto capture failed for ${variant.id}\n${truncateText(perfettoResult.stderr || perfettoResult.stdout || "", 4000)}`);
  }
  await adb(pi, serial, ["pull", deviceTrace, traceAbsolute], signal, 60_000);
  await adb(pi, serial, ["shell", "rm", "-f", deviceTrace], signal, 30_000).catch(() => undefined);
  await adb(pi, serial, ["shell", "am", "force-stop", variant.packageName], signal, 30_000).catch(() => undefined);

  return { durationMs: parsed.durationMs, metricName: parsed.metricName, traceRelative, traceAbsolute, raw: parsed.raw };
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

export async function installAndroidHarness(root: string, config: RunConfig, scenario: ScenarioDefinition): Promise<void> {
  if (!config.artifactRoot) throw new Error("Android scenario requires config.artifactRoot");
  const templateDir = path.join(scenario.path, "harness-template");
  const harnessDir = path.join(config.artifactRoot, "android-init-harness");
  await copyDir(templateDir, harnessDir);
}

export async function runAndroidBenchmark(
  pi: ExtensionAPI,
  root: string,
  config: RunConfig,
  scenario: ScenarioDefinition,
  kind: "baseline" | "candidate",
  signal?: AbortSignal,
  onUpdate?: (update: any) => void,
  artifactGroup = kind,
): Promise<BenchmarkResult> {
  const artifactRoot = config.artifactRoot ?? path.join(expandHome("~/repos/sentry-java-autoresearch-artifacts"), config.runId);
  const harnessDir = path.join(artifactRoot, "android-init-harness");
  const mavenRepo = path.join(artifactRoot, "maven-repo");
  const serial = config.androidDeviceSerial;
  if (!serial) throw new Error("Android scenario requires config.androidDeviceSerial");

  const relay = await startFakeRelay();
  try {
    const dsn = await configureRelayReachability(pi, serial, relay.port, signal);
    onUpdate?.({ content: [{ type: "text", text: `Publishing SDK artifacts to ${mavenRepo}` }] });
    await publishSdk(pi, root, mavenRepo, signal);
    const sentryVersion = await readSentryVersion(root);
    onUpdate?.({ content: [{ type: "text", text: `Building Android harness against io.sentry:sentry-android:${sentryVersion}` }] });
    await buildHarness(pi, root, harnessDir, mavenRepo, sentryVersion, dsn, signal);
    await installApks(pi, serial, harnessDir, signal);

    const warmups = Math.max(0, config.warmups);
    const samples = Math.max(1, config.samples);
    const variants: AndroidVariantResult[] = [];
    const rawLines: string[] = [];

    for (const variant of VARIANTS) {
      onUpdate?.({ content: [{ type: "text", text: `Measuring ${variant.name} (${samples} samples, ${warmups} warmups)` }] });
      for (let i = 0; i < warmups; i++) {
        await runVariantSample(pi, serial, variant, artifactRoot, path.join(artifactGroup, "warmups"), -1 - i, signal).catch(() => undefined);
      }
      const variantSamples = [];
      for (let i = 0; i < samples; i++) {
        const sample = await runVariantSample(pi, serial, variant, artifactRoot, artifactGroup, i, signal);
        rawLines.push(sample.raw);
        variantSamples.push({
          durationMs: sample.durationMs,
          trace: { relativePath: sample.traceRelative, absolutePath: sample.traceAbsolute },
          rawOutput: sample.raw,
        });
      }
      variants.push({
        id: variant.id,
        name: variant.name,
        metricName: variant.metricName,
        medianDurationMs: median(variantSamples.map((sample) => sample.durationMs)),
        samples: variantSamples,
      });
    }

    const totalDurationMs = variants.reduce((sum, variant) => sum + variant.medianDurationMs, 0);
    const benchmarkSamples: BenchmarkSample[] = [{ allocatedBytes: totalDurationMs, gcCount: 0, gcTimeMs: 0, cpuTimeMs: totalDurationMs, wallTimeMs: totalDurationMs }];
    const commitSha = await currentCommit(pi, root, signal);
    return {
      ok: true,
      kind,
      runId: config.runId,
      measuredAt: new Date().toISOString(),
      commitSha,
      metrics: summarizeSamples(benchmarkSamples),
      samples: benchmarkSamples,
      relay: relay.summary(),
      rawOutput: rawLines.join("\n"),
      android: {
        deviceSerial: serial,
        deviceModel: config.androidDeviceModel,
        artifactRoot,
        variants,
      },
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
      android: {
        deviceSerial: serial,
        deviceModel: config.androidDeviceModel,
        artifactRoot,
        variants: [],
      },
    };
  } finally {
    await relay.close().catch(() => undefined);
  }
}
