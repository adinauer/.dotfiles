import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";

type MacroName = "nochange" | "nocommit" | "nopush" | "confirmcommit";

const MACROS: Record<MacroName, string> = {
	nochange:
		"Do not make any file changes yet. Do not edit, write, delete, format, or run destructive commands. Only investigate/check/research and report findings.",
	nocommit:
		"Do not create any git commits. You may make requested changes, but stop before committing.",
	nopush: "Do not push anything to any remote. Do not run `git push`.",
	confirmcommit:
		"Before creating git commits or pushing to a remote, ask for explicit confirmation so the user can inspect the changes locally first.",
};

const MACRO_TOKEN = /(^|\s)[/+](nochange|nocommit|nopush|confirmcommit)(?=\s|$)/g;
const SHELL_BOUNDARY = String.raw`(?:^|[;&|()\n]\s*)`;
const GIT_PREFIX = String.raw`git(?:\s+-C\s+(?:"[^"]+"|'[^']+'|\S+))*`;
const GIT_COMMIT = new RegExp(`${SHELL_BOUNDARY}${GIT_PREFIX}\\s+commit(?:\\s|$)`);
const GIT_PUSH = new RegExp(`${SHELL_BOUNDARY}${GIT_PREFIX}\\s+push(?:\\s|$)`);
const GIT_MUTATION = new RegExp(
	`${SHELL_BOUNDARY}${GIT_PREFIX}\\s+(?:add|apply|checkout|cherry-pick|clean|commit|merge|mv|push|rebase|reset|restore|rm|stash|switch)(?:\\s|$)`
);
const FILE_MUTATION = new RegExp(
	`${SHELL_BOUNDARY}(?:rm|rmdir|mv|cp|mkdir|touch|chmod|chown|ln|truncate|tee|install)(?:\\s|$)`
);
const PACKAGE_MUTATION = new RegExp(
	`${SHELL_BOUNDARY}(?:(?:npm|yarn|pnpm|bun)\\s+(?:install|add|remove|update|upgrade)|(?:pip|pipx)\\s+(?:install|uninstall)|uv\\s+(?:add|remove|sync|pip\\s+(?:install|uninstall))|poetry\\s+(?:add|remove|install|update)|cargo\\s+(?:add|install|update)|go\\s+(?:get|install|mod\\s+tidy)|bundle\\s+(?:install|update))(?:\\s|$)`
);
const IN_PLACE_EDIT = /(?:^|[;&|()\n]\s*)(?:sed\s+[^\n;|&]*\s-i\b|perl\s+[^\n;|&]*\s-pi\b|prettier\s+[^\n;|&]*\s--write\b)/;

function uniqueMacroNames(names: MacroName[]): MacroName[] {
	return [...new Set(names)];
}

function extractMacroNames(text: string): MacroName[] {
	const names: MacroName[] = [];
	text.replace(MACRO_TOKEN, (_match, _space, name: MacroName) => {
		names.push(name);
		return "";
	});
	return uniqueMacroNames(names);
}

function removeMacroTokens(text: string): string {
	return text.replace(MACRO_TOKEN, "$1").replace(/[ \t]+$/gm, "").trim();
}

function hasMutatingShellCommand(command: string): boolean {
	return GIT_MUTATION.test(command) || FILE_MUTATION.test(command) || PACKAGE_MUTATION.test(command) || IN_PLACE_EDIT.test(command);
}

function bashCommand(input: unknown): string | undefined {
	if (!input || typeof input !== "object" || !("command" in input)) return undefined;
	const command = (input as { command?: unknown }).command;
	return typeof command === "string" ? command : undefined;
}

function confirmableGitActions(command: string): string[] {
	const actions: string[] = [];
	if (GIT_COMMIT.test(command)) actions.push("git commit");
	if (GIT_PUSH.test(command)) actions.push("git push");
	return actions;
}

export default function (pi: ExtensionAPI) {
	let activeMacros = new Set<MacroName>();

	pi.on("input", async (event, ctx) => {
		if (event.source === "extension") return { action: "continue" };

		const macros = extractMacroNames(event.text);
		if (macros.length === 0) return { action: "continue" };

		const text = removeMacroTokens(event.text);
		if (!text) {
			ctx.ui.notify("Add /nochange, /nocommit, /nopush, /confirmcommit, or their + aliases to a prompt instead of sending it alone.", "warning");
			return { action: "handled" };
		}

		activeMacros = new Set(macros);

		return {
			action: "transform",
			text: `${text}\n\nConstraints for this request:\n${macros.map((name) => `- ${MACROS[name]}`).join("\n")}`,
		};
	});

	pi.on("tool_call", async (event, ctx) => {
		if (activeMacros.size === 0) return;

		if (activeMacros.has("nochange") && (event.toolName === "edit" || event.toolName === "write")) {
			return { block: true, reason: "Blocked by /nochange: file modification tools are disabled for this request." };
		}

		if (event.toolName !== "bash") return;

		const command = bashCommand(event.input);
		if (!command) return;

		if (activeMacros.has("nopush") && GIT_PUSH.test(command)) {
			return { block: true, reason: "Blocked by /nopush: git push is disabled for this request." };
		}

		if (activeMacros.has("nocommit") && GIT_COMMIT.test(command)) {
			return { block: true, reason: "Blocked by /nocommit: git commit is disabled for this request." };
		}

		if (activeMacros.has("confirmcommit")) {
			const actions = confirmableGitActions(command);
			if (actions.length > 0) {
				if (!ctx.hasUI) {
					return { block: true, reason: `Blocked by /confirmcommit: ${actions.join(" and ")} requires confirmation.` };
				}

				const choice = await ctx.ui.select(
					`/confirmcommit: allow ${actions.join(" and ")}?\n\nReview changes locally, then choose Yes to run:\n\n  ${command}`,
					["Yes", "No"]
				);
				if (choice !== "Yes") {
					return { block: true, reason: `Blocked by /confirmcommit: user rejected ${actions.join(" and ")}.` };
				}
			}
		}

		if (activeMacros.has("nochange") && hasMutatingShellCommand(command)) {
			return { block: true, reason: "Blocked by /nochange: this bash command appears to modify files or git state." };
		}
	});

	pi.on("agent_end", async () => {
		activeMacros = new Set();
	});
}
