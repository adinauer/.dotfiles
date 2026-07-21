/**
 * Status Line Extension for pi
 *
 * Replicates Claude Code-style status bar showing:
 * Line 1: cwd | branch -> base | [████░░░░] ctx% (context window)
 * Line 2: #PR title | state | review | CI (if PR exists)
 * Line 3: model | thinking | cost | session
 */

import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";
import { truncateToWidth } from "@mariozechner/pi-tui";

function sanitizeStatusText(text: string): string {
	return text.replace(/[\r\n\t]/g, " ").replace(/ +/g, " ").trim();
}

interface PrInfo {
	number: number;
	title: string;
	base: string;
	draft: boolean;
	review: string;
	ci: string;
	url: string;
}

export default function (pi: ExtensionAPI) {
	// Cached PR info (refreshed on agent_end to avoid slowing down turns)
	let cachedPr: PrInfo | null = null;
	let cachedBranch: string | null = null;
	let cachedSessionCost = 0;
	let cachedThinkingLevel: string | null = null;
	let prFetchPending = false;

	function formatModel(model: { provider: string; id: string } | undefined): string | null {
		if (!model) return null;
		return `${model.provider}/${model.id}`;
	}

	function formatCost(cost: number): string {
		return `$${cost.toFixed(2)}`;
	}

	function formatContextWindow(tokens: number): string {
		if (tokens >= 1_000_000) {
			const millions = tokens / 1_000_000;
			return `${Number.isInteger(millions) ? millions.toFixed(0) : millions.toFixed(1)}M`;
		}
		if (tokens >= 1_000) {
			return `${Math.round(tokens / 1_000)}k`;
		}
		return `${tokens}`;
	}

	function formatRelativeTime(timestamp: unknown, now = Date.now()): string | null {
		if (timestamp == null) return null;
		const time = typeof timestamp === "number" ? timestamp : new Date(String(timestamp)).getTime();
		if (!Number.isFinite(time)) return null;

		const seconds = Math.max(0, Math.floor((now - time) / 1000));
		if (seconds < 60) return "now";
		const minutes = Math.floor(seconds / 60);
		if (minutes < 60) return `${minutes}m`;
		const hours = Math.floor(minutes / 60);
		if (hours < 24) return `${hours}h${String(minutes % 60).padStart(2, "0")}m`;
		const days = Math.floor(hours / 24);
		if (days < 7) return `${days}d${hours % 24}h`;
		if (days < 30) return `${days}d`;
		return new Date(time).toLocaleDateString(undefined, { month: "short", day: "numeric" });
	}

	function getLastInteractionTimes(ctx: any): { user: unknown; assistant: unknown } {
		const entries = ctx.sessionManager.getEntries();
		let user: unknown = null;
		let assistant: unknown = null;

		for (let i = entries.length - 1; i >= 0 && (!user || !assistant); i--) {
			const entry = entries[i];
			if (entry.type !== "message" || !entry.message) continue;
			if (!user && entry.message.role === "user") user = entry.timestamp;
			if (!assistant && entry.message.role === "assistant") assistant = entry.timestamp;
		}

		return { user, assistant };
	}

	function recomputeSessionMetrics(ctx: {
		sessionManager: {
			getEntries(): {
				type: string;
				thinkingLevel?: string;
				message?: {
					role?: string;
					usage?: { cost?: { total?: number } };
				};
			}[];
		};
	}) {
		const entries = ctx.sessionManager.getEntries();
		let total = 0;
		let thinking: string | null = null;
		for (const entry of entries) {
			if (entry.type === "thinking_level_change" && entry.thinkingLevel) {
				thinking = entry.thinkingLevel;
			}
			if (entry.type !== "message") continue;
			const msg = entry.message;
			if (msg?.role !== "assistant") continue;
			const c = msg?.usage?.cost?.total;
			if (typeof c === "number" && Number.isFinite(c)) total += c;
		}
		cachedSessionCost = total;
		cachedThinkingLevel = thinking;
	}

	async function fetchGitInfo(cwd: string, signal?: AbortSignal): Promise<void> {
		try {
			const branchResult = await pi.exec("git", ["branch", "--show-current"], { cwd, timeout: 3000, signal });
			cachedBranch = branchResult.code === 0 ? branchResult.stdout.trim() || null : null;
		} catch {
			cachedBranch = null;
		}

		if (!cachedBranch) {
			cachedPr = null;
			return;
		}

		try {
			const prResult = await pi.exec(
				"gh",
				[
					"pr",
					"view",
					"--json",
					"number,title,baseRefName,isDraft,reviewDecision,statusCheckRollup",
					"--jq",
					`{number: .number, title: .title, base: .baseRefName, draft: .isDraft, review: (.reviewDecision // "pending"), ci: (if .statusCheckRollup == null then "no-ci" else (if ([.statusCheckRollup[] | select(.conclusion == "FAILURE" or .state == "FAILURE")] | length) > 0 then "fail" elif ([.statusCheckRollup[] | select(.status == "IN_PROGRESS" or .status == "QUEUED" or .status == "PENDING")] | length) > 0 then "pending" else "pass" end) end)}`,
				],
				{ cwd, timeout: 10000, signal }
			);

			if (prResult.code === 0 && prResult.stdout.trim()) {
				const pr = JSON.parse(prResult.stdout.trim());

				// Get repo URL for hyperlink
				let repoUrl = "";
				try {
					const repoResult = await pi.exec("gh", ["repo", "view", "--json", "url", "--jq", ".url"], {
						cwd,
						timeout: 5000,
						signal,
					});
					if (repoResult.code === 0) repoUrl = repoResult.stdout.trim();
				} catch {}

				cachedPr = {
					number: pr.number,
					title: pr.title.length > 80 ? pr.title.slice(0, 80) + "…" : pr.title,
					base: pr.base,
					draft: pr.draft,
					review: pr.review,
					ci: pr.ci,
					url: repoUrl ? `${repoUrl}/pull/${pr.number}` : "",
				};
			} else {
				cachedPr = null;
			}
		} catch {
			cachedPr = null;
		}
	}

	// Fetch PR info in background after each agent run and on session start
	pi.on("session_start", async (_event, ctx) => {
		await fetchGitInfo(ctx.cwd);
		recomputeSessionMetrics(ctx);

		ctx.ui.setFooter((tui, theme, footerData) => {
			const unsub = footerData.onBranchChange(() => {
				// Git branch changed — refetch in background
				fetchGitInfo(ctx.cwd).then(() => tui.requestRender());
			});
			const relativeTimeRenderInterval = setInterval(() => tui.requestRender(), 60_000);

			return {
				dispose() {
					unsub();
					clearInterval(relativeTimeRenderInterval);
				},
				invalidate() {},
				render(width: number): string[] {
					const lines: string[] = [];

					// Horizontal separator above the status bar
					lines.push(theme.fg("dim", "─".repeat(width)));

					// --- Line 1: cwd | branch -> base | context bar | session ---
					const home = process.env.HOME || "";
					const displayPath = ctx.cwd.startsWith(home) ? "~" + ctx.cwd.slice(home.length) : ctx.cwd;

					// Git branch (use footerData as primary, fall back to cached)
					const branch = footerData.getGitBranch() || cachedBranch;

					// Context usage bar
					const usage = ctx.getContextUsage();
					const contextWindow = ctx.model?.contextWindow ?? usage?.contextWindow ?? 0;
					const tokens = usage?.tokens;
					const ctxPct =
						typeof tokens === "number" && contextWindow > 0
							? Math.round((tokens / contextWindow) * 100)
							: typeof usage?.percent === "number"
								? Math.round(usage.percent)
								: 0;
					const barWidth = 20;
					const filled = Math.min(Math.round((ctxPct * barWidth) / 100), barWidth);
					const empty = barWidth - filled;
					const barColor = ctxPct >= 80 ? "error" : ctxPct >= 60 ? "warning" : "dim";
					const contextLabel = contextWindow > 0 ? `${ctxPct}% (${formatContextWindow(contextWindow)})` : `${ctxPct}%`;
					const bar =
						theme.fg(barColor as any, "[" + "█".repeat(filled) + "░".repeat(empty) + "]") +
						" " +
						theme.fg("dim", contextLabel);
					const extensionStatus = Array.from(footerData.getExtensionStatuses().entries())
						.sort(([a], [b]) => a.localeCompare(b))
						.map(([, text]) => sanitizeStatusText(text))
						.join(theme.fg("dim", " · "));

					// Session ID — show full name (timestamp or custom)
					const sessionFile = ctx.sessionManager.getSessionFile();
					const shortSession = sessionFile ? sessionFile.split("/").pop()?.replace(".json", "") || "" : "";

					// Build line 1
					const parts: string[] = [theme.fg("accent", displayPath)];

					if (branch) {
						let branchPart = theme.fg("success", branch);
						// Show -> base if PR exists
						if (cachedPr?.base) {
							branchPart += theme.fg("dim", " → ") + theme.fg("muted", cachedPr.base);
						}
						parts.push(branchPart);
					}

					parts.push(bar);
					if (extensionStatus) {
						parts.push(extensionStatus);
					}
					lines.push(truncateToWidth(parts.join(theme.fg("dim", " │ ")), width));

					// --- Line 2: PR info (only if PR exists) ---
					if (cachedPr) {
						const pr = cachedPr;

						// OSC 8 hyperlink for PR number
						const prNumText = `#${pr.number}`;
						const prLink = pr.url
							? `\x1b]8;;${pr.url}\x1b\\${theme.fg("accent", prNumText)}\x1b]8;;\x1b\\`
							: theme.fg("accent", prNumText);

						const prState = pr.draft ? theme.fg("warning", "draft") : theme.fg("success", "ready");

						let reviewStr: string;
						switch (pr.review) {
							case "APPROVED":
								reviewStr = theme.fg("success", "approved");
								break;
							case "CHANGES_REQUESTED":
								reviewStr = theme.fg("error", "changes-req");
								break;
							default:
								reviewStr = theme.fg("warning", "review-pending");
								break;
						}

						const prParts = [prLink + " " + theme.fg("text", pr.title), prState, reviewStr];

						if (pr.ci && pr.ci !== "no-ci") {
							let ciStr: string;
							switch (pr.ci) {
								case "pass":
									ciStr = theme.fg("success", "CI:pass");
									break;
								case "fail":
									ciStr = theme.fg("error", "CI:fail");
									break;
								default:
									ciStr = theme.fg("warning", "CI:pending");
									break;
							}
							prParts.push(ciStr);
						}

						lines.push(truncateToWidth(prParts.join(theme.fg("dim", " │ ")), width));
					}

					// --- Line 3: model | thinking | cost | session ---
					const modelText = formatModel(ctx.model ?? undefined) ?? "(no model)";
					const thinkingText = cachedThinkingLevel ?? "default";
					const metaParts: string[] = [];
					if (shortSession) {
						metaParts.push(theme.fg("dim", shortSession));
					}
					const interactionTimes = getLastInteractionTimes(ctx);
					const lastUser = formatRelativeTime(interactionTimes.user);
					const lastAssistant = formatRelativeTime(interactionTimes.assistant);
					if (lastUser || lastAssistant) {
						metaParts.push(
							theme.fg(
								"dim",
								[lastUser ? `🧑 ${lastUser}` : null, lastAssistant ? `🤖 ${lastAssistant}` : null]
									.filter(Boolean)
									.join(" ")
							)
						);
					}
					metaParts.push(
						theme.fg("muted", modelText),
						theme.fg("muted", `thinking:${thinkingText}`),
						theme.fg("dim", formatCost(cachedSessionCost))
					);
					lines.push(truncateToWidth(metaParts.join(theme.fg("dim", " │ ")), width));

					return lines;
				},
			};
		});
	});

	// Refresh PR info after each agent run
	pi.on("agent_end", async (_event, ctx) => {
		recomputeSessionMetrics(ctx);
		if (!prFetchPending) {
			prFetchPending = true;
			try {
				await fetchGitInfo(ctx.cwd);
			} finally {
				prFetchPending = false;
			}
		}
	});


	// Reset on session switch
	pi.on("session_switch", async (_event, ctx) => {
		cachedPr = null;
		cachedBranch = null;
		cachedSessionCost = 0;
		cachedThinkingLevel = null;
		await fetchGitInfo(ctx.cwd);
		recomputeSessionMetrics(ctx);
	});
}
