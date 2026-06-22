import type { ExtensionAPI, SessionEntry } from "@mariozechner/pi-coding-agent";

type TreeNode = {
	entry: SessionEntry;
	children: TreeNode[];
	label?: string;
	labelTimestamp?: string;
};

type Checkpoint = {
	id: string;
	label: string;
	timestamp: string;
	preview: string;
};

type CheckpointOption =
	| {
		kind: "fresh-start";
		label: string;
	}
	| {
		kind: "checkpoint";
		label: string;
		checkpoint: Checkpoint;
	};

type SummarySelection = {
	summarize: boolean;
	customInstructions?: string;
};

type CommandContext = Parameters<NonNullable<ExtensionAPI["registerCommand"]>>[1]["handler"] extends (
	args: string,
	ctx: infer T,
) => unknown
	? T
	: never;

const STATUS_KEY = "checkpoints";
const WIDGET_KEY = "checkpoints-progress";

function formatTimestamp(timestamp: string): string {
	const date = new Date(timestamp);
	if (Number.isNaN(date.getTime())) return timestamp;

	const pad = (value: number) => String(value).padStart(2, "0");
	return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function defaultCheckpointLabel(date = new Date()): string {
	const pad = (value: number) => String(value).padStart(2, "0");
	return `checkpoint-${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}`;
}

function compactWhitespace(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}

function truncate(text: string, max = 90): string {
	if (text.length <= max) return text;
	return text.slice(0, max - 1) + "…";
}

function extractTextContent(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";

	return content
		.map((part) => {
			if (typeof part === "string") return part;
			if (!part || typeof part !== "object") return "";
			if ("type" in part && part.type === "text" && "text" in part && typeof part.text === "string") {
				return part.text;
			}
			return "";
		})
		.filter(Boolean)
		.join(" ");
}

function previewForEntry(entry: SessionEntry): string {
	switch (entry.type) {
		case "message": {
			const role = entry.message.role || "message";
			const text = truncate(compactWhitespace(extractTextContent(entry.message.content)));
			return text ? `${role}: ${text}` : role;
		}
		case "compaction":
			return truncate(`[compaction] ${compactWhitespace(entry.summary)}`);
		case "branch_summary":
			return truncate(`[branch summary] ${compactWhitespace(entry.summary)}`);
		case "custom_message": {
			const text = truncate(compactWhitespace(extractTextContent(entry.content)));
			return text ? `[${entry.customType}] ${text}` : `[${entry.customType}]`;
		}
		case "custom":
			return `[${entry.customType}]`;
		case "thinking_level_change":
			return `thinking: ${entry.thinkingLevel}`;
		case "model_change":
			return `model: ${entry.provider}/${entry.modelId}`;
		case "session_info":
			return entry.name ? `session: ${entry.name}` : "session info";
		case "label":
			return entry.label ? `label: ${entry.label}` : "label";
		default:
			return entry.type;
	}
}

function flattenCheckpoints(nodes: TreeNode[], checkpoints: Checkpoint[] = []): Checkpoint[] {
	for (const node of nodes) {
		if (node.label) {
			checkpoints.push({
				id: node.entry.id,
				label: node.label,
				timestamp: node.labelTimestamp || node.entry.timestamp,
				preview: previewForEntry(node.entry),
			});
		}
		flattenCheckpoints(node.children, checkpoints);
	}
	return checkpoints;
}

function sortByNewestTimestamp(checkpoints: Checkpoint[]): Checkpoint[] {
	return [...checkpoints].sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp));
}

function getCurrentCheckpointTarget(entries: SessionEntry[]): SessionEntry | undefined {
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i];
		if (entry.type === "label" || entry.type === "session_info") continue;
		return entry;
	}
	return undefined;
}

function getFirstUserMessage(entries: SessionEntry[]): SessionEntry | undefined {
	for (const entry of entries) {
		if (entry.type === "message" && entry.message.role === "user") {
			return entry;
		}
	}
	return undefined;
}

function findPreviousLabelledEntry(
	ctx: CommandContext,
	branch: SessionEntry[],
	currentId: string | undefined,
): { id: string; label: string } | undefined {
	// Walk backward, skip the current position, return the first entry with a label.
	let passedCurrent = currentId === undefined;
	for (let i = branch.length - 1; i >= 0; i--) {
		const entry = branch[i];
		if (!passedCurrent) {
			if (entry.id === currentId) passedCurrent = true;
			continue;
		}
		const label = ctx.sessionManager.getLabel(entry.id);
		if (label) return { id: entry.id, label };
	}
	return undefined;
}

function pauseForRender(): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, 0));
}

async function promptForSummary(
	ctx: CommandContext,
	options: { title: string; allowSkip: boolean },
): Promise<SummarySelection | undefined> {
	const choices = options.allowSkip
		? ["Jump without summary", "Summarize", "Summarize with custom focus"]
		: ["Summarize", "Summarize with custom focus"];
	const selected = await ctx.ui.select(options.title, choices);
	if (!selected) return undefined;
	if (selected === "Jump without summary") return { summarize: false };
	if (selected === "Summarize") return { summarize: true };

	const customInstructions = await ctx.ui.editor("Summary focus", "Focus on:\n");
	if (customInstructions === undefined) return undefined;
	const trimmed = customInstructions.trim();
	return trimmed ? { summarize: true, customInstructions: trimmed } : { summarize: true };
}

function setCheckpointStatus(ctx: CommandContext, message?: string) {
	const text = message ? ctx.ui.theme.fg("accent", message) : undefined;
	ctx.ui.setStatus(STATUS_KEY, text);
	ctx.ui.setWidget(WIDGET_KEY, text ? [text] : undefined, { placement: "aboveEditor" });
}

export default function (pi: ExtensionAPI) {
	pi.registerCommand("checkpoint", {
		description: "Label the current session state as a checkpoint",
		handler: async (args, ctx) => {
			const target = getCurrentCheckpointTarget(ctx.sessionManager.getBranch());
			if (!target) {
				ctx.ui.notify("No current session state to checkpoint", "warning");
				return;
			}

			const requestedLabel = args.trim();
			const existingLabel = ctx.sessionManager.getLabel(target.id);

			if (existingLabel && !requestedLabel) {
				ctx.ui.notify(`Current state already checkpointed as: ${existingLabel}`, "info");
				return;
			}

			const label = requestedLabel || existingLabel || defaultCheckpointLabel();
			pi.setLabel(target.id, label);

			if (existingLabel && existingLabel !== label) {
				ctx.ui.notify(`Checkpoint updated: ${existingLabel} → ${label}`, "info");
				return;
			}

			ctx.ui.notify(`Checkpoint saved: ${label}`, "info");
		},
	});

	pi.registerCommand("rewind", {
		description: "Jump to the previous labeled checkpoint (or session start) with auto-summary, optionally sending a follow-up message",
		handler: async (args, ctx) => {
			if (!ctx.hasUI) {
				ctx.ui.notify("/rewind requires interactive mode", "error");
				return;
			}

			const followUpMessage = args.trim();
			const branch = ctx.sessionManager.getBranch();
			const currentId = getCurrentCheckpointTarget(branch)?.id;
			const previous = findPreviousLabelledEntry(ctx, branch, currentId);

			let targetId: string;
			let statusMessage: string;

			if (previous) {
				targetId = previous.id;
				statusMessage = `↺ Rewinding to checkpoint: ${previous.label}`;
			} else {
				const firstUserMessage = getFirstUserMessage(branch);
				if (!firstUserMessage) {
					ctx.ui.notify("Nothing to rewind to", "info");
					return;
				}
				targetId = firstUserMessage.id;
				statusMessage = "↺ No prior checkpoint — rewinding to session start";
			}

			setCheckpointStatus(ctx, statusMessage);
			await pauseForRender();
			try {
				const result = await ctx.navigateTree(targetId, { summarize: true });
				if (!result.cancelled && !previous) {
					ctx.ui.setEditorText("");
				}
				if (!result.cancelled && followUpMessage) {
					pi.sendUserMessage(followUpMessage);
				}
			} finally {
				setCheckpointStatus(ctx);
			}
		},
	});

	pi.registerCommand("checkpoints", {
		description: "Jump to a labeled checkpoint in the current session",
		handler: async (_args, ctx) => {
			if (!ctx.hasUI) {
				ctx.ui.notify("/checkpoints requires interactive mode", "error");
				return;
			}

			const branch = ctx.sessionManager.getBranch();
			const firstUserMessage = getFirstUserMessage(branch);
			const checkpoints = sortByNewestTimestamp(flattenCheckpoints(ctx.sessionManager.getTree() as TreeNode[]));
			if (!firstUserMessage && checkpoints.length === 0) {
				ctx.ui.notify("No checkpoints in this session", "info");
				return;
			}

			const activeId = getCurrentCheckpointTarget(branch)?.id;
			const options: CheckpointOption[] = [];

			if (firstUserMessage) {
				options.push({
					kind: "fresh-start",
					label: "↺ Start fresh here — summarize current branch and clear the prompt",
				});
			}

			for (const checkpoint of checkpoints) {
				const activeMarker = checkpoint.id === activeId ? "●" : " ";
				const shortId = checkpoint.id.slice(0, 8);
				options.push({
					kind: "checkpoint",
					checkpoint,
					label: `${activeMarker} ${checkpoint.label} — ${formatTimestamp(checkpoint.timestamp)} — ${checkpoint.preview} (${shortId})`,
				});
			}

			const selectedLabel = await ctx.ui.select(`Checkpoints (${checkpoints.length})`, options.map((option) => option.label));
			if (!selectedLabel) return;

			const selected = options.find((option) => option.label === selectedLabel);
			if (!selected) return;

			if (selected.kind === "fresh-start") {
				if (!firstUserMessage) {
					ctx.ui.notify("No session history available for a fresh start", "warning");
					return;
				}

				const summarySelection = await promptForSummary(ctx, {
					title: "Start fresh with summary",
					allowSkip: false,
				});
				if (!summarySelection) return;

				setCheckpointStatus(
					ctx,
					summarySelection.customInstructions
						? "↺ Summarizing branch with custom focus and jumping to the start…"
						: "↺ Summarizing branch and jumping to the start…",
				);
				await pauseForRender();
				try {
					const result = await ctx.navigateTree(firstUserMessage.id, {
						summarize: true,
						customInstructions: summarySelection.customInstructions,
					});
					if (!result.cancelled) {
						ctx.ui.setEditorText("");
					}
				} finally {
					setCheckpointStatus(ctx);
				}
				return;
			}

			if (selected.checkpoint.id === activeId) {
				ctx.ui.notify(`Already at checkpoint: ${selected.checkpoint.label}`, "info");
				return;
			}

			const summarySelection = await promptForSummary(ctx, {
				title: "Jump to checkpoint",
				allowSkip: true,
			});
			if (!summarySelection) return;

			setCheckpointStatus(
				ctx,
				summarySelection.summarize
					? summarySelection.customInstructions
						? `↺ Summarizing branch with custom focus and jumping to checkpoint: ${selected.checkpoint.label}`
						: `↺ Summarizing branch and jumping to checkpoint: ${selected.checkpoint.label}`
					: `↺ Jumping to checkpoint: ${selected.checkpoint.label}`,
			);
			await pauseForRender();
			try {
				await ctx.navigateTree(selected.checkpoint.id, {
					summarize: summarySelection.summarize,
					customInstructions: summarySelection.customInstructions,
				});
			} finally {
				setCheckpointStatus(ctx);
			}
		},
	});
}
