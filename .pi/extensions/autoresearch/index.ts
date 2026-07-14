import * as path from "node:path";
import * as fsp from "node:fs/promises";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { installBenchmarkHarness, runBenchmark } from "./benchmark";
import { installAndroidHarness, runAndroidBenchmark, selectAndroidDevice } from "./android";
import { installPocketCastsHarness, runPocketCastsBenchmark } from "./android-pocket-casts";
import { generateHtmlReport } from "./report";
import { artifactRootForRun, discoverScenarios, inferScenarioId, resolveScenario, type ScenarioDefinition } from "./scenario";
import {
  type BenchmarkResult,
  type BestState,
  type CurrentResult,
  type Decision,
  type ExperimentRecord,
  type ReferenceRunSummary,
  type RunConfig,
  appendJsonl,
  compareResult,
  defaultRunId,
  ensureDir,
  expandHome,
  findRunRoot,
  formatDelta,
  formatMetricSummary,
  loadRun,
  readJson,
  readJsonIfExists,
  runPaths,
  writeJson,
} from "./state";
import {
  candidatePatch,
  commitCandidate,
  createWorktree,
  ensureOnAttemptBranch,
  execGit,
  isDirty,
  resolveRef,
  switchToAttemptBranch,
  tagCandidate,
  validateRepo,
  worktreeDirty,
} from "./worktree";

type ParsedArgs = { subcommand: string; options: Record<string, string | true>; rest: string[] };

const TOOL_NAMES = ["init_experiment", "run_experiment", "log_experiment"];
const EXTENSION_PATH = "/Users/adinauer/.pi/extensions/autoresearch/index.ts";
const AUTORESEARCH_AGENT_PROMPT = "/Users/adinauer/.pi/agent/agents/autoresearch.md";

function attemptIdForNumber(attemptNumber: number): string {
  return `AR-${String(attemptNumber).padStart(2, "0")}`;
}

function attemptBranchName(config: RunConfig, attemptId: string): string {
  return `${config.branchName}-${attemptId.toLowerCase()}`;
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'"'"'`)}'`;
}

function parseArgs(args: string): ParsedArgs {
  const tokens = (args || "").match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g)?.map((token) => {
    if ((token.startsWith('"') && token.endsWith('"')) || (token.startsWith("'") && token.endsWith("'"))) return token.slice(1, -1);
    return token;
  }) ?? [];
  const subcommand = tokens.shift() || "help";
  const options: Record<string, string | true> = {};
  const rest: string[] = [];

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (!token.startsWith("--")) {
      rest.push(token);
      continue;
    }
    const eq = token.indexOf("=");
    if (eq > 0) {
      options[token.slice(2, eq)] = token.slice(eq + 1);
      continue;
    }
    const key = token.slice(2);
    const next = tokens[i + 1];
    if (next && !next.startsWith("--")) {
      options[key] = next;
      i += 1;
    } else {
      options[key] = true;
    }
  }

  return { subcommand, options, rest };
}

function optionString(options: Record<string, string | true>, key: string, fallback: string): string {
  const value = options[key];
  return typeof value === "string" && value.trim() ? value.trim() : fallback;
}

function optionNumber(options: Record<string, string | true>, key: string, fallback: number): number {
  const value = options[key];
  if (typeof value !== "string") return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) throw new Error(`Invalid --${key}: ${value}`);
  return parsed;
}

function isAndroidRunner(runnerType?: string): boolean {
  return runnerType === "android-init-perfetto" || runnerType === "android-pocket-casts-perfetto";
}

function readyWidgetLines(): string[] {
  return [
    "━━ Autoresearch Ready ━━",
    "Optimizes Sentry Java SDK overhead with repeatable benchmark experiments.",
    "Primary score: allocation + GC reduction; CPU/wall time are guardrails.",
    "▸ /autoresearch start --repo ~/repos/sentry-java --baseline origin/main",
    "▸ /autoresearch status",
  ];
}

function setReadyWidget(ctx: any) {
  ctx.ui.setWidget("autoresearch", readyWidgetLines());
}

function helpText(): string {
  return [
    "Autoresearch commands:",
    "  /autoresearch start [freeform text] [--scenario jvm-mixed|android-init|android-pocket-casts-startup] [--repo ~/repos/sentry-java] [--baseline origin/main] [--reference-run <run-id-or-path>[,...]] [--run-id <id>] [--batch-limit 10] [--samples 30] [--warmups 10 for jvm, 1 for android] [--cpu-wall-regression-threshold 1.00] [--android-first-capture-guard-tolerance 0.20] [--android-startup-mode first-run|secondary-clean] [--android-device <serial>] [--no-worker]",
    "  /autoresearch start continue from latest on origin/main",
    "  /autoresearch resume [run-id-or-path]",
    "  /autoresearch status",
    "  /autoresearch report",
  ].join("\n");
}

async function launchWorkerPane(pi: ExtensionAPI, worktreePath: string, userInstructions?: string): Promise<{ launched: boolean; paneId?: string; command: string; reason?: string }> {
  const directed = isDirectedRunInstructions(userInstructions);
  const promptLines = [
    "Start the autoresearch batch now.",
  ];

  if (userInstructions) {
    promptLines.push(
      "",
      directed
        ? "The user provided directed instructions for this run. They override generic exploration guidance. Execute only these requested attempts, in order; do not invent extra mutations, wildcards, or exploratory attempts:"
        : "The user provided these instructions — follow them closely:",
      userInstructions,
    );
  }

  promptLines.push(
    "",
    "Read autoresearch.md first, especially Referenced Previous Attempts and User Instructions, then run the experiment loop:",
    "Each attempt starts from the baseline commit; do not stack changes on top of previous winners.",
    directed
      ? "1. implement the next user-requested attempt exactly from the baseline state"
      : "1. make one targeted SDK optimization change from the baseline state",
    "2. call run_experiment",
    "3. call log_experiment with keep, discard, or crash; it commits the attempt and switches to the next fresh attempt branch",
    directed
      ? "4. repeat only for the remaining user-requested attempts; stop when they are complete or log_experiment says the batch is complete"
      : "4. repeat until log_experiment says to stop; if it extends the batch, keep going",
    directed
      ? "Do not add new optimization ideas beyond the requested list. Do not run random mutation benchmarks."
      : "Focus on new optimization ideas that have not already been tried in referenced previous runs.",
    "The extension maintains autoresearch-report.html automatically; do not hand-write the HTML report.",
    "When the batch is complete, update autoresearch.md, write autoresearch.ideas.md, summarize findings, and stop.",
  );
  const prompt = promptLines.join("\n");

  const command = [
    "pi",
    "-e", shellQuote(EXTENSION_PATH),
    "--model", "openrouter/anthropic/claude-opus-4.8",
    "--thinking", "xhigh",
    "--tools", "read,bash,write,edit,init_experiment,run_experiment,log_experiment",
    "--append-system-prompt", shellQuote(AUTORESEARCH_AGENT_PROMPT),
    shellQuote(prompt),
  ].join(" ");

  if (!process.env.TMUX) {
    return { launched: false, command: `cd ${shellQuote(worktreePath)} && ${command}`, reason: "not running inside tmux" };
  }

  const args = ["split-window", "-h", "-d", "-c", worktreePath, "-P", "-F", "#{pane_id}"];
  if (process.env.TMUX_PANE) args.splice(3, 0, "-t", process.env.TMUX_PANE);
  args.push(command);

  const result = await pi.exec("tmux", args);
  if (result.code !== 0) {
    return { launched: false, command: `cd ${shellQuote(worktreePath)} && ${command}`, reason: result.stderr || result.stdout || "tmux split-window failed" };
  }

  const paneId = result.stdout.trim();
  if (paneId) {
    await pi.exec("tmux", ["select-pane", "-t", paneId, "-T", "Autoresearch Worker"]);
    await pi.exec("tmux", ["select-layout", "-t", paneId, "even-horizontal"]);
  }

  return { launched: true, paneId, command };
}

async function readExperimentCount(logPath: string): Promise<number> {
  return (await readExperimentRecords(logPath)).length;
}

async function readExperimentRecords(logPath: string): Promise<ExperimentRecord[]> {
  try {
    const text = await fsp.readFile(logPath, "utf8");
    const records: ExperimentRecord[] = [];
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const parsed = JSON.parse(line);
        if (parsed.type === "experiment") records.push(parsed as ExperimentRecord);
      } catch {
        // Ignore malformed historical log lines; keep the run usable.
      }
    }
    return records;
  } catch (error: any) {
    if (error?.code === "ENOENT") return [];
    throw error;
  }
}

function parseReferenceRunInputs(options: Record<string, string | true>): string[] {
  const raw = ["reference-runs", "reference-run", "previous-runs", "previous-run"]
    .map((key) => options[key])
    .filter((value): value is string => typeof value === "string")
    .join(",");
  return raw.split(/[;,]/).map((value) => value.trim()).filter(Boolean);
}

function resolveReferenceRunPath(input: string): string {
  const normalized = cleanUrlToken(input).replace(/\/(autoresearch-report\.html|autoresearch-results-presentation\.html)$/, "");
  const expanded = expandHome(normalized);
  if (path.isAbsolute(expanded) || expanded.includes("/")) return path.resolve(expanded);
  return path.join(expandHome("~/repos/sentry-java-autoresearch"), expanded);
}

async function summarizeReferenceRun(input: string): Promise<ReferenceRunSummary> {
  const root = resolveReferenceRunPath(input);
  const paths = runPaths(root);
  const config = await readJsonIfExists<RunConfig>(paths.config);
  if (!config) throw new Error(`Referenced autoresearch run is missing .autoresearch/config.json: ${root}`);

  const records = await readExperimentRecords(paths.log);
  const attemptNumberOffset = config.attemptNumberOffset ?? 0;
  const best = await readJsonIfExists<BestState>(paths.best);
  const attempts = records.map((record) => ({
    attemptNumber: attemptNumberOffset + record.experimentNumber,
    decision: record.effectiveDecision,
    summary: record.summary,
    allocationDeltaPct: record.comparison?.allocationDeltaPct ?? null,
    reasons: record.comparison?.reasons ?? [],
  }));

  return {
    runId: config.runId,
    path: root,
    attemptNumberOffset,
    experimentCount: records.length,
    firstAttemptNumber: attempts[0]?.attemptNumber ?? null,
    lastAttemptNumber: attempts.at(-1)?.attemptNumber ?? null,
    bestCommitSha: best?.bestCommitSha,
    attempts,
  };
}

async function loadReferenceRuns(inputs: string[]): Promise<ReferenceRunSummary[]> {
  const seen = new Set<string>();
  const runs: ReferenceRunSummary[] = [];
  for (const input of inputs) {
    const root = resolveReferenceRunPath(input);
    if (seen.has(root)) continue;
    seen.add(root);
    runs.push(await summarizeReferenceRun(root));
  }
  return runs;
}

function attemptNumberOffset(referenceRuns: ReferenceRunSummary[]): number {
  if (referenceRuns.length === 0) return 0;
  const summedExperiments = referenceRuns.reduce((total, run) => total + run.experimentCount, 0);
  const highestReferencedAttempt = Math.max(0, ...referenceRuns.map((run) => run.lastAttemptNumber ?? 0));
  return Math.max(summedExperiments, highestReferencedAttempt);
}

function formatReferenceRunContext(referenceRuns: ReferenceRunSummary[], limit = 60): string {
  const attempts = referenceRuns.flatMap((run) => run.attempts.map((attempt) => ({ run, attempt })));
  if (attempts.length === 0) return "No referenced previous attempts.";
  return attempts.slice(-limit).map(({ run, attempt }) => {
    const delta = formatDelta(attempt.allocationDeltaPct);
    const notes = attempt.reasons.length ? ` (${attempt.reasons.join("; ")})` : "";
    return `- AR-${String(attempt.attemptNumber).padStart(2, "0")} [${attempt.decision}, ${delta}, ${run.runId}]: ${attempt.summary}${notes}`;
  }).join("\n");
}

async function latestRunSummaries(limit = 8): Promise<ReferenceRunSummary[]> {
  const root = expandHome("~/repos/sentry-java-autoresearch");
  let entries: string[] = [];
  try {
    entries = await fsp.readdir(root);
  } catch (error: any) {
    if (error?.code === "ENOENT") return [];
    throw error;
  }

  const summaries: ReferenceRunSummary[] = [];
  for (const entry of entries) {
    const runPath = path.join(root, entry);
    try {
      const stat = await fsp.stat(runPath);
      if (!stat.isDirectory()) continue;
      summaries.push(await summarizeReferenceRun(runPath));
    } catch {
      // Ignore directories that are not valid autoresearch runs.
    }
  }

  return summaries
    .sort((a, b) => `${b.runId}`.localeCompare(`${a.runId}`))
    .slice(0, limit);
}

function freeformText(parsed: ParsedArgs): string {
  return parsed.rest.join(" ").trim();
}

function cleanFreeformToken(token: string): string {
  return token
    .replace(/^["'([{]+/, "")
    .replace(/["'\])},.;:]+$/, "");
}

function inferRepoInput(text: string, cwd: string): string | null {
  if (/\b(this|current) repo\b/i.test(text) && cwd.includes("sentry-java")) return cwd;

  const tokens = text.split(/\s+/).map(cleanFreeformToken).filter(Boolean);
  const explicitPath = tokens.find((token) => token.includes("sentry-java") && !token.includes("sentry-java-autoresearch") && (token.includes("/") || token.startsWith("~")));
  if (explicitPath) {
    const normalized = explicitPath.replace(/\/sentry-java\/.*$/, "/sentry-java");
    if (path.basename(normalized) === "sentry-java") return normalized;
  }

  if (/\bsentry-java\b/i.test(text)) return "~/repos/sentry-java";
  if (cwd.includes("sentry-java")) return cwd;
  return null;
}

function isBaselineRefToken(token: string): boolean {
  if (!token || /^(latest|last|previous|prev|run|scratch|fresh)$/i.test(token)) return false;
  if (/^file:\/\//i.test(token) || token.includes("autoresearch-report.html") || token.includes("autoresearch-results-presentation.html")) return false;
  if (token.includes("sentry-java-autoresearch/")) return false;
  if (token.startsWith("/") || token.startsWith("~")) return false;
  return /^(origin\/|main$|master$|[a-f0-9]{7,40}$|[A-Za-z0-9._-]+\/[A-Za-z0-9._\/-]+$)/i.test(token) &&
    !/^20\d{6}t\d{6}z-[a-z0-9]+$/i.test(token);
}

function inferBaselineRef(text: string): string | null {
  const labeled = cleanFreeformToken(text.match(/\b(?:baseline|base|from|branch|ref)\s+([^\s,;]+)/i)?.[1] ?? "");
  if (isBaselineRefToken(labeled)) return labeled;

  const tokens = text.split(/\s+/).map(cleanFreeformToken);
  return tokens.find(isBaselineRefToken) ?? null;
}

function cleanUrlToken(token: string): string {
  return token
    .replace(/^file:\/\//, "")
    .replace(/#[^/]*$/, "");
}

function inferReferenceRunInputs(text: string): { inputs: string[]; latest: boolean; fresh: boolean } {
  const runIds = [...text.matchAll(/\b20\d{6}t\d{6}z-[a-z0-9]+\b/gi)].map((match) => match[0]);
  const paths = text.split(/\s+/)
    .map(cleanFreeformToken)
    .map(cleanUrlToken)
    .filter((token) => token.includes("sentry-java-autoresearch/"))
    .map((token) => token.replace(/\/(autoresearch-report\.html|autoresearch-results-presentation\.html)$/, ""));
  const fresh = /\b(no reference|no previous|fresh|from scratch)\b/i.test(text);
  const latest = !fresh && /\b(latest|last|previous|prev|continue|resume)\b/i.test(text);
  return { inputs: [...runIds, ...paths], latest, fresh };
}

const COUNT_WORDS: Record<string, number> = {
  a: 1,
  an: 1,
  one: 1,
  single: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
  eleven: 11,
  twelve: 12,
  thirteen: 13,
  fourteen: 14,
  fifteen: 15,
  sixteen: 16,
  seventeen: 17,
  eighteen: 18,
  nineteen: 19,
  twenty: 20,
};

function parseCount(value?: string): number | null {
  if (!value) return null;
  const normalized = value.toLowerCase();
  const parsed = /^\d{1,3}$/.test(normalized) ? Number(normalized) : COUNT_WORDS[normalized];
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function inferBatchLimit(text: string): number | null {
  const countPattern = "(\\d{1,3}|a|an|one|single|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty)";
  const patterns = [
    new RegExp(`\\bbatch\\s*(?:size|limit)?\\s*(?:of|:)?\\s*${countPattern}\\b`, "i"),
    new RegExp(`\\b${countPattern}\\s*(?:specific\\s+)?(?:things?|attempts?|experiments?|runs?|tr(?:y|ies)|batches?)\\b`, "i"),
    new RegExp(`\\b(?:only|just|these|those|following)\\s+${countPattern}\\s*(?:things?|attempts?|experiments?|runs?|tr(?:y|ies))\\b`, "i"),
  ];

  for (const pattern of patterns) {
    const match = text.match(pattern);
    const value = parseCount(match?.[1]);
    if (value) return value;
  }

  const arAttempts = new Set([...text.matchAll(/\bAR-\d+\b/gi)].map((match) => match[0]!.toUpperCase()));
  if (arAttempts.size > 0 && isDirectedRunInstructions(text)) return arAttempts.size;

  const numberedItems = [...text.matchAll(/(?:^|\s)(\d{1,2})[.)]\s+\S/g)].map((match) => Number(match[1]));
  if (numberedItems.length > 1 && isDirectedRunInstructions(text)) return Math.max(...numberedItems);

  return null;
}

function isDirectedRunInstructions(text?: string): boolean {
  if (!text) return false;
  return /\b(?:only|just|specific|exact|exactly|single|these|those|following|rerun|re-run|redo|repeat|reproduce)\b/i.test(text);
}

async function currentBranch(pi: ExtensionAPI, repo: string, signal?: AbortSignal): Promise<string | null> {
  const result = await execGit(pi, repo, ["branch", "--show-current"], signal).catch(() => null);
  return result?.stdout.trim() || null;
}

async function promptForRepo(pi: ExtensionAPI, ctx: any, inferred: string | null): Promise<string | null> {
  const suggestions = [
    inferred,
    "~/repos/sentry-java",
    ctx.cwd.includes("sentry-java") ? ctx.cwd : null,
    "Enter custom path...",
  ].filter((value, index, values): value is string => !!value && values.indexOf(value) === index);
  const choice = await ctx.ui.select("Autoresearch repo?", suggestions);
  if (!choice) return null;
  if (choice === "Enter custom path...") return (await ctx.ui.input("Repository path", "~/repos/sentry-java"))?.trim() || null;
  return choice;
}

async function promptForBaseline(pi: ExtensionAPI, ctx: any, repo: string, inferred: string | null): Promise<string | null> {
  const branch = await currentBranch(pi, repo, ctx.signal);
  const suggestions = [
    inferred,
    "origin/main",
    branch,
    "main",
    "Enter custom ref...",
  ].filter((value, index, values): value is string => !!value && values.indexOf(value) === index);
  const choice = await ctx.ui.select("Baseline ref?", suggestions);
  if (!choice) return null;
  if (choice === "Enter custom ref...") return (await ctx.ui.input("Baseline ref", inferred ?? "origin/main"))?.trim() || null;
  return choice;
}

async function promptForScenario(ctx: any, inferred: string | null): Promise<ScenarioDefinition | null> {
  const scenarios = await discoverScenarios();
  if (scenarios.length === 0) throw new Error("No autoresearch scenarios found under ~/.pi/extensions/autoresearch/scenarios");
  if (inferred) return resolveScenario(inferred);
  const items = scenarios.map((scenario) => `${scenario.id} — ${scenario.name}: ${scenario.description}`);
  const choice = await ctx.ui.select("Autoresearch scenario?", items);
  if (!choice) return null;
  return resolveScenario(choice.split(" ")[0]!);
}

function parseAndroidStartupMode(value: string): NonNullable<RunConfig["androidStartupMode"]> {
  const normalized = value.trim().toLowerCase().replace(/_/g, "-");
  if (["first-run", "first", "initial", "fresh"].includes(normalized)) return "first-run";
  if (["secondary-clean", "secondary", "follow-up", "followup", "subsequent", "second"].includes(normalized)) return "secondary-clean";
  throw new Error(`Invalid --android-startup-mode: ${value}. Expected first-run or secondary-clean.`);
}

function inferAndroidStartupMode(text: string): NonNullable<RunConfig["androidStartupMode"]> | null {
  if (/\b(secondary-clean|secondary|follow[- ]?up|subsequent|second)(?:\s+(startup|start|launch))?\b/i.test(text)) return "secondary-clean";
  if (/\b(first-run|first\s+startup|initial\s+startup|fresh\s+startup)\b/i.test(text)) return "first-run";
  return null;
}

async function resolveAndroidStartupMode(ctx: any, options: Record<string, string | true>, text: string, shouldPrompt: boolean): Promise<NonNullable<RunConfig["androidStartupMode"]> | null> {
  const fromOption = typeof options["android-startup-mode"] === "string" ? parseAndroidStartupMode(options["android-startup-mode"]) : null;
  const inferred = fromOption ?? inferAndroidStartupMode(text);
  if (inferred) return inferred;
  if (!shouldPrompt) return "first-run";

  const choice = await ctx.ui.select("Android startup mode?", [
    "first-run — clear Sentry cache + INSTALLATION before every sample",
    "secondary-clean — prime once, then restore a clean post-first-run Sentry state before every sample",
  ]);
  if (!choice) return null;
  return choice.startsWith("secondary-clean") ? "secondary-clean" : "first-run";
}

async function promptForReferenceRuns(ctx: any, inferredInputs: string[], wantsLatest: boolean, fresh: boolean): Promise<string[] | null> {
  if (fresh) return [];
  if (inferredInputs.length > 0) return inferredInputs;

  const latestRuns = await latestRunSummaries();
  if (wantsLatest) return latestRuns[0] ? [latestRuns[0].path] : [];

  const items = [
    "None — start fresh",
    latestRuns[0] ? `Latest — ${latestRuns[0].runId} (${latestRuns[0].experimentCount} attempts)` : null,
    ...latestRuns.map((run) => `${run.runId} (${run.experimentCount} attempts, AR-${String((run.firstAttemptNumber ?? 1)).padStart(2, "0")}..AR-${String((run.lastAttemptNumber ?? 0)).padStart(2, "0")})`),
    "Enter custom run id/path...",
  ].filter((value): value is string => !!value);

  const choice = await ctx.ui.select("Reference previous autoresearch run?", items);
  if (!choice) return null;
  if (choice.startsWith("None")) return [];
  if (choice.startsWith("Latest")) return latestRuns[0] ? [latestRuns[0].path] : [];
  if (choice === "Enter custom run id/path...") {
    const value = await ctx.ui.input("Reference run id/path(s), comma-separated", latestRuns[0]?.runId ?? "");
    return value?.split(/[;,]/).map((part) => part.trim()).filter(Boolean) ?? null;
  }
  const selectedRunId = choice.split(" ")[0];
  const selected = latestRuns.find((run) => run.runId === selectedRunId);
  return selected ? [selected.path] : [];
}

async function resolveStartInputs(pi: ExtensionAPI, parsed: ParsedArgs, ctx: any): Promise<{ repoInput: string; baselineRef: string; referenceRunInputs: string[]; scenario: ScenarioDefinition; shouldConfirm: boolean; userInstructions?: string } | null> {
  const text = freeformText(parsed);
  const hasFreeform = text.length > 0;
  const repoFromOption = typeof parsed.options.repo === "string" ? parsed.options.repo : null;
  const baselineFromOption = typeof parsed.options.baseline === "string" ? parsed.options.baseline : null;
  const referenceFromOptions = parseReferenceRunInputs(parsed.options);
  const inferredReferences = inferReferenceRunInputs(text);
  const freshReferences = parsed.options["fresh"] === true || parsed.options["no-reference-run"] === true || parsed.options["no-reference-runs"] === true || inferredReferences.fresh;
  const latestReferences = !freshReferences && (parsed.options["latest-reference-run"] === true || parsed.options["latest-reference-runs"] === true || inferredReferences.latest);
  const scenarioFromOption = typeof parsed.options.scenario === "string" ? parsed.options.scenario : null;
  const inferredScenario = scenarioFromOption ?? inferScenarioId(text);

  let repoInput = repoFromOption ?? inferRepoInput(text, ctx.cwd);
  let baselineRef = baselineFromOption ?? inferBaselineRef(text);
  let referenceRunInputs = freshReferences ? [] : referenceFromOptions.length ? referenceFromOptions : inferredReferences.inputs;

  const interactiveResolve = hasFreeform || !repoFromOption || !baselineFromOption || !scenarioFromOption || (!referenceFromOptions.length && !inferredReferences.inputs.length && !freshReferences && !latestReferences);
  if (!repoInput && interactiveResolve) repoInput = await promptForRepo(pi, ctx, inferRepoInput(text, ctx.cwd));
  if (!repoInput) repoInput = "~/repos/sentry-java";

  const repo = await validateRepo(pi, repoInput, ctx.signal);
  if (!baselineRef && interactiveResolve) baselineRef = await promptForBaseline(pi, ctx, repo, inferBaselineRef(text));
  if (!baselineRef) baselineRef = "origin/main";

  const scenario = await promptForScenario(ctx, inferredScenario);
  if (!scenario) return null;

  if (!referenceRunInputs.length && latestReferences) {
    const latest = await latestRunSummaries(1);
    referenceRunInputs = latest[0] ? [latest[0].path] : [];
  } else if (!referenceRunInputs.length && interactiveResolve) {
    const prompted = await promptForReferenceRuns(ctx, referenceRunInputs, latestReferences, freshReferences);
    if (prompted == null) return null;
    referenceRunInputs = prompted;
  }

  return { repoInput: repo, baselineRef, referenceRunInputs, scenario, shouldConfirm: interactiveResolve, userInstructions: text || undefined };
}

function cloneParsedArgs(parsed: ParsedArgs): ParsedArgs {
  return {
    subcommand: parsed.subcommand,
    options: { ...parsed.options },
    rest: [...parsed.rest],
  };
}

function applyStartChange(parsed: ParsedArgs, changeText: string, cwd: string): ParsedArgs {
  const next = cloneParsedArgs(parsed);
  const change = parseArgs(`start ${changeText}`);
  Object.assign(next.options, change.options);

  const text = freeformText(change);
  if (text) {
    next.rest.push(...change.rest);

    const scenarioId = inferScenarioId(text);
    if (scenarioId) next.options.scenario = scenarioId;

    const batchLimit = inferBatchLimit(text);
    if (batchLimit) next.options["batch-limit"] = String(batchLimit);

    const androidStartupMode = inferAndroidStartupMode(text);
    if (androidStartupMode) next.options["android-startup-mode"] = androidStartupMode;

    const repoInput = inferRepoInput(text, cwd);
    if (repoInput) next.options.repo = repoInput;

    const baselineRef = inferBaselineRef(text);
    if (baselineRef) next.options.baseline = baselineRef;

    const references = inferReferenceRunInputs(text);
    if (references.fresh) {
      next.options["no-reference-runs"] = true;
      delete next.options["latest-reference-run"];
      delete next.options["latest-reference-runs"];
      delete next.options["reference-run"];
      delete next.options["reference-runs"];
      delete next.options["previous-run"];
      delete next.options["previous-runs"];
    } else if (references.latest) {
      next.options["latest-reference-run"] = true;
      delete next.options["no-reference-runs"];
      delete next.options["reference-run"];
      delete next.options["reference-runs"];
      delete next.options["previous-run"];
      delete next.options["previous-runs"];
    } else if (references.inputs.length) {
      next.options["reference-run"] = references.inputs.join(",");
      delete next.options["reference-runs"];
      delete next.options["previous-run"];
      delete next.options["previous-runs"];
      delete next.options["no-reference-runs"];
      delete next.options["latest-reference-run"];
      delete next.options["latest-reference-runs"];
    }
  }

  return next;
}

async function writeRunReadme(config: RunConfig, baseline: BenchmarkResult): Promise<void> {
  const paths = runPaths(config.worktreePath);
  const isAndroid = isAndroidRunner(config.runnerType);
  const objective = config.runnerType === "android-pocket-casts-perfetto"
    ? "Reduce Sentry Android SDK overhead in a real open-source app startup path. The scenario builds a generated Pocket Casts benchmark copy, adds direct `SentryAndroid.init`, disables unrelated startup network/background systems consistently for every sample, clears app data before every startup sample, skips onboarding in benchmark mode, calls `reportFullyDrawn()` at first pre-draw, scores cold startup from Perfetto `android_startups` metrics, and runs a post-start first captured event guard."
    : isAndroid
      ? "Reduce Android app startup overhead from adding Sentry. Manual cold startup and auto-provider cold startup are co-primary and both are scored from Perfetto `android_startups` metrics. Every sample also runs a post-start first captured event guard; first-capture duration and Sentry executor delay must not regress. Harness app-startup slices and direct `SentryAndroid.init` timing are diagnostic only. A separate btrace diagnostic trace is captured after scored samples for method-level analysis only. Do not add production SDK trace hooks for measurement."
      : "Reduce JVM/core Sentry Java SDK allocation and GC overhead for the mixed workload in this worktree. The scenario measures both performance-disabled and performance-enabled variants in shuffled order, and candidate runs include fresh paired baseline reruns. CPU and wall time are guardrails, not the primary score. Do not optimize Android or Spring Boot for this v1 run.";
  const workflowStep = isAndroid
    ? "The tool commits each attempt on its own branch, then switches to a fresh branch at the baseline for the next attempt. Keep decisions follow a Pareto policy across both Android variants."
    : "The tool commits each attempt on its own branch, then switches to a fresh branch at the baseline for the next attempt.";
  const directed = isDirectedRunInstructions(config.userInstructions);
  const directedWorkflowNote = directed
    ? "\n\n**Directed run:** User instructions override generic exploration. Execute only the requested attempts in order. Do not invent extra mutations, wildcards, or exploratory attempts."
    : "";
  const content = `# Sentry Java Autoresearch Run

## Objective

${objective}

## Run Configuration

- Run ID: \`${config.runId}\`
- Baseline ref: \`${config.baselineRef}\`
- Baseline SHA: \`${config.baselineSha}\`
- Worktree: \`${config.worktreePath}\`
- Scenario: \`${config.scenarioId ?? "jvm-mixed"}\` (${config.scenarioName ?? "JVM mixed SDK workload"})
- Runner: \`${config.runnerType ?? "jvm-gradle-fake-relay"}\`
- Artifact root: ${config.artifactRoot ? `\`${config.artifactRoot}\`` : "n/a"}
- Android device: ${config.androidDeviceSerial ? `\`${config.androidDeviceSerial}\`${config.androidDeviceModel ? ` (${config.androidDeviceModel})` : ""}` : "n/a"}
- Batch limit: ${config.batchLimit}
- Batch size: ${config.batchSize ?? config.batchLimit}
- Samples: ${config.samples}
- Warmups: ${config.warmups}${!isAndroid && config.warmups < 10 ? " (JVM runner uses minimum 10)" : ""}
- Android startup mode: ${isAndroid ? (config.androidStartupMode ?? "first-run") : "n/a"}
- Android paired baseline: ${isAndroid ? (config.androidInterleavedBaseline === false ? "disabled (using initial baseline)" : "enabled (baseline and candidate are rerun per variant sample)") : "n/a"}
- JVM paired baseline: ${isAndroid ? "n/a" : "enabled for candidate runs"}
- Android btrace diagnostic: ${config.androidBtraceEnabled === false ? "disabled" : `enabled (${config.androidBtraceDurationSeconds ?? 8}s, sample interval ${config.androidBtraceSampleIntervalNs ?? 1000000}ns, diagnostic-only)`}
- Android first-capture guardrail: ${isAndroid ? `${((config.androidFirstCaptureGuardTolerance ?? 0.20) * 100).toFixed(1)}%` : "n/a"}
- CPU/wall guardrail: ${(config.cpuWallRegressionThreshold * 100).toFixed(1)}%
- Attempt number offset: ${config.attemptNumberOffset ?? 0}
- Referenced runs: ${(config.referenceRuns ?? []).map((run) => `${run.runId} (${run.path})`).join(", ") || "none"}

## Baseline

${formatMetricSummary(baseline)}

## Workflow

1. Make a targeted SDK code change from the baseline state.
2. Call \`run_experiment\`.
3. Call \`log_experiment\` with \`keep\`, \`discard\`, or \`crash\` and a short summary.
4. ${workflowStep}
5. Stop when \`log_experiment\` says the batch is complete.${directedWorkflowNote}

The benchmark harness and state live under \`.autoresearch/\`. Android raw traces/artifacts live under the artifact root. Keep SDK diffs focused on production code changes. Do not stack a new candidate on top of a previously kept candidate.

${config.userInstructions ? `## User Instructions\n\n${config.userInstructions}\n\n` : ``}## Referenced Previous Attempts

${formatReferenceRunContext(config.referenceRuns ?? [])}

## What's Been Tried

- Baseline measured.
`;
  await fsp.writeFile(paths.readme, content, "utf8");
  await fsp.writeFile(paths.ideas, "# Autoresearch Ideas\n\nPromising untried ideas go here.\n", "utf8");
}

async function initRunFiles(config: RunConfig, baseline: BenchmarkResult): Promise<void> {
  const paths = runPaths(config.worktreePath);
  await ensureDir(paths.stateDir);
  await writeJson(paths.config, config);
  await writeJson(paths.baseline, baseline);
  await writeJson(paths.current, baseline);
  await writeJson(paths.best, {
    ...baseline,
    bestCommitSha: baseline.commitSha,
    experimentNumber: 0,
    summary: "baseline",
  } satisfies BestState);
  await fsp.writeFile(paths.log, "", "utf8");
  await appendJsonl(paths.log, { type: "config", timestamp: new Date().toISOString(), config });
  await appendJsonl(paths.log, { type: "baseline", timestamp: new Date().toISOString(), result: baseline });
  await writeRunReadme(config, baseline);
}

async function statusText(cwd: string, activeConfig: RunConfig | null): Promise<string> {
  let root = activeConfig?.worktreePath ?? findRunRoot(cwd);
  if (!root) return "No active autoresearch run. Use /autoresearch start --repo ~/repos/sentry-java --baseline origin/main.";

  const paths = runPaths(root);
  const config = activeConfig ?? (await readJsonIfExists<RunConfig>(paths.config));
  if (!config) return `Autoresearch files found at ${root}, but config.json is missing.`;

  const best = await readJsonIfExists<BestState>(paths.best);
  const current = await readJsonIfExists<CurrentResult>(paths.current);
  const count = await readExperimentCount(paths.log);
  const lines = [
    `Run: ${config.runId}`,
    `Worktree: ${config.worktreePath}`,
    `Scenario: ${config.scenarioId ?? "jvm-mixed"} (${config.runnerType ?? "jvm-gradle-fake-relay"})`,
    `Artifact root: ${config.artifactRoot ?? "n/a"}`,
    `Android device: ${config.androidDeviceSerial ?? "n/a"}`,
    `Android startup mode: ${isAndroidRunner(config.runnerType) ? (config.androidStartupMode ?? "first-run") : "n/a"}`,
    `Baseline: ${config.baselineRef} -> ${config.baselineSha}`,
    `Experiments: ${count}/${config.batchLimit}`,
    `Attempt IDs: AR-${String((config.attemptNumberOffset ?? 0) + 1).padStart(2, "0")}..AR-${String((config.attemptNumberOffset ?? 0) + config.batchLimit).padStart(2, "0")}`,
    `Referenced runs: ${(config.referenceRuns ?? []).map((run) => run.runId).join(", ") || "none"}`,
    `Best: ${best ? formatMetricSummary(best) : "none"}`,
    `Best commit: ${best?.bestCommitSha ?? "n/a"}`,
    `Current: ${current ? formatMetricSummary(current) : "none"}`,
    `Files: ${paths.log}, ${paths.readme}, ${paths.report}`,
  ];
  return lines.join("\n");
}

function resultContent(result: BenchmarkResult): string {
  if (!result.ok) return `Experiment crashed: ${result.error ?? "unknown error"}`;
  return formatMetricSummary(result);
}

async function installScenarioHarness(root: string, config: RunConfig, scenario: ScenarioDefinition): Promise<void> {
  if (scenario.runnerType === "android-init-perfetto") {
    await installAndroidHarness(root, config, scenario);
    return;
  }
  if (scenario.runnerType === "android-pocket-casts-perfetto") {
    await installPocketCastsHarness(root, config, scenario);
    return;
  }
  await installBenchmarkHarness(root);
}

async function runScenarioBenchmark(
  pi: ExtensionAPI,
  root: string,
  config: RunConfig,
  scenario: ScenarioDefinition,
  kind: "baseline" | "candidate",
  signal?: AbortSignal,
  onUpdate?: (update: any) => void,
  artifactGroup?: string,
): Promise<BenchmarkResult> {
  if (scenario.runnerType === "android-init-perfetto") {
    return runAndroidBenchmark(pi, root, config, scenario, kind, signal, onUpdate, artifactGroup);
  }
  if (scenario.runnerType === "android-pocket-casts-perfetto") {
    return runPocketCastsBenchmark(pi, root, config, scenario, kind, signal, onUpdate, artifactGroup);
  }
  return runBenchmark(pi, root, config, kind, signal, onUpdate);
}

async function scenarioForConfig(config: RunConfig): Promise<ScenarioDefinition> {
  return resolveScenario(config.scenarioId ?? "jvm-mixed");
}

export default function autoresearchExtension(pi: ExtensionAPI) {
  let activeConfig: RunConfig | null = null;

  const ensureAutoresearchToolsActive = () => {
    try {
      const active = (pi.getActiveTools?.() ?? []) as any[];
      const names = active.map((tool) => (typeof tool === "string" ? tool : tool?.name)).filter(Boolean);
      pi.setActiveTools([...new Set([...names, ...TOOL_NAMES])]);
    } catch {
      // Tool activation is best-effort; registered tools remain available unless the session narrows them.
    }
  };

  pi.on("session_start", async (_event, ctx) => {
    ensureAutoresearchToolsActive();
    setReadyWidget(ctx);
    ctx.ui.notify("autoresearch extension loaded.", "info");
  });

  pi.on("input", async (event, ctx) => {
    if (event.source === "extension") return { action: "continue" };
    if (event.text.trim().startsWith("/")) return { action: "continue" };
    if (activeConfig || findRunRoot(ctx.cwd)) return { action: "continue" };
    ctx.ui.notify("Autoresearch mode: use /autoresearch start --repo ~/repos/sentry-java --baseline origin/main to start.", "warning");
    return { action: "handled" };
  });

  pi.on("before_agent_start", async (event, ctx) => {
    const root = findRunRoot(ctx.cwd);
    if (!root) return;
    ensureAutoresearchToolsActive();
    const paths = runPaths(root);
    const config = await readJsonIfExists<RunConfig>(paths.config);
    const best = await readJsonIfExists<BestState>(paths.best);
    const count = await readExperimentCount(paths.log);
    const nextAttemptNumber = (config?.attemptNumberOffset ?? 0) + count + 1;
    const nextAttemptId = attemptIdForNumber(nextAttemptNumber);
    const referenceContext = formatReferenceRunContext(config?.referenceRuns ?? []);
    const directed = isDirectedRunInstructions(config?.userInstructions);
    const userInstructionSection = config?.userInstructions
      ? directed
        ? `Directed user instructions (override generic exploration; execute only these requested attempts in order, with no extra mutations or wildcards):\n${config.userInstructions}\n\n`
        : `User instructions (follow closely):\n${config.userInstructions}\n\n`
      : "";
    const closingGuidance = directed
      ? "Do not invent new optimization ideas or random mutation benchmarks; stop after the requested attempts or when log_experiment reports batch completion."
      : "Focus on new optimization ideas that are not already represented above. Stop and summarize when log_experiment reports batch completion.";
    const scenarioLine = config?.runnerType === "android-pocket-casts-perfetto"
      ? `Scenario: android-pocket-casts-startup. Optimize Sentry Android SDK overhead in the generated Pocket Casts benchmark app. Startup is scored from Perfetto android_startups metrics. Every sample clears app data first, skips onboarding, calls reportFullyDrawn at first pre-draw, and runs a post-start first captured event guard so attempts compare SDK changes rather than app-state drift. Perfetto traces are under ${config.artifactRoot ?? "the artifact root"}.`
      : config?.runnerType === "android-init-perfetto"
        ? `Scenario: android-init. Optimize Android app startup overhead from adding Sentry. Manual cold start and auto-provider cold start are co-primary and both are scored from Perfetto android_startups metrics; Android startup mode is ${config.androidStartupMode ?? "first-run"}; variants are measured in an interleaved order against the initial baseline. Every sample also runs a post-start first captured event guard and fails if first-capture duration or Sentry executor delay regresses. Perfetto traces are under ${config.artifactRoot ?? "the artifact root"}. Harness app-startup slices and direct SentryAndroid.init timing are diagnostic only. Do not add production SDK trace hooks.`
        : "Scenario: jvm-mixed. Optimize JVM/core allocation and GC overhead for the mixed fake-Relay workload. Both performance-disabled and performance-enabled variants are measured in shuffled order, with fresh paired baseline reruns for candidate measurements.";
    return {
      systemPrompt: `${event.systemPrompt}\n\n# Autoresearch Run Context\nYou are in an autoresearch worktree. ${scenarioLine} Read autoresearch.md, modify SDK code only, then use run_experiment and log_experiment for each candidate. Each candidate must be an independent patch against baseline ${config?.baselineSha ?? "unknown"}; do not stack changes on top of previous winners. log_experiment commits every attempt on its own branch, then switches to a fresh baseline branch for the next attempt. Current run: ${config?.runId ?? "unknown"}. Experiments: ${count}/${config?.batchLimit ?? "?"}. Next attempt ID: ${nextAttemptId}. Current best standalone candidate: ${best ? formatMetricSummary(best) : "unknown"}.\n\nReferenced previous attempts to avoid repeating:\n${referenceContext}\n\n${userInstructionSection}${closingGuidance}`,
    };
  });

  pi.registerCommand("autoresearch", {
    description: "Start or inspect autonomous Sentry Java SDK overhead experiments",
    handler: async (args, ctx) => {
      const parsed = parseArgs(args || "");
      if (parsed.subcommand === "help" || parsed.subcommand === "--help" || parsed.subcommand === "-h") {
        ctx.ui.notify(helpText(), "info");
        return;
      }

      if (parsed.subcommand === "status") {
        ctx.ui.notify(await statusText(ctx.cwd, activeConfig), "info");
        return;
      }

      if (parsed.subcommand === "report") {
        const root = activeConfig?.worktreePath ?? findRunRoot(ctx.cwd);
        if (!root) {
          ctx.ui.notify("No active autoresearch run. Run /autoresearch report from an experiment worktree.", "error");
          return;
        }
        const reportPath = await generateHtmlReport(pi, root, ctx.signal);
        ctx.ui.notify(`Autoresearch report generated: ${reportPath}`, "success");
        return;
      }

      if (parsed.subcommand === "resume") {
        const runInput = freeformText(parsed);
        let root: string | null = null;

        if (runInput) {
          // Explicit run id or path
          const resolved = resolveReferenceRunPath(cleanUrlToken(cleanFreeformToken(runInput)));
          const paths = runPaths(resolved);
          if (await readJsonIfExists<RunConfig>(paths.config)) {
            root = resolved;
          } else {
            ctx.ui.notify(`No autoresearch run found at ${resolved}`, "error");
            return;
          }
        } else {
          // Try active config, then cwd, then latest incomplete
          root = activeConfig?.worktreePath ?? findRunRoot(ctx.cwd) ?? null;
          if (!root) {
            const latest = await latestRunSummaries();
            for (const run of latest) {
              const paths = runPaths(run.path);
              const config = await readJsonIfExists<RunConfig>(paths.config);
              if (config) {
                const count = await readExperimentCount(paths.log);
                if (count < config.batchLimit) { root = run.path; break; }
              }
            }
          }
        }

        if (!root) {
          ctx.ui.notify("No incomplete autoresearch run found to resume.", "error");
          return;
        }

        const paths = runPaths(root);
        const config = await readJson<RunConfig>(paths.config);
        const count = await readExperimentCount(paths.log);
        if (count >= config.batchLimit) {
          ctx.ui.notify(`Run ${config.runId} is already complete (${count}/${config.batchLimit} experiments).`, "warning");
          return;
        }

        const best = await readJsonIfExists<BestState>(paths.best);
        const scenario = await scenarioForConfig(config);
        const nextExperimentNumber = count + 1;
        const nextAttemptNumber = (config.attemptNumberOffset ?? 0) + nextExperimentNumber;
        const nextAttemptId = attemptIdForNumber(nextAttemptNumber);
        const nextBranch = attemptBranchName(config, nextAttemptId);

        // Discard any uncommitted changes from the crashed attempt, then switch to a fresh branch
        if (await worktreeDirty(pi, root, ctx.signal).catch(() => false)) {
          await execGit(pi, root, ["checkout", "--", "."], ctx.signal);
          await execGit(pi, root, ["clean", "-fd", "--", ".",
            ":(exclude).autoresearch", ":(exclude)autoresearch.md",
            ":(exclude)autoresearch.jsonl", ":(exclude)autoresearch.ideas.md",
            ":(exclude)autoresearch-report.html",
          ], ctx.signal);
        }
        await switchToAttemptBranch(pi, root, nextBranch, config.baselineSha, ctx.signal);
        await installScenarioHarness(root, config, scenario);
        activeConfig = config;

        const workerLaunch = parsed.options["no-worker"] === true ? null : await launchWorkerPane(pi, root, config.userInstructions);
        const workerLine = workerLaunch == null
          ? "Worker: not launched (--no-worker)"
          : workerLaunch.launched
            ? `Worker: started in tmux pane ${workerLaunch.paneId || "(unknown)"}`
            : `Worker: not launched (${workerLaunch.reason})`;

        ctx.ui.setWidget("autoresearch", [
          "━━ Autoresearch Resumed ━━",
          `Run: ${config.runId}`,
          `Experiments: ${count}/${config.batchLimit} (resuming at ${nextAttemptId})`,
          `Scenario: ${config.scenarioId ?? "jvm-mixed"}`,
          `Startup mode: ${isAndroidRunner(config.runnerType) ? (config.androidStartupMode ?? "first-run") : "n/a"}`,
          `Branch: ${nextBranch}`,
          `Baseline: ${config.baselineRef} -> ${config.baselineSha.slice(0, 12)}`,
          `Best: ${best ? formatMetricSummary(best) : "baseline"}`,
          workerLine,
        ]);

        ctx.ui.notify([
          `Autoresearch run resumed: ${config.runId}`,
          `Worktree: ${root}`,
          `Experiments: ${count}/${config.batchLimit} completed, resuming at ${nextAttemptId}`,
          `Branch: ${nextBranch}`,
          `Best: ${best ? formatMetricSummary(best) : "baseline"}`,
          workerLine,
          ...(workerLaunch && !workerLaunch.launched ? ["", "Manual worker command:", `  ${workerLaunch.command}`] : []),
        ].join("\n"), workerLaunch == null || workerLaunch.launched ? "success" : "warning");
        return;
      }

      if (parsed.subcommand !== "start") {
        ctx.ui.notify(`Unknown /autoresearch subcommand: ${parsed.subcommand}\n\n${helpText()}`, "error");
        return;
      }

      let draftParsed = cloneParsedArgs(parsed);
      if (typeof draftParsed.options["run-id"] !== "string") draftParsed.options["run-id"] = defaultRunId();

      let startPlan: any = null;
      while (true) {
        const startInputs = await resolveStartInputs(pi, draftParsed, ctx);
        if (!startInputs) {
          ctx.ui.notify("Autoresearch start cancelled.", "warning");
          return;
        }

        const repo = startInputs.repoInput;
        const baselineRef = startInputs.baselineRef;
        const scenario = startInputs.scenario;
        const baselineSha = await resolveRef(pi, repo, baselineRef, ctx.signal);
        const runId = optionString(draftParsed.options, "run-id", defaultRunId());
        const instructionText = freeformText(draftParsed);
        const directedRun = isDirectedRunInstructions(instructionText);
        const batchLimitFallback = inferBatchLimit(instructionText) ?? 10;
        const batchLimit = Math.max(1, Math.floor(optionNumber(draftParsed.options, "batch-limit", batchLimitFallback)));
        const androidRunner = isAndroidRunner(scenario.runnerType);
        const samples = Math.max(1, Math.floor(optionNumber(draftParsed.options, "samples", 30)));
        const warmupsDefault = scenario.runnerType === "jvm-gradle-fake-relay" ? 10 : 1;
        const warmups = Math.max(0, Math.floor(optionNumber(draftParsed.options, "warmups", warmupsDefault)));
        const thresholdDefault = scenario.regressionTolerance ?? (androidRunner ? 0.05 : 1.00);
        const cpuWallRegressionThreshold = Math.max(0, optionNumber(draftParsed.options, "cpu-wall-regression-threshold", thresholdDefault));
        const androidFirstCaptureGuardTolerance = androidRunner && scenario.firstCaptureGuardTolerance != null
          ? Math.max(0, optionNumber(draftParsed.options, "android-first-capture-guard-tolerance", scenario.firstCaptureGuardTolerance))
          : undefined;
        let androidStartupMode: RunConfig["androidStartupMode"] = androidRunner ? "first-run" : undefined;
        if (scenario.runnerType === "android-init-perfetto") {
          const resolvedStartupMode = await resolveAndroidStartupMode(ctx, draftParsed.options, instructionText, startInputs.shouldConfirm);
          if (!resolvedStartupMode) {
            ctx.ui.notify("Autoresearch start cancelled.", "warning");
            return;
          }
          androidStartupMode = resolvedStartupMode;
        }
        const referenceRuns = await loadReferenceRuns(startInputs.referenceRunInputs);
        const attemptOffset = attemptNumberOffset(referenceRuns);
        const worktreePath = path.join(expandHome("~/repos/sentry-java-autoresearch"), runId);
        const branchName = `autoresearch/${runId.replace(/[^A-Za-z0-9._/-]+/g, "-")}`;
        const artifactRoot = androidRunner ? artifactRootForRun(runId) : undefined;
        const pinnedAndroidSerial = typeof draftParsed.options["android-device"] === "string" ? draftParsed.options["android-device"] : undefined;
        const androidDevice = androidRunner
          ? await selectAndroidDevice(pi, ctx, pinnedAndroidSerial)
          : null;

        draftParsed.options.repo = repo;
        draftParsed.options.baseline = baselineRef;
        draftParsed.options.scenario = scenario.id;
        if (referenceRuns.length) {
          draftParsed.options["reference-run"] = referenceRuns.map((run) => run.path).join(",");
          delete draftParsed.options["reference-runs"];
          delete draftParsed.options["previous-run"];
          delete draftParsed.options["previous-runs"];
          delete draftParsed.options["no-reference-runs"];
          delete draftParsed.options["latest-reference-run"];
          delete draftParsed.options["latest-reference-runs"];
        } else {
          draftParsed.options["no-reference-runs"] = true;
          delete draftParsed.options["reference-run"];
          delete draftParsed.options["reference-runs"];
          delete draftParsed.options["previous-run"];
          delete draftParsed.options["previous-runs"];
          delete draftParsed.options["latest-reference-run"];
          delete draftParsed.options["latest-reference-runs"];
        }
        if (androidStartupMode) draftParsed.options["android-startup-mode"] = androidStartupMode;
        if (androidDevice) draftParsed.options["android-device"] = androidDevice.serial;

        startPlan = {
          parsed: draftParsed,
          startInputs,
          repo,
          baselineRef,
          scenario,
          baselineSha,
          runId,
          instructionText,
          directedRun,
          batchLimit,
          androidRunner,
          samples,
          warmups,
          cpuWallRegressionThreshold,
          androidFirstCaptureGuardTolerance,
          referenceRuns,
          attemptOffset,
          worktreePath,
          branchName,
          artifactRoot,
          androidDevice,
          androidStartupMode,
        };

        if (!startInputs.shouldConfirm) break;

        const summary = [
          `Repo: ${repo}`,
          `Scenario: ${scenario.id} — ${scenario.name}`,
          `Baseline: ${baselineRef} -> ${baselineSha.slice(0, 12)}`,
          `Reference runs: ${referenceRuns.map((run) => run.runId).join(", ") || "none"}`,
          `Attempts: ${attemptIdForNumber(attemptOffset + 1)}..${attemptIdForNumber(attemptOffset + batchLimit)}${directedRun ? " (directed by user instructions)" : ""}`,
          `Worktree: ${worktreePath}`,
          artifactRoot ? `Artifact root: ${artifactRoot}` : null,
          androidDevice ? `Android device: ${androidDevice.serial}${androidDevice.model ? ` (${androidDevice.model})` : ""}` : null,
          androidStartupMode ? `Android startup mode: ${androidStartupMode}` : null,
        ].filter(Boolean).join("\n");

        const choice = await ctx.ui.select(`Start autoresearch?\n\n${summary}`, [
          "Start autoresearch",
          "Change something...",
          "Cancel",
        ]);
        if (!choice || choice === "Cancel") {
          ctx.ui.notify("Autoresearch start cancelled.", "warning");
          return;
        }
        if (choice === "Start autoresearch") break;

        const changeText = (await ctx.ui.input("What should change?", "e.g. use secondary-clean, make it 7 attempts, use --scenario android-init"))?.trim();
        if (changeText) draftParsed = applyStartChange(draftParsed, changeText, ctx.cwd);
      }

      const {
        parsed: resolvedParsed,
        startInputs,
        repo,
        baselineRef,
        scenario,
        baselineSha,
        runId,
        directedRun,
        batchLimit,
        androidRunner,
        samples,
        warmups,
        cpuWallRegressionThreshold,
        androidFirstCaptureGuardTolerance,
        referenceRuns,
        attemptOffset,
        worktreePath,
        branchName,
        artifactRoot,
        androidDevice,
        androidStartupMode,
      } = startPlan;

      if (await isDirty(pi, repo, ctx.signal)) {
        ctx.ui.notify(`Source repo has uncommitted changes; baseline still resolves to ${baselineSha}.`, "warning");
      }

      ctx.ui.notify(`Creating worktree ${worktreePath} from ${baselineSha}...`, "info");
      await createWorktree(pi, repo, worktreePath, branchName, baselineSha, ctx.signal);

      const config: RunConfig = {
        runId,
        repo,
        baselineRef,
        baselineSha,
        worktreePath,
        branchName,
        createdAt: new Date().toISOString(),
        batchLimit,
        batchSize: batchLimit,
        samples,
        warmups,
        cpuWallRegressionThreshold,
        attemptNumberOffset: attemptOffset,
        referenceRuns,
        scenarioId: scenario.id,
        scenarioName: scenario.name,
        runnerType: scenario.runnerType,
        artifactRoot,
        androidDeviceSerial: androidDevice?.serial,
        androidDeviceModel: androidDevice?.model,
        androidRegressionTolerance: androidRunner ? cpuWallRegressionThreshold : undefined,
        androidFirstCaptureGuardTolerance,
        androidBtraceEnabled: scenario.runnerType === "android-init-perfetto",
        androidBtraceDurationSeconds: scenario.runnerType === "android-init-perfetto" ? 8 : undefined,
        androidBtraceSampleIntervalNs: scenario.runnerType === "android-init-perfetto" ? 1_000_000 : undefined,
        androidInterleavedBaseline: scenario.runnerType === "android-init-perfetto" ? false : undefined,
        androidStartupMode,
        userInstructions: startInputs.userInstructions,
      };

      await ensureDir(runPaths(worktreePath).stateDir);
      if (artifactRoot) await ensureDir(artifactRoot);
      await writeJson(runPaths(worktreePath).config, config);
      await installScenarioHarness(worktreePath, config, scenario);

      ctx.ui.notify(`Running ${scenario.id} baseline benchmark. This may take a few minutes...`, "info");
      const baseline = await runScenarioBenchmark(pi, worktreePath, config, scenario, "baseline", ctx.signal, (update) => ctx.ui.notify(update.content?.[0]?.text ?? "benchmark running", "info"));
      if (!baseline.ok) {
        await writeJson(runPaths(worktreePath).baseline, baseline);
        ctx.ui.notify(`Baseline benchmark failed. Worktree left for inspection: ${worktreePath}\n${baseline.error}`, "error");
        return;
      }

      await initRunFiles(config, baseline);
      const reportPath = await generateHtmlReport(pi, worktreePath, ctx.signal);
      const firstAttemptId = attemptIdForNumber(attemptOffset + 1);
      const firstAttemptBranchName = attemptBranchName(config, firstAttemptId);
      await switchToAttemptBranch(pi, worktreePath, firstAttemptBranchName, baselineSha, ctx.signal);
      activeConfig = config;
      const workerLaunch = resolvedParsed.options["no-worker"] === true ? null : await launchWorkerPane(pi, worktreePath, config.userInstructions);
      const workerLine = workerLaunch == null
        ? "Worker: not launched (--no-worker)"
        : workerLaunch.launched
          ? `Worker: started in tmux pane ${workerLaunch.paneId || "(unknown)"}`
          : `Worker: not launched (${workerLaunch.reason})`;

      ctx.ui.setWidget("autoresearch", [
        "━━ Autoresearch Running ━━",
        `Run: ${runId}`,
        `Attempts: ${firstAttemptId}..${attemptIdForNumber(attemptOffset + batchLimit)}${directedRun ? " (directed)" : ""}`,
        `Scenario: ${scenario.id}`,
        `Startup mode: ${androidStartupMode ?? "n/a"}`,
        `Branch: ${firstAttemptBranchName}`,
        `Baseline: ${baselineRef} -> ${baselineSha.slice(0, 12)}`,
        `Best: ${formatMetricSummary(baseline)}`,
        workerLine,
      ]);

      ctx.ui.notify([
        "Autoresearch run initialized.",
        `Worktree: ${worktreePath}`,
        `Current branch: ${firstAttemptBranchName}`,
        `Scenario: ${scenario.id} — ${scenario.name}`,
        androidStartupMode ? `Android startup mode: ${androidStartupMode}` : null,
        artifactRoot ? `Artifact root: ${artifactRoot}` : null,
        `Baseline: ${formatMetricSummary(baseline)}`,
        `Report: ${reportPath}`,
        referenceRuns.length ? `Referenced runs: ${referenceRuns.map((run) => run.runId).join(", ")}` : "Referenced runs: none",
        workerLine,
        ...(workerLaunch && !workerLaunch.launched ? ["", "Manual worker command:", `  ${workerLaunch.command}`] : []),
      ].filter(Boolean).join("\n"), workerLaunch == null || workerLaunch.launched ? "success" : "warning");
    },
  });

  pi.registerTool({
    name: "init_experiment",
    label: "Init Experiment",
    description: "Initialize or repair autoresearch experiment state in the current worktree.",
    promptSnippet: "Initialize or repair autoresearch run state in the current worktree",
    parameters: Type.Object({}),
    async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
      const { root, config } = await loadRun(ctx.cwd);
      const scenario = await scenarioForConfig(config);
      await installScenarioHarness(root, config, scenario);
      const paths = runPaths(root);
      await ensureDir(paths.stateDir);
      const baseline = await readJsonIfExists<BenchmarkResult>(paths.baseline);
      const best = await readJsonIfExists<BestState>(paths.best);
      if (!baseline || !best) throw new Error("Cannot repair run: baseline.json or best.json is missing.");

      let existingLog = "";
      try {
        existingLog = await fsp.readFile(paths.log, "utf8");
      } catch (error: any) {
        if (error?.code !== "ENOENT") throw error;
      }
      const firstLine = existingLog.split(/\r?\n/).find((line) => line.trim());
      let hasConfigHeader = false;
      if (firstLine) {
        try {
          hasConfigHeader = JSON.parse(firstLine).type === "config";
        } catch {
          hasConfigHeader = false;
        }
      }
      if (!hasConfigHeader) {
        const header = `${JSON.stringify({ type: "config", timestamp: new Date().toISOString(), config })}\n`;
        await fsp.writeFile(paths.log, `${header}${existingLog}`, "utf8");
      }

      await appendJsonl(paths.log, { type: "init", timestamp: new Date().toISOString(), runId: config.runId });
      return { content: [{ type: "text", text: `Autoresearch state ready for ${config.runId} at ${root}.` }], details: { root, config, repairedConfigHeader: !hasConfigHeader } };
    },
  });

  pi.registerTool({
    name: "run_experiment",
    label: "Run Experiment",
    description: "Build and measure the current Sentry Java SDK candidate with fake Relay. Writes .autoresearch/current.json.",
    promptSnippet: "Run the current autoresearch candidate benchmark and write .autoresearch/current.json",
    parameters: Type.Object({}),
    async execute(_toolCallId, _params, signal, onUpdate, ctx) {
      const { root, config } = await loadRun(ctx.cwd);
      const paths = runPaths(root);
      const scenario = await scenarioForConfig(config);
      const experimentNumber = (await readExperimentCount(paths.log)) + 1;
      const attemptNumber = (config.attemptNumberOffset ?? 0) + experimentNumber;
      const attemptId = attemptIdForNumber(attemptNumber).toLowerCase();
      const runStamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z").toLowerCase();
      const artifactGroup = `attempts/${attemptId}/${runStamp}`;
      const result = await runScenarioBenchmark(pi, root, config, scenario, "candidate", signal, onUpdate, artifactGroup);
      const patch = await candidatePatch(pi, root, config.baselineSha, signal).catch(() => undefined);
      const current: CurrentResult = { ...result, worktreeDirty: await worktreeDirty(pi, root, signal).catch(() => false), patch };
      await writeJson(paths.current, current);
      return {
        content: [{ type: "text", text: `Experiment measured: ${resultContent(result)}\nPatch captured with ${patch?.contextLines ?? 0} context lines for autoresearch-report.html.\nNext: call log_experiment with decision keep/discard/crash and a concise summary.` }],
        details: current,
      };
    },
  });

  pi.registerTool({
    name: "log_experiment",
    label: "Log Experiment",
    description: "Record the current standalone candidate decision, commit it on an attempt branch, update best state, and switch to the next baseline branch.",
    promptSnippet: "Log a standalone candidate decision, commit the attempt, and switch to the next baseline branch",
    parameters: Type.Object({
      decision: Type.String({ enum: ["keep", "discard", "crash"], description: "The candidate decision." }),
      summary: Type.String({ description: "Short summary of the attempted idea and outcome." }),
    }),
    async execute(_toolCallId, params: { decision: Decision; summary: string }, signal, _onUpdate, ctx) {
      const { root, config } = await loadRun(ctx.cwd);
      const paths = runPaths(root);
      const baseline = await readJson<BenchmarkResult>(paths.baseline);
      const current = await readJson<CurrentResult>(paths.current);
      const best = await readJson<BestState>(paths.best);
      const experimentNumber = (await readExperimentCount(paths.log)) + 1;
      const attemptNumber = (config.attemptNumberOffset ?? 0) + experimentNumber;
      const attemptId = attemptIdForNumber(attemptNumber);
      const currentAttemptBranch = attemptBranchName(config, attemptId);
      await ensureOnAttemptBranch(pi, root, currentAttemptBranch, config.baselineSha, signal);

      const attemptCommitSha = await commitCandidate(pi, root, params.summary, signal);
      const committedCurrent: CurrentResult = { ...current, commitSha: attemptCommitSha };
      await writeJson(paths.current, committedCurrent);
      const comparison = compareResult(
        committedCurrent,
        best,
        baseline,
        config.cpuWallRegressionThreshold,
        config.androidFirstCaptureGuardTolerance ?? (config.runnerType === "android-init-perfetto" ? 0.20 : config.cpuWallRegressionThreshold),
      );

      let effectiveDecision: Decision = params.decision;
      let bestCommitSha = best.bestCommitSha;
      let bestUpdated = false;

      if (!committedCurrent.ok || params.decision === "crash") {
        effectiveDecision = "crash";
      } else if (params.decision === "keep" && comparison.improved) {
        bestCommitSha = attemptCommitSha;
        const tagRunId = config.runId.replace(/[^A-Za-z0-9._/-]+/g, "-");
        await tagCandidate(pi, root, `autoresearch/${tagRunId}/${attemptId.toLowerCase()}`, bestCommitSha, signal);
        const updatedBest: BestState = { ...committedCurrent, bestCommitSha, experimentNumber, summary: params.summary };
        await writeJson(paths.best, updatedBest);
        bestUpdated = true;
        effectiveDecision = "keep";
      } else {
        effectiveDecision = "discard";
      }

      let batchComplete = experimentNumber >= config.batchLimit;
      let batchExtended = false;
      let addedBatchSize = 0;
      const directed = isDirectedRunInstructions(config.userInstructions);
      if (batchComplete && !directed && (ctx as any).hasUI !== false) {
        const defaultBatchSize = Math.max(1, Math.floor(config.batchSize ?? config.batchLimit));
        const choice = await ctx.ui.select("Autoresearch batch complete. Continue with another batch?", [
          "No — stop and summarize",
          `Yes — add another ${defaultBatchSize} attempts`,
          "Yes — choose batch size",
        ]);

        if (choice?.startsWith("Yes")) {
          if (choice.includes("choose")) {
            const input = await ctx.ui.input("How many more attempts?", String(defaultBatchSize));
            const parsed = Number(input);
            addedBatchSize = Number.isFinite(parsed) ? Math.max(1, Math.floor(parsed)) : defaultBatchSize;
          } else {
            addedBatchSize = defaultBatchSize;
          }
          config.batchSize = addedBatchSize;
          config.batchLimit += addedBatchSize;
          await writeJson(paths.config, config);
          batchComplete = false;
          batchExtended = true;
        }
      }

      const record: ExperimentRecord = {
        type: "experiment",
        timestamp: new Date().toISOString(),
        runId: config.runId,
        experimentNumber,
        attemptId,
        attemptBranchName: currentAttemptBranch,
        attemptCommitSha,
        requestedDecision: params.decision,
        effectiveDecision,
        summary: params.summary,
        result: committedCurrent,
        comparison,
        patch: committedCurrent.patch,
        batchComplete,
      };
      await appendJsonl(paths.log, record);

      let reportPath: string | null = null;
      let reportError: string | null = null;
      try {
        reportPath = await generateHtmlReport(pi, root, signal);
      } catch (error: any) {
        reportError = error?.message || String(error);
      }

      const lines = [
        `Logged experiment ${experimentNumber}/${config.batchLimit} (${attemptId}): ${effectiveDecision}${bestUpdated ? " (new best standalone candidate)" : ""}`,
        `Branch: ${currentAttemptBranch}`,
        `Commit: ${attemptCommitSha}`,
        `Result: ${resultContent(committedCurrent)}`,
        `Score vs current best standalone candidate: ${formatDelta(comparison.allocationDeltaPct)}  GC count: ${formatDelta(comparison.gcCountDeltaPct)}  GC time: ${formatDelta(comparison.gcTimeDeltaPct)}  CPU: ${formatDelta(comparison.cpuDeltaPct)}  Wall/init: ${formatDelta(comparison.wallDeltaPct)}`,
        comparison.reasons.length ? `Notes: ${comparison.reasons.join("; ")}` : "Notes: candidate passed validity checks.",
      ];
      if (reportPath) lines.push(`Report updated: ${reportPath}`);
      if (reportError) lines.push(`Report update failed: ${reportError}`);
      if (!batchComplete) {
        const nextAttemptNumber = (config.attemptNumberOffset ?? 0) + experimentNumber + 1;
        const nextAttemptId = attemptIdForNumber(nextAttemptNumber);
        const nextAttemptBranch = attemptBranchName(config, nextAttemptId);
        await switchToAttemptBranch(pi, root, nextAttemptBranch, config.baselineSha, signal);
        lines.push(`Switched to ${nextAttemptBranch} at baseline ${config.baselineSha.slice(0, 12)} for ${nextAttemptId}.`);
      } else {
        lines.push(`Stayed on completed attempt branch ${currentAttemptBranch}.`);
      }
      if (batchExtended) {
        lines.push(`Batch extended by ${addedBatchSize} attempts. Continue experimenting until ${config.batchLimit} total attempts.`);
      } else if (batchComplete) {
        lines.push("Batch complete. Stop experimenting now: update autoresearch.md, write autoresearch.ideas.md, and summarize findings.");
      }

      return { content: [{ type: "text", text: lines.join("\n") }], details: record };
    },
  });
}
