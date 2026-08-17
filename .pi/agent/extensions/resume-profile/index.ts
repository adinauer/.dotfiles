import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";

interface PolicyOption {
	name: string;
	aliases: string[];
	action: "keep" | "drop" | "reject" | "optout";
	value: "none" | "required" | "optional";
	normalize?: "path";
	allowedValues?: string[];
}

interface Policy {
	version: number;
	profileCustomType: string;
	options: PolicyOption[];
}

interface ResumeProfile {
	version: number;
	argv: string[];
}

const POLICY_PATH = join(getAgentDir(), "resume-profile-policy.json");
const METADATA_KEYS = [
	"@ai_session_id",
	"@ai_session_file",
	"@ai_session_pid",
	"@ai_session_process_started",
] as const;

function loadPolicy(): Policy {
	const parsed = JSON.parse(readFileSync(POLICY_PATH, "utf8")) as Partial<Policy>;
	if (parsed.version !== 1 || typeof parsed.profileCustomType !== "string" || !Array.isArray(parsed.options)) {
		throw new Error(`Unsupported resume policy: ${POLICY_PATH}`);
	}
	return parsed as Policy;
}

function optionMap(policy: Policy): Map<string, PolicyOption> {
	const result = new Map<string, PolicyOption>();
	for (const option of policy.options) {
		for (const name of [option.name, ...option.aliases]) {
			if (result.has(name)) throw new Error(`Duplicate resume policy option: ${name}`);
			result.set(name, option);
		}
	}
	return result;
}

function isRemoteSource(value: string): boolean {
	return /^(?:npm|git|github|https?|ssh):/i.test(value.trim());
}

function normalizePath(value: string, cwd: string): string {
	if (isRemoteSource(value)) return value;
	let candidate = value;
	if (candidate === "~") candidate = homedir();
	else if (candidate.startsWith("~/")) candidate = join(homedir(), candidate.slice(2));
	else if (candidate.startsWith("file://")) candidate = fileURLToPath(candidate);
	return resolve(cwd, candidate);
}

function parseInvocation(args: string[], cwd: string, policy: Policy): string[] {
	const options = optionMap(policy);
	const normalized: string[] = [];

	for (let index = 0; index < args.length; index += 1) {
		const token = args[index];
		if (token === "--") break;
		if (!token.startsWith("-") || token === "-") continue;

		let optionToken = token;
		let attachedValue: string | undefined;
		if (token.startsWith("--") && token.includes("=")) {
			[optionToken, attachedValue] = token.split(/=(.*)/s, 2);
		}
		const option = options.get(optionToken);
		if (!option) throw new Error(`Unknown option: ${optionToken}`);
		if (option.action === "reject" || option.action === "optout") {
			throw new Error(`Option is not resumable: ${optionToken}`);
		}

		let value = attachedValue;
		if (option.value === "none") {
			if (attachedValue !== undefined) throw new Error(`Option does not take a value: ${optionToken}`);
		} else if (option.value === "required") {
			if (value === undefined) {
				index += 1;
				if (index >= args.length) throw new Error(`Option requires a value: ${optionToken}`);
				value = args[index];
			}
		} else if (value === undefined && index + 1 < args.length && !args[index + 1].startsWith("-")) {
			index += 1;
			value = args[index];
		}

		if (option.action !== "keep") continue;
		normalized.push(option.name);
		if (value !== undefined) {
			if (!value) throw new Error(`Invalid empty value for ${optionToken}`);
			if (option.allowedValues && !option.allowedValues.includes(value)) {
				throw new Error(`Invalid value for ${optionToken}: ${value}`);
			}
			normalized.push(option.normalize === "path" ? normalizePath(value, cwd) : value);
		}
	}
	return normalized;
}

function latestProfile(ctx: ExtensionContext, customType: string): ResumeProfile | undefined {
	for (const entry of [...ctx.sessionManager.getBranch()].reverse()) {
		if (entry.type !== "custom" || entry.customType !== customType) continue;
		const data = entry.data as Partial<ResumeProfile> | undefined;
		if (data?.version === 1 && Array.isArray(data.argv) && data.argv.every((value) => typeof value === "string")) {
			return data as ResumeProfile;
		}
		return undefined;
	}
	return undefined;
}

function tmux(args: string[]): boolean {
	const result = spawnSync("tmux", args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
	return result.status === 0;
}

function tmuxValue(pane: string, key: string): string | undefined {
	const result = spawnSync("tmux", ["show-options", "-pqv", "-t", pane, key], { encoding: "utf8" });
	if (result.status !== 0) return undefined;
	return result.stdout.trim();
}

function clearMetadata(pane = process.env.TMUX_PANE): void {
	if (!process.env.TMUX || !pane) return;
	for (const key of METADATA_KEYS) tmux(["set-option", "-pu", "-t", pane, key]);
}

function processStarted(pid: number): string | undefined {
	const result = spawnSync("ps", ["-p", String(pid), "-o", "lstart="], { encoding: "utf8" });
	if (result.status !== 0) return undefined;
	const value = result.stdout.trim().replace(/\s+/g, " ");
	return value || undefined;
}

function validSessionId(value: string): boolean {
	return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

function advertiseSession(ctx: ExtensionContext): void {
	const pane = process.env.TMUX_PANE;
	const sessionFile = ctx.sessionManager.getSessionFile();
	if (!process.env.TMUX || !pane || ctx.mode !== "tui" || !sessionFile) {
		clearMetadata(pane);
		return;
	}
	const sessionId = ctx.sessionManager.getSessionId();
	const started = processStarted(process.pid);
	if (!validSessionId(sessionId) || !started) {
		clearMetadata(pane);
		return;
	}
	const absoluteFile = isAbsolute(sessionFile) ? resolve(sessionFile) : resolve(ctx.cwd, sessionFile);
	const values: Record<(typeof METADATA_KEYS)[number], string> = {
		"@ai_session_id": sessionId,
		"@ai_session_file": absoluteFile,
		"@ai_session_pid": String(process.pid),
		"@ai_session_process_started": started,
	};
	for (const key of METADATA_KEYS) {
		if (!tmux(["set-option", "-p", "-t", pane, key, values[key]])) {
			clearMetadata(pane);
			return;
		}
	}
}

export default function resumeProfile(pi: ExtensionAPI) {
	const policy = loadPolicy();
	pi.registerFlag("no-ai-resume-profile", {
		description: "Disable persistent Pi session restoration metadata",
		type: "boolean",
		default: false,
	});

	pi.on("session_start", (_event, ctx) => {
		const sessionFile = ctx.sessionManager.getSessionFile();
		if (!sessionFile || pi.getFlag("no-ai-resume-profile")) {
			clearMetadata();
			return;
		}

		let argv: string[];
		try {
			argv = parseInvocation(process.argv.slice(2), ctx.cwd, policy);
		} catch {
			clearMetadata();
			return;
		}
		const profile: ResumeProfile = { version: policy.version, argv };
		const previous = latestProfile(ctx, policy.profileCustomType);
		if (!previous || JSON.stringify(previous) !== JSON.stringify(profile)) {
			pi.appendEntry(policy.profileCustomType, profile);
		}
		advertiseSession(ctx);
	});

	pi.on("session_shutdown", () => {
		const pane = process.env.TMUX_PANE;
		if (pane && tmuxValue(pane, "@ai_session_pid") === String(process.pid)) clearMetadata(pane);
	});
}
