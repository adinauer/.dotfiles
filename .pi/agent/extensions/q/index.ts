import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { ExtensionAPI, ExtensionCommandContext } from "@mariozechner/pi-coding-agent";
import { DynamicBorder, getAgentDir } from "@mariozechner/pi-coding-agent";
import { Container, type SelectItem, SelectList, Text } from "@mariozechner/pi-tui";

const STORE_PATH = join(getAgentDir(), "q-prompts.json");
const STORE_VERSION = 1;

interface QueueEntry {
	id: string;
	cwd: string;
	text: string;
	createdAt: string;
	usedAt?: string;
}

interface QueueStore {
	version: number;
	entries: QueueEntry[];
}

function emptyStore(): QueueStore {
	return {
		version: STORE_VERSION,
		entries: [],
	};
}

async function loadStore(): Promise<QueueStore> {
	try {
		const content = await readFile(STORE_PATH, "utf8");
		const parsed = JSON.parse(content) as Partial<QueueStore>;
		if (!parsed || !Array.isArray(parsed.entries)) {
			throw new Error(`Invalid queue file: ${STORE_PATH}`);
		}
		return {
			version: typeof parsed.version === "number" ? parsed.version : STORE_VERSION,
			entries: parsed.entries
				.filter((entry): entry is QueueEntry => {
					return !!entry && typeof entry.id === "string" && typeof entry.cwd === "string" && typeof entry.text === "string" && typeof entry.createdAt === "string";
				})
				.map((entry) => ({
					id: entry.id,
					cwd: entry.cwd,
					text: entry.text,
					createdAt: entry.createdAt,
					usedAt: typeof entry.usedAt === "string" ? entry.usedAt : undefined,
				})),
		};
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") {
			return emptyStore();
		}
		throw error;
	}
}

async function saveStore(store: QueueStore): Promise<void> {
	await mkdir(dirname(STORE_PATH), { recursive: true });
	await writeFile(STORE_PATH, `${JSON.stringify(store, null, 2)}\n`, "utf8");
}

function getUnusedEntries(store: QueueStore, cwd: string): QueueEntry[] {
	return store.entries
		.filter((entry) => entry.cwd === cwd && !entry.usedAt)
		.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

function summarizeText(text: string, maxLength: number): string {
	const singleLine = text.replace(/\s+/g, " ").trim();
	if (singleLine.length <= maxLength) return singleLine;
	return `${singleLine.slice(0, maxLength - 1)}…`;
}

function buildLabel(text: string): string {
	const firstLine = text
		.split(/\r?\n/)
		.map((line) => line.trim())
		.find(Boolean);
	return summarizeText(firstLine || text, 72) || "(empty prompt)";
}

function formatAge(timestamp: string): string {
	const deltaMs = Date.now() - new Date(timestamp).getTime();
	if (!Number.isFinite(deltaMs) || deltaMs < 0) return "just now";

	const minute = 60_000;
	const hour = 60 * minute;
	const day = 24 * hour;

	if (deltaMs < minute) return "just now";
	if (deltaMs < hour) return `${Math.floor(deltaMs / minute)}m ago`;
	if (deltaMs < day) return `${Math.floor(deltaMs / hour)}h ago`;
	return `${Math.floor(deltaMs / day)}d ago`;
}

async function enqueuePrompt(text: string, cwd: string): Promise<number> {
	const store = await loadStore();
	store.entries.push({
		id: randomUUID(),
		cwd,
		text,
		createdAt: new Date().toISOString(),
	});
	await saveStore(store);
	return getUnusedEntries(store, cwd).length;
}

async function selectQueuedPrompt(entries: QueueEntry[], ctx: ExtensionCommandContext): Promise<QueueEntry | undefined> {
	const items: SelectItem[] = entries.map((entry) => ({
		value: entry.id,
		label: buildLabel(entry.text),
		description: `${formatAge(entry.createdAt)} • ${summarizeText(entry.text, 140)}`,
	}));

	const selectedId = await ctx.ui.custom<string | null>((tui, theme, _kb, done) => {
		const container = new Container();
		container.addChild(new DynamicBorder((text) => theme.fg("accent", text)));
		container.addChild(new Text(theme.fg("accent", theme.bold("Queued prompts"))));
		container.addChild(new Text(theme.fg("dim", `${entries.length} pending for this project`)));

		const selectList = new SelectList(items, Math.min(items.length, 10), {
			selectedPrefix: (text) => theme.fg("accent", text),
			selectedText: (text) => theme.fg("accent", text),
			description: (text) => theme.fg("muted", text),
			scrollInfo: (text) => theme.fg("dim", text),
			noMatch: (text) => theme.fg("warning", text),
		});
		selectList.onSelect = (item) => done(item.value);
		selectList.onCancel = () => done(null);
		container.addChild(selectList);
		container.addChild(new Text(theme.fg("dim", "type to filter • ↑↓ navigate • enter load • esc cancel")));
		container.addChild(new DynamicBorder((text) => theme.fg("accent", text)));

		return {
			render(width: number) {
				return container.render(width);
			},
			invalidate() {
				container.invalidate();
			},
			handleInput(data: string) {
				selectList.handleInput(data);
				tui.requestRender();
			},
		};
	});

	if (!selectedId) return undefined;
	return entries.find((entry) => entry.id === selectedId);
}

async function loadQueuedPrompt(ctx: ExtensionCommandContext): Promise<void> {
	if (!ctx.hasUI) {
		ctx.ui.notify("/q without arguments requires interactive mode", "error");
		return;
	}

	const store = await loadStore();
	const entries = getUnusedEntries(store, ctx.cwd);
	if (entries.length === 0) {
		ctx.ui.notify("No queued prompts for this project", "info");
		return;
	}

	const selected = await selectQueuedPrompt(entries, ctx);
	if (!selected) return;

	const currentEditorText = ctx.ui.getEditorText().trim();
	if (currentEditorText.length > 0 && currentEditorText !== selected.text.trim()) {
		const ok = await ctx.ui.confirm(
			"Replace editor contents?",
			"Loading a queued prompt will replace the current editor text.",
		);
		if (!ok) return;
	}

	const match = store.entries.find((entry) => entry.id === selected.id);
	if (match) {
		match.usedAt = new Date().toISOString();
		await saveStore(store);
	}

	ctx.ui.setEditorText(selected.text);
	ctx.ui.notify("Queued prompt loaded into editor", "info");
}

async function updateStatus(ctx: { ui: { setStatus(id: string, text: string | undefined): void }; cwd: string }): Promise<void> {
	const store = await loadStore();
	const pending = getUnusedEntries(store, ctx.cwd).length;
	if (pending > 0) {
		ctx.ui.setStatus("q", `💭 ${pending}`);
	} else {
		ctx.ui.setStatus("q", undefined);
	}
}

export default function promptQueue(pi: ExtensionAPI) {
	pi.on("session_start", async (_event, ctx) => {
		await updateStatus(ctx);
	});

	pi.on("session_switch", async (_event, ctx) => {
		await updateStatus(ctx);
	});

	pi.registerCommand("qq", {
		description: "Queue a prompt for later, or pick one to load into the editor",
		handler: async (args, ctx) => {
			const text = args.trim();
			if (text.length > 0) {
				const pending = await enqueuePrompt(text, ctx.cwd);
				ctx.ui.notify(`Queued for later (${pending} pending)`, "info");
				await updateStatus(ctx);
				return;
			}

			await loadQueuedPrompt(ctx);
			await updateStatus(ctx);
		},
	});
}
