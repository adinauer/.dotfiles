import * as path from "node:path";
import * as fsp from "node:fs/promises";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  type AndroidBtraceDiagnostic,
  type AndroidStartupMode,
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
  startupTraceSection: string;
  firstCaptureTraceSection: string;
  firstCaptureExecutorSubmitTraceSection: string;
  firstCaptureExecutorTaskTraceSection: string;
}

interface PerfettoCaptureMode {
  kind: "stdout" | "device-file";
  deviceDir?: string;
}

const BTRACE_JAR_URL = "https://repo1.maven.org/maven2/com/bytedance/btrace/rhea-trace-processor/3.0.0/rhea-trace-processor-3.0.0.jar";
const TRACE_PROCESSOR_URL = "https://get.perfetto.dev/trace_processor";
const BTRACE_DEFAULT_DURATION_SECONDS = 8;
const BTRACE_DEFAULT_SAMPLE_INTERVAL_NS = 1_000_000;

const VARIANTS: VariantRuntime[] = [
  {
    id: "manual-cold-start",
    name: "Manual cold start",
    metricName: "Perfetto android_startups duration",
    packageName: "io.sentry.autoresearch.androidinit.manual",
    assembleTask: ":app:assembleManualDebug",
    apkPath: "app/build/outputs/apk/manual/debug/app-manual-debug.apk",
    startupTraceSection: "autoresearch.manual.app-startup",
    firstCaptureTraceSection: "autoresearch.manual.first-capture.capture-exception",
    firstCaptureExecutorSubmitTraceSection: "autoresearch.manual.first-capture.executor-submit-marker",
    firstCaptureExecutorTaskTraceSection: "autoresearch.manual.first-capture.executor-task",
  },
  {
    id: "auto-provider-cold-start",
    name: "Auto-provider cold start",
    metricName: "Perfetto android_startups duration",
    packageName: "io.sentry.autoresearch.androidinit.autoprovider",
    assembleTask: ":app:assembleAutoProviderDebug",
    apkPath: "app/build/outputs/apk/autoProvider/debug/app-autoProvider-debug.apk",
    startupTraceSection: "autoresearch.auto-provider.app-startup",
    firstCaptureTraceSection: "autoresearch.auto-provider.first-capture.capture-exception",
    firstCaptureExecutorSubmitTraceSection: "autoresearch.auto-provider.first-capture.executor-submit-marker",
    firstCaptureExecutorTaskTraceSection: "autoresearch.auto-provider.first-capture.executor-task",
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

async function buildHarness(
  pi: ExtensionAPI,
  root: string,
  harnessDir: string,
  mavenRepo: string,
  sentryVersion: string,
  dsn: string,
  signal?: AbortSignal,
  enableBtrace = false,
  cleanFirst = false,
): Promise<void> {
  const tasks = `${cleanFirst ? "clean " : ""}${VARIANTS.map((variant) => variant.assembleTask).join(" ")}`;
  const cmd = [
    `cd ${shellQuote(harnessDir)}`,
    `export AUTORESEARCH_MAVEN_REPO=${shellQuote(mavenRepo)}`,
    `export AUTORESEARCH_SENTRY_VERSION=${shellQuote(sentryVersion)}`,
    `export AUTORESEARCH_DSN=${shellQuote(dsn)}`,
    `${shellQuote(path.join(root, "gradlew"))} ${tasks} -PautoresearchBtrace=${enableBtrace ? "true" : "false"} --no-daemon --console=plain -q`,
  ].join(" && ");
  const result = await pi.exec("bash", ["-lc", cmd], { signal, timeout: 30 * 60 * 1000 });
  if (result.code !== 0) {
    throw new Error(`Building Android init harness${enableBtrace ? " with btrace" : ""} failed\n${truncateText(`${result.stdout ?? ""}\n${result.stderr ?? ""}`, 8000)}`);
  }
}

async function configureRelayReachability(pi: ExtensionAPI, serial: string, port: number, signal?: AbortSignal): Promise<string> {
  if (serial.startsWith("emulator-")) return `http://public:secret@10.0.2.2:${port}/1`;
  await adb(pi, serial, ["reverse", `tcp:${port}`, `tcp:${port}`], signal, 30_000);
  return `http://public:secret@127.0.0.1:${port}/1`;
}

async function installApks(pi: ExtensionAPI, serial: string, harnessDir: string, signal?: AbortSignal): Promise<void> {
  for (const variant of VARIANTS) {
    await installApk(pi, serial, path.join(harnessDir, variant.apkPath), variant.packageName, signal);
  }
}

async function installApk(pi: ExtensionAPI, serial: string, apkPath: string, packageName: string, signal?: AbortSignal): Promise<void> {
  await adb(pi, serial, ["install", "-r", apkPath], signal, 5 * 60 * 1000);
  await adb(pi, serial, ["shell", "cmd", "package", "compile", "-m", "speed", "-f", packageName], signal, 5 * 60 * 1000);
}

function androidStartupMode(config: RunConfig): AndroidStartupMode {
  return config.androidStartupMode ?? "first-run";
}

async function runAsShell(pi: ExtensionAPI, serial: string, packageName: string, script: string, signal?: AbortSignal): Promise<void> {
  await adb(pi, serial, ["shell", "run-as", packageName, "sh", "-c", script], signal, 30_000);
}

async function clearSentryData(pi: ExtensionAPI, serial: string, packageName: string, signal?: AbortSignal): Promise<void> {
  await runAsShell(
    pi,
    serial,
    packageName,
    `rm -rf /data/data/${packageName}/cache/sentry /data/data/${packageName}/files/INSTALLATION`,
    signal,
  ).catch(() => undefined);
}

function secondarySnapshotName(snapshotId: string): string {
  return `autoresearch-secondary-snapshot-${safeArtifactName(snapshotId)}`;
}

async function clearSecondaryTransientData(pi: ExtensionAPI, serial: string, packageName: string, signal?: AbortSignal): Promise<void> {
  await runAsShell(
    pi,
    serial,
    packageName,
    [
      `base=/data/data/${packageName}`,
      `mkdir -p "$base/cache/sentry" "$base/cache/sentry/outbox"`,
      `find "$base/cache/sentry" -maxdepth 1 -type f \\( -name '*.envelope' -o -name 'current_session.json' -o -name 'previous_session.json' -o -name 'startup_crash_marker' -o -name 'last_crash' -o -name 'last_anr_report' -o -name 'last_tombstone_report' \\) -delete 2>/dev/null || true`,
      `rm -rf "$base/cache/sentry/outbox"`,
      `mkdir -p "$base/cache/sentry/outbox"`,
    ].join("; "),
    signal,
  ).catch(() => undefined);
}

async function saveSecondarySnapshot(pi: ExtensionAPI, serial: string, packageName: string, snapshotId: string, signal?: AbortSignal): Promise<void> {
  const snapshot = secondarySnapshotName(snapshotId);
  await runAsShell(
    pi,
    serial,
    packageName,
    [
      `base=/data/data/${packageName}`,
      `snap="$base/files/${snapshot}"`,
      `rm -rf "$snap"`,
      `mkdir -p "$snap" "$base/cache/sentry" "$base/cache/sentry/outbox"`,
      `cp -R "$base/cache/sentry" "$snap/sentry"`,
      `[ ! -e "$base/files/INSTALLATION" ] || cp "$base/files/INSTALLATION" "$snap/INSTALLATION"`,
    ].join("; "),
    signal,
  );
}

async function restoreSecondarySnapshot(pi: ExtensionAPI, serial: string, packageName: string, snapshotId: string, signal?: AbortSignal): Promise<void> {
  const snapshot = secondarySnapshotName(snapshotId);
  await runAsShell(
    pi,
    serial,
    packageName,
    [
      `base=/data/data/${packageName}`,
      `snap="$base/files/${snapshot}"`,
      `[ -d "$snap/sentry" ] || exit 1`,
      `rm -rf "$base/cache/sentry" "$base/files/INSTALLATION"`,
      `mkdir -p "$base/cache" "$base/files"`,
      `cp -R "$snap/sentry" "$base/cache/sentry"`,
      `[ ! -e "$snap/INSTALLATION" ] || cp "$snap/INSTALLATION" "$base/files/INSTALLATION"`,
    ].join("; "),
    signal,
  );
}

async function keepAndroidDeviceAwake(pi: ExtensionAPI, serial: string, signal?: AbortSignal): Promise<void> {
  await adb(pi, serial, ["shell", "svc", "power", "stayon", "true"], signal, 30_000).catch(() => undefined);
  await adb(pi, serial, ["shell", "input", "keyevent", "KEYCODE_WAKEUP"], signal, 30_000).catch(() => undefined);
  await adb(pi, serial, ["shell", "wm", "dismiss-keyguard"], signal, 30_000).catch(() => undefined);
}

async function ensureTraceProcessor(pi: ExtensionAPI, signal?: AbortSignal): Promise<string> {
  const dir = expandHome("~/.cache/pi-autoresearch/perfetto");
  const binary = path.join(dir, "trace_processor");
  try {
    const stat = await fsp.stat(binary);
    if (stat.size > 4096) return binary;
  } catch (error: any) {
    if (error?.code !== "ENOENT") throw error;
  }

  await ensureDir(dir);
  const tmp = `${binary}.tmp-${process.pid}-${Date.now()}`;
  const result = await pi.exec("curl", ["-sSL", "--fail", TRACE_PROCESSOR_URL, "-o", tmp], { signal, timeout: 5 * 60 * 1000 });
  if (result.code !== 0) {
    await fsp.rm(tmp, { force: true }).catch(() => undefined);
    throw new Error(`Downloading trace_processor failed\n${truncateText(result.stderr || result.stdout || "", 4000)}`);
  }
  const stat = await fsp.stat(tmp);
  if (stat.size <= 4096) {
    await fsp.rm(tmp, { force: true }).catch(() => undefined);
    throw new Error(`Downloaded trace_processor is unexpectedly small (${stat.size} bytes)`);
  }
  await fsp.chmod(tmp, 0o755);
  await fsp.rename(tmp, binary);
  return binary;
}

async function queryPerfettoMetrics(
  pi: ExtensionAPI,
  tracePath: string,
  variant: VariantRuntime,
  fallbackFirstCaptureMs: number,
  fallbackExecutorAfterCaptureDelayMs: number,
  signal?: AbortSignal,
): Promise<{ durationMs: number; firstCaptureMs: number; executorAfterCaptureDelayMs: number; rawOutput: string }> {
  const traceProcessor = await ensureTraceProcessor(pi, signal);
  const escapedPackage = variant.packageName.replace(/'/g, "''");
  const escapedStartupTraceSection = variant.startupTraceSection.replace(/'/g, "''");
  const escapedFirstCaptureTraceSection = variant.firstCaptureTraceSection.replace(/'/g, "''");
  const escapedExecutorSubmitTraceSection = variant.firstCaptureExecutorSubmitTraceSection.replace(/'/g, "''");
  const escapedExecutorTaskTraceSection = variant.firstCaptureExecutorTaskTraceSection.replace(/'/g, "''");
  const query = `
include perfetto module android.startup.startups;
with startup as (
  select dur / 1000000.0 as duration_ms
  from android_startups
  where package = '${escapedPackage}' and dur > 0
  order by ts desc
  limit 1
), app_slice as (
  select dur / 1000000.0 as duration_ms
  from slice
  where name = '${escapedStartupTraceSection}' and dur > 0
  order by dur desc
  limit 1
), first_capture as (
  select dur / 1000000.0 as duration_ms
  from slice
  where name = '${escapedFirstCaptureTraceSection}' and dur > 0
  order by ts desc
  limit 1
), executor_submit_marker as (
  select ts
  from slice
  where name = '${escapedExecutorSubmitTraceSection}'
  order by ts desc
  limit 1
), executor_task as (
  select ts
  from slice
  where name = '${escapedExecutorTaskTraceSection}'
  order by ts desc
  limit 1
), executor_delay as (
  select (executor_task.ts - executor_submit_marker.ts) / 1000000.0 as duration_ms
  from executor_submit_marker join executor_task on true
  where executor_task.ts >= executor_submit_marker.ts
)
select 'AUTORESEARCH_PERFETTO_METRIC=' || printf('%.6f', duration_ms) from startup
union all
select 'AUTORESEARCH_PERFETTO_APP_SLICE=' || printf('%.6f', duration_ms) from app_slice
union all
select 'AUTORESEARCH_PERFETTO_FIRST_CAPTURE=' || printf('%.6f', duration_ms) from first_capture
union all
select 'AUTORESEARCH_PERFETTO_EXECUTOR_AFTER_CAPTURE_DELAY=' || printf('%.6f', duration_ms) from executor_delay;
`.trim();
  const result = await pi.exec(traceProcessor, ["query", tracePath, query], { signal, timeout: 2 * 60 * 1000 });
  const output = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
  if (result.code !== 0) {
    throw new Error(`trace_processor failed for ${variant.packageName}\n${truncateText(output, 4000)}`);
  }

  const startupMatch = output.match(/AUTORESEARCH_PERFETTO_METRIC=([0-9]+(?:\.[0-9]+)?)/);
  if (!startupMatch) {
    throw new Error(`Perfetto trace did not contain an android_startups duration for ${variant.packageName}\n${truncateText(output, 4000)}`);
  }

  const firstCaptureMatch = output.match(/AUTORESEARCH_PERFETTO_FIRST_CAPTURE=([0-9]+(?:\.[0-9]+)?)/);
  const executorDelayMatch = output.match(/AUTORESEARCH_PERFETTO_EXECUTOR_AFTER_CAPTURE_DELAY=([0-9]+(?:\.[0-9]+)?)/);
  const firstCaptureMs = firstCaptureMatch ? Number(firstCaptureMatch[1]) : fallbackFirstCaptureMs;
  const executorAfterCaptureDelayMs = executorDelayMatch ? Number(executorDelayMatch[1]) : fallbackExecutorAfterCaptureDelayMs;
  const fallbackOutput = !firstCaptureMatch || !executorDelayMatch
    ? `\nAUTORESEARCH_FIRST_CAPTURE_GUARD_SOURCE=logcat-clock fallback; Perfetto app slices missing for ${variant.packageName}`
    : "";

  return {
    durationMs: Number(startupMatch[1]),
    firstCaptureMs,
    executorAfterCaptureDelayMs,
    rawOutput: `${output}${fallbackOutput}`,
  };
}

async function ensureBtraceJar(pi: ExtensionAPI, signal?: AbortSignal): Promise<string> {
  const dir = expandHome("~/.cache/pi-autoresearch/btrace");
  const jar = path.join(dir, "rhea-trace-shell-3.0.0.jar");
  try {
    const stat = await fsp.stat(jar);
    if (stat.size > 1024 * 1024) return jar;
  } catch (error: any) {
    if (error?.code !== "ENOENT") throw error;
  }

  await ensureDir(dir);
  const tmp = `${jar}.tmp-${process.pid}-${Date.now()}`;
  const result = await pi.exec("curl", ["-sSL", "--fail", BTRACE_JAR_URL, "-o", tmp], { signal, timeout: 5 * 60 * 1000 });
  if (result.code !== 0) {
    await fsp.rm(tmp, { force: true }).catch(() => undefined);
    throw new Error(`Downloading btrace CLI failed\n${truncateText(result.stderr || result.stdout || "", 4000)}`);
  }
  const stat = await fsp.stat(tmp);
  if (stat.size <= 1024 * 1024) {
    await fsp.rm(tmp, { force: true }).catch(() => undefined);
    throw new Error(`Downloaded btrace CLI is unexpectedly small (${stat.size} bytes)`);
  }
  await fsp.rename(tmp, jar);
  return jar;
}

async function assertBtraceCompatibleDevice(pi: ExtensionAPI, serial: string, signal?: AbortSignal): Promise<string> {
  const abi = (await adbOutput(pi, serial, ["shell", "getprop", "ro.product.cpu.abi"], signal, 30_000)).trim();
  if (abi !== "arm64-v8a" && abi !== "armeabi-v7a") {
    throw new Error(`btrace only supports arm64-v8a/armeabi-v7a devices; ${serial} reports ${abi || "unknown ABI"}`);
  }
  return abi;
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
    const output = await adbOutput(pi, serial, ["logcat", "-d", "-s", "Autoresearch:V", "*:S"], signal, 30_000);
    const parsed = parseResultFromLogcat(output, variantId);
    if (parsed) return parsed;
    await sleep(500);
  }
  const output = await adbOutput(pi, serial, ["logcat", "-d", "-s", "Autoresearch:V", "*:S"], signal, 30_000).catch(() => "");
  throw new Error(`Timed out waiting for ${variantId} AUTORESEARCH_RESULT_JSON. logcat:\n${truncateText(output, 4000)}`);
}

async function primeSecondarySnapshot(
  pi: ExtensionAPI,
  serial: string,
  variant: VariantRuntime,
  snapshotId: string,
  signal?: AbortSignal,
): Promise<void> {
  await clearSentryData(pi, serial, variant.packageName, signal);
  await keepAndroidDeviceAwake(pi, serial, signal);
  await adb(pi, serial, ["logcat", "-c"], signal, 30_000);
  await adb(pi, serial, ["shell", "am", "force-stop", variant.packageName], signal, 30_000);
  await adb(pi, serial, ["shell", "am", "start", "-W", "-n", `${variant.packageName}/io.sentry.autoresearch.androidinit.MainActivity`], signal, 60_000);
  await waitForResult(pi, serial, variant.id, signal);
  await adb(pi, serial, ["shell", "am", "force-stop", variant.packageName], signal, 30_000).catch(() => undefined);
  await clearSecondaryTransientData(pi, serial, variant.packageName, signal);
  await saveSecondarySnapshot(pi, serial, variant.packageName, snapshotId, signal);
}

async function prepareVariantData(
  pi: ExtensionAPI,
  serial: string,
  variant: VariantRuntime,
  startupMode: AndroidStartupMode,
  snapshotId: string,
  signal?: AbortSignal,
): Promise<void> {
  if (startupMode === "secondary-clean") {
    try {
      await restoreSecondarySnapshot(pi, serial, variant.packageName, snapshotId, signal);
    } catch {
      await primeSecondarySnapshot(pi, serial, variant, snapshotId, signal);
    }
    return;
  }
  await clearSentryData(pi, serial, variant.packageName, signal);
}

function parseFirstCaptureResultFromLogcat(output: string, expectedVariant: string): { captureExceptionMs: number; executorAfterCaptureDelayMs: number; raw: string } | null {
  const lines = output.split(/\r?\n/).filter((line) => line.includes("AUTORESEARCH_FIRST_CAPTURE_RESULT_JSON="));
  for (const line of lines.reverse()) {
    const json = line.slice(line.indexOf("AUTORESEARCH_FIRST_CAPTURE_RESULT_JSON=") + "AUTORESEARCH_FIRST_CAPTURE_RESULT_JSON=".length).trim();
    try {
      const parsed = JSON.parse(json);
      if (
        parsed.variant === expectedVariant &&
        Number.isFinite(Number(parsed.captureExceptionMs)) &&
        Number.isFinite(Number(parsed.executorAfterCaptureDelayMs))
      ) {
        return {
          captureExceptionMs: Number(parsed.captureExceptionMs),
          executorAfterCaptureDelayMs: Number(parsed.executorAfterCaptureDelayMs),
          raw: line,
        };
      }
    } catch {
      // Keep scanning older logcat lines.
    }
  }
  return null;
}

async function triggerFirstCaptureGuard(pi: ExtensionAPI, serial: string, variant: VariantRuntime, signal?: AbortSignal): Promise<void> {
  await adb(
    pi,
    serial,
    [
      "shell",
      "am",
      "broadcast",
      "-a",
      "io.sentry.autoresearch.androidinit.FIRST_CAPTURE_GUARD",
      "-n",
      `${variant.packageName}/io.sentry.autoresearch.androidinit.FirstCaptureGuardReceiver`,
    ],
    signal,
    30_000,
  );
}

async function waitForFirstCaptureResult(
  pi: ExtensionAPI,
  serial: string,
  variantId: string,
  signal?: AbortSignal,
): Promise<{ captureExceptionMs: number; executorAfterCaptureDelayMs: number; raw: string }> {
  for (let i = 0; i < 30; i++) {
    const output = await adbOutput(pi, serial, ["logcat", "-d", "-s", "Autoresearch:V", "*:S"], signal, 30_000);
    const parsed = parseFirstCaptureResultFromLogcat(output, variantId);
    if (parsed) return parsed;
    await sleep(500);
  }
  const output = await adbOutput(pi, serial, ["logcat", "-d", "-s", "Autoresearch:V", "*:S"], signal, 30_000).catch(() => "");
  throw new Error(`Timed out waiting for ${variantId} AUTORESEARCH_FIRST_CAPTURE_RESULT_JSON. logcat:\n${truncateText(output, 4000)}`);
}

function safeArtifactName(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
}

async function assertTraceFile(traceAbsolute: string, variantId: string): Promise<void> {
  const traceStat = await fsp.stat(traceAbsolute).catch(() => null);
  if (!traceStat || traceStat.size === 0) throw new Error(`Perfetto did not write a trace file for ${variantId}: ${traceAbsolute}`);
}

function startPerfettoCapture(
  pi: ExtensionAPI,
  serial: string,
  mode: PerfettoCaptureMode,
  perfettoConfigPath: string,
  traceAbsolute: string,
  traceName: string,
  signal?: AbortSignal,
): Promise<void> {
  const deviceTrace = mode.kind === "device-file" ? `${mode.deviceDir}/${traceName}.perfetto-trace` : null;
  const command = mode.kind === "stdout"
    ? `adb -s ${shellQuote(serial)} shell perfetto --txt -c - -o - < ${shellQuote(perfettoConfigPath)} > ${shellQuote(traceAbsolute)}`
    : `adb -s ${shellQuote(serial)} shell perfetto --txt -c - -o ${shellQuote(deviceTrace!)} < ${shellQuote(perfettoConfigPath)}`;
  const perfetto = pi.exec("bash", ["-lc", command], { signal, timeout: 15_000 });

  return (async () => {
    const result = await perfetto;
    if (result.code !== 0) {
      throw new Error(`Perfetto capture failed for ${traceName}\n${truncateText(result.stderr || result.stdout || "", 4000)}`);
    }
    if (deviceTrace) {
      await adb(pi, serial, ["pull", deviceTrace, traceAbsolute], signal, 60_000);
      await adb(pi, serial, ["shell", "rm", "-f", deviceTrace], signal, 30_000).catch(() => undefined);
    }
    await assertTraceFile(traceAbsolute, traceName);
  })();
}

async function tryPerfettoCaptureMode(
  pi: ExtensionAPI,
  serial: string,
  mode: PerfettoCaptureMode,
  artifactRoot: string,
  signal?: AbortSignal,
): Promise<string | null> {
  const smokeDir = path.join(artifactRoot, "perfetto-smoke");
  await ensureDir(smokeDir);
  const name = `smoke-${process.pid}-${Date.now()}-${mode.kind}${mode.deviceDir ? `-${safeArtifactName(mode.deviceDir)}` : ""}`;
  const configPath = path.join(smokeDir, `${name}.pbtx`);
  const tracePath = path.join(smokeDir, `${name}.perfetto-trace`);
  await fsp.writeFile(configPath, "buffers: { size_kb: 1024 fill_policy: DISCARD }\nduration_ms: 100\n", "utf8");
  await fsp.rm(tracePath, { force: true });

  const deviceTrace = mode.kind === "device-file" ? `${mode.deviceDir}/${name}.perfetto-trace` : null;
  if (deviceTrace) await adb(pi, serial, ["shell", "rm", "-f", deviceTrace], signal, 30_000).catch(() => undefined);

  try {
    await startPerfettoCapture(pi, serial, mode, configPath, tracePath, name, signal);
    return null;
  } catch (error: any) {
    return error?.message || String(error);
  } finally {
    if (deviceTrace) await adb(pi, serial, ["shell", "rm", "-f", deviceTrace], signal, 30_000).catch(() => undefined);
    await fsp.rm(configPath, { force: true }).catch(() => undefined);
    await fsp.rm(tracePath, { force: true }).catch(() => undefined);
  }
}

async function selectPerfettoCaptureMode(
  pi: ExtensionAPI,
  serial: string,
  artifactRoot: string,
  signal?: AbortSignal,
): Promise<PerfettoCaptureMode> {
  const modes: PerfettoCaptureMode[] = [
    { kind: "stdout" },
    { kind: "device-file", deviceDir: "/data/misc/perfetto-traces" },
    { kind: "device-file", deviceDir: "/data/local/tmp" },
    { kind: "device-file", deviceDir: "/sdcard/Download" },
  ];
  const failures: string[] = [];
  for (const mode of modes) {
    const label = mode.kind === "stdout" ? "stdout (-o -)" : mode.deviceDir!;
    const failure = await tryPerfettoCaptureMode(pi, serial, mode, artifactRoot, signal);
    if (!failure) return mode;
    failures.push(`${label}: ${truncateText(failure, 1000)}`);
  }

  const sdk = (await adbOutput(pi, serial, ["shell", "getprop", "ro.build.version.sdk"], signal, 30_000).catch(() => "")).trim();
  const release = (await adbOutput(pi, serial, ["shell", "getprop", "ro.build.version.release"], signal, 30_000).catch(() => "")).trim();
  throw new Error([
    `Android device ${serial}${release ? ` (Android ${release}${sdk ? ` / API ${sdk}` : ""})` : ""} cannot write Perfetto traces from adb shell.`,
    "Autoresearch android-init requires a device whose shell Perfetto can write either stdout traces or a pullable trace file.",
    "Use a newer physical device, a Pixel/emulator image with Perfetto tracing enabled, or a rooted/userdebug device that has /data/misc/perfetto-traces available.",
    "Perfetto capture attempts:",
    ...failures.map((failure) => `- ${failure}`),
  ].join("\n"));
}

async function runVariantSample(
  pi: ExtensionAPI,
  serial: string,
  variant: VariantRuntime,
  artifactRoot: string,
  artifactGroup: string,
  sampleIndex: number,
  perfettoConfigPath: string,
  perfettoCaptureMode: PerfettoCaptureMode,
  signal?: AbortSignal,
): Promise<{ durationMs: number; firstCaptureMs: number; executorAfterCaptureDelayMs: number; metricName: string; traceRelative: string; traceAbsolute: string; raw: string }> {
  const sampleName = sampleIndex < 0 ? `warmup-${Math.abs(sampleIndex)}` : `sample-${sampleIndex + 1}`;
  const traceRelative = path.join("traces", artifactGroup, variant.id, `${sampleName}.perfetto-trace`);
  const traceAbsolute = path.join(artifactRoot, traceRelative);
  await ensureDir(path.dirname(traceAbsolute));

  const traceName = `${safeArtifactName(artifactGroup)}-${variant.id}-${sampleName}`;
  if (perfettoCaptureMode.kind === "device-file") {
    await adb(pi, serial, ["shell", "rm", "-f", `${perfettoCaptureMode.deviceDir}/${traceName}.perfetto-trace`], signal, 30_000).catch(() => undefined);
  }
  await fsp.rm(traceAbsolute, { force: true });
  await keepAndroidDeviceAwake(pi, serial, signal);
  await adb(pi, serial, ["logcat", "-c"], signal, 30_000);
  await adb(pi, serial, ["shell", "am", "force-stop", variant.packageName], signal, 30_000);

  const perfetto = startPerfettoCapture(
    pi,
    serial,
    perfettoCaptureMode,
    perfettoConfigPath,
    traceAbsolute,
    traceName,
    signal,
  );
  await sleep(500);

  await adb(pi, serial, ["shell", "am", "start", "-W", "-n", `${variant.packageName}/io.sentry.autoresearch.androidinit.MainActivity`], signal, 60_000);
  const parsed = await waitForResult(pi, serial, variant.id, signal);
  await triggerFirstCaptureGuard(pi, serial, variant, signal);
  const firstCapture = await waitForFirstCaptureResult(pi, serial, variant.id, signal);
  await perfetto;
  await adb(pi, serial, ["shell", "am", "force-stop", variant.packageName], signal, 30_000).catch(() => undefined);

  const perfettoMetric = await queryPerfettoMetrics(
    pi,
    traceAbsolute,
    variant,
    firstCapture.captureExceptionMs,
    firstCapture.executorAfterCaptureDelayMs,
    signal,
  );
  return {
    durationMs: perfettoMetric.durationMs,
    firstCaptureMs: perfettoMetric.firstCaptureMs,
    executorAfterCaptureDelayMs: perfettoMetric.executorAfterCaptureDelayMs,
    metricName: "Perfetto android_startups duration",
    traceRelative,
    traceAbsolute,
    raw: `${parsed.raw}\n${firstCapture.raw}\n${perfettoMetric.rawOutput}`,
  };
}

async function runVariantBtraceDiagnostic(
  pi: ExtensionAPI,
  serial: string,
  variant: VariantRuntime,
  artifactRoot: string,
  artifactGroup: string,
  durationSeconds: number,
  sampleIntervalNs: number,
  signal?: AbortSignal,
): Promise<AndroidBtraceDiagnostic> {
  const traceRelative = path.join("btrace", artifactGroup, variant.id, "sample-1.pb");
  const traceAbsolute = path.join(artifactRoot, traceRelative);
  await ensureDir(path.dirname(traceAbsolute));

  await assertBtraceCompatibleDevice(pi, serial, signal);
  const jar = await ensureBtraceJar(pi, signal);

  const portFile = `/storage/emulated/0/Android/data/${variant.packageName}/files/rhea-port`;
  await adb(pi, serial, ["logcat", "-c"], signal, 30_000).catch(() => undefined);
  await adb(pi, serial, ["shell", "am", "force-stop", variant.packageName], signal, 30_000).catch(() => undefined);
  await adb(pi, serial, ["shell", "rm", "-rf", portFile], signal, 30_000).catch(() => undefined);
  await adb(pi, serial, ["shell", "setprop", "debug.rhea3.startWhenAppLaunch", "1"], signal, 30_000);
  await adb(pi, serial, ["shell", "setprop", "debug.rhea3.waitTraceTimeout", "60"], signal, 30_000);

  try {
    await adb(pi, serial, ["shell", "am", "start", "-W", "-n", `${variant.packageName}/io.sentry.autoresearch.androidinit.MainActivity`], signal, 60_000);
    await sleep(5_000);

    const cmd = [
      `ANDROID_SERIAL=${shellQuote(serial)}`,
      "java",
      "-jar", shellQuote(jar),
      "-a", shellQuote(variant.packageName),
      "-t", String(durationSeconds),
      "-waitTraceTimeout", "60",
      "-sampleInterval", String(sampleIntervalNs),
      "-o", shellQuote(traceAbsolute),
      "sched",
    ].join(" ");
    const result = await pi.exec("bash", ["-lc", cmd], { signal, timeout: (durationSeconds + 90) * 1000 });
    if (result.code !== 0) {
      throw new Error(`btrace capture failed for ${variant.id}\n${truncateText(`${result.stdout ?? ""}\n${result.stderr ?? ""}`, 4000)}`);
    }
    const stat = await fsp.stat(traceAbsolute).catch(() => null);
    if (!stat || stat.size === 0) throw new Error(`btrace did not write a trace file for ${variant.id}: ${traceAbsolute}`);
    return {
      ok: true,
      durationSeconds,
      sampleIntervalNs,
      trace: { relativePath: traceRelative, absolutePath: traceAbsolute },
      rawOutput: result.stdout ?? "",
    };
  } finally {
    await adb(pi, serial, ["shell", "setprop", "debug.rhea3.startWhenAppLaunch", "0"], signal, 30_000).catch(() => undefined);
    await adb(pi, serial, ["shell", "setprop", "debug.rhea3.waitTraceTimeout", "0"], signal, 30_000).catch(() => undefined);
    await adb(pi, serial, ["shell", "am", "force-stop", variant.packageName], signal, 30_000).catch(() => undefined);
  }
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function toAndroidSample(sample: Awaited<ReturnType<typeof runVariantSample>>) {
  return {
    durationMs: sample.durationMs,
    firstCaptureMs: sample.firstCaptureMs,
    executorAfterCaptureDelayMs: sample.executorAfterCaptureDelayMs,
    trace: { relativePath: sample.traceRelative, absolutePath: sample.traceAbsolute },
    rawOutput: sample.raw,
  };
}

async function ensureBaselineWorktree(pi: ExtensionAPI, root: string, config: RunConfig, signal?: AbortSignal): Promise<string> {
  const baselineRoot = path.join(config.artifactRoot ?? path.dirname(root), "baseline-worktree");
  try {
    const commit = await currentCommit(pi, baselineRoot, signal);
    if (commit === config.baselineSha) return baselineRoot;
    throw new Error(`Baseline worktree ${baselineRoot} is at ${commit}, expected ${config.baselineSha}`);
  } catch (error: any) {
    if (!/not a git repository|No such file|ENOENT|cannot change to/i.test(error?.message || String(error))) throw error;
  }

  await fsp.rm(baselineRoot, { recursive: true, force: true });
  await ensureDir(path.dirname(baselineRoot));
  const result = await pi.exec("git", ["-C", config.repo, "worktree", "add", "--detach", baselineRoot, config.baselineSha], { signal, timeout: 5 * 60 * 1000 });
  if (result.code !== 0) {
    throw new Error(`Creating paired baseline worktree failed\n${truncateText(result.stderr || result.stdout || "", 4000)}`);
  }
  return baselineRoot;
}

async function copyBuiltApks(harnessDir: string, destinationDir: string): Promise<Record<string, string>> {
  await fsp.rm(destinationDir, { recursive: true, force: true });
  await ensureDir(destinationDir);
  const apks: Record<string, string> = {};
  for (const variant of VARIANTS) {
    const destination = path.join(destinationDir, `${variant.id}.apk`);
    await fsp.copyFile(path.join(harnessDir, variant.apkPath), destination);
    apks[variant.id] = destination;
  }
  return apks;
}

async function buildApkSet(
  pi: ExtensionAPI,
  root: string,
  harnessDir: string,
  label: string,
  dsn: string,
  artifactRoot: string,
  signal?: AbortSignal,
  onUpdate?: (update: any) => void,
): Promise<Record<string, string>> {
  const mavenRepo = path.join(artifactRoot, "maven-repos", label);
  onUpdate?.({ content: [{ type: "text", text: `Publishing ${label} SDK artifacts to ${mavenRepo}` }] });
  await publishSdk(pi, root, mavenRepo, signal);
  const sentryVersion = await readSentryVersion(root);
  onUpdate?.({ content: [{ type: "text", text: `Building ${label} Android harness against io.sentry:sentry-android:${sentryVersion}` }] });
  await buildHarness(pi, root, harnessDir, mavenRepo, sentryVersion, dsn, signal, false, true);
  return copyBuiltApks(harnessDir, path.join(artifactRoot, "apks", label));
}

async function attachBtraceDiagnostics(
  pi: ExtensionAPI,
  root: string,
  config: RunConfig,
  harnessDir: string,
  mavenRepo: string,
  sentryVersion: string,
  dsn: string,
  serial: string,
  artifactRoot: string,
  artifactGroup: string,
  variants: AndroidVariantResult[],
  signal?: AbortSignal,
  onUpdate?: (update: any) => void,
): Promise<void> {
  if (config.androidBtraceEnabled === false) return;

  const durationSeconds = Math.max(1, Math.floor(config.androidBtraceDurationSeconds ?? BTRACE_DEFAULT_DURATION_SECONDS));
  const sampleIntervalNs = Math.max(1, Math.floor(config.androidBtraceSampleIntervalNs ?? BTRACE_DEFAULT_SAMPLE_INTERVAL_NS));
  const failed = (error: any): AndroidBtraceDiagnostic => ({
    ok: false,
    durationSeconds,
    sampleIntervalNs,
    error: error?.message || String(error),
  });

  try {
    onUpdate?.({ content: [{ type: "text", text: "Building btrace diagnostic Android harness (diagnostic-only, not used for scoring)" }] });
    await buildHarness(pi, root, harnessDir, mavenRepo, sentryVersion, dsn, signal, true);
    await installApks(pi, serial, harnessDir, signal);
  } catch (error: any) {
    const diagnostic = failed(error);
    for (const variant of variants) variant.btrace = diagnostic;
    return;
  }

  for (const variantResult of variants) {
    const variant = VARIANTS.find((item) => item.id === variantResult.id);
    if (!variant) continue;
    onUpdate?.({ content: [{ type: "text", text: `Capturing btrace diagnostic trace for ${variant.name}` }] });
    try {
      variantResult.btrace = await runVariantBtraceDiagnostic(pi, serial, variant, artifactRoot, artifactGroup, durationSeconds, sampleIntervalNs, signal);
    } catch (error: any) {
      variantResult.btrace = failed(error);
    }
  }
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
  artifactGroup: string = kind,
): Promise<BenchmarkResult> {
  const artifactRoot = config.artifactRoot ?? path.join(expandHome("~/repos/sentry-java-autoresearch-artifacts"), config.runId);
  const harnessDir = path.join(artifactRoot, "android-init-harness");
  const serial = config.androidDeviceSerial;
  if (!serial) throw new Error("Android scenario requires config.androidDeviceSerial");

  const sampleMap = new Map<string, ReturnType<typeof toAndroidSample>[]>();
  const pairedBaselineSampleMap = new Map<string, ReturnType<typeof toAndroidSample>[]>();
  const relay = await startFakeRelay();
  try {
    await keepAndroidDeviceAwake(pi, serial, signal);
    const dsn = await configureRelayReachability(pi, serial, relay.port, signal);
    const warmups = Math.max(0, config.warmups);
    const samples = Math.max(1, config.samples);
    const startupMode = androidStartupMode(config);
    const variants: AndroidVariantResult[] = [];
    const rawLines: string[] = [];

    const candidateApks = await buildApkSet(pi, root, harnessDir, kind, dsn, artifactRoot, signal, onUpdate);
    const baselineApks = kind === "candidate" && config.androidInterleavedBaseline !== false
      ? await buildApkSet(pi, await ensureBaselineWorktree(pi, root, config, signal), harnessDir, "paired-baseline", dsn, artifactRoot, signal, onUpdate)
      : null;

    for (const variant of VARIANTS) {
      sampleMap.set(variant.id, []);
      if (baselineApks) pairedBaselineSampleMap.set(variant.id, []);
    }

    const perfettoConfigPath = path.join(scenario.path, "perfetto.pbtx");
    onUpdate?.({ content: [{ type: "text", text: "Checking Android Perfetto trace output support" }] });
    const perfettoCaptureMode = await selectPerfettoCaptureMode(pi, serial, artifactRoot, signal);

    const snapshotId = (label: string, variant: VariantRuntime) => safeArtifactName(`${artifactGroup}-${label}-${variant.id}`);
    if (startupMode === "secondary-clean") {
      onUpdate?.({ content: [{ type: "text", text: "Priming Android secondary-clean startup snapshots" }] });
      for (const variant of VARIANTS) {
        if (baselineApks) {
          await installApk(pi, serial, baselineApks[variant.id]!, variant.packageName, signal);
          await primeSecondarySnapshot(pi, serial, variant, snapshotId("paired-baseline", variant), signal);
        }
        await installApk(pi, serial, candidateApks[variant.id]!, variant.packageName, signal);
        await primeSecondarySnapshot(pi, serial, variant, snapshotId(kind, variant), signal);
      }
    }

    onUpdate?.({ content: [{ type: "text", text: `Measuring Android variants interleaved (${samples} samples, ${warmups} warmups, startup mode: ${startupMode})` }] });
    for (let i = 0; i < warmups; i++) {
      for (const variant of VARIANTS) {
        if (baselineApks) {
          await installApk(pi, serial, baselineApks[variant.id]!, variant.packageName, signal);
          await prepareVariantData(pi, serial, variant, startupMode, snapshotId("paired-baseline", variant), signal);
          await runVariantSample(pi, serial, variant, artifactRoot, path.join(artifactGroup, "paired-baseline", "warmups"), -1 - i, perfettoConfigPath, perfettoCaptureMode, signal).catch(() => undefined);
        }
        if (startupMode !== "secondary-clean") {
          await installApk(pi, serial, candidateApks[variant.id]!, variant.packageName, signal);
        }
        await prepareVariantData(pi, serial, variant, startupMode, snapshotId(kind, variant), signal);
        await runVariantSample(pi, serial, variant, artifactRoot, path.join(artifactGroup, "warmups"), -1 - i, perfettoConfigPath, perfettoCaptureMode, signal).catch(() => undefined);
      }
    }

    for (let i = 0; i < samples; i++) {
      for (const variant of VARIANTS) {
        onUpdate?.({ content: [{ type: "text", text: `Measuring ${variant.name} sample ${i + 1}/${samples}${baselineApks ? " with paired baseline" : ""}` }] });
        if (baselineApks) {
          await installApk(pi, serial, baselineApks[variant.id]!, variant.packageName, signal);
          await prepareVariantData(pi, serial, variant, startupMode, snapshotId("paired-baseline", variant), signal);
          const baselineSample = await runVariantSample(pi, serial, variant, artifactRoot, path.join(artifactGroup, "paired-baseline"), i, perfettoConfigPath, perfettoCaptureMode, signal);
          pairedBaselineSampleMap.get(variant.id)!.push(toAndroidSample(baselineSample));
        }

        if (startupMode !== "secondary-clean") {
          await installApk(pi, serial, candidateApks[variant.id]!, variant.packageName, signal);
        }
        await prepareVariantData(pi, serial, variant, startupMode, snapshotId(kind, variant), signal);
        const sample = await runVariantSample(pi, serial, variant, artifactRoot, artifactGroup, i, perfettoConfigPath, perfettoCaptureMode, signal);
        rawLines.push(sample.raw);
        sampleMap.get(variant.id)!.push(toAndroidSample(sample));
      }
    }

    for (const variant of VARIANTS) {
      const variantSamples = sampleMap.get(variant.id)!;
      const pairedBaselineSamples = pairedBaselineSampleMap.get(variant.id);
      const medianDurationMs = median(variantSamples.map((sample) => sample.durationMs));
      const medianFirstCaptureMs = median(variantSamples.map((sample) => sample.firstCaptureMs));
      const medianExecutorAfterCaptureDelayMs = median(variantSamples.map((sample) => sample.executorAfterCaptureDelayMs));
      const baselineMedianDurationMs = pairedBaselineSamples?.length ? median(pairedBaselineSamples.map((sample) => sample.durationMs)) : undefined;
      const baselineMedianFirstCaptureMs = pairedBaselineSamples?.length ? median(pairedBaselineSamples.map((sample) => sample.firstCaptureMs)) : undefined;
      const baselineMedianExecutorAfterCaptureDelayMs = pairedBaselineSamples?.length ? median(pairedBaselineSamples.map((sample) => sample.executorAfterCaptureDelayMs)) : undefined;
      variants.push({
        id: variant.id,
        name: variant.name,
        metricName: variant.metricName,
        medianDurationMs,
        medianFirstCaptureMs,
        medianExecutorAfterCaptureDelayMs,
        baselineMedianDurationMs,
        baselineMedianFirstCaptureMs,
        baselineMedianExecutorAfterCaptureDelayMs,
        medianDurationDeltaMs: baselineMedianDurationMs == null ? undefined : medianDurationMs - baselineMedianDurationMs,
        medianDurationDeltaPct: baselineMedianDurationMs == null ? undefined : ((medianDurationMs - baselineMedianDurationMs) / baselineMedianDurationMs) * 100,
        pairedBaselineSamples,
        samples: variantSamples,
      });
    }

    const candidateMavenRepo = path.join(artifactRoot, "maven-repos", kind);
    const sentryVersion = await readSentryVersion(root);
    await attachBtraceDiagnostics(pi, root, config, harnessDir, candidateMavenRepo, sentryVersion, dsn, serial, artifactRoot, artifactGroup, variants, signal, onUpdate);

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
    // Build partial variant results from whatever samples were collected before the crash
    const partialVariants: AndroidVariantResult[] = [];
    for (const variant of VARIANTS) {
      const variantSamples = sampleMap.get(variant.id);
      if (!variantSamples?.length) continue;
      const pairedBaselineSamples = pairedBaselineSampleMap.get(variant.id);
      partialVariants.push({
        id: variant.id,
        name: variant.name,
        metricName: variant.metricName,
        medianDurationMs: median(variantSamples.map((s) => s.durationMs)),
        medianFirstCaptureMs: median(variantSamples.map((s) => s.firstCaptureMs)),
        medianExecutorAfterCaptureDelayMs: median(variantSamples.map((s) => s.executorAfterCaptureDelayMs)),
        baselineMedianDurationMs: pairedBaselineSamples?.length ? median(pairedBaselineSamples.map((s) => s.durationMs)) : undefined,
        baselineMedianFirstCaptureMs: pairedBaselineSamples?.length ? median(pairedBaselineSamples.map((s) => s.firstCaptureMs)) : undefined,
        baselineMedianExecutorAfterCaptureDelayMs: pairedBaselineSamples?.length ? median(pairedBaselineSamples.map((s) => s.executorAfterCaptureDelayMs)) : undefined,
        pairedBaselineSamples: pairedBaselineSamples?.length ? pairedBaselineSamples : undefined,
        samples: variantSamples,
      });
    }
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
        variants: partialVariants,
      },
    };
  } finally {
    await relay.close().catch(() => undefined);
  }
}
