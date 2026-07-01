/**
 * sidequest
 *
 * /sidequest <description> [--ref <ref>] [--context-file <path>]
 *
 * Spins off a task into an isolated git worktree and auto-starts a pi session
 * working on it in a new tmux window — without disturbing the current session
 * or working directory. Delegates worktree + launch to the `sq` CLI util.
 *
 * Context handoff: assembles a HANDOFF.md (optional curated brief + a pointer
 * to the parent session transcript) and attaches it to the new session via
 * `pi @file`. The parent session ID + transcript path let the side-quest agent
 * look up any detail from the originating conversation.
 *
 * Replaces the old Claude Code `side-quest` skill.
 */

import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const SQ_BIN = join(homedir(), ".pi/agent/bin/sq");

/** Turn a free-text description into a short kebab-case topic slug. */
function slugify(text: string): string {
	return text
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.split("-")
		.slice(0, 6)
		.join("-")
		.slice(0, 50)
		.replace(/-+$/g, "");
}

export default function (pi: ExtensionAPI) {
	pi.registerCommand("sidequest", {
		description:
			"Spin a task into an isolated worktree + new pi session (usage: /sidequest <description> [--ref <ref>] [--context-file <path>])",
		handler: async (args, ctx) => {
			const sessionFile = ctx.sessionManager.getSessionFile();
			if (!sessionFile) {
				ctx.ui.notify("This session is ephemeral (--no-session); start it with a session to hand off context.", "warn");
				return;
			}

			// Pull optional --ref / --context-file flags; the rest is the task.
			const tokens = args.trim().split(/\s+/).filter(Boolean);
			let ref = "";
			let briefPath = "";
			const taskTokens: string[] = [];
			for (let i = 0; i < tokens.length; i++) {
				if (tokens[i] === "--ref") {
					ref = tokens[++i] ?? "";
				} else if (tokens[i] === "--context-file") {
					briefPath = tokens[++i] ?? "";
				} else {
					taskTokens.push(tokens[i]);
				}
			}

			const task = taskTokens.join(" ").trim();
			if (!task) {
				ctx.ui.notify("Usage: /sidequest <description> [--ref <ref>] [--context-file <path>]", "warn");
				return;
			}

			const slug = slugify(task);
			if (!slug) {
				ctx.ui.notify("Could not derive a topic slug from that description.", "warn");
				return;
			}

			// Optional curated brief supplied by the caller.
			let brief = "";
			if (briefPath) {
				try {
					brief = readFileSync(briefPath, "utf8").trim();
				} catch {
					ctx.ui.notify(`Could not read context file: ${briefPath}`, "error");
					return;
				}
			}

			const sessionId = ctx.sessionManager.getSessionId();
			const handoff = [
				`# Side Quest Handoff: ${slug}`,
				"",
				"## Task",
				task,
				...(brief ? ["", "## Brief", brief] : []),
				"",
				"## Origin",
				`- Parent session ID: ${sessionId}`,
				`- Parent session transcript: ${sessionFile}`,
				`- Origin working directory: ${ctx.cwd}`,
				"",
				"You were spun off from a parent pi session as an isolated side quest in a",
				"fresh git worktree. Focus on the task above. If you need more background than",
				"this brief provides, read the parent transcript at the path above (the",
				"`session-reader` skill helps parse pi session JSONL).",
				"",
			].join("\n");

			const handoffPath = join(tmpdir(), `sq-handoff-${slug}-${Date.now()}.md`);
			writeFileSync(handoffPath, handoff, "utf8");

			const sqArgs = [slug, "--task", task, "--repo", ctx.cwd, "--context-file", handoffPath];
			if (ref) sqArgs.push("--ref", ref);

			const result = spawnSync(SQ_BIN, sqArgs, { encoding: "utf8", env: process.env });

			if (result.status !== 0) {
				const detail = (result.stderr || result.stdout || result.error?.message || "unknown error").trim();
				ctx.ui.notify(`Side quest failed: ${detail.split("\n").pop()}`, "error");
				if (detail) {
					pi.sendMessage({
						customType: "sidequest",
						content: ["Side quest failed:", "", "```", detail, "```"].join("\n"),
						display: true,
					}, { deliverAs: "followUp" });
				}
				return;
			}

			const out = result.stdout.trim();
			pi.sendMessage({
				customType: "sidequest",
				content: [`Side quest started: \`${slug}\``, "", "```", out, "```", "", `Handoff: ${handoffPath}`].join("\n"),
				display: true,
			}, { deliverAs: "followUp" });
			ctx.ui.notify(`Side quest "${slug}" launched in a new tmux window`, "info");
		},
	});
}
