import { ChildProcess, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";
import { parseFrontmatter } from "@mariozechner/pi-coding-agent";
import { Type } from "@sinclair/typebox";

type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh";

type TeamMemberConfig = { id: string; name: string; model: string; thinking?: ThinkingLevel; color: string; temperament: string; objective: string; "default-stance": string; concerns: string[]; "scratch-pad": string; "read-pads"?: string[]; template?: string; subteam?: TeamMemberConfig[] };
type LeaderConfig = { id: string; name: string; model: string; thinking?: ThinkingLevel; color: string; temperament: string; objective: string; "default-stance": string; concerns: string[]; "scratch-pad": string; "read-pads"?: string[] };
type ScoutConfig = { id: string; name: string; model: string; thinking?: ThinkingLevel; color: string; recon?: boolean; "fact-check"?: boolean; instructions?: string; "instructions-file"?: string };
type TeamFile = { leader?: LeaderConfig; members: TeamMemberConfig[]; scouts?: ScoutConfig[] };
type ResolvedTeam = { leader: LeaderConfig; members: TeamMemberConfig[]; allMembers: TeamMemberConfig[]; childrenOf: Map<string, string[]>; scouts: ScoutConfig[] };
type WidgetView = "condensed" | "top" | "full";
type Config = {
  version: number;
  paths: { root: string; briefs_dir: string; memos_dir: string; concerns_dir: string; expertise_dir: string; deliberations_dir: string; teams_dir: string };
  "default-team": string;
  leader?: LeaderConfig;
  limits: { min_time_minutes: number; max_time_minutes: number; min_budget_usd: number; max_budget_usd: number };
  brief: { required_headings: string[] };
  memo: { required_headings: string[] };
  templates: { leader: string; member: string; scout?: string };
  control?: {
    grace_period_seconds?: number;
    worker_timeout_seconds?: number;
    tmux?: boolean;
    max_parallel?: number;
    prewarm_at_begin?: boolean;
    prewarm_startup_gap_ms?: number;
    context_soft_limit_ratio?: number;
  };
};

type ExpertiseOrSkill = { path: string; "use-when"?: string; useWhen?: string };
type AgentDef = { id: string; filePath: string; color: string; name: string; model?: string; thinking?: ThinkingLevel; expertise: ExpertiseOrSkill[]; readExpertise: ExpertiseOrSkill[]; skills: ExpertiseOrSkill[]; body: string; subteamIds: string[]; isScout?: boolean };
type AgentRuntime = {
  cost: number;
  outgoing: number;
  status: "idle" | "thinking" | "done" | "failed" | "timeout" | "partial" | "cancelled";
  contextUsed?: number;
  modelUsed?: string;
  thinkingLevelUsed?: ThinkingLevel;
};

type ModelHealth = { successes: number; failures: number; lastSuccessAt?: number };

type BusEventType =
  | "queued"
  | "dispatched"
  | "agent_started"
  | "agent_progress"
  | "agent_response"
  | "agent_failed"
  | "timeout"
  | "completed"
  | "user_message"
  | "user_command"
  | "user_interrupt";

type DeliberationState = {
  sessionId: string;
  startMs: number;
  briefPath: string;
  briefContent: string;
  memoPath: string;
  memoCopyPath?: string;
  runDir: string;
  conversationLog: string;
  toolLog: string;
  busLog: string;
  config: Config;
  team: ResolvedTeam;
  agents: Map<string, AgentDef>;
  runtime: Record<string, AgentRuntime>;
  totalCost: number;
  ended: boolean;
  wrapRequired: boolean;
  activeRoundId?: string;
  activeRoundNumber?: number;
  cancelRequested: boolean;
  wrapNowRequested: boolean;
  activeProcs: Set<ChildProcess>;
  tmuxEnabled: boolean;
  tmuxSession?: string;
  tmuxWindows: Record<string, string>;
  agentLogsDir: string;
  tmuxLogFiles: Record<string, string>;
  workerSessionsDir: string;
  workerSessions: Record<string, string>;
  modelHealth: Record<string, ModelHealth>;
  modelContextWindows: Record<string, number>;
  startupStatus: Record<string, "pending" | "starting" | "ready" | "failed">;
  // Scout fields
  scoutIds: string[];
  // PR review fields
  isPrReview?: boolean;
  findingsDir?: string;
  prInput?: string;
  reportPath?: string;
};

const TEAM_ENV_VAR = "PI_SDK_TEAM";
const MEMO_COPY_TARGET_ENV_VAR = "PI_SDK_TEAM_MEMO_TARGET";
const REVIEW_TARGET_ENV_VAR = "PI_SDK_TEAM_REVIEW_TARGET";

function expandHome(p: string): string {
  if (p === "~") return os.homedir();
  if (p.startsWith("~/")) return path.join(os.homedir(), p.slice(2));
  return p;
}
function toAbs(root: string, p: string): string {
  const x = expandHome(p);
  return path.isAbsolute(x) ? x : path.join(root, x);
}
function slugify(value: string): string {
  return value.toLowerCase().replace(/\.md$/i, "").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48) || "brief";
}
function datePrefix(now = new Date()): string {
  return `${now.getFullYear()}_${String(now.getMonth() + 1).padStart(2, "0")}_${String(now.getDate()).padStart(2, "0")}`;
}
function runDirDate(now = new Date()): string {
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
}
function requiredHeadingsPresent(markdown: string, required: string[]): string[] {
  const present = new Set<string>();
  markdown.split(/\r?\n/).forEach((line) => {
    const m = line.match(/^##\s+(.+)$/);
    if (m) present.add(m[1]!.trim());
  });
  return required.filter((h) => !present.has(h));
}
function getMarkdownSection(markdown: string, heading: string): string {
  const escapedHeading = heading.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = markdown.match(new RegExp(`^##\\s+${escapedHeading}\\s*$([\\s\\S]*?)(?=^##\\s+|$)`, "im"));
  return match?.[1]?.trim() ?? "";
}
function parseYesNoSection(value: string): boolean {
  const normalized = value.trim().toLowerCase();
  return normalized === "yes" || normalized === "true" || normalized === "y" || normalized === "1";
}
function parseAdditionalContextEntries(value: string): string[] {
  return value
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => line.replace(/^[-*+]\s+/, ""))
    .map((line) => {
      const markdownLink = line.match(/\[[^\]]*\]\(([^)]+)\)/);
      if (markdownLink?.[1]) return markdownLink[1].trim();
      const separatorIndex = line.search(/\s+[—-]\s+/);
      return separatorIndex >= 0 ? line.slice(0, separatorIndex).trim() : line;
    })
    .filter(Boolean);
}
function latestNumberedMarkdownInDir(dirPath: string, stem: string): string | null {
  if (!fs.existsSync(dirPath) || !fs.statSync(dirPath).isDirectory()) return null;

  let bestPath: string | null = null;
  let bestNumber = 0;

  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const name = entry.name;
    let num = 0;
    if (name === `${stem}.md`) num = 1;
    else {
      const match = name.match(new RegExp(`^${stem}([0-9]+)\\.md$`, "i"));
      if (!match) continue;
      num = Number(match[1]);
    }
    if (num > bestNumber) {
      bestNumber = num;
      bestPath = path.join(dirPath, name);
    }
  }

  return bestPath;
}
function collectTopicContextFiles(dirPath: string, includeBrief: boolean): string[] {
  const stems = includeBrief ? ["brief", "research", "memo", "plan", "review"] : ["research", "memo", "plan", "review"];
  return stems
    .map((stem) => latestNumberedMarkdownInDir(dirPath, stem))
    .filter((p): p is string => !!p);
}
function buildResolvedTopicContextBlock(absSrcBrief: string, briefContent: string): { briefContent: string; warnings: string[] } {
  const warnings: string[] = [];
  const topicDir = path.dirname(absSrcBrief);
  const resolvedFiles: Array<{ file: string; source: string }> = [];
  const seen = new Set<string>();
  const addFiles = (files: string[], source: string) => {
    for (const file of files) {
      const resolved = path.resolve(file);
      if (resolved === absSrcBrief || seen.has(resolved)) continue;
      seen.add(resolved);
      resolvedFiles.push({ file: resolved, source });
    }
  };

  const inheritParentValue = getMarkdownSection(briefContent, "Inherit Parent Topic Context");
  const inheritParent = parseYesNoSection(inheritParentValue);
  if (inheritParent) {
    const parentDir = path.dirname(topicDir);
    const parentFiles = collectTopicContextFiles(parentDir, false);
    if (parentFiles.length > 0) addFiles(parentFiles, `parent topic (${parentDir})`);
    else warnings.push(`Brief requests parent topic context, but no parent research/memo/plan/review files were found in ${parentDir}.`);
  }

  const additionalContextValue = getMarkdownSection(briefContent, "Additional Topic Context");
  const additionalEntries = parseAdditionalContextEntries(additionalContextValue);
  for (const entry of additionalEntries) {
    const resolvedEntry = path.resolve(topicDir, expandHome(entry));
    if (!fs.existsSync(resolvedEntry)) {
      warnings.push(`Additional topic context entry not found: ${entry} -> ${resolvedEntry}`);
      continue;
    }

    const stat = fs.statSync(resolvedEntry);
    if (stat.isDirectory()) {
      const files = collectTopicContextFiles(resolvedEntry, true);
      if (files.length > 0) addFiles(files, `additional context dir (${entry})`);
      else warnings.push(`Additional topic context directory has no brief/research/memo/plan/review files: ${entry} -> ${resolvedEntry}`);
      continue;
    }

    if (stat.isFile()) {
      addFiles([resolvedEntry], `additional context file (${entry})`);
      continue;
    }

    warnings.push(`Additional topic context entry is neither a regular file nor directory: ${entry} -> ${resolvedEntry}`);
  }

  if (resolvedFiles.length === 0 && warnings.length === 0) return { briefContent, warnings };

  const lines = ["## SDK Team Resolved Topic Context", "", `- Source brief: ${absSrcBrief}`, `- Inherit Parent Topic Context: ${inheritParent ? "Yes" : "No"}`];

  if (additionalEntries.length > 0) {
    lines.push("- Additional Topic Context entries:");
    for (const entry of additionalEntries) lines.push(`  - ${entry}`);
  } else {
    lines.push("- Additional Topic Context entries: (none)");
  }

  if (resolvedFiles.length > 0) {
    lines.push("", "These files are part of the brief's intended context. Read them before round 1 unless they are clearly irrelevant:");
    for (const item of resolvedFiles) lines.push(`- [${item.source}] ${item.file}`);
  }

  if (warnings.length > 0) {
    lines.push("", "Warnings:");
    for (const warning of warnings) lines.push(`- ${warning}`);
  }

  return {
    briefContent: `${briefContent.trim()}\n\n${lines.join("\n")}`,
    warnings,
  };
}
async function appendJsonl(filePath: string, obj: unknown): Promise<void> {
  await fsp.appendFile(filePath, `${JSON.stringify(obj)}\n`, "utf8");
}
async function ensureDir(p: string): Promise<void> {
  await fsp.mkdir(p, { recursive: true });
}
function parseConfigYaml(text: string): Config {
  const { frontmatter } = parseFrontmatter<any>(`---\n${text}\n---\n`);
  return frontmatter as Config;
}
async function loadConfig(): Promise<Config> {
  const cfgPath = path.join(os.homedir(), ".pi", "sdk-team", "config.yml");
  const cfg = parseConfigYaml(await fsp.readFile(cfgPath, "utf8"));
  // leader is optional in config — team files provide their own
  if (!cfg?.["default-team"]) throw new Error(`Invalid config: missing default-team — ${cfgPath}`);
  return cfg;
}

function getInitialTeamSelection(cfg: Config): { name: string; source: "env" | "config" } {
  const override = process.env[TEAM_ENV_VAR]?.trim();
  if (override) return { name: override, source: "env" };
  return { name: cfg["default-team"], source: "config" };
}

function parseTeamReviewArgs(rawArgs: string): { teamName: string; prInput: string } {
  let prInput = rawArgs.trim() || process.env[REVIEW_TARGET_ENV_VAR]?.trim() || "";
  let teamName = process.env[TEAM_ENV_VAR]?.trim() || "pr-review";

  const teamFlag = prInput.match(/(?:^|\s)--team(?:=|\s+)(?:"([^"]+)"|'([^']+)'|(\S+))\s*/);
  if (teamFlag) {
    teamName = (teamFlag[1] || teamFlag[2] || teamFlag[3] || teamName).trim();
    const flagStart = teamFlag.index ?? 0;
    prInput = `${prInput.slice(0, flagStart)} ${prInput.slice(flagStart + teamFlag[0].length)}`.trim();
  }
  if (!prInput) prInput = process.env[REVIEW_TARGET_ENV_VAR]?.trim() || "";

  return { teamName, prInput };
}

async function listTeams(cfg: Config): Promise<string[]> {
  const root = expandHome(cfg.paths.root);
  const teamsDir = toAbs(root, cfg.paths.teams_dir);
  const files = await fsp.readdir(teamsDir);
  return files.filter((f) => f.endsWith(".yml")).map((f) => f.replace(/\.yml$/, ""));
}

async function loadTeamFile(cfg: Config, teamName: string): Promise<TeamFile> {
  const root = expandHome(cfg.paths.root);
  const teamsDir = toAbs(root, cfg.paths.teams_dir);
  const filePath = path.join(teamsDir, `${teamName}.yml`);
  const raw = await fsp.readFile(filePath, "utf8");
  const parsed = parseConfigYaml(raw) as unknown as TeamFile;
  if (!parsed?.members?.length) throw new Error(`Team file ${filePath} has no members.`);
  // Resolve scout instructions-file into inline instructions so downstream code has one source of truth.
  if (parsed.scouts?.length) {
    for (const s of parsed.scouts) {
      if (s["instructions-file"] && !s.instructions) {
        try {
          s.instructions = await fsp.readFile(toAbs(root, s["instructions-file"]), "utf8");
        } catch {
          s.instructions = "";
        }
      }
      if (s.instructions == null) s.instructions = "";
    }
  }
  return parsed;
}

function flattenTeamMembers(members: TeamMemberConfig[]): { flat: TeamMemberConfig[]; childrenOf: Map<string, string[]> } {
  const flat: TeamMemberConfig[] = [];
  const childrenOf = new Map<string, string[]>();
  const walk = (list: TeamMemberConfig[]) => {
    for (const m of list) {
      flat.push(m);
      if (m.subteam?.length) {
        childrenOf.set(m.id, m.subteam.map((c) => c.id));
        walk(m.subteam);
      }
    }
  };
  walk(members);
  return { flat, childrenOf };
}

function resolveTeam(cfg: Config, teamFile: TeamFile): ResolvedTeam {
  const leader = teamFile.leader ?? cfg.leader!;
  const { flat: allMembers, childrenOf } = flattenTeamMembers(teamFile.members);
  const scouts = teamFile.scouts || [];

  const ids = [leader.id, ...allMembers.map((m) => m.id), ...scouts.map((s) => s.id)];
  const seen = new Set<string>();
  for (const id of ids) {
    if (seen.has(id)) throw new Error(`Duplicate agent id "${id}" in team file — ids (including subteam members) must be unique.`);
    seen.add(id);
  }

  return { leader, members: teamFile.members, allMembers, childrenOf, scouts };
}

function allParticipantConfigs(team: ResolvedTeam): Array<{ id: string; name: string; color: string }> {
  return [
    { id: team.leader.id, name: team.leader.name, color: team.leader.color },
    ...team.allMembers,
    ...team.scouts,
  ];
}
async function readOptional(filePath: string): Promise<string> {
  try {
    return await fsp.readFile(expandHome(filePath), "utf8");
  } catch {
    return "";
  }
}
async function loadConcerns(cfg: Config, concernNames: string[]): Promise<{ block: string; skills: ExpertiseOrSkill[] }> {
  const root = expandHome(cfg.paths.root);
  const concernsDir = toAbs(root, cfg.paths.concerns_dir);
  const allSkills: ExpertiseOrSkill[] = [];
  const blocks: string[] = [];

  for (const name of concernNames) {
    const filePath = path.join(concernsDir, `${name}.md`);
    const raw = await fsp.readFile(filePath, "utf8");
    const { frontmatter, body } = parseFrontmatter<any>(raw);

    if (Array.isArray(frontmatter?.skills)) {
      allSkills.push(...frontmatter.skills);
    }

    const displayName = frontmatter?.name || name;
    blocks.push(`### ${displayName}\n\n${body.trim()}`);
  }

  return { block: blocks.join("\n\n"), skills: allSkills };
}

async function loadAgents(cfg: Config, team: ResolvedTeam): Promise<Map<string, AgentDef>> {
  const root = expandHome(cfg.paths.root);
  const leaderTemplatePath = toAbs(root, cfg.templates.leader);
  const memberTemplatePath = toAbs(root, cfg.templates.member);
  const scoutTemplatePath = cfg.templates.scout ? toAbs(root, cfg.templates.scout) : "";
  const { body: leaderTemplateBody } = parseFrontmatter<any>(await fsp.readFile(leaderTemplatePath, "utf8"));
  const { body: memberTemplateBody } = parseFrontmatter<any>(await fsp.readFile(memberTemplatePath, "utf8"));
  const scoutTemplateBody = scoutTemplatePath ? (parseFrontmatter<any>(await fsp.readFile(scoutTemplatePath, "utf8"))).body : "";

  const out = new Map<string, AgentDef>();

  const entries: Array<{ id: string; name: string; model: string; thinking?: ThinkingLevel; color: string; temperament: string; objective: string; defaultStance: string; concerns: string[]; scratchPad: string; readPads: string[]; templateBody: string; templatePath: string }> = [
    {
      id: team.leader.id,
      name: team.leader.name,
      model: team.leader.model,
      thinking: team.leader.thinking,
      color: team.leader.color,
      temperament: team.leader.temperament || "",
      objective: team.leader.objective || "",
      defaultStance: team.leader["default-stance"] || "",
      concerns: team.leader.concerns || [],
      scratchPad: team.leader["scratch-pad"] || "",
      readPads: team.leader["read-pads"] || [],
      templateBody: leaderTemplateBody,
      templatePath: leaderTemplatePath,
    },
    ...team.allMembers.map((m) => ({
      id: m.id,
      name: m.name,
      model: m.model,
      thinking: m.thinking,
      color: m.color,
      temperament: m.temperament || "",
      objective: m.objective || "",
      defaultStance: m["default-stance"] || "",
      concerns: m.concerns || [],
      scratchPad: m["scratch-pad"] || "",
      readPads: m["read-pads"] || [],
      templateBody: m.template ? "" : memberTemplateBody,
      templatePath: m.template ? toAbs(root, m.template) : memberTemplatePath,
    })),
  ];

  // Load custom templates for members that override
  for (const e of entries) {
    if (e.templateBody === "" && e.templatePath) {
      const { body } = parseFrontmatter<any>(await fsp.readFile(e.templatePath, "utf8"));
      e.templateBody = body;
    }
  }

  for (const e of entries) {
    const { block: concernsBlock, skills } = await loadConcerns(cfg, e.concerns);
    const body = e.templateBody
      .replace("{{CONCERNS_BLOCK}}", concernsBlock)
      .replace("{{NAME}}", e.name)
      .replace("{{TEMPERAMENT}}", e.temperament)
      .replace("{{OBJECTIVE}}", e.objective)
      .replace("{{DEFAULT_STANCE}}", e.defaultStance)
      .replace("{{AGENT_ID}}", e.id);
    const scratchPadPath = e.scratchPad ? toAbs(root, e.scratchPad) : "";
    const expertise: ExpertiseOrSkill[] = scratchPadPath ? [{ path: scratchPadPath }] : [];
    const readExpertise: ExpertiseOrSkill[] = e.readPads.map((p) => ({ path: toAbs(root, p) }));

    out.set(e.id, {
      id: e.id,
      filePath: e.templatePath,
      color: e.color,
      name: e.name,
      model: e.model,
      thinking: e.thinking,
      expertise,
      readExpertise,
      skills,
      body,
      subteamIds: team.childrenOf.get(e.id) || [],
    });
  }

  // Load scouts
  for (const s of team.scouts) {
    if (!scoutTemplateBody) continue;
    const body = scoutTemplateBody
      .replace("{{NAME}}", s.name)
      .replace("{{INSTRUCTIONS}}", s.instructions || "")
      .replace("{{AGENT_ID}}", s.id);

    out.set(s.id, {
      id: s.id,
      filePath: scoutTemplatePath,
      color: s.color,
      name: s.name,
      model: s.model,
      thinking: s.thinking,
      expertise: [],
      readExpertise: [],
      skills: [],
      body,
      subteamIds: [],
      isScout: true,
    });
  }

  return out;
}
function renderBar(used: number, max: number, min: number, width = 24): string {
  if (max <= 0) return "[------------------------]";
  const ratio = Math.max(0, Math.min(1, used / max));
  const minRatio = Math.max(0, Math.min(1, min / max));
  const fill = Math.round(width * ratio);
  const minTick = Math.round(width * minRatio);
  let out = "[";
  for (let i = 0; i < width; i++) out += i < fill ? "█" : i === minTick ? "|" : "-";
  return `${out}]`;
}

function formatThousands(n: number): string {
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return `${n}`;
}
const THINKING_LEVEL_ORDER: ThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh"];
const THINKING_LEVELS = new Set<ThinkingLevel>(THINKING_LEVEL_ORDER);

function parseModelRef(model?: string): { provider?: string; id: string; thinkingLevel?: ThinkingLevel } | null {
  if (!model) return null;
  const normalized = model.trim();
  if (!normalized) return null;

  let provider: string | undefined;
  let rawId = normalized;

  const slash = normalized.indexOf("/");
  if (slash > 0) {
    provider = normalized.slice(0, slash);
    rawId = normalized.slice(slash + 1);
  }

  let id = rawId;
  let thinkingLevel: ThinkingLevel | undefined;
  const colon = rawId.lastIndexOf(":");
  if (colon > 0) {
    const maybeThinking = rawId.slice(colon + 1).toLowerCase() as ThinkingLevel;
    if (THINKING_LEVELS.has(maybeThinking)) {
      id = rawId.slice(0, colon);
      thinkingLevel = maybeThinking;
    }
  }

  return { provider, id, thinkingLevel };
}

function compactThinkingLevel(level?: ThinkingLevel): string {
  if (!level) return "def";
  if (level === "minimal") return "min";
  if (level === "medium") return "med";
  return level;
}

function compactModelLabel(model?: string, max = 16): string {
  const parsed = parseModelRef(model);
  const id = parsed?.id || (model?.trim() || "?");
  return id.length <= max ? id : `${id.slice(0, Math.max(1, max - 1))}…`;
}

function extractConfiguredThinking(model?: string, explicitThinking?: ThinkingLevel): { model?: string; thinking?: ThinkingLevel } {
  const parsed = parseModelRef(model);
  if (!parsed) return { model, thinking: explicitThinking };
  return {
    model: parsed.provider ? `${parsed.provider}/${parsed.id}` : parsed.id,
    thinking: explicitThinking ?? parsed.thinkingLevel,
  };
}

function nextLowerThinking(level?: ThinkingLevel): ThinkingLevel | undefined {
  if (!level) return undefined;
  const idx = THINKING_LEVEL_ORDER.indexOf(level);
  return idx > 0 ? THINKING_LEVEL_ORDER[idx - 1] : undefined;
}

function isThinkingUnavailableError(stderr: string, level?: ThinkingLevel): boolean {
  if (!stderr.trim() || !level) return false;
  const t = stderr.toLowerCase();
  if (!t.includes(level)) return false;
  return /(thinking|reasoning)/.test(t) && /(unsupported|not\s+supported|not\s+available|invalid|must\s+be\s+one\s+of|does\s+not\s+support)/.test(t);
}

function modelContextLimitTokens(model?: string): number {
  const m = (model || "").toLowerCase();
  if (m.includes("haiku")) return 200_000;
  if (m.includes("sonnet")) return 200_000;
  if (m.includes("opus")) return 200_000;
  if (m.includes("gpt-5") || m.includes("codex")) return 200_000;
  return 200_000;
}

function normalizeModelKey(model?: string): string | undefined {
  const parsed = parseModelRef(model);
  if (!parsed?.id) return undefined;
  return parsed.provider ? `${parsed.provider}/${parsed.id}` : parsed.id;
}

function getPiInvocation(args: string[]): { command: string; args: string[] } {
  const currentScript = process.argv[1];
  if (currentScript && fs.existsSync(currentScript)) return { command: process.execPath, args: [currentScript, ...args] };
  const generic = /^(node|bun)(\.exe)?$/.test(path.basename(process.execPath).toLowerCase());
  return generic ? { command: "pi", args } : { command: process.execPath, args };
}
function extractTextFromMessage(msg: any): string {
  if (!msg || !Array.isArray(msg.content)) return "";
  return msg.content.filter((p: any) => p?.type === "text").map((p: any) => p.text).join("\n").trim();
}
function ensureMemoSections(content: string, headings: string[]): string {
  const out = content.trim();
  const missing = headings.filter((h) => !out.includes(`## ${h}`));
  if (missing.length === 0) return `${out}\n`;
  // Don't append stubs — just add a note about missing sections
  return `${out}\n\n---\n*Note: The following required memo sections were not included by SDK Engineer: ${missing.join(", ")}*\n`;
}

export default function sdkTeamExtension(pi: ExtensionAPI) {
  let state: DeliberationState | null = null;
  let activeTeamName: string = "";
  let activeTeamPreview: ResolvedTeam | null = null;
  let pendingMaxTimeMinutes: number | undefined;
  let pendingMaxBudgetUsd: number | undefined;
  let pendingMeetingDoneLabel: string | undefined;
  let widgetView: WidgetView = "top";

  const loadEffectiveConfig = async (): Promise<Config> => {
    const cfg = await loadConfig();
    if (pendingMaxTimeMinutes !== undefined) cfg.limits.max_time_minutes = pendingMaxTimeMinutes;
    if (pendingMaxBudgetUsd !== undefined) cfg.limits.max_budget_usd = pendingMaxBudgetUsd;
    return cfg;
  };

  let tmuxChecked = false;
  let tmuxAvailable = false;
  let startupLock: Promise<void> = Promise.resolve();
  const startupPromises = new Map<string, Promise<boolean>>();

  const graceSeconds = () => state?.config.control?.grace_period_seconds ?? 180;
  const workerTimeout = () => state?.config.control?.worker_timeout_seconds ?? 180;
  const startupGapMs = () => state?.config.control?.prewarm_startup_gap_ms ?? 700;
  const contextSoftLimitRatio = () => state?.config.control?.context_soft_limit_ratio ?? 0.8;
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  const allSubagentIds = (): string[] => {
    if (!state) return [];
    return [...state.team.allMembers.map((m) => m.id), ...state.team.scouts.map((s) => s.id)];
  };

  const getSessionPath = (agentId: string): string => state!.workerSessions[agentId];

  const clearAgentSession = async (agentId: string): Promise<void> => {
    if (!state) return;
    const sessionPath = getSessionPath(agentId);
    try { await fsp.rm(sessionPath, { force: true }); } catch {}
    state.runtime[agentId].contextUsed = undefined;
  };

  const resolveModelContextLimitTokens = (model?: string): number => {
    if (state) {
      const key = normalizeModelKey(model);
      if (key) {
        const known = state.modelContextWindows[key];
        if (typeof known === "number" && known > 0) return known;
      }
    }
    return modelContextLimitTokens(model);
  };

  const primeModelContextWindow = (ctx: any, model?: string): void => {
    if (!state) return;
    const parsed = parseModelRef(model);
    if (!parsed?.provider || !parsed.id) return;
    const key = `${parsed.provider}/${parsed.id}`;
    if (state.modelContextWindows[key]) return;
    const found = ctx.modelRegistry.find(parsed.provider, parsed.id) as any;
    const contextWindow = found?.contextWindow;
    if (typeof contextWindow === "number" && contextWindow > 0) {
      state.modelContextWindows[key] = contextWindow;
    }
  };

  const shouldResetContextBeforeRound = (agentId: string, model?: string): boolean => {
    if (!state) return false;
    const used = state.runtime[agentId]?.contextUsed || 0;
    if (!used) return false;
    const limit = resolveModelContextLimitTokens(model);
    return (used / limit) >= contextSoftLimitRatio();
  };

  const markModelHealth = (model: string | undefined, ok: boolean) => {
    if (!state || !model) return;
    const h = state.modelHealth[model] || { successes: 0, failures: 0 };
    if (ok) {
      h.successes += 1;
      h.lastSuccessAt = Date.now();
    } else {
      h.failures += 1;
    }
    state.modelHealth[model] = h;
  };

  const chooseHealthyFallbackModel = (primary?: string): string | undefined => {
    if (!state) return undefined;
    const entries = Object.entries(state.modelHealth)
      .filter(([m, h]) => m !== primary && h.successes > 0)
      .sort((a, b) => {
        const aScore = a[1].successes - a[1].failures;
        const bScore = b[1].successes - b[1].failures;
        if (aScore !== bScore) return bScore - aScore;
        return (b[1].lastSuccessAt || 0) - (a[1].lastSuccessAt || 0);
      });
    return entries[0]?.[0];
  };

  // Shared concurrency gate: acquire() around each actual subprocess spawn so max_parallel is a true
  // system-wide cap even across a recursive subteam tree (parents awaiting children hold no permit).
  const semaphoreInstance = (limit: number) => {
    let active = 0;
    const queue: Array<() => void> = [];
    const acquire = (): Promise<void> => {
      if (active < limit) {
        active++;
        return Promise.resolve();
      }
      return new Promise<void>((resolve) => {
        queue.push(() => {
          active++;
          resolve();
        });
      });
    };
    const release = () => {
      active--;
      const next = queue.shift();
      if (next) next();
    };
    return { acquire, release };
  };
  const createSemaphore = (limit: number) => semaphoreInstance(Math.max(1, limit));

  const emitBus = async (
    type: BusEventType,
    extra: Record<string, unknown> = {},
    roundId?: string,
    messageId?: string,
  ): Promise<void> => {
    if (!state) return;
    await appendJsonl(state.busLog, {
      event_id: randomUUID(),
      session_id: state.sessionId,
      round_id: roundId ?? state.activeRoundId ?? null,
      message_id: messageId ?? null,
      timestamp: new Date().toISOString(),
      type,
      ...extra,
    });
  };

  const statusEmoji = (s: string) =>
    s === "idle" ? "⏸️" : s === "done" ? "✅" : s === "failed" ? "❌" : s === "timeout" ? "⏱ " : s === "cancelled" ? "🛑" : s === "partial" ? "⚠️" : "🧠";

  const updateWidget = (ctx: any) => {
    if (!state) return ctx.ui.setWidget("sdk-team", undefined);

    ctx.ui.setWidget("sdk-team", (_tui: any, theme: any) => {
      const { truncateToWidth, visibleWidth } = require("@mariozechner/pi-tui");
      const elapsed = (Date.now() - state!.startMs) / 60000;
      const limits = state!.config.limits;
      const maxParallel = state!.config.control?.max_parallel ?? 4;

      const statusColor = (s: string) =>
        s === "idle" ? "dim" : s === "done" ? "success" : s === "failed" ? "error" : s === "timeout" ? "warning" : s === "cancelled" ? "error" : s === "thinking" ? "accent" : s === "partial" ? "warning" : "muted";
      const statusLabel = (s: string) =>
        s === "idle" ? "⏸" : s === "done" ? "✅" : s === "failed" ? "❌" : s === "timeout" ? "⏱" : s === "cancelled" ? "🛑" : s === "partial" ? "⚠️" : "🧠";
      const colorStatus = (s: string) => theme.fg(statusColor(s), statusLabel(s));
      const nextView = (v: WidgetView): WidgetView => v === "condensed" ? "top" : v === "top" ? "full" : "condensed";
      const topLevel = [...state!.team.members, ...state!.team.scouts.map((s) => ({ ...s, subteam: undefined }))];
      const topLevelIds = new Set(topLevel.map((m) => m.id));

      const childIds = (id: string): string[] => state!.team.childrenOf.get(id) || [];
      const descendantIds = (id: string): string[] => {
        const ids: string[] = [];
        for (const child of childIds(id)) {
          ids.push(child, ...descendantIds(child));
        }
        return ids;
      };
      const countStatuses = (ids: string[]) => {
        const counts: Record<string, number> = { thinking: 0, done: 0, idle: 0, failed: 0, timeout: 0, cancelled: 0, partial: 0 };
        for (const id of ids) counts[state!.runtime[id]?.status || "idle"] = (counts[state!.runtime[id]?.status || "idle"] || 0) + 1;
        return counts;
      };
      const countLine = (counts: Record<string, number>) => [
        counts.thinking ? `${theme.fg("accent", "🧠")} ${counts.thinking} active` : "",
        counts.done ? `${theme.fg("success", "✅")} ${counts.done} done` : "",
        counts.partial ? `${theme.fg("warning", "⚠️")} ${counts.partial} partial` : "",
        counts.failed ? `${theme.fg("error", "❌")} ${counts.failed} failed` : "",
        counts.timeout ? `${theme.fg("warning", "⏱")} ${counts.timeout} timeout` : "",
        counts.cancelled ? `${theme.fg("error", "🛑")} ${counts.cancelled} cancelled` : "",
        counts.idle ? `${theme.fg("dim", "⏸")} ${counts.idle} idle` : "",
      ].filter(Boolean).join(" · ") || theme.fg("dim", "none");
      const runtimeCost = (id: string) => `$${(state!.runtime[id]?.cost || 0).toFixed(2)}`;
      const activeNames = (ids: string[]) => ids.filter((id) => state!.runtime[id]?.status === "thinking").map((id) => state!.agents.get(id)?.name || id);
      const subteamSummary = (id: string): string => {
        const descendants = descendantIds(id);
        if (!descendants.length) return runtimeCost(id);
        const counts = countStatuses(descendants);
        const doneLike = counts.done + counts.partial;
        const active = activeNames(descendants);
        return [
          `${doneLike}/${descendants.length} done`,
          active.length ? `active: ${active.join(", ")}` : "",
          runtimeCost(id),
        ].filter(Boolean).join(" · ");
      };
      const rowFor = (id: string, prefix: string, nameOverride?: string) => {
        const agent = state!.agents.get(id);
        const rt = state!.runtime[id];
        const name = nameOverride || agent?.name || id;
        return `${theme.fg("dim", prefix)} ${colorStatus(rt?.status || "idle")} ${theme.fg(statusColor(rt?.status || "idle"), name)}   ${theme.fg("dim", subteamSummary(id))}`;
      };
      const renderTree = (ids: string[], prefix = ""): string[] => {
        const rows: string[] = [];
        ids.forEach((id, index) => {
          const last = index === ids.length - 1;
          rows.push(rowFor(id, `${prefix}${last ? "└─" : "├─"}`));
          const children = childIds(id);
          if (children.length) rows.push(...renderTree(children, `${prefix}${last ? "   " : "│  "}`));
        });
        return rows;
      };

      const wrapFlag = state!.wrapRequired ? theme.fg("warning", " ⚡WRAP") : "";
      const cancelFlag = state!.cancelRequested ? theme.fg("error", " 🛑CANCEL") : "";
      const round = state!.activeRoundNumber ? `r${state!.activeRoundNumber}` : "idle";
      const activeCount = [...state!.team.allMembers.map((m) => m.id), ...state!.scoutIds].filter((id) => state!.runtime[id]?.status === "thinking").length;
      const header = [
        theme.fg("accent", `━━ SDK Team: ${activeTeamName || "unknown"} ━━`),
        wrapFlag,
        cancelFlag,
        theme.fg("muted", ` · ${round}`),
        theme.fg("muted", ` · $${state!.totalCost.toFixed(2)}/$${limits.max_budget_usd.toFixed(2)}`),
        theme.fg("muted", ` · ${elapsed.toFixed(1)}/${limits.max_time_minutes}m`),
        theme.fg("muted", ` · ${activeCount}/${maxParallel} active`),
        theme.fg("dim", ` · ctrl+shift+t: ${nextView(widgetView)}`),
      ].join("");

      const waiting = topLevel.filter((m) => state!.runtime[m.id]?.status === "thinking").map((m) => m.name);
      const waitingLine = waiting.length ? `Waiting: ${waiting.join(", ")}` : "Waiting: none";
      const lines: string[] = [header, theme.fg(waiting.length ? "muted" : "dim", waitingLine)];

      if (widgetView === "condensed") {
        const topCounts = countStatuses(topLevel.map((m) => m.id));
        const specialistIds = state!.team.allMembers.map((m) => m.id).filter((id) => !topLevelIds.has(id));
        lines.push(`Top-level: ${countLine(topCounts)}`);
        if (specialistIds.length) lines.push(`Subteams: ${countLine(countStatuses(specialistIds))}`);
      } else if (widgetView === "top") {
        const rows = topLevel.map((m, index) => rowFor(m.id, index === topLevel.length - 1 ? "└─" : "├─"));
        const specialistIds = state!.team.allMembers.map((m) => m.id).filter((id) => !topLevelIds.has(id));
        lines.push(...rows);
        if (specialistIds.length) lines.push(theme.fg("dim", `specialists hidden: ${countLine(countStatuses(specialistIds))}`));
      } else {
        lines.push(...renderTree(topLevel.map((m) => m.id)));
      }

      const toColumns = (rows: string[], width: number): string[] => {
        if (widgetView !== "top" || width < 120 || rows.length < 6) return rows;
        const splitAt = Math.ceil(rows.length / 2);
        const left = rows.slice(0, splitAt);
        const right = rows.slice(splitAt);
        const colWidth = Math.floor((width - 3) / 2);
        const out: string[] = [];
        for (let i = 0; i < left.length; i++) {
          const l = truncateToWidth(left[i] || "", colWidth, "");
          const pad = " ".repeat(Math.max(1, colWidth - visibleWidth(l)));
          out.push(`${l}${pad}${theme.fg("dim", " │ ")}${right[i] || ""}`);
        }
        return out;
      };

      return {
        render: (width: number) => {
          if (width < 4) return [];
          const [h, w, ...rest] = lines;
          return [h, w, ...toColumns(rest, width)].map((l: string) => truncateToWidth(l, width));
        },
        invalidate: () => {},
      };
    });
  };

  const shellQuoteSingle = (s: string) => `'${s.replace(/'/g, `'"'"'`)}'`;

  const appendAgentLog = async (agentId: string, line: string) => {
    if (!state) return;
    const logPath = state.tmuxLogFiles[agentId];
    if (!logPath) return;
    await fsp.appendFile(logPath, `${line}\n`, "utf8");
  };

  const checkTmux = async (): Promise<boolean> => {
    if (tmuxChecked) return tmuxAvailable;
    tmuxChecked = true;
    const r = await pi.exec("tmux", ["-V"]);
    tmuxAvailable = r.code === 0;
    return tmuxAvailable;
  };

  // Track the first agent pane — all subsequent agents split vertically from this one
  let firstAgentPaneTarget: string | null = null;
  let piPaneId: string | null = null;

  const capturePiPane = async (): Promise<void> => {
    if (piPaneId) return;
    const tmuxPane = process.env.TMUX_PANE;
    if (tmuxPane) { piPaneId = tmuxPane; return; }
    // Fallback: find by TTY
    const tty = await pi.exec("tty", []);
    if (tty.code === 0 && tty.stdout.trim()) {
      const panes = await pi.exec("tmux", ["list-panes", "-a", "-F", "#{pane_tty} #{pane_id}"]);
      if (panes.code === 0) {
        const match = panes.stdout.split("\n").find((l) => l.startsWith(tty.stdout.trim()));
        if (match) piPaneId = match.split(" ")[1] || null;
      }
    }
  };

  const getWindowWidth = async (): Promise<number> => {
    if (!state?.tmuxSession) return 0;
    const r = await pi.exec("tmux", ["display-message", "-t", state.tmuxSession, "-p", "#{window_width}"]);
    return parseInt(r.stdout?.trim() || "0", 10);
  };

  const getPiPaneWidth = async (): Promise<number> => {
    if (!piPaneId) return 0;
    const r = await pi.exec("tmux", ["display-message", "-t", piPaneId, "-p", "#{pane_width}"]);
    return parseInt(r.stdout?.trim() || "0", 10);
  };

  const MIN_PI_PANE_WIDTH = 120;
  const MAIN_PANE_WIDTH = "70%";
  const AGENT_PANE_WIDTH_PERCENT = "25%";

  // Mutex to prevent concurrent pane creation races
  let paneLock: Promise<void> = Promise.resolve();

  const tmuxEnsurePane = async (agentId: string): Promise<string | null> => {
    if (!state || !state.tmuxEnabled) return null;
    if (state.tmuxWindows[agentId]) return state.tmuxWindows[agentId];

    // Serialize all pane creation through a lock
    let result: string | null = null;
    const prev = paneLock;
    paneLock = new Promise<void>(async (unlock) => {
      await prev;
      try {
        result = await tmuxCreatePane(agentId);
      } finally {
        unlock();
      }
    });
    await paneLock;
    return result;
  };

  const tmuxCreatePane = async (agentId: string): Promise<string | null> => {
    // Already created while waiting for lock
    if (state!.tmuxWindows[agentId]) return state!.tmuxWindows[agentId];
    if (!(await checkTmux())) return null;
    if (!state!.tmuxSession) return null;

    const logFile = state!.tmuxLogFiles[agentId];
    if (!logFile) return null;

    await capturePiPane();

    const agentName = state!.agents.get(agentId)?.name ?? agentId;

    if (!firstAgentPaneTarget) {
      // First agent: horizontal split from pi pane
      const piWidth = await getPiPaneWidth();
      if (piWidth > 0 && piWidth < MIN_PI_PANE_WIDTH + 50) return null;

      const splitFrom = piPaneId || state!.tmuxSession;
      const r = await pi.exec("tmux", [
        "split-window", "-t", splitFrom, "-d", "-h", "-l", AGENT_PANE_WIDTH_PERCENT,
        "-P", "-F", "#{pane_id}",
        `tail -f ${shellQuoteSingle(logFile)}`,
      ]);
      const paneId = r.stdout?.trim();
      if (r.code !== 0 || !paneId) return null;

      firstAgentPaneTarget = paneId;
      state!.tmuxWindows[agentId] = paneId;

      await pi.exec("tmux", ["set-option", "-w", "-t", state!.tmuxSession, "pane-border-status", "top"]);
      await pi.exec("tmux", ["set-option", "-w", "-t", state!.tmuxSession, "pane-border-format", " #{pane_title} "]);
      await pi.exec("tmux", ["set-option", "-w", "-t", state!.tmuxSession, "pane-border-style", "fg=magenta"]);
      await pi.exec("tmux", ["set-option", "-w", "-t", state!.tmuxSession, "pane-active-border-style", "fg=magenta"]);
      await pi.exec("tmux", ["set-option", "-w", "-t", state!.tmuxSession, "main-pane-width", MAIN_PANE_WIDTH]);
      await updatePaneTitle(agentId);
      await pi.exec("tmux", ["select-layout", "-t", state!.tmuxSession, "main-vertical"]);
      return paneId;
    }

    // Subsequent agents: vertical split from the last created agent pane
    const allAgentPanes = Object.values(state!.tmuxWindows);
    const splitFrom = allAgentPanes[allAgentPanes.length - 1] || firstAgentPaneTarget;
    const r = await pi.exec("tmux", [
      "split-window", "-t", splitFrom, "-d", "-v",
      "-P", "-F", "#{pane_id}",
      `tail -f ${shellQuoteSingle(logFile)}`,
    ]);
    const paneId = r.stdout?.trim();
    if (r.code !== 0 || !paneId) return null;

    state!.tmuxWindows[agentId] = paneId;
    await updatePaneTitle(agentId);
    await pi.exec("tmux", ["set-option", "-w", "-t", state!.tmuxSession, "main-pane-width", MAIN_PANE_WIDTH]);
    await pi.exec("tmux", ["select-layout", "-t", state!.tmuxSession, "main-vertical"]);
    return paneId;
  };

  const updatePaneTitle = async (agentId: string) => {
    if (!state || !state.tmuxWindows[agentId]) return;
    const paneId = state.tmuxWindows[agentId];
    const agent = state.agents.get(agentId);
    const rt = state.runtime[agentId];
    if (!agent || !rt) return;
    const emoji = statusEmoji(rt.status);
    const cost = `$${rt.cost.toFixed(2)}`;
    const modelForStats = rt.modelUsed || agent.model;
    const maxCtx = formatThousands(resolveModelContextLimitTokens(modelForStats));
    const ctxUsed = rt.contextUsed == null ? "?" : formatThousands(rt.contextUsed);
    const ctx = `tok:${ctxUsed}/${maxCtx}`;
    const model = compactModelLabel(modelForStats, 18);
    const thinking = compactThinkingLevel(rt.thinkingLevelUsed || parseModelRef(modelForStats)?.thinkingLevel);
    const title = `${emoji} ${agent.name} │ ${cost} │ ${ctx} │ ${model} │ th:${thinking}`;
    await pi.exec("tmux", ["select-pane", "-t", paneId, "-T", title]);
  };

  const tmuxLog = async (agentId: string, line: string) => {
    if (!state || !state.tmuxEnabled) return;
    await appendAgentLog(agentId, line);
  };

  const gracefulCancel = async (ctx: any, reason: string) => {
    if (!state || state.ended) return;
    state.cancelRequested = true;
    await emitBus("user_interrupt", { reason });

    for (const proc of state.activeProcs) {
      try {
        proc.kill("SIGINT");
      } catch {
        // ignore
      }
    }

    await new Promise((r) => setTimeout(r, graceSeconds() * 1000));

    for (const proc of state.activeProcs) {
      try {
        proc.kill("SIGKILL");
      } catch {
        // ignore
      }
    }

    const elapsedMinutes = (Date.now() - state.startMs) / 60000;
    await appendJsonl(state.conversationLog, {
      type: "meeting_end",
      timestamp: new Date().toISOString(),
      elapsed_minutes: Number(elapsedMinutes.toFixed(2)),
      total_cost: Number(state.totalCost.toFixed(4)),
      end_reason: reason,
    });

    for (const m of allParticipantConfigs(state.team)) {
      if (state.runtime[m.id]?.status === "thinking") {
        state.runtime[m.id].status = "cancelled";
        await updatePaneTitle(m.id);
      }
    }
    state.ended = true;
    updateWidget(ctx);
    ctx.ui.notify(`sdk-team deliberation stopped (${reason}).`, "warning");
  };

  const buildScoutsBlock = (): string => {
    if (!state || !state.team.scouts.length) return "No scouts configured for this team.";
    return state.team.scouts.map((s) => {
      const flags = [s.recon ? "recon" : "", s["fact-check"] ? "fact-check" : ""].filter(Boolean).join(", ");
      const instructions = (s.instructions ?? "").trim();
      return `- **${s.name}** (\`${s.id}\`)${flags ? " [" + flags + "]" : ""}\n  ${instructions.split("\n").join("\n  ")}`;
    }).join("\n");
  };

  const runSubagent = async (
    agent: AgentDef,
    roundId: string,
    messageId: string,
    promptText: string,
    sdkEngineerMessage: string,
    parentToolCallId: string,
    opts?: { modelOverride?: string; sessionPath?: string; subteamBlock?: string },
  ): Promise<{
    status: "completed" | "failed" | "timeout" | "cancelled" | "partial";
    text: string;
    cost: number;
    contextTokens: number;
    model?: string;
    thinkingLevelUsed?: ThinkingLevel;
    warnings: string[];
    errorText?: string;
  }> => {
    if (!state) throw new Error("No active deliberation.");
    const configuredModel = opts?.modelOverride || agent.model;
    const { model: modelToUse, thinking: configuredThinking } = extractConfiguredThinking(configuredModel, agent.thinking);

    const writeExpertise = await Promise.all(agent.expertise.map(async (e) => {
      const p = expandHome(e.path);
      const useWhen = e["use-when"] ?? e.useWhen ?? "";
      return `- path: ${p}\n  use-when: ${useWhen}`;
    }));
    const readExpertiseBlocks = await Promise.all(agent.readExpertise.map(async (e) => {
      const p = expandHome(e.path);
      return `- path: ${p}`;
    }));
    const expertiseBlock = [
      ...(writeExpertise.length ? ["### Your Scratch Pad (read/write)\nUpdate this after each meaningful argument with observations and your evolving mental model.\n" + writeExpertise.join("\n\n")] : []),
      ...(readExpertiseBlocks.length ? ["### Reference Pads (read-only)\nDomain knowledge from specialist agents. Read for context but do not modify these files.\n" + readExpertiseBlocks.join("\n\n")] : []),
    ].join("\n\n");

    const skillsBlock = await Promise.all(agent.skills.map(async (s) => {
      const p = expandHome(s.path);
      const useWhen = s["use-when"] ?? s.useWhen ?? "";
      return `- path: ${p}\n  use-when: ${useWhen}\n\n${(await readOptional(p)) || "(file missing or empty)"}`;
    }));

    const stanceFile = path.join(state.runDir, "agents", `${agent.id}-stance.md`);

    const renderedPrompt = agent.body
      .replaceAll("{{EXPERTISE_BLOCK}}", expertiseBlock)
      .replaceAll("{{SKILLS_BLOCK}}", skillsBlock.join("\n\n"))
      .replaceAll("{{DELIBERATION_DIR}}", state.runDir)
      .replaceAll("{{CONVERSATION_LOG}}", state.conversationLog)
      .replaceAll("{{STANCE_FILE}}", stanceFile)
      .replaceAll("{{SESSION_ID}}", state.sessionId)
      .replaceAll("{{BRIEF_CONTENT}}", state.briefContent.replace(/`/g, "'"))
      .replaceAll("{{TEAM_MEMBERS}}", Array.from(state.agents.values()).filter((a) => !a.isScout).map((a) => a.name).join(", "))
      .replaceAll("{{SCOUTS}}", state.scoutIds.map((id) => state.agents.get(id)?.name ?? id).join(", ") || "(none)")
      .replaceAll("{{SCOUTS_BLOCK}}", buildScoutsBlock())
      .replaceAll("{{MEMO_PATH}}", state.memoPath)
      .replaceAll("{{MIN_TIME}}", String(state.config.limits.min_time_minutes))
      .replaceAll("{{MAX_TIME}}", String(state.config.limits.max_time_minutes))
      .replaceAll("{{MIN_BUDGET}}", String(state.config.limits.min_budget_usd))
      .replaceAll("{{MAX_BUDGET}}", String(state.config.limits.max_budget_usd))
      .replaceAll("{{FINDINGS_DIR}}", state.findingsDir || "")
      .replaceAll("{{AGENT_ID}}", agent.id)
      .replaceAll("{{PR_INPUT}}", state.prInput || "")
      .replaceAll("{{REPORT_PATH}}", state.reportPath || state.memoPath)
      .replaceAll("{{SUBTEAM_BLOCK}}", opts?.subteamBlock || "");

    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "sdk-team-agent-"));
    const promptPath = path.join(tmpDir, `${agent.id}.md`);
    await fsp.writeFile(promptPath, renderedPrompt, "utf8");

    const userPrompt = [
      `SDK Engineer message: ${sdkEngineerMessage}`,
      `Round prompt: ${promptText}`,
      `Elapsed minutes: ${((Date.now() - state.startMs) / 60000).toFixed(2)}`,
      `Budget spent: ${state.totalCost.toFixed(4)} USD`,
      state.wrapNowRequested || state.wrapRequired
        ? "WRAP MODE: return compact output with: final stance, top risk, non-negotiable, one next action."
        : "Reply to team.",
    ].join("\n");

    await emitBus("agent_started", { agent_id: agent.id }, roundId, messageId);
    await tmuxLog(agent.id, `[${new Date().toISOString()}] START round=${roundId} msg=${messageId}`);

    const warnings: string[] = [];

    const runAttempt = async (thinkingLevel?: ThinkingLevel) => {
      const args: string[] = ["--mode", "json", "-p", "--no-extensions", "--no-skills", "--no-prompt-templates"];
      if (opts?.sessionPath) {
        args.push("--session", opts.sessionPath);
      } else {
        args.push("--no-session");
      }
      if (modelToUse) args.push("--model", modelToUse);
      if (thinkingLevel) args.push("--thinking", thinkingLevel);
      args.push("--append-system-prompt", promptPath);
      args.push(userPrompt);

      let text = "";
      let cost = 0;
      let contextTokens = 0;
      let timedOut = false;
      let cancelled = false;
      let failed = false;
      let errText = "";

      await new Promise<void>((resolve) => {
        const invocation = getPiInvocation(args);
        const proc = spawn(invocation.command, invocation.args, { cwd: process.cwd(), shell: false, stdio: ["ignore", "pipe", "pipe"] });
        state!.activeProcs.add(proc);
        let out = "";
        let err = "";

        const timer = setTimeout(() => {
          timedOut = true;
          try { proc.kill("SIGINT"); } catch {}
          setTimeout(() => {
            try { proc.kill("SIGKILL"); } catch {}
          }, graceSeconds() * 1000);
        }, workerTimeout() * 1000);

        const cancelPoll = setInterval(() => {
          if (state?.cancelRequested) {
            cancelled = true;
            try { proc.kill("SIGINT"); } catch {}
            setTimeout(() => {
              try { proc.kill("SIGKILL"); } catch {}
            }, graceSeconds() * 1000);
          }
        }, 1000);

        const processLine = async (line: string) => {
          if (!line.trim()) return;
          let event: any;
          try { event = JSON.parse(line); } catch { return; }

          // Stream thinking to agent log
          if (event.type === "message_update" && event.assistantMessageEvent) {
            const ame = event.assistantMessageEvent;
            if (ame.type === "thinking_delta" && ame.delta) {
              await appendAgentLog(agent.id, ame.delta);
            } else if (ame.type === "text_delta" && ame.delta) {
              await appendAgentLog(agent.id, ame.delta);
            }
          }

          // Log tool calls
          if (event.type === "tool_execution_start") {
            const toolPreview = event.toolName === "bash"
              ? `$ ${(event.args?.command || "").slice(0, 100)}`
              : event.toolName === "read"
                ? `read ${event.args?.path || "?"}`
                : `${event.toolName}(${JSON.stringify(event.args || {}).slice(0, 80)})`;
            await appendAgentLog(agent.id, `\n[TOOL] ${toolPreview}`);

            await appendJsonl(state!.toolLog, {
              timestamp: new Date().toISOString(),
              agent: agent.name,
              tool: event.toolName,
              args: event.args ?? {},
              call_id: event.toolCallId,
              parent_call_id: parentToolCallId,
            });
            await emitBus("agent_progress", { agent_id: agent.id, tool: event.toolName, call_id: event.toolCallId }, roundId, messageId);
          }

          // Log tool results (brief)
          if (event.type === "tool_execution_end") {
            const resultPreview = event.result?.content?.[0]?.text?.slice(0, 150) || "(no output)";
            await appendAgentLog(agent.id, `[TOOL RESULT] ${resultPreview}${resultPreview.length >= 150 ? "…" : ""}`);
          }

          if (event.type === "message_end" && event.message?.role === "assistant") {
            const t = extractTextFromMessage(event.message);
            if (t) text = t;
            const usage = event.message.usage;
            if (usage) {
              const turnCost = usage.cost?.total || 0;
              cost += turnCost;
              contextTokens = usage.totalTokens || contextTokens;
              // Update shared state incrementally so widget reflects progress in real-time
              if (state) {
                state.runtime[agent.id].cost += turnCost;
                state.runtime[agent.id].contextUsed = contextTokens > 0 ? contextTokens : undefined;
                state.totalCost += turnCost;
                void updatePaneTitle(agent.id);
              }
            }
          }
        };

        proc.stdout.on("data", (chunk) => {
          out += chunk.toString();
          const lines = out.split("\n");
          out = lines.pop() ?? "";
          for (const line of lines) void processLine(line);
        });
        proc.stderr.on("data", (chunk) => { err += chunk.toString(); });
        proc.on("close", async (code) => {
          clearTimeout(timer);
          clearInterval(cancelPoll);
          if (out.trim()) await processLine(out);
          state!.activeProcs.delete(proc);
          errText = err.trim();
          if (errText) await appendAgentLog(agent.id, `[STDERR] ${errText.slice(0, 500)}`);
          if (code !== 0 && !timedOut && !cancelled && !text) {
            failed = true;
            await tmuxLog(agent.id, `[${new Date().toISOString()}] FAIL exit=${code} ${errText.slice(0, 200)}`);
          } else if (!text) {
            await tmuxLog(agent.id, `[${new Date().toISOString()}] DONE (no output) exit=${code} stderr=${errText.slice(0, 200)}`);
          } else {
            await tmuxLog(agent.id, `[${new Date().toISOString()}] DONE cost=$${cost.toFixed(4)}`);
          }
          resolve();
        });
      });

      if (timedOut) {
        if (!text) {
          const stanceFallback = await readOptional(stanceFile);
          if (stanceFallback.trim()) text = stanceFallback.trim();
        }
        return { status: "timeout" as const, text: text || "(timed out)", cost, contextTokens, errorText: errText };
      }
      if (cancelled) {
        if (!text) {
          const stanceFallback = await readOptional(stanceFile);
          if (stanceFallback.trim()) text = stanceFallback.trim();
        }
        return { status: (text ? "partial" : "cancelled") as const, text: text || "(cancelled)", cost, contextTokens, errorText: errText };
      }
      if (failed) return { status: "failed" as const, text: text || "(failed)", cost, contextTokens, errorText: errText };
      return { status: "completed" as const, text: text || "(no response)", cost, contextTokens, errorText: errText };
    };

    let thinkingLevelUsed = configuredThinking;
    let attempt = await runAttempt(thinkingLevelUsed);

    while (
      attempt.status === "failed" &&
      thinkingLevelUsed &&
      isThinkingUnavailableError(attempt.errorText || "", thinkingLevelUsed)
    ) {
      const fallbackThinking = nextLowerThinking(thinkingLevelUsed);
      if (!fallbackThinking) break;
      const warning = `Agent ${agent.name}: thinking level '${thinkingLevelUsed}' is unavailable for ${modelToUse || "(default model)"}; falling back to '${fallbackThinking}'.`;
      warnings.push(warning);
      await tmuxLog(agent.id, `[${new Date().toISOString()}] WARNING ${warning}`);
      await appendAgentLog(agent.id, `[WARNING] ${warning}`);
      thinkingLevelUsed = fallbackThinking;
      attempt = await runAttempt(thinkingLevelUsed);
    }

    await fsp.rm(tmpDir, { recursive: true, force: true });
    return {
      status: attempt.status,
      text: attempt.text,
      cost: attempt.cost,
      contextTokens: attempt.contextTokens,
      model: modelToUse,
      thinkingLevelUsed,
      warnings,
      errorText: attempt.errorText,
    };
  };

  type SubagentCallResult = Awaited<ReturnType<typeof runSubagent>>;
  type NodeResult = {
    id: string;
    agent: AgentDef;
    usedModel?: string;
    usedThinking?: ThinkingLevel;
    result: { status: SubagentCallResult["status"]; text: string; cost: number; contextTokens: number; model?: string; warnings: string[] };
    children?: NodeResult[];
  };

  // Runs a single agent's own subprocess call (leaf work, or a subteam-parent's synthesis call).
  // The semaphore guards only the actual subprocess spawn(s), never time spent waiting on children,
  // so max_parallel remains a true system-wide concurrency cap across a recursive subteam tree.
  const callAgent = async (
    agent: AgentDef,
    roundId: string,
    messageId: string,
    message: string,
    toolCallId: string,
    subteamBlock: string,
    semaphore: { acquire: () => Promise<void>; release: () => void },
    ctx: any,
  ): Promise<NodeResult> => {
    if (state?.cancelRequested) {
      return {
        id: agent.id,
        agent,
        usedModel: agent.model,
        usedThinking: extractConfiguredThinking(agent.model, agent.thinking).thinking,
        result: { status: "cancelled", text: "(cancelled)", cost: 0, contextTokens: 0, model: agent.model, warnings: [] },
      };
    }

    const ready = await ensureSubagentReady(agent.id, ctx);
    if (!ready) {
      return {
        id: agent.id,
        agent,
        usedModel: agent.model,
        usedThinking: extractConfiguredThinking(agent.model, agent.thinking).thinking,
        result: { status: "failed", text: "(agent startup failed)", cost: 0, contextTokens: 0, model: agent.model, warnings: [] },
      };
    }

    const sessionPath = getSessionPath(agent.id);

    if (shouldResetContextBeforeRound(agent.id, agent.model)) {
      await clearAgentSession(agent.id);
      await emitBus("agent_progress", { agent_id: agent.id, context_reset: true, reason: "context_soft_limit" }, roundId, messageId);
      await tmuxLog(agent.id, `[${new Date().toISOString()}] CONTEXT RESET before round`);
    }

    await semaphore.acquire();
    let result: SubagentCallResult;
    try {
      result = await runSubagent(agent, roundId, messageId, message, message, toolCallId, {
        sessionPath,
        modelOverride: agent.model,
        subteamBlock,
      });
    } finally {
      semaphore.release();
    }
    let usedModel = result.model || agent.model;
    let usedThinking = result.thinkingLevelUsed;

    const terminalFailure = result.status === "failed" || result.status === "timeout" || result.status === "cancelled";
    if (terminalFailure) {
      markModelHealth(usedModel, false);
      const fallbackModel = chooseHealthyFallbackModel(usedModel);
      if (fallbackModel && fallbackModel !== usedModel) {
        await emitBus(
          "agent_progress",
          { agent_id: agent.id, retry: true, retry_reason: result.status, from_model: usedModel, to_model: fallbackModel },
          roundId,
          messageId,
        );
        await tmuxLog(agent.id, `[${new Date().toISOString()}] RETRY model switch ${usedModel || "(unknown)"} -> ${fallbackModel}`);

        if (shouldResetContextBeforeRound(agent.id, fallbackModel)) {
          await clearAgentSession(agent.id);
        }

        await semaphore.acquire();
        try {
          result = await runSubagent(agent, roundId, `${messageId}-retry1`, message, message, toolCallId, {
            sessionPath,
            modelOverride: fallbackModel,
            subteamBlock,
          });
        } finally {
          semaphore.release();
        }
        usedModel = result.model || fallbackModel;
        usedThinking = result.thinkingLevelUsed;
      }
    }

    const ok = result.status === "completed" || result.status === "partial";
    markModelHealth(usedModel, ok);

    primeModelContextWindow(ctx, usedModel);
    state!.runtime[agent.id].status = result.status as AgentRuntime["status"];
    state!.runtime[agent.id].modelUsed = usedModel;
    state!.runtime[agent.id].thinkingLevelUsed = usedThinking;
    for (const warning of result.warnings) ctx.ui.notify(warning, "warning");
    void updatePaneTitle(agent.id);

    return { id: agent.id, agent, usedModel, usedThinking, result };
  };

  // Recursively dispatches a node: if it has a subteam, fans out to specialists first (in parallel),
  // then feeds their responses into the parent's own call for synthesis. Leaf nodes (no subteam) just
  // call the agent directly, identical to today's flat behavior. If synthesis fails/times out after
  // the subteam produced usable output, falls back to raw concatenated specialist responses (status "partial")
  // rather than losing that work.
  const dispatchNode = async (
    agent: AgentDef,
    roundId: string,
    message: string,
    toolCallId: string,
    semaphore: { acquire: () => Promise<void>; release: () => void },
    ctx: any,
  ): Promise<NodeResult> => {
    const messageId = `${roundId}-${agent.id}`;

    if (state?.cancelRequested) {
      return {
        id: agent.id,
        agent,
        usedModel: agent.model,
        usedThinking: extractConfiguredThinking(agent.model, agent.thinking).thinking,
        result: { status: "cancelled", text: "(cancelled)", cost: 0, contextTokens: 0, model: agent.model, warnings: [] },
      };
    }

    const children = agent.subteamIds.map((id) => state!.agents.get(id)).filter((a): a is AgentDef => !!a);

    let subteamBlock = "";
    let childOutcomes: NodeResult[] = [];
    if (children.length) {
      for (const child of children) {
        state!.runtime[child.id].status = "thinking";
        state!.runtime[child.id].outgoing += 1;
        await emitBus("dispatched", { from: agent.id, to: child.id }, roundId, `${roundId}-${child.id}`);
        await updatePaneTitle(child.id);
      }
      updateWidget(ctx);

      childOutcomes = await Promise.all(children.map((child) => dispatchNode(child, roundId, message, toolCallId, semaphore, ctx)));

      subteamBlock = [
        "### Subteam Input",
        "Your specialists already responded below. Synthesize their input into one coherent stance — name each specialist explicitly and call out disagreements between them.",
        "",
        ...childOutcomes.map((c) => `**${c.agent.name}** (${c.result.status}):\n${c.result.text}`),
      ].join("\n\n");
    }

    const callResult = await callAgent(agent, roundId, messageId, message, toolCallId, subteamBlock, semaphore, ctx);
    if (childOutcomes.length) callResult.children = childOutcomes;

    const ownFailed = callResult.result.status === "failed" || callResult.result.status === "timeout" || callResult.result.status === "cancelled";
    if (children.length && ownFailed) {
      const usableChildren = childOutcomes.filter((c) => c.result.status === "completed" || c.result.status === "partial");
      if (usableChildren.length) {
        const fallbackText = [
          `${agent.name} synthesis ${callResult.result.status} — raw specialist input follows:`,
          ...usableChildren.map((c) => `[${c.agent.name}]: ${c.result.text}`),
        ].join("\n\n");
        callResult.result = { ...callResult.result, status: "partial", text: fallbackText };
        state!.runtime[agent.id].status = "partial";
        await updatePaneTitle(agent.id);
      }
    }

    return callResult;
  };

  const startAgentSequentially = async (agentId: string, ctx: any): Promise<boolean> => {
    if (!state) return false;
    const agent = state.agents.get(agentId);
    if (!agent) return false;
    const sessionPath = getSessionPath(agentId);
    const startRound = `startup-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
    const startMsg = `${startRound}-${agentId}`;

    const prev = startupLock;
    let release!: () => void;
    startupLock = new Promise<void>((r) => { release = r; });
    await prev;

    try {
      if (!state) return false;
      if (state.startupStatus[agentId] === "ready") return true;

      state.startupStatus[agentId] = "starting";
      state.runtime[agentId].status = "thinking";
      await updatePaneTitle(agentId);
      await tmuxLog(agentId, `[${new Date().toISOString()}] STARTUP BEGIN`);

      const desiredModel = agent.model;
      const attempts: string[] = [];
      if (desiredModel) {
        attempts.push(desiredModel);
        attempts.push(desiredModel);
      }

      let finalResult: Awaited<ReturnType<typeof runSubagent>> | null = null;
      let usedModel = desiredModel;

      for (let i = 0; i < attempts.length; i++) {
        const model = attempts[i];
        finalResult = await runSubagent(
          agent,
          startRound,
          `${startMsg}-try${i + 1}`,
          "Warm up and acknowledge readiness in exactly one word: READY",
          "Warm up and acknowledge readiness in exactly one word: READY",
          "startup",
          { sessionPath, modelOverride: model },
        );
        usedModel = finalResult.model || model;
        const ok = finalResult.status === "completed" || finalResult.status === "partial";
        markModelHealth(usedModel, ok);
        for (const warning of finalResult.warnings) ctx.ui.notify(warning, "warning");
        if (ok) break;
      }

      if (!finalResult || (finalResult.status !== "completed" && finalResult.status !== "partial")) {
        const fallback = chooseHealthyFallbackModel(desiredModel);
        if (fallback && fallback !== desiredModel) {
          finalResult = await runSubagent(
            agent,
            startRound,
            `${startMsg}-fallback`,
            "Warm up and acknowledge readiness in exactly one word: READY",
            "Warm up and acknowledge readiness in exactly one word: READY",
            "startup",
            { sessionPath, modelOverride: fallback },
          );
          usedModel = finalResult.model || fallback;
          const ok = finalResult.status === "completed" || finalResult.status === "partial";
          markModelHealth(usedModel, ok);
          for (const warning of finalResult.warnings) ctx.ui.notify(warning, "warning");
        }
      }

      const success = !!finalResult && (finalResult.status === "completed" || finalResult.status === "partial");
      primeModelContextWindow(ctx, usedModel);
      state.runtime[agentId].modelUsed = usedModel;
      state.runtime[agentId].thinkingLevelUsed = finalResult?.thinkingLevelUsed;
      state.startupStatus[agentId] = success ? "ready" : "failed";
      state.runtime[agentId].status = "idle";
      await updatePaneTitle(agentId);
      await tmuxLog(agentId, `[${new Date().toISOString()}] STARTUP ${success ? "READY" : "FAILED"}${usedModel ? ` model=${usedModel}` : ""}`);
      updateWidget(ctx);

      await sleep(startupGapMs());
      return success;
    } catch (e: any) {
      state.startupStatus[agentId] = "failed";
      state.runtime[agentId].status = "idle";
      await updatePaneTitle(agentId);
      await tmuxLog(agentId, `[${new Date().toISOString()}] STARTUP ERROR ${e?.message || String(e)}`);
      updateWidget(ctx);
      await sleep(startupGapMs());
      return false;
    } finally {
      release();
    }
  };

  const ensureSubagentReady = async (agentId: string, ctx: any): Promise<boolean> => {
    if (!state) return false;
    if (state.startupStatus[agentId] === "ready") return true;
    if (startupPromises.has(agentId)) return startupPromises.get(agentId)!;

    const p = startAgentSequentially(agentId, ctx).finally(() => {
      startupPromises.delete(agentId);
    });
    startupPromises.set(agentId, p);
    return p;
  };

  const prewarmSubagents = async (ctx: any): Promise<void> => {
    if (!state) return;
    for (const agentId of allSubagentIds()) {
      if (state.cancelRequested || state.ended) break;
      void ensureSubagentReady(agentId, ctx);
      // do not await here: startup is serialized by lock and runs in background
    }
  };

  // lifecycle
  const updateReadyWidget = (cfg: Config, team: ResolvedTeam, ctx: any) => {
    ctx.ui.setWidget("sdk-team", (_tui: any, theme: any) => {
      const { truncateToWidth } = require("@mariozechner/pi-tui");
      const memberList = team.members.map((m: any) => theme.fg("accent", m.id)).join(theme.fg("dim", " · "));
      const scoutList = team.scouts.length ? theme.fg("dim", " 🔍 ") + team.scouts.map((s: any) => theme.fg("muted", s.id)).join(theme.fg("dim", " · ")) : "";
      const lines = [
        theme.fg("accent", "━━ SDK Team Ready ━━"),
        `👥 ${theme.fg("warning", activeTeamName)}: ${memberList}${scoutList}`,
        theme.fg("muted", `⏱ ${cfg.limits.min_time_minutes}-${cfg.limits.max_time_minutes}m  💰$${cfg.limits.min_budget_usd}-$${cfg.limits.max_budget_usd}`),
        theme.fg("dim", "▸ /team  ▸ /team-begin <brief>  ▸ /team-review <pr>"),
      ];
      return { render: (width: number) => { if (width < 4) return []; return lines.map((l: string) => truncateToWidth(l, width)); }, invalidate: () => {} };
    });
  };

  pi.registerShortcut("ctrl+shift+t", {
    description: "Cycle sdk-team widget detail level",
    handler: (ctx) => {
      widgetView = widgetView === "condensed" ? "top" : widgetView === "top" ? "full" : "condensed";
      if (state) updateWidget(ctx);
      ctx.ui.notify(`sdk-team widget: ${widgetView}`, "info");
    },
  });

  pi.on("session_start", async (_event, ctx) => {
    try {
      const cfg = await loadEffectiveConfig();
      const initialTeam = getInitialTeamSelection(cfg);
      activeTeamName = initialTeam.name;
      const teamFile = await loadTeamFile(cfg, activeTeamName);
      activeTeamPreview = resolveTeam(cfg, teamFile);
      const sourceNote = initialTeam.source === "env" ? ` (${TEAM_ENV_VAR}=${activeTeamName})` : "";
      ctx.ui.notify(`sdk-team extension loaded${sourceNote}. Use /team-begin <brief-path> or /team-review <pr-number-or-url> to start.`, "info");
      updateReadyWidget(cfg, activeTeamPreview, ctx);
    } catch (e: any) {
      ctx.ui.notify(`sdk-team config error: ${e?.message || String(e)}`, "error");
    }
  });

  pi.on("input", async () => {
    return { action: "continue" };
  });

  pi.on("before_agent_start", async (event) => {
    if (!state || state.ended) return;
    const main = state.agents.get(state.team.leader.id);
    if (!main) return;

    const writeExpertise = await Promise.all(main.expertise.map(async (e) => {
      const p = expandHome(e.path);
      return `- path: ${p}\n  use-when: ${e["use-when"] ?? e.useWhen ?? ""}`;
    }));
    const readExpertiseBlocks = await Promise.all(main.readExpertise.map(async (e) => {
      const p = expandHome(e.path);
      return `- path: ${p}`;
    }));
    const expertiseBlock = [
      ...(writeExpertise.length ? ["### Your Scratch Pad (read/write)\nUpdate this after each meaningful argument with observations and your evolving mental model.\n" + writeExpertise.join("\n\n")] : []),
      ...(readExpertiseBlocks.length ? ["### Reference Pads (read-only)\nDomain knowledge from specialist agents. Read for context but do not modify these files.\n" + readExpertiseBlocks.join("\n\n")] : []),
    ].join("\n\n");
    const skillsBlock = await Promise.all(main.skills.map(async (s) => {
      const p = expandHome(s.path);
      return `- path: ${p}\n  use-when: ${s["use-when"] ?? s.useWhen ?? ""}\n\n${(await readOptional(p)) || "(file missing or empty)"}`;
    }));

    const renderedPrompt = main.body
      .replaceAll("{{EXPERTISE_BLOCK}}", expertiseBlock)
      .replaceAll("{{SKILLS_BLOCK}}", skillsBlock.join("\n\n"))
      .replaceAll("{{DELIBERATION_DIR}}", state.runDir)
      .replaceAll("{{CONVERSATION_LOG}}", state.conversationLog)
      .replaceAll("{{SESSION_ID}}", state.sessionId)
      .replaceAll("{{BRIEF_CONTENT}}", state.briefContent.replace(/`/g, "'"))
      .replaceAll("{{TEAM_MEMBERS}}", Array.from(state.agents.values()).filter((a) => !a.isScout).map((a) => a.name).join(", "))
      .replaceAll("{{SCOUTS}}", state.scoutIds.map((id) => state.agents.get(id)?.name ?? id).join(", ") || "(none)")
      .replaceAll("{{SCOUTS_BLOCK}}", buildScoutsBlock())
      .replaceAll("{{MEMO_PATH}}", state.memoPath)
      .replaceAll("{{MIN_TIME}}", String(state.config.limits.min_time_minutes))
      .replaceAll("{{MAX_TIME}}", String(state.config.limits.max_time_minutes))
      .replaceAll("{{MIN_BUDGET}}", String(state.config.limits.min_budget_usd))
      .replaceAll("{{MAX_BUDGET}}", String(state.config.limits.max_budget_usd))
      .replaceAll("{{FINDINGS_DIR}}", state.findingsDir || "")
      .replaceAll("{{AGENT_ID}}", state.team.leader.id)
      .replaceAll("{{PR_INPUT}}", state.prInput || "")
      .replaceAll("{{REPORT_PATH}}", state.reportPath || state.memoPath);

    return { systemPrompt: `${event.systemPrompt}\n\n# SDK Team Main Agent Context\n${renderedPrompt}` };
  });

  pi.on("message_end", async (event) => {
    if (!state || state.ended) return;
    const msg = event.message;
    if (msg?.role !== "assistant" || !msg.usage) return;
    const leaderId = state.team.leader.id;
    const rt = state.runtime[leaderId];
    if (!rt) return;
    if (msg.usage.cost?.total) {
      rt.cost += msg.usage.cost.total;
      state.totalCost += msg.usage.cost.total;
    }
    if (msg.usage.totalTokens) {
      rt.contextUsed = msg.usage.totalTokens;
    }
  });

  pi.on("agent_end", async (_event, ctx) => {
    if (!pendingMeetingDoneLabel) return;

    const label = pendingMeetingDoneLabel;
    pendingMeetingDoneLabel = undefined;

    const leaf = ctx.sessionManager.getLeafEntry();
    if (!leaf) return;

    pi.setLabel(leaf.id, label);
    ctx.ui.notify(`Checkpoint saved: ${label}`, "info");
  });

  pi.on("tool_call", async (event) => {
    if (!state || state.ended) return;
    if (event.toolName !== "converse" && event.toolName !== "end_deliberation") return;
    await appendJsonl(state.toolLog, {
      timestamp: new Date().toISOString(),
      agent: state.agents.get(state.team.leader.id)?.name ?? "SDK Engineer",
      tool: event.toolName,
      args: event.input ?? {},
      call_id: event.toolCallId,
    });
  });

  // commands
  pi.registerCommand("team", {
    description: "Switch team configuration for next deliberation",
    handler: async (_args, ctx) => {
      if (state && !state.ended) return ctx.ui.notify("Can't switch teams during an active deliberation. Use /team-cancel first.", "warning");
      try {
        const cfg = await loadEffectiveConfig();
        const teams = await listTeams(cfg);
        if (!teams.length) return ctx.ui.notify("No team files found in teams directory.", "error");

        const options = await Promise.all(teams.map(async (name) => {
          const tf = await loadTeamFile(cfg, name);
          const { flat } = flattenTeamMembers(tf.members);
          const topLevelCount = tf.members.length;
          const specialistCount = flat.length - topLevelCount;
          const scoutCount = tf.scouts?.length || 0;
          const isDefault = name === cfg["default-team"];
          const hasLeader = !!tf.leader;
          return `${name}  (${topLevelCount} members${specialistCount ? ` +${specialistCount} specialists` : ""}${scoutCount ? `, ${scoutCount} scouts` : ""}${isDefault ? ", default" : ""}${hasLeader ? ", custom leader" : ""})`;
        }));

        const selected = await ctx.ui.select("Select Team", options);
        if (!selected) return;

        const selectedName = selected.split(/\s+/)[0];
        const teamFile = await loadTeamFile(cfg, selectedName);
        const team = resolveTeam(cfg, teamFile);
        activeTeamName = selectedName;
        activeTeamPreview = team;

        const memberSummary = team.members.map((m: any) => {
          const specialists = team.childrenOf.get(m.id) || [];
          return `  • ${m.name} — concerns: ${m.concerns.join(", ")}${specialists.length ? ` (+${specialists.length} specialists)` : ""}`;
        }).join("\n");
        const scoutSummary = team.scouts.length ? "\nScouts:\n" + team.scouts.map((s: any) => `  🔍 ${s.name}${s.recon ? " [recon]" : ""}${s["fact-check"] ? " [fact-check]" : ""}`).join("\n") : "";
        ctx.ui.notify(`Team set: ${selectedName}\nLeader: ${team.leader.name}\nMembers:\n${memberSummary}${scoutSummary}`, "success");
        updateReadyWidget(cfg, team, ctx);
      } catch (e: any) {
        ctx.ui.notify(`Failed to load teams: ${e?.message || String(e)}`, "error");
      }
    },
  });

  pi.registerCommand("team-status", {
    description: "Show current sdk-team deliberation status",
    handler: async (_args, ctx) => {
      if (!state) return ctx.ui.notify("No sdk-team deliberation active.", "info");
      const elapsed = (Date.now() - state.startMs) / 60000;
      ctx.ui.notify(`Session ${state.sessionId} | elapsed ${elapsed.toFixed(1)}m | cost $${state.totalCost.toFixed(4)} | ended=${state.ended}`, "info");
      updateWidget(ctx);
    },
  });

  pi.registerCommand("team-note", {
    description: "Append a user note to the current run",
    handler: async (args, ctx) => {
      if (!state || state.ended) return ctx.ui.notify("No active run.", "warning");
      const note = (args || "").trim() || (await ctx.ui.input("team-note", "Note", "Text"))?.trim() || "";
      if (!note) return;
      await emitBus("user_message", { from: "user", payload: note });
      await appendJsonl(state.conversationLog, { type: "message", from: "User", to: "SDK Engineer", message: note, timestamp: new Date().toISOString() });
      ctx.ui.notify("Note added to run context.", "success");
    },
  });

  pi.registerCommand("team-ask", {
    description: "Ask SDK Engineer a question during or after a run",
    handler: async (args, _ctx) => {
      const q = (args || "").trim();
      if (!q) return;
      if (state) await emitBus("user_message", { from: "user", payload: q });
      pi.sendUserMessage(`User steering question:\n${q}`);
    },
  });

  pi.registerCommand("team-report", {
    description: "Ask SDK Engineer to write an additional report to a path",
    handler: async (args, _ctx) => {
      const p = (args || "").trim();
      if (!p) return;
      if (state) await emitBus("user_command", { command: "team-report", path: p });
      pi.sendUserMessage(`Write an additional markdown report to this path: ${p}. Keep it concise and actionable.`);
    },
  });

  pi.registerCommand("interactive-review-walkthrough", {
    description: "Walk through review findings interactively and record decisions in the review file",
    handler: async () => {
      pi.sendUserMessage(
        "Walk me through findings interactively, one by one. In the produced review.md or reviewN.md, write down further details we discover while going through them interactively. Also write down when something is discarded or ignored: keep the item in review.md, but add a note explaining why it is ignored, discarded, or irrelevant.",
      );
    },
  });

  pi.registerCommand("team-wrap-now", {
    description: "Force wrap round and finalization",
    handler: async (_args, _ctx) => {
      if (!state || state.ended) return;
      state.wrapNowRequested = true;
      state.wrapRequired = true;
      await emitBus("user_interrupt", { reason: "wrap_now" });
      pi.sendUserMessage("Enter wrap-up mode now. Ask team for compact finals (stance, top risk, non-negotiable, one next action), then call end_deliberation.");
    },
  });

  pi.registerCommand("team-set-time-budget", {
    description: "Override max_time_minutes for the current pi session (applies to active or next deliberation)",
    handler: async (args, ctx) => {
      const raw = (args || "").trim() || (await ctx.ui.input("team-set-time-budget", "Max time (minutes)", "e.g. 60"))?.trim() || "";
      const n = Number(raw);
      if (!Number.isFinite(n) || n <= 0) return ctx.ui.notify(`Invalid minutes: ${raw}`, "error");
      if (state && !state.ended) {
        const limits = state.config.limits;
        if (n <= limits.min_time_minutes) return ctx.ui.notify(`max_time (${n}m) must be greater than min_time (${limits.min_time_minutes}m).`, "error");
        limits.max_time_minutes = n;
        const elapsed = (Date.now() - state.startMs) / 60000;
        state.wrapRequired = state.wrapNowRequested || elapsed >= limits.max_time_minutes || state.totalCost >= limits.max_budget_usd;
        updateWidget(ctx);
        ctx.ui.notify(`max_time_minutes set to ${n}m for active run.`, "success");
        return;
      }
      try {
        const baseCfg = await loadConfig();
        if (n <= baseCfg.limits.min_time_minutes) return ctx.ui.notify(`max_time (${n}m) must be greater than min_time (${baseCfg.limits.min_time_minutes}m).`, "error");
        pendingMaxTimeMinutes = n;
        if (activeTeamPreview) {
          const cfg = await loadEffectiveConfig();
          updateReadyWidget(cfg, activeTeamPreview, ctx);
        }
        ctx.ui.notify(`max_time_minutes override set to ${n}m — applies to next /team-begin or /team-review (pi session only).`, "success");
      } catch (e: any) {
        ctx.ui.notify(`Failed to set time budget: ${e?.message || String(e)}`, "error");
      }
    },
  });

  pi.registerCommand("team-set-cost-budget", {
    description: "Override max_budget_usd for the current pi session (applies to active or next deliberation)",
    handler: async (args, ctx) => {
      const raw = (args || "").trim() || (await ctx.ui.input("team-set-cost-budget", "Max budget (USD)", "e.g. 15"))?.trim() || "";
      const n = Number(raw);
      if (!Number.isFinite(n) || n <= 0) return ctx.ui.notify(`Invalid budget: ${raw}`, "error");
      if (state && !state.ended) {
        const limits = state.config.limits;
        if (n <= limits.min_budget_usd) return ctx.ui.notify(`max_budget ($${n}) must be greater than min_budget ($${limits.min_budget_usd}).`, "error");
        limits.max_budget_usd = n;
        const elapsed = (Date.now() - state.startMs) / 60000;
        state.wrapRequired = state.wrapNowRequested || elapsed >= limits.max_time_minutes || state.totalCost >= limits.max_budget_usd;
        updateWidget(ctx);
        ctx.ui.notify(`max_budget_usd set to $${n.toFixed(2)} for active run.`, "success");
        return;
      }
      try {
        const baseCfg = await loadConfig();
        if (n <= baseCfg.limits.min_budget_usd) return ctx.ui.notify(`max_budget ($${n}) must be greater than min_budget ($${baseCfg.limits.min_budget_usd}).`, "error");
        pendingMaxBudgetUsd = n;
        if (activeTeamPreview) {
          const cfg = await loadEffectiveConfig();
          updateReadyWidget(cfg, activeTeamPreview, ctx);
        }
        ctx.ui.notify(`max_budget_usd override set to $${n.toFixed(2)} — applies to next /team-begin or /team-review (pi session only).`, "success");
      } catch (e: any) {
        ctx.ui.notify(`Failed to set cost budget: ${e?.message || String(e)}`, "error");
      }
    },
  });

  pi.registerCommand("team-cancel", {
    description: "Gracefully cancel current run",
    handler: async (_args, ctx) => {
      if (!state || state.ended) return ctx.ui.notify("No active run.", "warning");
      await gracefulCancel(ctx, "manual_abort");
    },
  });

  pi.registerCommand("team-abort", {
    description: "Alias for /team-cancel",
    handler: async (_args, ctx) => {
      if (!state || state.ended) return ctx.ui.notify("No active run.", "warning");
      await gracefulCancel(ctx, "manual_abort");
    },
  });

  pi.registerCommand("team-panes-close", {
    description: "Close all sdk-team tmux panes",
    handler: async (_args, ctx) => {
      if (!state) return ctx.ui.notify("No sdk-team state.", "warning");
      let closed = 0;
      for (const [agentId, target] of Object.entries(state.tmuxWindows)) {
        try {
          const r = await pi.exec("tmux", ["kill-pane", "-t", target]);
          if (r.code === 0) closed++;
        } catch {}
      }
      state.tmuxWindows = {};
      ctx.ui.notify(`Closed ${closed} agent pane(s).`, "success");
    },
  });

  pi.registerCommand("team-begin", {
    description: "Start SDK team deliberation with a brief file path",
    handler: async (args, ctx) => {
      if (state && !state.ended) return ctx.ui.notify("A deliberation is already active.", "warning");

      const cfg = await loadEffectiveConfig();
      const root = expandHome(cfg.paths.root);
      const briefsDir = toAbs(root, cfg.paths.briefs_dir);
      const memosDir = toAbs(root, cfg.paths.memos_dir);
      const deliberationsDir = toAbs(root, cfg.paths.deliberations_dir);
      await Promise.all([ensureDir(briefsDir), ensureDir(memosDir), ensureDir(deliberationsDir)]);

      let srcBrief = (args || "").trim();
      if (!srcBrief) srcBrief = (await ctx.ui.input("team-begin", "Brief path", "Path to markdown brief"))?.trim() ?? "";
      if (!srcBrief) return ctx.ui.notify("No brief path provided.", "error");

      const absSrcBrief = path.resolve(expandHome(srcBrief));
      if (!fs.existsSync(absSrcBrief)) return ctx.ui.notify(`Brief not found: ${absSrcBrief}`, "error");

      const sourceName = path.basename(absSrcBrief);
      const copiedBriefPath = path.join(briefsDir, `${datePrefix()}-${sourceName}`);
      await fsp.copyFile(absSrcBrief, copiedBriefPath);

      const copiedBriefContent = await fsp.readFile(copiedBriefPath, "utf8");
      const missing = requiredHeadingsPresent(copiedBriefContent, cfg.brief.required_headings);
      if (missing.length) return ctx.ui.notify(`Brief missing headings: ${missing.join(", ")}`, "error");
      const resolvedTopicContext = buildResolvedTopicContextBlock(absSrcBrief, copiedBriefContent);
      const briefContent = resolvedTopicContext.briefContent;
      for (const warning of resolvedTopicContext.warnings) ctx.ui.notify(warning, "warning");

      const briefSlug = slugify(sourceName);
      const runName = `${runDirDate()}-${briefSlug}-${Math.random().toString(36).slice(2, 8)}`;
      const runDir = path.join(deliberationsDir, runName);
      await ensureDir(runDir);

      const conversationLog = path.join(runDir, "conversation.jsonl");
      const toolLog = path.join(runDir, "tool_use.jsonl");
      const busLog = path.join(runDir, "bus.jsonl");
      await Promise.all([fsp.writeFile(conversationLog, "", "utf8"), fsp.writeFile(toolLog, "", "utf8"), fsp.writeFile(busLog, "", "utf8")]);

      const sessionId = randomUUID();
      const teamFile = await loadTeamFile(cfg, activeTeamName);
      const team = resolveTeam(cfg, teamFile);
      const agents = await loadAgents(cfg, team);
      const memoPath = path.join(memosDir, `${datePrefix()}-${briefSlug}-${Math.random().toString(36).slice(2, 8)}-memo.md`);
      const memoCopyPath = process.env[MEMO_COPY_TARGET_ENV_VAR]?.trim() || undefined;

      const runtime: Record<string, AgentRuntime> = {};
      for (const m of allParticipantConfigs(team)) runtime[m.id] = { cost: 0, outgoing: 0, status: m.id === team.leader.id ? "thinking" : "idle" };

      startupPromises.clear();
      startupLock = Promise.resolve();

      state = {
        sessionId,
        startMs: Date.now(),
        briefPath: copiedBriefPath,
        briefContent,
        memoPath,
        memoCopyPath,
        runDir,
        conversationLog,
        toolLog,
        busLog,
        config: cfg,
        team,
        agents,
        runtime,
        totalCost: 0,
        ended: false,
        wrapRequired: false,
        activeRoundNumber: 0,
        cancelRequested: false,
        wrapNowRequested: false,
        activeProcs: new Set(),
        tmuxEnabled: cfg.control?.tmux !== false,
        tmuxWindows: {},
        agentLogsDir: "",
        tmuxLogFiles: {},
        workerSessionsDir: "",
        workerSessions: {},
        modelHealth: {},
        modelContextWindows: {},
        startupStatus: {},
        scoutIds: team.scouts.map((s) => s.id),
      };

      // Create per-agent log files
      const agentLogsDir = path.join(runDir, "agents");
      await ensureDir(agentLogsDir);
      const tmuxLogFiles: Record<string, string> = {};
      for (const m of [...team.allMembers, ...team.scouts]) {
        const logFile = path.join(agentLogsDir, `${m.id}.log`);
        await fsp.writeFile(logFile, `=== ${m.id} agent log ===\n`, "utf8");
        tmuxLogFiles[m.id] = logFile;
      }

      state.agentLogsDir = agentLogsDir;
      state.tmuxLogFiles = tmuxLogFiles;

      const workerSessionsDir = path.join(runDir, "worker-sessions");
      await ensureDir(workerSessionsDir);
      state.workerSessionsDir = workerSessionsDir;
      for (const p of allParticipantConfigs(team)) {
        state.workerSessions[p.id] = path.join(workerSessionsDir, `${p.id}.jsonl`);
        state.startupStatus[p.id] = p.id === team.leader.id ? "ready" : "pending";
        const modelRef = state.agents.get(p.id)?.model;
        if (modelRef) primeModelContextWindow(ctx, modelRef);
      }

      // Capture pi's tmux session:window NOW before anything changes focus
      if (state.tmuxEnabled && (await checkTmux())) {
        await capturePiPane();
        if (piPaneId) {
          const r = await pi.exec("tmux", ["display-message", "-t", piPaneId, "-p", "#{session_name}:#{window_index}"]);
          if (r.code === 0 && r.stdout.trim()) state.tmuxSession = r.stdout.trim();
        }
        // Reset for new run
        firstAgentPaneTarget = null;
      }

      await appendJsonl(conversationLog, { type: "meeting_start", session_id: sessionId, timestamp: new Date().toISOString(), brief: copiedBriefPath });
      await emitBus("user_command", { command: "team-begin", brief: copiedBriefPath });

      updateWidget(ctx);
      ctx.ui.notify(`Deliberation started: ${runName}`, "success");

      if (cfg.control?.prewarm_at_begin !== false) {
        void prewarmSubagents(ctx);
      }

      const scoutNames = team.scouts.map((s) => s.name);
      const scoutBlock = scoutNames.length
        ? [
            "",
            `Scouts available: ${scoutNames.join(", ")}`,
            "Use converse(to='scouts', message) to dispatch all scouts for recon before round 1.",
            "Scouts gather raw facts — codebase scanning, prior art, schema lookups. They are NOT included in to='team'.",
            "You can also address individual scouts by id for targeted fact-checking between rounds.",
          ].join("\n")
        : "";

      pi.sendUserMessage([
        "You are now running the SDK Team deliberation.",
        `Session ID: ${sessionId}`,
        `Brief path: ${copiedBriefPath}`,
        `Memo path: ${memoPath}`,
        ...(memoCopyPath ? [`Additional memo copy path: ${memoCopyPath}`] : []),
        `Bus log: ${busLog}`,
        "Use converse(to, message) to engage board members.",
        "Use to='team' to address all members, to='scouts' to address all scouts, or specific agent ids.",
        scoutBlock,
        `Constraints: min_time=${cfg.limits.min_time_minutes}m max_time=${cfg.limits.max_time_minutes}m min_budget=$${cfg.limits.min_budget_usd} max_budget=$${cfg.limits.max_budget_usd}`,
        `When done, call end_deliberation(memo_markdown, end_reason). The memo MUST use these exact ## headings: ${cfg.memo.required_headings.map((h) => `"## ${h}"`).join(", ")}.`,
        "Brief content follows:\n\n" + briefContent,
      ].filter(Boolean).join("\n"));
    },
  });

  pi.registerCommand("team-review", {
    description: "Start PR review with the pr-review team by default. Use --team <name> for another review team.",
    handler: async (args, ctx) => {
      if (state && !state.ended) return ctx.ui.notify("A deliberation is already active.", "warning");

      const parsedArgs = parseTeamReviewArgs(args || "");
      const prTeamName = parsedArgs.teamName;
      let prInput = parsedArgs.prInput;
      if (!prInput) prInput = (await ctx.ui.input("team-review", "PR", "PR number or GitHub URL"))?.trim() ?? "";
      if (!prInput) return ctx.ui.notify("No PR number or URL provided.", "error");

      const cfg = await loadEffectiveConfig();
      const root = expandHome(cfg.paths.root);
      const memosDir = toAbs(root, cfg.paths.memos_dir);
      const deliberationsDir = toAbs(root, cfg.paths.deliberations_dir);
      await Promise.all([ensureDir(memosDir), ensureDir(deliberationsDir)]);

      // Default to pr-review, but allow critical-review runs to opt into another PR review team.
      const teamFile = await loadTeamFile(cfg, prTeamName);
      const prCfg = { ...cfg, templates: { ...cfg.templates, leader: "templates/pr-review-leader.md", member: "templates/pr-review-member.md" } };
      const team = resolveTeam(prCfg, teamFile);
      const agents = await loadAgents(prCfg, team);

      // Extract PR number for naming
      const prNumber = prInput.replace(/.*\/pull\/(\d+).*/, "$1").replace(/[^0-9]/g, "") || "pr";
      const reviewSlug = slugify(prTeamName);
      const runName = `${runDirDate()}-${reviewSlug}-${prNumber}-${Math.random().toString(36).slice(2, 8)}`;
      const runDir = path.join(deliberationsDir, runName);
      await ensureDir(runDir);

      // Create findings directory
      const findingsDir = path.join(runDir, "findings");
      await ensureDir(findingsDir);

      const conversationLog = path.join(runDir, "conversation.jsonl");
      const toolLog = path.join(runDir, "tool_use.jsonl");
      const busLog = path.join(runDir, "bus.jsonl");
      await Promise.all([fsp.writeFile(conversationLog, "", "utf8"), fsp.writeFile(toolLog, "", "utf8"), fsp.writeFile(busLog, "", "utf8")]);

      const sessionId = randomUUID();
      const reportPath = path.join(memosDir, `${datePrefix()}-${reviewSlug}-${prNumber}-${Math.random().toString(36).slice(2, 8)}-report.md`);
      const memoCopyPath = process.env[MEMO_COPY_TARGET_ENV_VAR]?.trim() || undefined;

      const runtime: Record<string, AgentRuntime> = {};
      for (const m of allParticipantConfigs(team)) runtime[m.id] = { cost: 0, outgoing: 0, status: m.id === team.leader.id ? "thinking" : "idle" };

      startupPromises.clear();
      startupLock = Promise.resolve();

      state = {
        sessionId,
        startMs: Date.now(),
        briefPath: "",
        briefContent: "",
        memoPath: reportPath,
        memoCopyPath,
        runDir,
        conversationLog,
        toolLog,
        busLog,
        config: cfg,
        team,
        agents,
        runtime,
        totalCost: 0,
        ended: false,
        wrapRequired: false,
        activeRoundNumber: 0,
        cancelRequested: false,
        wrapNowRequested: false,
        activeProcs: new Set(),
        tmuxEnabled: cfg.control?.tmux !== false,
        tmuxWindows: {},
        agentLogsDir: "",
        tmuxLogFiles: {},
        workerSessionsDir: "",
        workerSessions: {},
        modelHealth: {},
        modelContextWindows: {},
        startupStatus: {},
        scoutIds: team.scouts.map((s) => s.id),
        // PR review fields
        isPrReview: true,
        findingsDir,
        prInput,
        reportPath,
      };

      // Create per-agent log files
      const agentLogsDir = path.join(runDir, "agents");
      await ensureDir(agentLogsDir);
      const tmuxLogFiles: Record<string, string> = {};
      for (const m of [...team.allMembers, ...team.scouts]) {
        const logFile = path.join(agentLogsDir, `${m.id}.log`);
        await fsp.writeFile(logFile, `=== ${m.id} agent log ===\n`, "utf8");
        tmuxLogFiles[m.id] = logFile;
      }
      state.agentLogsDir = agentLogsDir;
      state.tmuxLogFiles = tmuxLogFiles;

      const workerSessionsDir = path.join(runDir, "worker-sessions");
      await ensureDir(workerSessionsDir);
      state.workerSessionsDir = workerSessionsDir;
      for (const p of allParticipantConfigs(team)) {
        state.workerSessions[p.id] = path.join(workerSessionsDir, `${p.id}.jsonl`);
        state.startupStatus[p.id] = p.id === team.leader.id ? "ready" : "pending";
        const modelRef = state.agents.get(p.id)?.model;
        if (modelRef) primeModelContextWindow(ctx, modelRef);
      }

      // Capture pi's tmux session
      if (state.tmuxEnabled && (await checkTmux())) {
        await capturePiPane();
        if (piPaneId) {
          const r = await pi.exec("tmux", ["display-message", "-t", piPaneId, "-p", "#{session_name}:#{window_index}"]);
          if (r.code === 0 && r.stdout.trim()) state.tmuxSession = r.stdout.trim();
        }
        firstAgentPaneTarget = null;
      }

      await appendJsonl(conversationLog, { type: "meeting_start", session_id: sessionId, timestamp: new Date().toISOString(), pr_input: prInput, team: prTeamName });
      await emitBus("user_command", { command: "team-review", pr_input: prInput, team: prTeamName });

      activeTeamName = prTeamName;
      activeTeamPreview = team;

      updateWidget(ctx);
      ctx.ui.notify(`PR review started: ${runName}`, "success");

      if (cfg.control?.prewarm_at_begin !== false) {
        void prewarmSubagents(ctx);
      }

      const scoutNames = team.scouts.map((s) => s.name);
      const scoutBlock = scoutNames.length
        ? [
            "",
            `Scouts available: ${scoutNames.join(", ")}.`,
            "Dispatch scouts FIRST with converse(to='scouts', message) before touching the PR yourself.",
            "Scouts resolve the PR stack and file list so agents don't duplicate that work.",
            "Use the scout output in your Phase 1 dispatch message to the review team.",
          ].join("\n")
        : "";

      pi.sendUserMessage([
        "You are now running a PR Review for the Sentry Java SDK.",
        `Session ID: ${sessionId}`,
        `PR: ${prInput}`,
        `Team: ${prTeamName}`,
        `Report path: ${reportPath}`,
        ...(memoCopyPath ? [`Additional report copy path: ${memoCopyPath}`] : []),
        `Findings directory: ${findingsDir}`,
        `Run directory: ${runDir}`,
        `Bus log: ${busLog}`,
        "",
        "Use converse(to, message) to engage review team members.",
        "Follow the phased review workflow defined in your system prompt.",
        scoutBlock,
        `Constraints: min_time=${cfg.limits.min_time_minutes}m max_time=${cfg.limits.max_time_minutes}m min_budget=$${cfg.limits.min_budget_usd} max_budget=$${cfg.limits.max_budget_usd}`,
        `When done, call end_deliberation(memo_markdown, end_reason) to write the final report.`,
      ].filter(Boolean).join("\n"));
    },
  });

  // tools
  pi.registerTool({
    name: "converse",
    label: "Converse",
    description: "Talk to one or more sdk-team agents. Use 'team' to address all members, 'scouts' to address all scouts, or specific agent ids/names.",
    parameters: Type.Object({ to: Type.Union([Type.String(), Type.Array(Type.String())]), message: Type.String() }),
    renderCall(args, theme, context) {
      const { truncateToWidth } = require("@mariozechner/pi-tui");
      const to = typeof args.to === "string" ? args.to : (args.to as string[]).join(", ");
      const preview = (args.message as string || "").slice(0, 120).replace(/\n/g, " ");
      const header = theme.fg("accent", `converse → ${to}`);
      const body = theme.fg("muted", preview + ((args.message as string || "").length > 120 ? "…" : ""));
      const width = context?.width ?? 80;
      return {
        render: (w: number) => {
          const uw = w || width;
          if (uw < 4) return [];
          return [truncateToWidth(header, uw), truncateToWidth(body, uw)];
        },
        invalidate: () => {},
      };
    },
    async execute(toolCallId, params, _signal, _onUpdate, ctx) {
      if (!state || state.ended) throw new Error("No active deliberation.");

      const sender = state.agents.get(state.team.leader.id)?.name ?? "SDK Engineer";
      const toRaw = params.to as string | string[];
      const message = params.message;
      const targets = typeof toRaw === "string"
        ? (toRaw === "team" || toRaw === "all")
          ? state.team.members.map((m) => m.id)
          : toRaw === "scouts"
            ? state.scoutIds
            : toRaw.includes(",") 
              ? toRaw.split(",").map((s) => s.trim()).filter(Boolean)
              : [toRaw]
        : toRaw;

      const roundId = `round-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
      state.activeRoundId = roundId;
      state.activeRoundNumber = (state.activeRoundNumber || 0) + 1;
      await emitBus("queued", { from: sender, to: toRaw, payload: message }, roundId);
      await appendJsonl(state.conversationLog, { type: "message", from: sender, to: typeof toRaw === "string" ? toRaw : toRaw.join(","), message, timestamp: new Date().toISOString() });

      // Increment leader outgoing count
      const leaderId = state.team.leader.id;
      if (state.runtime[leaderId]) state.runtime[leaderId].outgoing += 1;

      const responses: Array<{ from: string; status: string; message: string; cost: number }> = [];
      const responseTrees: Array<{ id: string; name: string; status: string; message: string; cost: number; children: any[] }> = [];
      const serializeNodeResult = (node: NodeResult): { id: string; name: string; status: string; message: string; cost: number; children: any[] } => ({
        id: node.id,
        name: node.agent.name,
        status: node.result.status,
        message: node.result.text,
        cost: node.result.cost,
        children: (node.children || []).map(serializeNodeResult),
      });

      // Build a name→id lookup so agents can be addressed by name or id
      const nameToId = new Map<string, string>();
      for (const [id, agent] of state.agents) {
        nameToId.set(id, id);
        nameToId.set(agent.name, id);
        nameToId.set(agent.name.toLowerCase(), id);
      }

      // Dispatch all agents in parallel
      const agentJobs = targets
        .map((t) => { const resolvedId = nameToId.get(t) ?? nameToId.get(t.toLowerCase()); return resolvedId ? { id: resolvedId, agent: state!.agents.get(resolvedId)! } : null; })
        .filter((j): j is { id: string; agent: AgentDef } => j !== null && !!j.agent);

      for (const job of agentJobs) {
        const messageId = `${roundId}-${job.id}`;
        await emitBus("dispatched", { from: sender, to: job.id }, roundId, messageId);
        state.runtime[job.id].status = "thinking";
        state.runtime[job.id].outgoing += 1;
        await updatePaneTitle(job.id);
      }
      updateWidget(ctx);

      const maxParallel = state.config.control?.max_parallel ?? 4;
      const semaphore = createSemaphore(maxParallel);

      // Refresh widget periodically while subagents are running
      const widgetTimer = setInterval(() => updateWidget(ctx), 2000);

      const settled = await Promise.allSettled(
        agentJobs.map((job) => dispatchNode(job.agent, roundId, message, toolCallId, semaphore, ctx)),
      );

      clearInterval(widgetTimer);

      for (let i = 0; i < settled.length; i++) {
        const outcome = settled[i];
        if (outcome.status === "rejected") {
          const job = agentJobs[i];
          const errMsg = outcome.reason?.message || String(outcome.reason);
          const messageId = `${roundId}-${job.id}`;
          await emitBus("agent_failed", { agent_id: job.id, payload: errMsg }, roundId, messageId);
          await tmuxLog(job.id, `[${new Date().toISOString()}] ERROR ${errMsg}`);
          const configured = extractConfiguredThinking(job.agent.model, job.agent.thinking);
          primeModelContextWindow(ctx, configured.model || job.agent.model);
          state.runtime[job.id].status = "failed";
          state.runtime[job.id].modelUsed = configured.model || job.agent.model;
          state.runtime[job.id].thinkingLevelUsed = configured.thinking;
          markModelHealth(job.agent.model, false);
          await updatePaneTitle(job.id);
          responses.push({ from: job.agent.name, status: "failed", message: `(error: ${errMsg})`, cost: 0 });
          responseTrees.push({ id: job.id, name: job.agent.name, status: "failed", message: `(error: ${errMsg})`, cost: 0, children: [] });
          continue;
        }
        const { id, agent, result, usedModel, usedThinking } = outcome.value;
        const messageId = `${roundId}-${id}`;

        // Status, cost, outgoing, and contextUsed are already updated incrementally
        // (status on agent completion, cost/context on each message_end, outgoing at dispatch).
        // Just update pane title for final state.
        primeModelContextWindow(ctx, usedModel);
        state.runtime[id].modelUsed = usedModel;
        state.runtime[id].thinkingLevelUsed = usedThinking;
        await updatePaneTitle(id);

        responses.push({ from: agent.name, status: result.status, message: result.text, cost: result.cost });
        responseTrees.push(serializeNodeResult(outcome.value));

        if (result.status === "completed" || result.status === "partial") {
          await emitBus("agent_response", { agent_id: id, payload: result.text, cost_delta: result.cost, context_tokens: result.contextTokens, model: usedModel }, roundId, messageId);
          await appendJsonl(state.conversationLog, { type: "message", from: agent.name, to: "team", message: result.text, timestamp: new Date().toISOString() });
        } else if (result.status === "timeout") {
          await emitBus("timeout", { agent_id: id, payload: result.text, model: usedModel }, roundId, messageId);
          if (result.text && result.text !== "(timed out)") {
            await appendJsonl(state.conversationLog, { type: "message", from: agent.name, to: "team", message: result.text, preliminary: true, timestamp: new Date().toISOString() });
          }
        } else {
          await emitBus("agent_failed", { agent_id: id, payload: result.text, model: usedModel }, roundId, messageId);
        }
      }

      const elapsedCheck = (Date.now() - state.startMs) / 60000;
      const limitsCheck = state.config.limits;
      state.wrapRequired = state.wrapNowRequested || elapsedCheck >= limitsCheck.max_time_minutes || state.totalCost >= limitsCheck.max_budget_usd;
      updateWidget(ctx);

      await emitBus("completed", { round_id: roundId, responses: responses.length }, roundId);
      state.activeRoundId = undefined;

      const elapsed = (Date.now() - state.startMs) / 60000;
      const limits = state.config.limits;

      const toLabel = typeof toRaw === "string" ? toRaw : toRaw.join(", ");
      const header = [
        `## Converse Round ${roundId}`,
        `**From:** ${sender}`,
        `**To:** ${toLabel}`,
        "",
        "### Outgoing Message",
        message,
      ].join("\n");

      const responseBlocks = responseTrees.length
        ? responseTrees
            .map((r) => {
              const childNote = r.children.length ? `\n\n_Considered ${r.children.length} specialist${r.children.length === 1 ? "" : "s"}._` : "";
              return [
                `### ${r.name} -> all (${r.status})`,
                r.message || "(no content)",
                childNote,
                `*Cost:* $${r.cost.toFixed(4)}`,
              ].filter(Boolean).join("\n");
            })
            .join("\n\n")
        : "### No responses\n(no agent returned a response)";

      const footer = [
        "",
        "### Constraint State",
        `- elapsed: ${elapsed.toFixed(2)} min`,
        `- total cost: $${state.totalCost.toFixed(4)}`,
        `- wrap required: ${state.wrapRequired ? "yes" : "no"}`,
      ].join("\n");

      return {
        content: [{ type: "text", text: `${header}\n\n${responseBlocks}${footer}` }],
        details: {
          round_id: roundId,
          round_number: state.activeRoundNumber,
          from: sender,
          to: toRaw,
          message,
          responses,
          response_trees: responseTrees,
          constraints: {
            elapsed_minutes: Number(elapsed.toFixed(2)),
            total_cost: Number(state.totalCost.toFixed(4)),
            min_time: limits.min_time_minutes,
            max_time: limits.max_time_minutes,
            min_budget: limits.min_budget_usd,
            max_budget: limits.max_budget_usd,
            wrap_required: state.wrapRequired,
          },
        },
      };
    },
    renderResult(result, { expanded, isPartial }, theme, context) {
      const { truncateToWidth } = require("@mariozechner/pi-tui");
      const width = context?.width ?? 100;
      if (isPartial) {
        return { render: (w: number) => [truncateToWidth(theme.fg("warning", "sdk-team round in progress…"), w || width)], invalidate: () => {} };
      }

      const details = result.details as any;
      const trees = details?.response_trees || [];
      const statusIcon = (s: string) => s === "completed" ? "✅" : s === "partial" ? "⚠️" : s === "timeout" ? "⏱" : s === "failed" ? "❌" : s === "cancelled" ? "🛑" : "•";
      const statusColor = (s: string) => s === "completed" ? "success" : s === "partial" || s === "timeout" ? "warning" : s === "failed" || s === "cancelled" ? "error" : "muted";
      const oneLine = (text: string, max = 220) => (text || "(no content)").replace(/\s+/g, " ").trim().slice(0, max) + ((text || "").replace(/\s+/g, " ").trim().length > max ? "…" : "");
      const blockText = (text: string, max = 1400) => {
        const trimmed = (text || "(no content)").trim();
        return trimmed.length > max ? `${trimmed.slice(0, max)}…` : trimmed;
      };
      const renderNode = (node: any, prefix = ""): string[] => {
        const childNote = node.children?.length ? theme.fg("dim", ` · ${node.children.length} specialist${node.children.length === 1 ? "" : "s"}`) : "";
        const line = `${theme.fg("dim", prefix)}${theme.fg(statusColor(node.status), statusIcon(node.status))} ${theme.fg(statusColor(node.status), node.name)}${childNote} ${theme.fg("dim", `$${Number(node.cost || 0).toFixed(4)}`)}`;
        const rows = [line];
        if (expanded) {
          rows.push(...blockText(node.message).split("\n").map((l: string) => `${theme.fg("dim", `${prefix}  │ `)}${l}`));
          for (const child of node.children || []) rows.push(...renderNode(child, `${prefix}  `));
        } else {
          rows.push(`${theme.fg("dim", `${prefix}  └ `)}${oneLine(node.message)}`);
        }
        return rows;
      };

      const toLabel = Array.isArray(details?.to) ? details.to.join(", ") : details?.to;
      const header = theme.fg("accent", `Converse Round ${details?.round_number ? `r${details.round_number}` : details?.round_id || ""}`) + theme.fg("dim", ` · ${details?.from || "SDK Engineer"} → ${toLabel || "team"}`);
      const hint = expanded ? theme.fg("dim", "ctrl+o: collapse specialist details") : theme.fg("dim", "ctrl+o: expand specialist details");
      const promptLine = `${theme.fg("dim", "→ ")}${oneLine(details?.message || "", 260)}`;
      const lines = [header + " " + hint, promptLine, ...trees.flatMap((t: any) => renderNode(t))];

      return {
        render: (w: number) => {
          const maxWidth = w || width;
          if (maxWidth < 4) return [];
          return lines.map((l: string) => truncateToWidth(l, maxWidth));
        },
        invalidate: () => {},
      };
    },
  });

  pi.registerTool({
    name: "end_deliberation",
    label: "End Deliberation",
    description: "Finalize deliberation and write memo. The memo_markdown MUST contain these exact ## headings: Ranked Recommendations, Team Member Stances, Dissent & Tensions, Trade-offs Table, Next Actions, Deliberation Summary. The tool will reject the memo if any are missing.",
    parameters: Type.Object({ memo_markdown: Type.String({ description: "Full memo markdown. MUST include ## Ranked Recommendations, ## Team Member Stances, ## Dissent & Tensions, ## Trade-offs Table, ## Next Actions, ## Deliberation Summary" }), end_reason: Type.Optional(Type.String()) }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      if (!state || state.ended) throw new Error("No active deliberation.");
      const elapsed = (Date.now() - state.startMs) / 60000;
      const limits = state.config.limits;
      const minReached = elapsed >= limits.min_time_minutes && state.totalCost >= limits.min_budget_usd;
      const maxReached = elapsed >= limits.max_time_minutes || state.totalCost >= limits.max_budget_usd || state.wrapNowRequested;

      if (!minReached && !maxReached) {
        return {
          content: [{ type: "text", text: `Cannot end yet. Need mins first: time ${elapsed.toFixed(1)}/${limits.min_time_minutes}m, budget $${state.totalCost.toFixed(4)}/$${limits.min_budget_usd}.` }],
          details: { blocked: true },
        };
      }

      // Validate required headings — reject if missing (skip for PR reviews)
      const missingHeadings = state.isPrReview ? [] : requiredHeadingsPresent(params.memo_markdown, state.config.memo.required_headings);
      if (missingHeadings.length > 0) {
        return {
          content: [{ type: "text", text: `Memo rejected — missing required headings: ${missingHeadings.map((h) => `"## ${h}"`).join(", ")}. Rewrite your memo to include all required sections and call end_deliberation again.` }],
          details: { blocked: true, missing_headings: missingHeadings },
        };
      }

      const memoContent = ensureMemoSections(params.memo_markdown, state.config.memo.required_headings);
      await fsp.writeFile(state.memoPath, memoContent, "utf8");
      if (state.memoCopyPath) {
        await ensureDir(path.dirname(state.memoCopyPath));
        await fsp.writeFile(state.memoCopyPath, memoContent, "utf8");
      }
      const reason = params.end_reason || (state.totalCost >= limits.max_budget_usd ? "max_budget" : elapsed >= limits.max_time_minutes ? "max_time" : state.wrapNowRequested ? "wrap_now" : "manual");

      await appendJsonl(state.conversationLog, {
        type: "meeting_end",
        timestamp: new Date().toISOString(),
        elapsed_minutes: Number(elapsed.toFixed(2)),
        total_cost: Number(state.totalCost.toFixed(4)),
        end_reason: reason,
      });
      await emitBus("completed", { end_reason: reason });
      pendingMeetingDoneLabel = `meeting done ${state.sessionId}`;

      for (const m of allParticipantConfigs(state.team)) {
        state.runtime[m.id].status = "done";
        await updatePaneTitle(m.id);
      }
      state.ended = true;
      updateWidget(ctx);
      ctx.ui.notify(`Deliberation ended (${reason}).`, "success");

      const copyText = state.memoCopyPath ? ` Additional copy written to ${state.memoCopyPath}.` : "";
      return { content: [{ type: "text", text: `Deliberation ended. Memo written to ${state.memoPath}.${copyText}` }], details: { memo_path: state.memoPath, memo_copy_path: state.memoCopyPath, end_reason: reason } };
    },
  });
}
