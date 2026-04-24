/**
 * Confirm Dangerous Operations Extension
 *
 * Prompts for confirmation before:
 * - Destructive bash commands (rm -rf, git push --force, git reset --hard, etc.)
 * - Creating GitHub issues, PRs, releases via `gh`
 * - Docker/kubectl destructive operations
 */

import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";
import * as path from "node:path";
import * as os from "node:os";

export default function (pi: ExtensionAPI) {
	// ── Sensitive paths: block reads, writes, edits, and bash access ──

	const home = os.homedir();

	// Paths that should never be accessed (resolved to absolute)
	const blockedPaths = [
		`${home}/.ssh`,
		`${home}/.gnupg`,
		`${home}/.gpg`,
		`${home}/.aws/credentials`,
		`${home}/.azure`,
		`${home}/.config/gcloud`,
		`${home}/.kube/config`,
		`${home}/.docker/config.json`,
		`${home}/.netrc`,
		`${home}/.npmrc`,
		`${home}/.pypirc`,
		`${home}/.gem/credentials`,
		`${home}/.config/gh/hosts.yml`,
		`${home}/.gitconfig`,  // may contain tokens
	];

	// Patterns for bash command arguments and redirections
	const sensitivePathPatterns = [
		/~\/\.ssh\b/,
		/~\/\.gnupg\b/,
		/~\/\.gpg\b/,
		/~\/\.aws\/credentials\b/,
		/~\/\.azure\b/,
		/~\/\.config\/gcloud\b/,
		/~\/\.kube\/config\b/,
		/~\/\.docker\/config\.json\b/,
		/~\/\.netrc\b/,
		/~\/\.npmrc\b/,
		/~\/\.pypirc\b/,
		/~\/\.gem\/credentials\b/,
		/~\/\.config\/gh\/hosts\.yml\b/,
		/~\/\.gitconfig\b/,
		/\/etc\/shadow\b/,
		/\/etc\/passwd\b/,
		/id_rsa\b/,
		/id_ed25519\b/,
		/id_ecdsa\b/,
		/id_dsa\b/,
		/\.pem\b/,
		/\.key\b/,
		/private[_-]?key/i,
	];

	function isBlockedPath(filePath: string): string | undefined {
		const resolved = path.resolve(filePath);
		for (const blocked of blockedPaths) {
			if (resolved === blocked || resolved.startsWith(blocked + "/")) {
				return blocked.replace(home, "~");
			}
		}
		return undefined;
	}

	// Block read/write/edit of sensitive files
	pi.on("tool_call", async (event, ctx) => {
		if (event.toolName === "read" || event.toolName === "write" || event.toolName === "edit") {
			const filePath = event.input.path as string;
			const match = isBlockedPath(filePath);
			if (match) {
				if (ctx.hasUI) {
					ctx.ui.notify(`🔒 Blocked access to sensitive path: ${match}`, "warning");
				}
				return { block: true, reason: `Access to sensitive path "${match}" is not allowed` };
			}
		}
		return undefined;
	});

	// Check bash commands for sensitive path references
	function bashTouchesSensitivePath(command: string): string | undefined {
		// Check tilde-based patterns
		for (const pattern of sensitivePathPatterns) {
			if (pattern.test(command)) {
				const match = command.match(pattern);
				return match ? match[0] : "sensitive path";
			}
		}
		// Check absolute paths
		for (const blocked of blockedPaths) {
			if (command.includes(blocked)) {
				return blocked.replace(home, "~");
			}
		}
		return undefined;
	}

	// Destructive bash patterns
	const destructivePatterns: { pattern: RegExp; label: string }[] = [
		{ pattern: /\brm\s+(-[a-zA-Z]*r[a-zA-Z]*|--recursive)\b/, label: "recursive delete" },
		{ pattern: /\brm\s+-[a-zA-Z]*f/, label: "force delete" },
		{ pattern: /\bsudo\b/, label: "sudo" },
		{ pattern: /\bgit\s+push\s+.*--force/, label: "force push" },
		{ pattern: /\bgit\s+push\s+-f\b/, label: "force push" },
		{ pattern: /\bgit\s+reset\s+--hard/, label: "hard reset" },
		{ pattern: /\bgit\s+clean\s+-[a-zA-Z]*f/, label: "git clean" },
		{ pattern: /\bgit\s+checkout\s+--\s+\./, label: "discard all changes" },
		{ pattern: /\b(chmod|chown)\b.*777/, label: "wide-open permissions" },
		{ pattern: /\bmkfs\b/, label: "format filesystem" },
		{ pattern: /\bdd\s+/, label: "dd (disk write)" },
		{ pattern: />\s*\/dev\/(?!null\b)/, label: "write to device" },
	];

	// GitHub CLI patterns that create/modify remote resources
	const ghMutationPatterns: { pattern: RegExp; label: string }[] = [
		{ pattern: /\bgh\s+issue\s+create\b/, label: "create GitHub issue" },
		{ pattern: /\bgh\s+issue\s+close\b/, label: "close GitHub issue" },
		{ pattern: /\bgh\s+issue\s+reopen\b/, label: "reopen GitHub issue" },
		{ pattern: /\bgh\s+issue\s+delete\b/, label: "delete GitHub issue" },
		{ pattern: /\bgh\s+issue\s+edit\b/, label: "edit GitHub issue" },
		{ pattern: /\bgh\s+issue\s+transfer\b/, label: "transfer GitHub issue" },
		{ pattern: /\bgh\s+issue\s+comment\b/, label: "comment on GitHub issue" },
		{ pattern: /\bgh\s+pr\s+create\b/, label: "create GitHub PR" },
		{ pattern: /\bgh\s+pr\s+close\b/, label: "close GitHub PR" },
		{ pattern: /\bgh\s+pr\s+reopen\b/, label: "reopen GitHub PR" },
		{ pattern: /\bgh\s+pr\s+merge\b/, label: "merge GitHub PR" },
		{ pattern: /\bgh\s+pr\s+edit\b/, label: "edit GitHub PR" },
		{ pattern: /\bgh\s+pr\s+comment\b/, label: "comment on GitHub PR" },
		{ pattern: /\bgh\s+pr\s+review\b/, label: "review GitHub PR" },
		{ pattern: /\bgh\s+release\s+create\b/, label: "create GitHub release" },
		{ pattern: /\bgh\s+release\s+delete\b/, label: "delete GitHub release" },
		{ pattern: /\bgh\s+release\s+edit\b/, label: "edit GitHub release" },
		{ pattern: /\bgh\s+repo\s+create\b/, label: "create GitHub repo" },
		{ pattern: /\bgh\s+repo\s+delete\b/, label: "delete GitHub repo" },
		{ pattern: /\bgh\s+repo\s+edit\b/, label: "edit GitHub repo" },
		{ pattern: /\bgh\s+repo\s+archive\b/, label: "archive GitHub repo" },
		{ pattern: /\bgh\s+api\s+.*-X\s+(POST|PUT|PATCH|DELETE)\b/, label: "GitHub API mutation" },
		{ pattern: /\bgh\s+api\s+.*--method\s+(POST|PUT|PATCH|DELETE)\b/, label: "GitHub API mutation" },
	];

	const allPatterns = [...destructivePatterns, ...ghMutationPatterns];

	pi.on("tool_call", async (event, ctx) => {
		if (event.toolName !== "bash") return undefined;

		const command = event.input.command as string;

		// Hard-block bash access to sensitive paths (no override)
		const sensitivePath = bashTouchesSensitivePath(command);
		if (sensitivePath) {
			if (ctx.hasUI) {
				ctx.ui.notify(`🔒 Blocked bash access to sensitive path: ${sensitivePath}`, "warning");
			}
			return { block: true, reason: `Access to sensitive path "${sensitivePath}" is not allowed` };
		}

		// Find all matching destructive patterns
		const matches = allPatterns.filter((p) => p.pattern.test(command));
		if (matches.length === 0) return undefined;

		const labels = [...new Set(matches.map((m) => m.label))];
		const warningLabel = labels.join(", ");

		if (!ctx.hasUI) {
			return { block: true, reason: `Blocked (${warningLabel}) — no UI for confirmation` };
		}

		// Show the command and matched categories
		const prompt = `⚠️  ${warningLabel}\n\n  ${command}\n\nAllow?`;
		const choice = await ctx.ui.select(prompt, ["Yes", "No"]);

		if (choice !== "Yes") {
			return { block: true, reason: `Blocked by user (${warningLabel})` };
		}

		return undefined;
	});
}
