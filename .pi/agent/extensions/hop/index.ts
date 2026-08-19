import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@mariozechner/pi-coding-agent";
import { Type } from "@sinclair/typebox";
import { Container, Input, Key, matchesKey, Text, truncateToWidth } from "@mariozechner/pi-tui";

type HopStep = "research" | "team-discussion" | "plan" | "implement" | "team-review" | "fix";

type SelectedTopic = {
	topic: string;
	dir: string;
	selectedAt: string;
	source: "select" | "current" | "argument" | "tool" | "tmux";
};

type HopConfig = {
	featuresDir: string;
	hopBin: string;
};

const DEFAULT_FEATURES_DIR = "~/dev/obsidian/Sentry/Features";
const DEFAULT_HOP_BIN = "~/.pi/agent/bin/hop";
const STATE_ENTRY_TYPE = "hop-topic-selected";

let selectedTopic: SelectedTopic | undefined;

function expandHome(value: string): string {
	if (value === "~") return os.homedir();
	if (value.startsWith("~/")) return path.join(os.homedir(), value.slice(2));
	return value;
}

function trim(value: string): string {
	return value.trim();
}

function stripWrappingQuotes(value: string): string {
	if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
		return value.slice(1, -1);
	}
	return value;
}

async function loadConfig(): Promise<HopConfig> {
	let featuresDir = process.env.HOP_FEATURES_DIR || DEFAULT_FEATURES_DIR;
	let hopBin = process.env.HOP_BIN || DEFAULT_HOP_BIN;
	const configPath = expandHome(process.env.HOP_CONFIG_PATH || "~/.hop.conf");

	try {
		const raw = await fs.readFile(configPath, "utf8");
		for (const line of raw.split(/\r?\n/)) {
			const cleaned = line.trim();
			if (!cleaned || cleaned.startsWith("#") || !cleaned.includes("=")) continue;
			const key = trim(cleaned.slice(0, cleaned.indexOf("=")));
			const value = stripWrappingQuotes(trim(cleaned.slice(cleaned.indexOf("=") + 1)));
			if (key === "features_dir" && !process.env.HOP_FEATURES_DIR) featuresDir = value;
			if (key === "hop_bin" && !process.env.HOP_BIN) hopBin = value;
		}
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}

	return {
		featuresDir: expandHome(featuresDir),
		hopBin: expandHome(hopBin),
	};
}

function canonicalizeStep(raw: string): HopStep | undefined {
	const normalized = raw.toLowerCase().replace(/[_-]/g, " ").trim();
	switch (normalized) {
		case "1":
		case "research":
			return "research";
		case "2":
		case "team":
		case "team discussion":
			return "team-discussion";
		case "3":
		case "plan":
		case "planning":
			return "plan";
		case "4":
		case "implement":
		case "implementation":
			return "implement";
		case "5":
		case "review":
		case "team review":
			return "team-review";
		case "6":
		case "fix":
		case "fixes":
			return "fix";
		default:
			return undefined;
	}
}

function topicLabel(topic: SelectedTopic): string {
	return `${topic.topic} (${topic.dir})`;
}

async function pathExists(dir: string): Promise<boolean> {
	try {
		const stat = await fs.stat(dir);
		return stat.isDirectory();
	} catch {
		return false;
	}
}

async function listTopics(featuresDir: string): Promise<string[]> {
	const out: string[] = [];

	async function walk(relative: string): Promise<void> {
		const dir = path.join(featuresDir, relative);
		let entries: Array<import("node:fs").Dirent>;
		try {
			entries = await fs.readdir(dir, { withFileTypes: true });
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
			throw error;
		}

		for (const entry of entries) {
			if (!entry.isDirectory()) continue;
			const child = relative ? path.join(relative, entry.name) : entry.name;
			out.push(child);
			await walk(child);
		}
	}

	await walk("");
	return out.sort((a, b) => a.localeCompare(b));
}

async function tmuxTopic(pi: ExtensionAPI): Promise<SelectedTopic | undefined> {
	if (!process.env.TMUX) return undefined;
	const separator = "\x1f";
	const result = await pi.exec(
		"tmux",
		["display-message", "-p", `#{@hop_topic}${separator}#{@hop_topic_dir}`],
		{ timeout: 2000 },
	);
	if (result.code !== 0) return undefined;
	const [topic = "", dir = ""] = result.stdout.trimEnd().split(separator);
	if (!topic || !dir) return undefined;

	try {
		const cfg = await loadConfig();
		const featuresDir = await fs.realpath(cfg.featuresDir);
		const topicDir = await fs.realpath(dir);
		const expectedDir = await fs.realpath(path.join(featuresDir, topic));
		if (topicDir !== expectedDir || !topicDir.startsWith(`${featuresDir}${path.sep}`)) return undefined;
		return { topic, dir: topicDir, source: "tmux", selectedAt: new Date().toISOString() };
	} catch {
		return undefined;
	}
}

async function currentTopicHint(pi: ExtensionAPI): Promise<string | undefined> {
	const metadataTopic = await tmuxTopic(pi);
	if (metadataTopic) return metadataTopic.topic;
	if (!process.env.TMUX) return undefined;
	const result = await pi.exec("tmux", ["display-message", "-p", "#{window_name}"], { timeout: 2000 });
	if (result.code !== 0) return undefined;
	let raw = result.stdout.trim();
	raw = raw.replace(/^sq:\s*/, "");
	raw = raw.split("|")[0]?.trim() || "";
	return raw || undefined;
}

async function resolveTopic(topic: string, source: SelectedTopic["source"]): Promise<SelectedTopic> {
	const cfg = await loadConfig();
	const dir = path.join(cfg.featuresDir, topic);
	if (!(await pathExists(dir))) {
		throw new Error(`Topic directory not found: ${dir}`);
	}
	return { topic, dir, source, selectedAt: new Date().toISOString() };
}

function storeTopic(pi: ExtensionAPI, ctx: ExtensionContext | ExtensionCommandContext, topic: SelectedTopic): void {
	selectedTopic = topic;
	pi.appendEntry(STATE_ENTRY_TYPE, topic);
	ctx.ui.setStatus("hop", `hop: ${topic.topic}`);
}

function restoreTopic(ctx: ExtensionContext): "selected" | "cleared" | "none" {
	selectedTopic = undefined;
	let state: "selected" | "cleared" | "none" = "none";
	for (const entry of ctx.sessionManager.getBranch() as any[]) {
		if (entry?.type !== "custom" || entry?.customType !== STATE_ENTRY_TYPE) continue;
		if (entry?.data?.clearedAt) {
			selectedTopic = undefined;
			state = "cleared";
			continue;
		}
		if (entry?.data?.topic && entry?.data?.dir) {
			selectedTopic = entry.data as SelectedTopic;
			state = "selected";
		}
	}

	ctx.ui.setStatus("hop", selectedTopic ? `hop: ${selectedTopic.topic}` : undefined);
	return state;
}

function fuzzyScore(value: string, query: string): number | undefined {
	const normalizedValue = value.toLowerCase();
	const tokens = query.toLowerCase().trim().split(/\s+/).filter(Boolean);
	if (tokens.length === 0) return 0;

	let total = 0;
	for (const token of tokens) {
		let searchFrom = 0;
		let first = -1;
		let last = -1;
		for (const char of token) {
			const index = normalizedValue.indexOf(char, searchFrom);
			if (index < 0) return undefined;
			if (first < 0) first = index;
			last = index;
			searchFrom = index + 1;
		}
		total += first + (last - first) + (normalizedValue.includes(token) ? -20 : 0);
	}
	return total;
}

async function selectTopic(pi: ExtensionAPI, ctx: ExtensionCommandContext | ExtensionContext, source: SelectedTopic["source"] = "select"): Promise<SelectedTopic | undefined> {
	if (!ctx.hasUI) throw new Error("Topic selection requires interactive pi UI.");
	const cfg = await loadConfig();
	const topics = await listTopics(cfg.featuresDir);
	if (topics.length === 0) throw new Error(`No topics found in ${cfg.featuresDir}`);

	const hint = await currentTopicHint(pi);
	const ordered = hint && topics.includes(hint) ? [hint, ...topics.filter((topic) => topic !== hint)] : topics;

	const selected = await ctx.ui.custom<string | null>((tui, theme, _keybindings, done) => {
		const input = new Input();
		let selectedIndex = 0;
		let lastQuery = "";
		let cachedFiltered: string[] = ordered;

		function filteredTopics(): string[] {
			const query = input.getValue();
			if (query !== lastQuery) {
				lastQuery = query;
				selectedIndex = 0;
				cachedFiltered = ordered
					.map((topic, index) => ({ topic, index, score: fuzzyScore(topic, query) }))
					.filter((item): item is { topic: string; index: number; score: number } => item.score !== undefined)
					.sort((a, b) => a.score - b.score || a.index - b.index)
					.map((item) => item.topic);
			}
			return cachedFiltered;
		}

		return {
			render(width: number) {
				const filtered = filteredTopics();
				const lines = [
					theme.fg("accent", theme.bold("Hop topic")),
					theme.fg("dim", `${topics.length} topics • type to fuzzy search • enter select • esc cancel`),
					`Search: ${input.render(Math.max(10, width - 8))[0] ?? ""}`,
				];

				if (filtered.length === 0) {
					lines.push(theme.fg("warning", "  No matching topics"));
					return lines;
				}

				const visible = Math.min(filtered.length, 15);
				const start = Math.max(0, Math.min(selectedIndex - Math.floor(visible / 2), filtered.length - visible));
				const end = Math.min(start + visible, filtered.length);
				for (let i = start; i < end; i++) {
					const topic = filtered[i]!;
					const prefix = i === selectedIndex ? "→ " : "  ";
					const line = `${prefix}${truncateToWidth(topic, Math.max(10, width - 2), "")}`;
					lines.push(i === selectedIndex ? theme.fg("accent", line) : line);
				}
				if (start > 0 || end < filtered.length) {
					lines.push(theme.fg("dim", `  (${selectedIndex + 1}/${filtered.length})`));
				}
				return lines;
			},
			invalidate() {},
			handleInput(data: string) {
				const filtered = filteredTopics();
				if (matchesKey(data, Key.escape) || matchesKey(data, Key.ctrl("c"))) {
					done(null);
					return;
				}
				if (matchesKey(data, Key.enter)) {
					const selected = filtered[selectedIndex];
					if (selected) done(selected);
					return;
				}
				if (matchesKey(data, Key.up)) {
					selectedIndex = selectedIndex === 0 ? Math.max(0, filtered.length - 1) : selectedIndex - 1;
					tui.requestRender();
					return;
				}
				if (matchesKey(data, Key.down)) {
					selectedIndex = selectedIndex >= filtered.length - 1 ? 0 : selectedIndex + 1;
					tui.requestRender();
					return;
				}

				input.handleInput(data);
				filteredTopics();
				tui.requestRender();
			},
		};
	});

	if (!selected) return undefined;
	return resolveTopic(selected, source);
}

type ParsedStepArgs = {
	step?: HopStep;
	allowMissingContext: boolean;
	yes: boolean;
	noTopic: boolean;
	reviewTarget?: string;
	reviewFile?: string;
	reviewIdPrefix?: string;
	team?: string;
};

function parseStepArgs(args: string): ParsedStepArgs {
	const parts = args.split(/\s+/).filter(Boolean);
	let step: HopStep | undefined;
	let allowMissingContext = false;
	let yes = false;
	let noTopic = false;
	let reviewTarget: string | undefined;
	let reviewFile: string | undefined;
	let reviewIdPrefix: string | undefined;
	let team: string | undefined;

	for (let i = 0; i < parts.length; i++) {
		const part = parts[i]!;
		if (part === "--allow-missing-context") {
			allowMissingContext = true;
			continue;
		}
		if (part === "--yes" || part === "-y") {
			yes = true;
			continue;
		}
		if (part === "--no-topic") {
			noTopic = true;
			continue;
		}
		if (part === "--review-target") {
			reviewTarget = parts[++i];
			continue;
		}
		if (part.startsWith("--review-target=")) {
			reviewTarget = part.slice("--review-target=".length);
			continue;
		}
		if (part === "--review-file") {
			reviewFile = parts[++i];
			continue;
		}
		if (part.startsWith("--review-file=")) {
			reviewFile = part.slice("--review-file=".length);
			continue;
		}
		if (part === "--review-id-prefix") {
			reviewIdPrefix = parts[++i];
			continue;
		}
		if (part.startsWith("--review-id-prefix=")) {
			reviewIdPrefix = part.slice("--review-id-prefix=".length);
			continue;
		}
		if (part === "--team") {
			team = parts[++i];
			continue;
		}
		if (part.startsWith("--team=")) {
			team = part.slice("--team=".length);
			continue;
		}
		if (!step) step = canonicalizeStep(part);
	}
	return { step, allowMissingContext, yes, noTopic, reviewTarget, reviewFile, reviewIdPrefix, team };
}

async function buildHopCommand(topic: string | undefined, step: HopStep, options: Pick<ParsedStepArgs, "allowMissingContext" | "noTopic" | "reviewTarget" | "reviewFile" | "reviewIdPrefix" | "team">): Promise<string> {
	const cfg = await loadConfig();
	const args = options.noTopic ? ["--no-topic", "--step", step, "--dry-run"] : ["--topic", topic || "", "--step", step, "--dry-run"];
	if (options.allowMissingContext) args.push("--allow-missing-context");
	if (options.reviewTarget) args.push("--review-target", options.reviewTarget);
	if (options.reviewFile) args.push("--review-file", options.reviewFile);
	if (options.reviewIdPrefix) args.push("--review-id-prefix", options.reviewIdPrefix);
	if (options.team) args.push("--team", options.team);
	const result = await runHop(cfg.hopBin, args);
	if (result.code !== 0) {
		throw new Error((result.stderr || result.stdout || `hop exited ${result.code}`).trim());
	}
	return result.stdout.trim();
}

async function runHop(hopBin: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
	const { spawn } = await import("node:child_process");
	return new Promise((resolve) => {
		const child = spawn(hopBin, args, { env: process.env });
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (chunk) => (stdout += chunk));
		child.stderr.on("data", (chunk) => (stderr += chunk));
		child.on("error", (error) => resolve({ code: 127, stdout, stderr: String(error) }));
		child.on("close", (code) => resolve({ code: code ?? 1, stdout, stderr }));
	});
}

async function commandForSelectedTopic(step: HopStep, options: Pick<ParsedStepArgs, "allowMissingContext" | "noTopic" | "reviewTarget" | "reviewFile" | "reviewIdPrefix" | "team">): Promise<string> {
	if (options.noTopic) return buildHopCommand(undefined, step, options);
	if (!selectedTopic) throw new Error("No hop topic selected. Run /topic first.");
	return buildHopCommand(selectedTopic.topic, step, options);
}

function shellQuote(value: string): string {
	return `'${value.replace(/'/g, `'"'"'`)}'`;
}

async function launchInTmux(pi: ExtensionAPI, ctx: ExtensionCommandContext, command: string, noTopic = false): Promise<boolean> {
	if (!process.env.TMUX) return false;
	const title = noTopic ? "hop: no-topic" : selectedTopic ? `hop: ${selectedTopic.topic}`.slice(0, 60) : "hop";
	const scriptPath = path.join(os.tmpdir(), `hop-${Date.now()}-${Math.random().toString(36).slice(2)}.sh`);
	await fs.writeFile(scriptPath, `#!/usr/bin/env bash\nset -euo pipefail\ncd ${shellQuote(ctx.cwd)}\n${command}\n`, { mode: 0o700 });
	const result = await pi.exec("tmux", ["new-window", "-c", ctx.cwd, "-n", title, `bash ${shellQuote(scriptPath)}`], { timeout: 3000 });
	return result.code === 0;
}

function showCommand(pi: ExtensionAPI, ctx: ExtensionCommandContext, command: string): void {
	pi.sendMessage({
		customType: "hop",
		content: `Hop command:\n\n\`\`\`bash\n${command}\n\`\`\``,
		display: true,
		details: { command },
	});
	ctx.ui.setEditorText(command);
	ctx.ui.notify("Hop command copied into the editor.", "info");
}

async function runTopicCommand(pi: ExtensionAPI, args: string, ctx: ExtensionCommandContext): Promise<void> {
	const trimmed = args.trim();
	if (!trimmed) {
		const topic = await selectTopic(pi, ctx);
		if (!topic) return;
		storeTopic(pi, ctx, topic);
		ctx.ui.notify(`Selected hop topic: ${topicLabel(topic)}`, "success");
		return;
	}

	const [command, ...rest] = trimmed.split(/\s+/);
	const tail = rest.join(" ");

	if (command === "help") {
		showCommand(pi, ctx, "Usage: /topic [status|clear|current|list [--plain]|select|command <step>|review|plan|implement|fix]\nExtensive review: /topic review --team pr-review-extensive --review-target <pr-or-url>\nAd-hoc review: /topic review --no-topic --review-target <pr-or-url>");
		return;
	}

	if (command === "status") {
		ctx.ui.notify(selectedTopic ? `Selected hop topic: ${topicLabel(selectedTopic)}` : "No hop topic selected.", "info");
		return;
	}

	if (command === "clear") {
		selectedTopic = undefined;
		pi.appendEntry(STATE_ENTRY_TYPE, { clearedAt: new Date().toISOString() });
		ctx.ui.setStatus("hop", undefined);
		ctx.ui.notify("Cleared hop topic.", "info");
		return;
	}

	if (command === "current") {
		const hint = await currentTopicHint(pi);
		if (!hint) throw new Error("No current topic hint found in tmux session metadata or the window name.");
		const topic = await resolveTopic(hint, "current");
		storeTopic(pi, ctx, topic);
		ctx.ui.notify(`Selected hop topic: ${topicLabel(topic)}`, "success");
		return;
	}

	if (command === "list" && tail.trim() === "--plain") {
		const cfg = await loadConfig();
		const topics = await listTopics(cfg.featuresDir);
		pi.sendMessage({ customType: "hop", content: topics.map((topic) => `- ${topic}`).join("\n") || "No topics found.", display: true, details: { topics } });
		return;
	}

	if (command === "list" || command === "select") {
		const topic = await selectTopic(pi, ctx);
		if (!topic) return;
		storeTopic(pi, ctx, topic);
		ctx.ui.notify(`Selected hop topic: ${topicLabel(topic)}`, "success");
		return;
	}

	if (command === "command") {
		const options = parseStepArgs(tail);
		if (!options.step) throw new Error("Usage: /topic command <step> [--allow-missing-context] [--no-topic --review-target <pr-or-url>]");
		const hopCommand = await commandForSelectedTopic(options.step, options);
		showCommand(pi, ctx, hopCommand);
		return;
	}

	const parsedStep = canonicalizeStep(command);
	if (!parsedStep) throw new Error(`Unknown /topic command: ${command}`);

	const options = parseStepArgs(tail);
	if (!options.noTopic && !selectedTopic) {
		const topic = await selectTopic(pi, ctx);
		if (!topic) return;
		storeTopic(pi, ctx, topic);
	}

	const hopCommand = await commandForSelectedTopic(parsedStep, options);
	if (!options.yes) {
		const target = options.noTopic ? `${parsedStep} without topic` : `${parsedStep} for ${selectedTopic!.topic}`;
		const ok = await ctx.ui.confirm("Launch hop session?", `${target}\n\nThis opens a new tmux window when possible.`);
		if (!ok) {
			showCommand(pi, ctx, hopCommand);
			return;
		}
	}

	if (await launchInTmux(pi, ctx, hopCommand, options.noTopic)) {
		ctx.ui.notify(`Launched hop ${parsedStep} in a new tmux window.`, "success");
		return;
	}

	showCommand(pi, ctx, hopCommand);
	ctx.ui.notify("No tmux session detected; command copied into the editor instead.", "warning");
}

export default function hop(pi: ExtensionAPI) {
	pi.on("resources_discover", async () => ({
		skillPaths: [path.join(__dirname, "skills")],
	}));

	pi.on("session_start", async (_event, ctx) => {
		if (restoreTopic(ctx) !== "none") return;
		const topic = await tmuxTopic(pi);
		if (topic) storeTopic(pi, ctx, topic);
	});

	pi.on("before_agent_start", async (event) => {
		if (!selectedTopic) return;
		return {
			systemPrompt: `${event.systemPrompt}\n\nHop topic context:\n- Selected topic: ${selectedTopic.topic}\n- Topic directory: ${selectedTopic.dir}\n- Use /topic status to inspect it and /topic command <step> to build a hop command. When launching hop sessions on the user's behalf, run the generated command in a new tmux window instead of self-invoking /topic review.`,
		};
	});

	pi.registerCommand("topic", {
		description: "Select and use a hop feature topic",
		handler: async (args, ctx) => runTopicCommand(pi, args, ctx),
	});

	pi.registerCommand("hop", {
		description: "Alias for /topic",
		handler: async (args, ctx) => runTopicCommand(pi, args, ctx),
	});

	pi.registerTool({
		name: "hop_topic",
		label: "Hop Topic",
		description: "Inspect or prepare hop commands. Do not launch sessions with this tool; use it to select/status/list/build commands.",
		promptSnippet: "Inspect or prepare commands for hop feature topics",
		promptGuidelines: [
			"Use hop_topic when the user asks about the current hop topic, available topics, or how to launch hop steps.",
			"Use hop_topic action=command to dry-run hop steps before asking the user to launch them.",
			"After the user confirms launch, run the returned command in a new tmux window; do not self-invoke /topic review with execute_command.",
			"If the command contains newlines or shell-sensitive text, launch it via a temporary script instead of inlining it in tmux new-window.",
			"Use noTopic=true with reviewTarget for ad-hoc PR reviews without topic files; append extra review instructions to reviewTarget, not reviewFile.",
			"reviewFile is the output report path, not an input context file.",
			"Use team=pr-review-extensive for extensive, critical, or exhaustive PR reviews.",
		],
		parameters: Type.Object({
			action: Type.String({ description: "status, list, set, current, select, or command" }),
			topic: Type.Optional(Type.String({ description: "Topic name for action=set or command" })),
			step: Type.Optional(Type.String({ description: "Hop step for action=command" })),
			allowMissingContext: Type.Optional(Type.Boolean({ description: "Pass --allow-missing-context to hop dry-run" })),
			noTopic: Type.Optional(Type.Boolean({ description: "Pass --no-topic to hop dry-run; only for team-review" })),
			reviewTarget: Type.Optional(Type.String({ description: "Pass --review-target to hop dry-run; include extra review instructions here after the PR/URL" })),
			reviewFile: Type.Optional(Type.String({ description: "Pass --review-file to hop dry-run; output report path only, not input context" })),
			reviewIdPrefix: Type.Optional(Type.String({ description: "Pass --review-id-prefix to hop dry-run" })),
			team: Type.Optional(Type.String({ description: "Pass --team to hop dry-run; use pr-review-extensive for extensive, critical, or exhaustive team-review runs" })),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const action = String(params.action || "status");
			if (action === "status") {
				return { content: [{ type: "text", text: selectedTopic ? `Selected hop topic: ${topicLabel(selectedTopic)}` : "No hop topic selected." }], details: { selectedTopic } };
			}
			if (action === "list") {
				const cfg = await loadConfig();
				const topics = await listTopics(cfg.featuresDir);
				return { content: [{ type: "text", text: topics.map((topic) => `- ${topic}`).join("\n") || "No topics found." }], details: { topics } };
			}
			if (action === "set") {
				if (!params.topic) throw new Error("topic is required for action=set");
				const topic = await resolveTopic(params.topic, "tool");
				storeTopic(pi, ctx, topic);
				return { content: [{ type: "text", text: `Selected hop topic: ${topicLabel(topic)}` }], details: { selectedTopic: topic } };
			}
			if (action === "current") {
				const hint = await currentTopicHint(pi);
				if (!hint) throw new Error("No current topic hint found in tmux session metadata or the window name.");
				const topic = await resolveTopic(hint, "current");
				storeTopic(pi, ctx, topic);
				return { content: [{ type: "text", text: `Selected hop topic: ${topicLabel(topic)}` }], details: { selectedTopic: topic } };
			}
			if (action === "select") {
				const topic = await selectTopic(pi, ctx, "select");
				if (!topic) return { content: [{ type: "text", text: "No topic selected." }], details: {} };
				storeTopic(pi, ctx, topic);
				return { content: [{ type: "text", text: `Selected hop topic: ${topicLabel(topic)}` }], details: { selectedTopic: topic } };
			}
			if (action === "command") {
				const step = canonicalizeStep(String(params.step || ""));
				if (!step) throw new Error("Valid step is required for action=command");
				const noTopic = !!params.noTopic;
				const topic = noTopic ? undefined : params.topic ? await resolveTopic(params.topic, "tool") : selectedTopic;
				if (!noTopic && !topic) throw new Error("No hop topic selected and no topic parameter provided.");
				const command = await buildHopCommand(topic?.topic, step, {
					allowMissingContext: !!params.allowMissingContext,
					noTopic,
					reviewTarget: params.reviewTarget as string | undefined,
					reviewFile: params.reviewFile as string | undefined,
					reviewIdPrefix: params.reviewIdPrefix as string | undefined,
					team: params.team as string | undefined,
				});
				return { content: [{ type: "text", text: command }], details: { command, topic, step, noTopic } };
			}
			throw new Error(`Unknown action: ${action}`);
		},
	});
}
