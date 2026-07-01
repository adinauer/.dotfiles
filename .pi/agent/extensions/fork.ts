/**
 * fork
 *
 * Groups commands for forking the current pi session.
 *
 *   /forkcmd            Print a ready-to-run command to fork from another terminal.
 *   /forksession [name] Fork into a new tmux window of the current tmux session.
 *
 * Replaces the old Claude Code `fork-cmd` skill that scraped the session ID
 * out of `/status`. Uses the pi API (`ctx.sessionManager.getSessionId()`) instead.
 */

import { spawnSync } from "node:child_process";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

/** Resolve the current session id + cwd, or null for ephemeral sessions. */
function resolveSession(ctx: ExtensionContext): { id: string; cwd: string } | null {
	if (!ctx.sessionManager.getSessionFile()) return null;
	return { id: ctx.sessionManager.getSessionId(), cwd: ctx.cwd };
}

export default function (pi: ExtensionAPI) {
	pi.registerCommand("forkcmd", {
		description: "Print the command to fork this session from another terminal",
		handler: async (_args, ctx) => {
			const session = resolveSession(ctx);
			if (!session) {
				ctx.ui.notify("This session is ephemeral (--no-session); nothing to fork.", "warn");
				return;
			}

			const command = `cd ${session.cwd} && pi --fork ${session.id}`;
			pi.sendMessage({
				customType: "fork-cmd",
				content: [
					"Fork this session from any terminal:",
					"",
					"```",
					command,
					"```",
					"",
					"The `cd` is required — sessions are scoped to the project directory.",
				].join("\n"),
				display: true,
			}, { deliverAs: "followUp" });
			ctx.ui.notify(`Session ID: ${session.id}`, "info");
		},
	});

	pi.registerCommand("forksession", {
		description: "Fork this session into a new tmux window (usage: /forksession [window name])",
		handler: async (args, ctx) => {
			const session = resolveSession(ctx);
			if (!session) {
				ctx.ui.notify("This session is ephemeral (--no-session); nothing to fork.", "warn");
				return;
			}

			if (!process.env.TMUX) {
				ctx.ui.notify("Not inside tmux — use /forkcmd to fork from a terminal.", "error");
				return;
			}

			const shortId = session.id.split("-")[0];
			const name = args.trim() || `fork-${shortId}`;

			const result = spawnSync(
				"tmux",
				["new-window", "-d", "-c", session.cwd, "-n", name, `pi --fork ${session.id}`],
				{ encoding: "utf8" },
			);

			if (result.status !== 0) {
				const detail = (result.stderr || result.error?.message || "unknown error").trim();
				ctx.ui.notify(`Failed to open tmux window: ${detail}`, "error");
				return;
			}

			ctx.ui.notify(`Forked into tmux window "${name}" (${session.id})`, "info");
		},
	});
}
