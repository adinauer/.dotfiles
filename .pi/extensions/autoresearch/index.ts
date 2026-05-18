import * as path from "node:path";
import * as fsp from "node:fs/promises";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { installBenchmarkHarness, runBenchmark } from "./benchmark";
import { generateHtmlReport } from "./report";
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
  execGit,
  isDirty,
  resetToCommit,
  resolveRef,
  tagCandidate,
  validateRepo,
  worktreeDirty,
} from "./worktree";

type ParsedArgs = { subcommand: string; options: Record<string, string | true>; rest: string[] };

const TOOL_NAMES = ["init_experiment", "run_experiment", "log_experiment"];
const EXTENSION_PATH = "/Users/adinauer/.pi/extensions/autoresearch/index.ts";
const AUTORESEARCH_AGENT_PROMPT = "/Users/adinauer/.pi/agent/agents/autoresearch.md";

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
    "  /autoresearch start [freeform text] [--repo ~/repos/sentry-java] [--baseline origin/main] [--reference-run <run-id-or-path>[,...]] [--run-id <id>] [--batch-limit 10] [--samples 5] [--warmups 1] [--cpu-wall-regression-threshold 1.00] [--no-worker]",
    "  /autoresearch start continue from latest on origin/main",
    "  /autoresearch status",
    "  /autoresearch report",
  ].join("\n");
}

async function launchWorkerPane(pi: ExtensionAPI, worktreePath: string): Promise<{ launched: boolean; paneId?: string; command: string; reason?: string }> {
  const prompt = [
    "Start the autoresearch batch now.",
    "Read autoresearch.md first, especially Referenced Previous Attempts, then run the experiment loop:",
    "Each attempt starts from the baseline commit; do not stack changes on top of previous winners.",
    "1. make one targeted SDK optimization change from the baseline state",
    "2. call run_experiment",
    "3. call log_experiment with keep, discard, or crash",
    "4. repeat until log_experiment says to stop; if it extends the batch, keep going",
    "Focus on new optimization ideas that have not already been tried in referenced previous runs.",
    "The extension maintains autoresearch-report.html automatically; do not hand-write the HTML report.",
    "When the batch is complete, update autoresearch.md, write autoresearch.ideas.md, summarize findings, and stop.",
  ].join("\n");

  const command = [
    "pi",
    "-e", shellQuote(EXTENSION_PATH),
    "--model", "anthropic/claude-opus-4-6",
    "--thinking", "medium",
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
  const expanded = expandHome(input);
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

function inferBaselineRef(text: string): string | null {
  const labeled = cleanFreeformToken(text.match(/\b(?:baseline|base|from|branch|ref)\s+([^\s,;]+)/i)?.[1] ?? "");
  if (labeled && !/^(latest|last|previous|prev|run)$/i.test(labeled)) return labeled;

  const tokens = text.split(/\s+/).map(cleanFreeformToken);
  return tokens.find((token) =>
    /^(origin\/|main$|master$|[a-f0-9]{7,40}$)/i.test(token) &&
    !/^20\d{6}t\d{6}z-[a-z0-9]+$/i.test(token)
  ) ?? null;
}

function inferReferenceRunInputs(text: string): { inputs: string[]; latest: boolean; fresh: boolean } {
  const runIds = [...text.matchAll(/\b20\d{6}t\d{6}z-[a-z0-9]+\b/gi)].map((match) => match[0]);
  const paths = text.split(/\s+/)
    .map(cleanFreeformToken)
    .filter((token) => token.includes("sentry-java-autoresearch/"))
    .map((token) => token.replace(/\/(autoresearch-report\.html|autoresearch-results-presentation\.html)$/, ""));
  const fresh = /\b(no reference|no previous|fresh|from scratch)\b/i.test(text);
  const latest = !fresh && /\b(latest|last|previous|prev|continue|resume)\b/i.test(text);
  return { inputs: [...runIds, ...paths], latest, fresh };
}

function inferBatchLimit(text: string): number | null {
  const match = text.match(/\b(\d{1,3})\s*(?:things|attempts|experiments|runs|tries|batches?)\b/i);
  if (!match) return null;
  const value = Number(match[1]);
  return Number.isFinite(value) && value > 0 ? value : null;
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

async function resolveStartInputs(pi: ExtensionAPI, parsed: ParsedArgs, ctx: any): Promise<{ repoInput: string; baselineRef: string; referenceRunInputs: string[]; shouldConfirm: boolean } | null> {
  const text = freeformText(parsed);
  const hasFreeform = text.length > 0;
  const repoFromOption = typeof parsed.options.repo === "string" ? parsed.options.repo : null;
  const baselineFromOption = typeof parsed.options.baseline === "string" ? parsed.options.baseline : null;
  const referenceFromOptions = parseReferenceRunInputs(parsed.options);
  const inferredReferences = inferReferenceRunInputs(text);

  let repoInput = repoFromOption ?? inferRepoInput(text, ctx.cwd);
  let baselineRef = baselineFromOption ?? inferBaselineRef(text);
  let referenceRunInputs = referenceFromOptions.length ? referenceFromOptions : inferredReferences.inputs;

  const interactiveResolve = hasFreeform || !repoFromOption || !baselineFromOption || (!referenceFromOptions.length && !inferredReferences.inputs.length && !inferredReferences.fresh);
  if (!repoInput && interactiveResolve) repoInput = await promptForRepo(pi, ctx, inferRepoInput(text, ctx.cwd));
  if (!repoInput) repoInput = "~/repos/sentry-java";

  const repo = await validateRepo(pi, repoInput, ctx.signal);
  if (!baselineRef && interactiveResolve) baselineRef = await promptForBaseline(pi, ctx, repo, inferBaselineRef(text));
  if (!baselineRef) baselineRef = "origin/main";

  if (!referenceRunInputs.length && interactiveResolve) {
    const prompted = await promptForReferenceRuns(ctx, referenceRunInputs, inferredReferences.latest, inferredReferences.fresh);
    if (prompted == null) return null;
    referenceRunInputs = prompted;
  } else if (!referenceRunInputs.length && inferredReferences.latest) {
    const latest = await latestRunSummaries(1);
    referenceRunInputs = latest[0] ? [latest[0].path] : [];
  }

  return { repoInput: repo, baselineRef, referenceRunInputs, shouldConfirm: interactiveResolve };
}

async function writeRunReadme(config: RunConfig, baseline: BenchmarkResult): Promise<void> {
  const paths = runPaths(config.worktreePath);
  const content = `# Sentry Java Autoresearch Run

## Objective

Reduce JVM/core Sentry Java SDK allocation and GC overhead for the mixed workload in this worktree. CPU and wall time are guardrails, not the primary score. Do not optimize Android or Spring Boot for this v1 run.

## Run Configuration

- Run ID: \`${config.runId}\`
- Baseline ref: \`${config.baselineRef}\`
- Baseline SHA: \`${config.baselineSha}\`
- Worktree: \`${config.worktreePath}\`
- Batch limit: ${config.batchLimit}
- Batch size: ${config.batchSize ?? config.batchLimit}
- Samples: ${config.samples}
- Warmups: ${config.warmups}
- CPU/wall guardrail: ${(config.cpuWallRegressionThreshold * 100).toFixed(1)}%
- Attempt number offset: ${config.attemptNumberOffset ?? 0}
- Referenced runs: ${(config.referenceRuns ?? []).map((run) => `${run.runId} (${run.path})`).join(", ") || "none"}

## Baseline

${formatMetricSummary(baseline)}

## Workflow

1. Make a targeted SDK code change from the baseline state.
2. Call \`run_experiment\`.
3. Call \`log_experiment\` with \`keep\`, \`discard\`, or \`crash\` and a short summary.
4. The tool resets SDK code back to the baseline after every logged attempt.
5. Stop when \`log_experiment\` says the batch is complete.

The benchmark harness and state live under \`.autoresearch/\`. Keep SDK diffs focused on production code changes. Do not stack a new candidate on top of a previously kept candidate.

## Referenced Previous Attempts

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
    const referenceContext = formatReferenceRunContext(config?.referenceRuns ?? []);
    return {
      systemPrompt: `${event.systemPrompt}\n\n# Autoresearch Run Context\nYou are in an autoresearch worktree. Read autoresearch.md, modify SDK code only, then use run_experiment and log_experiment for each candidate. Each candidate must be an independent patch against baseline ${config?.baselineSha ?? "unknown"}; do not stack changes on top of previous winners. log_experiment resets SDK code back to the baseline after every attempt. Current run: ${config?.runId ?? "unknown"}. Experiments: ${count}/${config?.batchLimit ?? "?"}. Next attempt ID: AR-${String(nextAttemptNumber).padStart(2, "0")}. Current best standalone candidate: ${best ? formatMetricSummary(best) : "unknown"}.\n\nReferenced previous attempts to avoid repeating:\n${referenceContext}\n\nFocus on new optimization ideas that are not already represented above. Stop and summarize when log_experiment reports batch completion.`,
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

      if (parsed.subcommand !== "start") {
        ctx.ui.notify(`Unknown /autoresearch subcommand: ${parsed.subcommand}\n\n${helpText()}`, "error");
        return;
      }

      const startInputs = await resolveStartInputs(pi, parsed, ctx);
      if (!startInputs) {
        ctx.ui.notify("Autoresearch start cancelled.", "warning");
        return;
      }

      const repo = startInputs.repoInput;
      const baselineRef = startInputs.baselineRef;
      const baselineSha = await resolveRef(pi, repo, baselineRef, ctx.signal);
      const runId = optionString(parsed.options, "run-id", defaultRunId());
      const batchLimitFallback = inferBatchLimit(freeformText(parsed)) ?? 10;
      const batchLimit = Math.max(1, Math.floor(optionNumber(parsed.options, "batch-limit", batchLimitFallback)));
      const samples = Math.max(1, Math.floor(optionNumber(parsed.options, "samples", 5)));
      const warmups = Math.max(0, Math.floor(optionNumber(parsed.options, "warmups", 1)));
      const cpuWallRegressionThreshold = Math.max(0, optionNumber(parsed.options, "cpu-wall-regression-threshold", 1.00));
      const referenceRuns = await loadReferenceRuns(startInputs.referenceRunInputs);
      const attemptOffset = attemptNumberOffset(referenceRuns);
      const worktreePath = path.join(expandHome("~/repos/sentry-java-autoresearch"), runId);
      const branchName = `autoresearch/${runId.replace(/[^A-Za-z0-9._/-]+/g, "-")}`;

      if (startInputs.shouldConfirm) {
        const ok = await ctx.ui.confirm("Start autoresearch?", [
          `Repo: ${repo}`,
          `Baseline: ${baselineRef} -> ${baselineSha.slice(0, 12)}`,
          `Reference runs: ${referenceRuns.map((run) => run.runId).join(", ") || "none"}`,
          `Attempts: AR-${String(attemptOffset + 1).padStart(2, "0")}..AR-${String(attemptOffset + batchLimit).padStart(2, "0")}`,
          `Worktree: ${worktreePath}`,
        ].join("\n"));
        if (!ok) {
          ctx.ui.notify("Autoresearch start cancelled.", "warning");
          return;
        }
      }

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
      };

      await ensureDir(runPaths(worktreePath).stateDir);
      await writeJson(runPaths(worktreePath).config, config);
      await installBenchmarkHarness(worktreePath);

      ctx.ui.notify("Running baseline benchmark. This may take a few minutes...", "info");
      const baseline = await runBenchmark(pi, worktreePath, config, "baseline", ctx.signal, (update) => ctx.ui.notify(update.content?.[0]?.text ?? "benchmark running", "info"));
      if (!baseline.ok) {
        await writeJson(runPaths(worktreePath).baseline, baseline);
        ctx.ui.notify(`Baseline benchmark failed. Worktree left for inspection: ${worktreePath}\n${baseline.error}`, "error");
        return;
      }

      await initRunFiles(config, baseline);
      const reportPath = await generateHtmlReport(pi, worktreePath, ctx.signal);
      activeConfig = config;
      const workerLaunch = parsed.options["no-worker"] === true ? null : await launchWorkerPane(pi, worktreePath);
      const workerLine = workerLaunch == null
        ? "Worker: not launched (--no-worker)"
        : workerLaunch.launched
          ? `Worker: started in tmux pane ${workerLaunch.paneId || "(unknown)"}`
          : `Worker: not launched (${workerLaunch.reason})`;

      ctx.ui.setWidget("autoresearch", [
        "━━ Autoresearch Running ━━",
        `Run: ${runId}`,
        `Attempts: AR-${String(attemptOffset + 1).padStart(2, "0")}..AR-${String(attemptOffset + batchLimit).padStart(2, "0")}`,
        `Baseline: ${baselineRef} -> ${baselineSha.slice(0, 12)}`,
        `Best: ${formatMetricSummary(baseline)}`,
        workerLine,
      ]);

      ctx.ui.notify([
        "Autoresearch run initialized.",
        `Worktree: ${worktreePath}`,
        `Baseline: ${formatMetricSummary(baseline)}`,
        `Report: ${reportPath}`,
        referenceRuns.length ? `Referenced runs: ${referenceRuns.map((run) => run.runId).join(", ")}` : "Referenced runs: none",
        workerLine,
        ...(workerLaunch && !workerLaunch.launched ? ["", "Manual worker command:", `  ${workerLaunch.command}`] : []),
      ].join("\n"), workerLaunch == null || workerLaunch.launched ? "success" : "warning");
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
      await installBenchmarkHarness(root);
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
      const result = await runBenchmark(pi, root, config, "candidate", signal, onUpdate);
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
    description: "Record the current standalone candidate decision, update best state, and reset SDK code to the baseline.",
    promptSnippet: "Log a standalone candidate decision and reset SDK code to the baseline after recording it",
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
      const attemptId = `AR-${String(attemptNumber).padStart(2, "0")}`;
      const comparison = compareResult(current, best, baseline, config.cpuWallRegressionThreshold);

      let effectiveDecision: Decision = params.decision;
      let bestCommitSha = best.bestCommitSha;
      let bestUpdated = false;

      if (!current.ok || params.decision === "crash") {
        effectiveDecision = "crash";
      } else if (params.decision === "keep" && comparison.improved) {
        bestCommitSha = await commitCandidate(pi, root, config.baselineSha, params.summary, signal);
        const tagRunId = config.runId.replace(/[^A-Za-z0-9._/-]+/g, "-");
        await tagCandidate(pi, root, `autoresearch/${tagRunId}/${attemptId.toLowerCase()}`, bestCommitSha, signal);
        const updatedBest: BestState = { ...current, bestCommitSha, experimentNumber, summary: params.summary };
        await writeJson(paths.best, updatedBest);
        bestUpdated = true;
        effectiveDecision = "keep";
      } else {
        effectiveDecision = "discard";
      }

      await resetToCommit(pi, root, config.baselineSha, signal);

      let batchComplete = experimentNumber >= config.batchLimit;
      let batchExtended = false;
      let addedBatchSize = 0;
      if (batchComplete && (ctx as any).hasUI !== false) {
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
        requestedDecision: params.decision,
        effectiveDecision,
        summary: params.summary,
        result: current,
        comparison,
        patch: current.patch,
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
        `Result: ${resultContent(current)}`,
        `Allocation vs current best standalone candidate: ${formatDelta(comparison.allocationDeltaPct)}  GC count: ${formatDelta(comparison.gcCountDeltaPct)}  GC time: ${formatDelta(comparison.gcTimeDeltaPct)}  CPU: ${formatDelta(comparison.cpuDeltaPct)}  Wall: ${formatDelta(comparison.wallDeltaPct)}`,
        comparison.reasons.length ? `Notes: ${comparison.reasons.join("; ")}` : "Notes: candidate passed validity checks.",
      ];
      if (reportPath) lines.push(`Report updated: ${reportPath}`);
      if (reportError) lines.push(`Report update failed: ${reportError}`);
      lines.push(`Reset SDK code to baseline ${config.baselineSha.slice(0, 12)}. Next attempt starts from baseline, not the previous candidate.`);
      if (batchExtended) {
        lines.push(`Batch extended by ${addedBatchSize} attempts. Continue experimenting until ${config.batchLimit} total attempts.`);
      } else if (batchComplete) {
        lines.push("Batch complete. Stop experimenting now: update autoresearch.md, write autoresearch.ideas.md, and summarize findings.");
      }

      return { content: [{ type: "text", text: lines.join("\n") }], details: record };
    },
  });
}
