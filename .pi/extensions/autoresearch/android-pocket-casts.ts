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

interface PocketCastsRuntime {
  id: string;
  name: string;
  metricName: string;
  packageName: string;
  activityName: string;
  assembleTask: string;
  apkPath: string;
  firstCaptureTraceSection: string;
  firstCaptureExecutorSubmitTraceSection: string;
  firstCaptureExecutorTaskTraceSection: string;
}

interface PerfettoCaptureMode {
  kind: "stdout" | "device-file";
  deviceDir?: string;
}

const POCKET_CASTS_REPO = expandHome("~/repos/pocket-casts-android");
const TRACE_PROCESSOR_URL = "https://get.perfetto.dev/trace_processor";

const POCKET_CASTS: PocketCastsRuntime = {
  id: "pocket-casts-debugprod-cold-start",
  name: "Pocket Casts debugProd cold start",
  metricName: "Perfetto android_startups duration",
  packageName: "au.com.shiftyjelly.pocketcasts.debug",
  activityName: "au.com.shiftyjelly.pocketcasts.ui.MainActivity",
  assembleTask: ":app:assembleDebugProd",
  apkPath: "app/build/outputs/apk/debugProd/app-debugProd.apk",
  firstCaptureTraceSection: "autoresearch.pocket-casts.first-capture.capture-exception",
  firstCaptureExecutorSubmitTraceSection: "autoresearch.pocket-casts.first-capture.executor-submit-marker",
  firstCaptureExecutorTaskTraceSection: "autoresearch.pocket-casts.first-capture.executor-task",
};

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'"'"'`)}'`;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function safeArtifactName(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
}

async function execChecked(pi: ExtensionAPI, command: string, args: string[], signal?: AbortSignal, timeout = 10 * 60 * 1000) {
  const result = await pi.exec(command, args, { signal, timeout });
  if (result.code !== 0) {
    throw new Error(`${command} ${args.join(" ")} failed\n${truncateText(result.stderr || result.stdout || "", 4000)}`);
  }
  return result;
}

async function adb(pi: ExtensionAPI, serial: string, args: string[], signal?: AbortSignal, timeout?: number) {
  return execChecked(pi, "adb", ["-s", serial, ...args], signal, timeout);
}

async function adbOutput(pi: ExtensionAPI, serial: string, args: string[], signal?: AbortSignal, timeout?: number): Promise<string> {
  const result = await adb(pi, serial, args, signal, timeout);
  return result.stdout ?? "";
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

async function configureRelayReachability(pi: ExtensionAPI, serial: string, port: number, signal?: AbortSignal): Promise<string> {
  if (serial.startsWith("emulator-")) return `http://public:secret@10.0.2.2:${port}/1`;
  await adb(pi, serial, ["reverse", `tcp:${port}`, `tcp:${port}`], signal, 30_000);
  return `http://public:secret@127.0.0.1:${port}/1`;
}

async function replaceRequired(file: string, oldText: string, newText: string): Promise<void> {
  const text = await fsp.readFile(file, "utf8");
  if (!text.includes(oldText)) throw new Error(`Expected text not found in ${file}: ${oldText.slice(0, 120)}`);
  await fsp.writeFile(file, text.replace(oldText, newText), "utf8");
}

async function createPocketCastsWorktree(pi: ExtensionAPI, destination: string, signal?: AbortSignal): Promise<void> {
  await fsp.rm(destination, { recursive: true, force: true });
  await ensureDir(destination);
  const cmd = `git -C ${shellQuote(POCKET_CASTS_REPO)} archive HEAD | tar -x -C ${shellQuote(destination)}`;
  const result = await pi.exec("bash", ["-lc", cmd], { signal, timeout: 5 * 60 * 1000 });
  if (result.code !== 0) {
    throw new Error(`Copying Pocket Casts source failed\n${truncateText(result.stderr || result.stdout || "", 4000)}`);
  }
}

async function patchPocketCastsBenchmarkCopy(root: string): Promise<void> {
  await replaceRequired(
    path.join(root, "settings.gradle.kts"),
    `    repositories {\n        google()\n        mavenCentral()`,
    `    repositories {\n        maven { setUrl(System.getenv("AUTORESEARCH_MAVEN_REPO") ?: error("AUTORESEARCH_MAVEN_REPO is required")) }\n        google()\n        mavenCentral()`,
  );

  await replaceRequired(
    path.join(root, "dependencies.gradle.kts"),
    `        val sentryAndroidDsn = secretProperties.getProperty("sentryAndroidDsn", "")`,
    `        val sentryAndroidDsn = System.getenv("AUTORESEARCH_DSN") ?: secretProperties.getProperty("sentryAndroidDsn", "")`,
  );

  await replaceRequired(
    path.join(root, "app", "build.gradle.kts"),
    `    implementation(libs.work.runtime)`,
    `    implementation(libs.work.runtime)\n    implementation("io.sentry:sentry-android:\${System.getenv("AUTORESEARCH_SENTRY_VERSION") ?: "8.41.0"}")`,
  );

  await replaceRequired(
    path.join(root, "build.gradle.kts"),
    `                buildConfigField("boolean", "IS_PROTOTYPE", "false")`,
    `                buildConfigField("boolean", "IS_PROTOTYPE", "false")\n                buildConfigField("boolean", "AUTORESEARCH_BENCHMARK", "true")`,
  );

  await replaceRequired(
    path.join(root, "build.gradle.kts"),
    `    configurations.configureEach {\n        // Exclude the NDK from the Sentry Android SDK as we don't use it.`,
    `    configurations.configureEach {\n        val autoresearchSentryVersion = System.getenv("AUTORESEARCH_SENTRY_VERSION")\n        if (!autoresearchSentryVersion.isNullOrBlank()) {\n            resolutionStrategy.eachDependency {\n                if (requested.group == "io.sentry") {\n                    useVersion(autoresearchSentryVersion)\n                    because("autoresearch evaluates candidate Sentry artifacts from the per-run Maven repository")\n                }\n            }\n        }\n\n        // Exclude the NDK from the Sentry Android SDK as we don't use it.`,
  );

  await replaceRequired(
    path.join(root, "app", "src", "main", "AndroidManifest.xml"),
    `            tools:replace="android:supportsRtl,android:allowBackup">\n\n    <meta-data`,
    `            tools:replace="android:supportsRtl,android:allowBackup">\n\n        <receiver\n                android:name=".AutoresearchFirstCaptureReceiver"\n                android:exported="true"/>\n\n    <meta-data`,
  );

  const receiverDir = path.join(root, "app", "src", "main", "java", "au", "com", "shiftyjelly", "pocketcasts");
  await ensureDir(receiverDir);
  await fsp.writeFile(
    path.join(receiverDir, "AutoresearchFirstCaptureReceiver.java"),
    `package au.com.shiftyjelly.pocketcasts;\n\nimport android.content.BroadcastReceiver;\nimport android.content.Context;\nimport android.content.Intent;\nimport android.os.SystemClock;\nimport android.os.Trace;\nimport android.util.Log;\nimport io.sentry.Sentry;\nimport io.sentry.protocol.SentryId;\nimport java.util.concurrent.RejectedExecutionException;\n\npublic final class AutoresearchFirstCaptureReceiver extends BroadcastReceiver {\n  private static final String VARIANT = "pocket-casts-debugprod-cold-start";\n  private static final String METRIC_NAME = "post-start first capture guard";\n  private static final String TRACE_PREFIX = "autoresearch.pocket-casts";\n\n  @Override\n  public void onReceive(Context context, Intent intent) {\n    long captureStartNs = SystemClock.elapsedRealtimeNanos();\n    SentryId eventId = SentryId.EMPTY_ID;\n\n    Trace.beginSection(TRACE_PREFIX + ".first-capture.capture-exception");\n    try {\n      eventId = Sentry.captureException(new RuntimeException("Autoresearch Pocket Casts first capture guard"));\n    } finally {\n      Trace.endSection();\n    }\n\n    long captureEndNs = SystemClock.elapsedRealtimeNanos();\n    final SentryId capturedEventId = eventId;\n    Trace.beginSection(TRACE_PREFIX + ".first-capture.executor-submit-marker");\n    Trace.endSection();\n\n    try {\n      Sentry.getCurrentScopes()\n          .getOptions()\n          .getExecutorService()\n          .submit(\n              () -> {\n                long executorRunNs = SystemClock.elapsedRealtimeNanos();\n                Trace.beginSection(TRACE_PREFIX + ".first-capture.executor-task");\n                Trace.endSection();\n                Log.i(\n                    "Autoresearch",\n                    "AUTORESEARCH_FIRST_CAPTURE_RESULT_JSON={\\\"variant\\\":\\\""\n                        + VARIANT\n                        + "\\\",\\\"metricName\\\":\\\""\n                        + METRIC_NAME\n                        + "\\\",\\\"eventId\\\":\\\""\n                        + capturedEventId\n                        + "\\\",\\\"captureExceptionMs\\\":"\n                        + ((captureEndNs - captureStartNs) / 1000000.0d)\n                        + ",\\\"executorAfterCaptureDelayMs\\\":"\n                        + ((executorRunNs - captureEndNs) / 1000000.0d)\n                        + "}");\n              });\n    } catch (RejectedExecutionException e) {\n      Log.e("Autoresearch", "AUTORESEARCH_FIRST_CAPTURE_ERROR variant=" + VARIANT, e);\n    }\n  }\n}\n`,
    "utf8",
  );

  const appFile = path.join(root, "app", "src", "main", "java", "au", "com", "shiftyjelly", "pocketcasts", "PocketCastsApplication.kt");
  await replaceRequired(appFile, `import com.google.firebase.FirebaseApp\n`, "");
  await replaceRequired(appFile, `import dagger.hilt.android.HiltAndroidApp\n`, `import dagger.hilt.android.HiltAndroidApp\nimport io.sentry.android.core.SentryAndroid\n`);
  await replaceRequired(
    appFile,
    `    private fun setupAnalytics() {\n        analyticsController.clearAllData()\n        analyticsController.refreshMetadata()\n        downloadStatisticsReporter.setup()\n        experimentProvider.initialize()\n    }`,
    `    private fun setupAnalytics() {\n        analyticsController.clearAllData()\n        analyticsController.refreshMetadata()\n        if (!BuildConfig.AUTORESEARCH_BENCHMARK) {\n            downloadStatisticsReporter.setup()\n            experimentProvider.initialize()\n        }\n    }`,
  );
  await replaceRequired(
    appFile,
    `        initializeRemoteLogging()\n\n        // Setup the Firebase, the documentation says this isn't needed but in production we sometimes get the following error "FirebaseApp is not initialized in this process au.com.shiftyjelly.pocketcasts. Make sure to call FirebaseApp.initializeApp(Context) first."\n        FirebaseApp.initializeApp(this)`,
    `        if (BuildConfig.AUTORESEARCH_BENCHMARK) {\n            SentryAndroid.init(this) { options ->\n                options.setDsn(BuildConfig.SENTRY_DSN)\n                options.setDebug(false)\n                options.setEnableExternalConfiguration(false)\n                options.setEnableAutoSessionTracking(false)\n                options.setTracesSampleRate(1.0)\n                options.setEnableUserInteractionTracing(true)\n                options.setAttachScreenshot(true)\n                options.setAttachViewHierarchy(true)\n                options.sessionReplay.setSessionSampleRate(1.0)\n                options.sessionReplay.setOnErrorSampleRate(1.0)\n                options.logs.setEnabled(true)\n                options.setTombstoneEnabled(true)\n            }\n        } else {\n            initializeRemoteLogging()\n        }`,
  );
  await replaceRequired(
    appFile,
    `        LogBuffer.i("Application", "App started. \${settings.getVersion()} (\${settings.getVersionCode()})")\n\n        runBlocking {`,
    `        LogBuffer.i("Application", "App started. \${settings.getVersion()} (\${settings.getVersionCode()})")\n\n        if (BuildConfig.AUTORESEARCH_BENCHMARK) {\n            settings.setHasDoneInitialOnboarding()\n            SingletonImageLoader.setSafe { coilImageLoader }\n            Timber.i("Launched \${BuildConfig.APPLICATION_ID}")\n            return\n        }\n\n        runBlocking {`,
  );

  const mainActivityFile = path.join(root, "app", "src", "main", "java", "au", "com", "shiftyjelly", "pocketcasts", "ui", "MainActivity.kt");
  await replaceRequired(mainActivityFile, `import android.view.View\n`, `import android.view.View\nimport android.view.ViewTreeObserver\n`);
  await replaceRequired(mainActivityFile, `import au.com.shiftyjelly.pocketcasts.R\n`, `import au.com.shiftyjelly.pocketcasts.BuildConfig\nimport au.com.shiftyjelly.pocketcasts.R\n`);
  await replaceRequired(
    mainActivityFile,
    `        setContentView(binding.root)\n\n        ViewCompat.setOnApplyWindowInsetsListener(binding.root) { _, windowInsets ->`,
    `        setContentView(binding.root)\n\n        if (BuildConfig.AUTORESEARCH_BENCHMARK) {\n            binding.root.viewTreeObserver.addOnPreDrawListener(object : ViewTreeObserver.OnPreDrawListener {\n                override fun onPreDraw(): Boolean {\n                    val observer = binding.root.viewTreeObserver\n                    if (observer.isAlive) {\n                        observer.removeOnPreDrawListener(this)\n                    }\n                    reportFullyDrawn()\n                    return true\n                }\n            })\n        }\n\n        ViewCompat.setOnApplyWindowInsetsListener(binding.root) { _, windowInsets ->`,
  );

  const firebaseProvider = path.join(root, "modules", "services", "utils", "src", "main", "java", "au", "com", "shiftyjelly", "pocketcasts", "utils", "featureflag", "providers", "FirebaseRemoteFeatureProvider.kt");
  await replaceRequired(firebaseProvider, `import au.com.shiftyjelly.pocketcasts.coroutines.di.ApplicationScope\n`, `import au.com.shiftyjelly.pocketcasts.coroutines.di.ApplicationScope\nimport au.com.shiftyjelly.pocketcasts.helper.BuildConfig\n`);
  await replaceRequired(
    firebaseProvider,
    `    init {\n        scope.launch {`,
    `    init {\n        if (BuildConfig.AUTORESEARCH_BENCHMARK) {\n            initialFetchComplete.complete(true)\n        } else {\n            scope.launch {`,
  );
  await replaceRequired(
    firebaseProvider,
    `            }\n        }\n    }\n\n    override fun isEnabled(feature: Feature) = when (feature) {`,
    `            }\n        }\n        }\n    }\n\n    override fun isEnabled(feature: Feature) = when (feature) {`,
  );
}

async function preparePocketCastsProject(pi: ExtensionAPI, config: RunConfig, signal?: AbortSignal): Promise<string> {
  const artifactRoot = config.artifactRoot ?? path.join(expandHome("~/repos/sentry-java-autoresearch-artifacts"), config.runId);
  const appRoot = path.join(artifactRoot, "pocket-casts-android");
  await createPocketCastsWorktree(pi, appRoot, signal);
  await patchPocketCastsBenchmarkCopy(appRoot);
  return appRoot;
}

async function findJava21Home(): Promise<string | null> {
  const candidates = [
    process.env.JAVA21_HOME,
    expandHome("~/.sdkman/candidates/java/21.0.10-tem"),
    expandHome("~/.sdkman/candidates/java/21.0.7-tem"),
    "/opt/homebrew/opt/openjdk@21",
    "/opt/homebrew/opt/openjdk@21/libexec/openjdk.jdk/Contents/Home",
  ].filter((value): value is string => !!value);

  for (const candidate of candidates) {
    const java = path.join(candidate, "bin", "java");
    const stat = await fsp.stat(java).catch(() => null);
    if (stat?.isFile()) return candidate;
  }
  return null;
}

async function buildPocketCastsApk(
  pi: ExtensionAPI,
  sentryRoot: string,
  appRoot: string,
  artifactRoot: string,
  dsn: string,
  signal?: AbortSignal,
  onUpdate?: (update: any) => void,
): Promise<string> {
  const mavenRepo = path.join(artifactRoot, "maven-repo");
  onUpdate?.({ content: [{ type: "text", text: `Publishing Sentry SDK artifacts to ${mavenRepo}` }] });
  await publishSdk(pi, sentryRoot, mavenRepo, signal);
  const sentryVersion = await readSentryVersion(sentryRoot);

  onUpdate?.({ content: [{ type: "text", text: `Building Pocket Casts debugProd against io.sentry:sentry-android:${sentryVersion}` }] });
  const java21Home = await findJava21Home();
  if (!java21Home) {
    throw new Error("Pocket Casts benchmark requires JDK 21 because com.automattic.tracks:crashlogging is built for Java 21. Install JDK 21 or set JAVA21_HOME.");
  }

  const cmd = [
    `cd ${shellQuote(appRoot)}`,
    `export JAVA_HOME=${shellQuote(java21Home)}`,
    `export PATH=${shellQuote(path.join(java21Home, "bin"))}:$PATH`,
    `export AUTORESEARCH_MAVEN_REPO=${shellQuote(mavenRepo)}`,
    `export AUTORESEARCH_SENTRY_VERSION=${shellQuote(sentryVersion)}`,
    `export AUTORESEARCH_DSN=${shellQuote(dsn)}`,
    `./gradlew ${POCKET_CASTS.assembleTask} --no-daemon --console=plain -q -Dorg.gradle.configuration-cache=false -Dorg.gradle.java.home=${shellQuote(java21Home)}`,
  ].join(" && ");
  const result = await pi.exec("bash", ["-lc", cmd], { signal, timeout: 45 * 60 * 1000 });
  if (result.code !== 0) {
    throw new Error(`Building Pocket Casts benchmark APK failed\n${truncateText(`${result.stdout ?? ""}\n${result.stderr ?? ""}`, 8000)}`);
  }

  const apk = path.join(appRoot, POCKET_CASTS.apkPath);
  const stat = await fsp.stat(apk).catch(() => null);
  if (!stat || stat.size === 0) throw new Error(`Pocket Casts APK was not produced: ${apk}`);
  return apk;
}

async function keepAndroidDeviceAwake(pi: ExtensionAPI, serial: string, signal?: AbortSignal): Promise<void> {
  await adb(pi, serial, ["shell", "svc", "power", "stayon", "true"], signal, 30_000).catch(() => undefined);
  await adb(pi, serial, ["shell", "input", "keyevent", "KEYCODE_WAKEUP"], signal, 30_000).catch(() => undefined);
  await adb(pi, serial, ["shell", "wm", "dismiss-keyguard"], signal, 30_000).catch(() => undefined);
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
  const perfetto = pi.exec("bash", ["-lc", command], { signal, timeout: 60_000 });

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

async function selectPerfettoCaptureMode(pi: ExtensionAPI, serial: string, artifactRoot: string, signal?: AbortSignal): Promise<PerfettoCaptureMode> {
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
  throw new Error(["Android device cannot write Perfetto traces from adb shell.", "Perfetto capture attempts:", ...failures.map((failure) => `- ${failure}`)].join("\n"));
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

function extractDexoptState(dump: string): string {
  const lines = dump.split(/\r?\n/);
  const start = lines.findIndex((line) => line.trim() === "Dexopt state:");
  if (start < 0) return "";

  const section: string[] = [];
  for (let i = start; i < lines.length; i++) {
    const line = lines[i]!;
    if (i > start && line.length > 0 && !line.startsWith(" ") && section.length > 1) break;
    section.push(line);
  }
  return section.join("\n").trimEnd();
}

function dexoptStatuses(dexoptState: string): string[] {
  return [...dexoptState.matchAll(/\[status=([^\]]+)\]/g)].map((match) => match[1]!).filter(Boolean);
}

function dexoptReasons(dexoptState: string): string[] {
  return [...dexoptState.matchAll(/\[reason=([^\]]+)\]/g)].map((match) => match[1]!).filter(Boolean);
}

async function compileAndVerifyPocketCastsPackage(
  pi: ExtensionAPI,
  serial: string,
  signal?: AbortSignal,
  onUpdate?: (update: any) => void,
): Promise<void> {
  onUpdate?.({ content: [{ type: "text", text: "Compiling Pocket Casts APK before measurement with ART compiler filter speed" }] });
  const compile = await adb(pi, serial, ["shell", "cmd", "package", "compile", "-m", "speed", "-f", "--full", "-v", POCKET_CASTS.packageName], signal, 5 * 60 * 1000);

  const dump = await adbOutput(pi, serial, ["shell", "cmd", "package", "dump", POCKET_CASTS.packageName], signal, 60_000);
  const dexoptState = extractDexoptState(dump);
  const statuses = dexoptStatuses(dexoptState);
  const reasons = dexoptReasons(dexoptState);
  if (!dexoptState || statuses.length === 0 || reasons.length === 0) {
    throw new Error(`Could not verify Pocket Casts dexopt state after package compile.\nCompile output:\n${truncateText(`${compile.stdout ?? ""}\n${compile.stderr ?? ""}`, 2000)}\nPackage dump:\n${truncateText(dump, 4000)}`);
  }

  if (reasons.some((reason) => reason !== "cmdline")) {
    throw new Error(`Pocket Casts dexopt verification failed after package compile. Expected dexopt reason cmdline, got ${[...new Set(reasons)].join(", ")}.\n${dexoptState}`);
  }

  const uniqueStatuses = [...new Set(statuses)].join(", ");
  if (statuses.some((status) => status !== "speed")) {
    onUpdate?.({
      content: [{
        type: "text",
        text: `Pocket Casts ART compile completed, but the device reported dexopt status ${uniqueStatuses} instead of speed. Continuing with verified cmdline dexopt state.`,
      }],
    });
  }
}

function parseFirstCaptureResultFromLogcat(output: string): { captureExceptionMs: number; executorAfterCaptureDelayMs: number; raw: string } | null {
  const lines = output.split(/\r?\n/).filter((line) => line.includes("AUTORESEARCH_FIRST_CAPTURE_RESULT_JSON="));
  for (const line of lines.reverse()) {
    const json = line.slice(line.indexOf("AUTORESEARCH_FIRST_CAPTURE_RESULT_JSON=") + "AUTORESEARCH_FIRST_CAPTURE_RESULT_JSON=".length).trim();
    try {
      const parsed = JSON.parse(json);
      if (
        parsed.variant === POCKET_CASTS.id &&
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

async function triggerFirstCaptureGuard(pi: ExtensionAPI, serial: string, signal?: AbortSignal): Promise<void> {
  await adb(
    pi,
    serial,
    [
      "shell",
      "am",
      "broadcast",
      "-a",
      "io.sentry.autoresearch.pocketcasts.FIRST_CAPTURE_GUARD",
      "-n",
      `${POCKET_CASTS.packageName}/au.com.shiftyjelly.pocketcasts.AutoresearchFirstCaptureReceiver`,
    ],
    signal,
    30_000,
  );
}

async function waitForFirstCaptureResult(
  pi: ExtensionAPI,
  serial: string,
  signal?: AbortSignal,
): Promise<{ captureExceptionMs: number; executorAfterCaptureDelayMs: number; raw: string }> {
  for (let i = 0; i < 30; i++) {
    const output = await adbOutput(pi, serial, ["logcat", "-d", "-s", "Autoresearch:V", "*:S"], signal, 30_000);
    const parsed = parseFirstCaptureResultFromLogcat(output);
    if (parsed) return parsed;
    await sleep(500);
  }
  const output = await adbOutput(pi, serial, ["logcat", "-d", "-s", "Autoresearch:V", "*:S"], signal, 30_000).catch(() => "");
  throw new Error(`Timed out waiting for ${POCKET_CASTS.id} AUTORESEARCH_FIRST_CAPTURE_RESULT_JSON. logcat:\n${truncateText(output, 4000)}`);
}

async function queryPocketCastsMetrics(
  pi: ExtensionAPI,
  tracePath: string,
  variant: PocketCastsRuntime,
  fallbackFirstCaptureMs: number,
  fallbackExecutorAfterCaptureDelayMs: number,
  signal?: AbortSignal,
): Promise<{ durationMs: number; firstCaptureMs: number; executorAfterCaptureDelayMs: number; rawOutput: string }> {
  const traceProcessor = await ensureTraceProcessor(pi, signal);
  const escapedPackage = variant.packageName.replace(/'/g, "''");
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
select 'AUTORESEARCH_PERFETTO_METRIC=' || printf('%.6f', duration_ms) || ' source=android_startups' from startup
union all
select 'AUTORESEARCH_PERFETTO_FIRST_CAPTURE=' || printf('%.6f', duration_ms) from first_capture
union all
select 'AUTORESEARCH_PERFETTO_EXECUTOR_AFTER_CAPTURE_DELAY=' || printf('%.6f', duration_ms) from executor_delay;
`.trim();
  const result = await pi.exec(traceProcessor, ["query", tracePath, query], { signal, timeout: 2 * 60 * 1000 });
  const output = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
  if (result.code !== 0) throw new Error(`trace_processor failed for ${variant.packageName}\n${truncateText(output, 4000)}`);
  const startupMatch = output.match(/AUTORESEARCH_PERFETTO_METRIC=([0-9]+(?:\.[0-9]+)?)/);
  if (!startupMatch) throw new Error(`Perfetto trace did not contain an android_startups duration for ${variant.packageName}\n${truncateText(output, 4000)}`);

  const firstCaptureMatch = output.match(/AUTORESEARCH_PERFETTO_FIRST_CAPTURE=([0-9]+(?:\.[0-9]+)?)/);
  const executorDelayMatch = output.match(/AUTORESEARCH_PERFETTO_EXECUTOR_AFTER_CAPTURE_DELAY=([0-9]+(?:\.[0-9]+)?)/);
  const fallbackOutput = !firstCaptureMatch || !executorDelayMatch
    ? `\nAUTORESEARCH_FIRST_CAPTURE_GUARD_SOURCE=logcat-clock fallback; Perfetto app slices missing for ${variant.packageName}`
    : "";

  return {
    durationMs: Number(startupMatch[1]),
    firstCaptureMs: firstCaptureMatch ? Number(firstCaptureMatch[1]) : fallbackFirstCaptureMs,
    executorAfterCaptureDelayMs: executorDelayMatch ? Number(executorDelayMatch[1]) : fallbackExecutorAfterCaptureDelayMs,
    rawOutput: `${output}${fallbackOutput}`,
  };
}

async function runPocketCastsSample(
  pi: ExtensionAPI,
  serial: string,
  artifactRoot: string,
  artifactGroup: string,
  sampleIndex: number,
  perfettoConfigPath: string,
  perfettoCaptureMode: PerfettoCaptureMode,
  signal?: AbortSignal,
): Promise<{ durationMs: number; firstCaptureMs: number; executorAfterCaptureDelayMs: number; traceRelative: string; traceAbsolute: string; raw: string }> {
  const sampleName = sampleIndex < 0 ? `warmup-${Math.abs(sampleIndex)}` : `sample-${sampleIndex + 1}`;
  const traceRelative = path.join("traces", artifactGroup, POCKET_CASTS.id, `${sampleName}.perfetto-trace`);
  const traceAbsolute = path.join(artifactRoot, traceRelative);
  await ensureDir(path.dirname(traceAbsolute));

  const traceName = `${safeArtifactName(artifactGroup)}-${POCKET_CASTS.id}-${sampleName}`;
  if (perfettoCaptureMode.kind === "device-file") {
    await adb(pi, serial, ["shell", "rm", "-f", `${perfettoCaptureMode.deviceDir}/${traceName}.perfetto-trace`], signal, 30_000).catch(() => undefined);
  }
  await fsp.rm(traceAbsolute, { force: true });
  await keepAndroidDeviceAwake(pi, serial, signal);
  await adb(pi, serial, ["logcat", "-c"], signal, 30_000);
  await adb(pi, serial, ["shell", "pm", "clear", POCKET_CASTS.packageName], signal, 60_000).catch(() => undefined);
  await adb(pi, serial, ["shell", "am", "force-stop", POCKET_CASTS.packageName], signal, 30_000).catch(() => undefined);

  const perfetto = startPerfettoCapture(pi, serial, perfettoCaptureMode, perfettoConfigPath, traceAbsolute, traceName, signal);
  await sleep(500);

  const start = await adb(
    pi,
    serial,
    ["shell", "am", "start", "-W", "-n", `${POCKET_CASTS.packageName}/${POCKET_CASTS.activityName}`],
    signal,
    60_000,
  );
  await triggerFirstCaptureGuard(pi, serial, signal);
  const firstCapture = await waitForFirstCaptureResult(pi, serial, signal);
  await perfetto;
  await adb(pi, serial, ["shell", "am", "force-stop", POCKET_CASTS.packageName], signal, 30_000).catch(() => undefined);

  const metric = await queryPocketCastsMetrics(
    pi,
    traceAbsolute,
    POCKET_CASTS,
    firstCapture.captureExceptionMs,
    firstCapture.executorAfterCaptureDelayMs,
    signal,
  );
  return {
    durationMs: metric.durationMs,
    firstCaptureMs: metric.firstCaptureMs,
    executorAfterCaptureDelayMs: metric.executorAfterCaptureDelayMs,
    traceRelative,
    traceAbsolute,
    raw: `${start.stdout ?? ""}\n${start.stderr ?? ""}\n${firstCapture.raw}\n${metric.rawOutput}`,
  };
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function toAndroidSample(sample: Awaited<ReturnType<typeof runPocketCastsSample>>) {
  return {
    durationMs: sample.durationMs,
    firstCaptureMs: sample.firstCaptureMs,
    executorAfterCaptureDelayMs: sample.executorAfterCaptureDelayMs,
    trace: { relativePath: sample.traceRelative, absolutePath: sample.traceAbsolute },
    rawOutput: sample.raw,
  };
}

export async function installPocketCastsHarness(root: string, config: RunConfig, _scenario: ScenarioDefinition): Promise<void> {
  if (!config.artifactRoot) throw new Error("Pocket Casts Android scenario requires config.artifactRoot");
  await fsp.stat(POCKET_CASTS_REPO).catch(() => {
    throw new Error(`Pocket Casts source repo not found: ${POCKET_CASTS_REPO}`);
  });
}

export async function runPocketCastsBenchmark(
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
  const serial = config.androidDeviceSerial;
  if (!serial) throw new Error("Pocket Casts Android scenario requires config.androidDeviceSerial");

  const collectedSamples: ReturnType<typeof toAndroidSample>[] = [];
  const relay = await startFakeRelay();
  try {
    const dsn = await configureRelayReachability(pi, serial, relay.port, signal);
    const appRoot = await preparePocketCastsProject(pi, config, signal);
    const apk = await buildPocketCastsApk(pi, root, appRoot, artifactRoot, dsn, signal, onUpdate);

    onUpdate?.({ content: [{ type: "text", text: `Installing Pocket Casts benchmark APK on ${serial}` }] });
    await adb(pi, serial, ["install", "-r", apk], signal, 5 * 60 * 1000);
    await compileAndVerifyPocketCastsPackage(pi, serial, signal, onUpdate);

    const perfettoConfigPath = path.join(scenario.path, "perfetto.pbtx");
    onUpdate?.({ content: [{ type: "text", text: "Checking Android Perfetto trace output support" }] });
    const perfettoCaptureMode = await selectPerfettoCaptureMode(pi, serial, artifactRoot, signal);

    const warmups = Math.max(0, config.warmups);
    const samples = Math.max(1, config.samples);
    for (let i = 0; i < warmups; i++) {
      onUpdate?.({ content: [{ type: "text", text: `Warming Pocket Casts startup ${i + 1}/${warmups}` }] });
      await runPocketCastsSample(pi, serial, artifactRoot, path.join(artifactGroup, "warmups"), -1 - i, perfettoConfigPath, perfettoCaptureMode, signal).catch(() => undefined);
    }

    const rawLines: string[] = [];
    for (let i = 0; i < samples; i++) {
      onUpdate?.({ content: [{ type: "text", text: `Measuring Pocket Casts startup sample ${i + 1}/${samples}` }] });
      const sample = await runPocketCastsSample(pi, serial, artifactRoot, artifactGroup, i, perfettoConfigPath, perfettoCaptureMode, signal);
      rawLines.push(sample.raw);
      collectedSamples.push(toAndroidSample(sample));
    }

    const medianDurationMs = median(collectedSamples.map((sample) => sample.durationMs));
    const variants: AndroidVariantResult[] = [{
      id: POCKET_CASTS.id,
      name: POCKET_CASTS.name,
      metricName: POCKET_CASTS.metricName,
      medianDurationMs,
      medianFirstCaptureMs: median(collectedSamples.map((sample) => sample.firstCaptureMs)),
      medianExecutorAfterCaptureDelayMs: median(collectedSamples.map((sample) => sample.executorAfterCaptureDelayMs)),
      samples: collectedSamples,
      btrace: { ok: false, durationSeconds: 0, error: "Pocket Casts scenario does not collect btrace diagnostics." },
    }];

    const benchmarkSamples: BenchmarkSample[] = [{ allocatedBytes: medianDurationMs, gcCount: 0, gcTimeMs: 0, cpuTimeMs: medianDurationMs, wallTimeMs: medianDurationMs }];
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
    const variants: AndroidVariantResult[] = collectedSamples.length ? [{
      id: POCKET_CASTS.id,
      name: POCKET_CASTS.name,
      metricName: POCKET_CASTS.metricName,
      medianDurationMs: median(collectedSamples.map((sample) => sample.durationMs)),
      medianFirstCaptureMs: median(collectedSamples.map((sample) => sample.firstCaptureMs)),
      medianExecutorAfterCaptureDelayMs: median(collectedSamples.map((sample) => sample.executorAfterCaptureDelayMs)),
      samples: collectedSamples,
    }] : [];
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
        variants,
      },
    };
  } finally {
    await relay.close().catch(() => undefined);
  }
}
