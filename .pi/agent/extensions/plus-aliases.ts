import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";

type CommandInfo = ReturnType<ExtensionAPI["getCommands"]>[number];
type AutocompleteItem = {
	value: string;
	label: string;
	description?: string;
};

const MACRO_ITEMS: AutocompleteItem[] = [
	{ value: "+nochange", label: "+nochange", description: "macro — investigate only; no file or git changes" },
	{ value: "+nocommit", label: "+nocommit", description: "macro — do not create git commits" },
	{ value: "+nopush", label: "+nopush", description: "macro — do not push to remotes" },
	{ value: "+confirmcommit", label: "+confirmcommit", description: "macro — ask before git commit or git push" },
];

const MACRO_NAMES = new Set(MACRO_ITEMS.map((item) => item.value.slice(1)));
const PLUS_PREFIX = /(?:^|[ \t])\+([^\s+]*)$/;
const PLUS_COMMAND_TOKEN = /(^|\s)\+([A-Za-z0-9][A-Za-z0-9_.:-]*)(?=\s|$)/g;

function commandItem(command: CommandInfo): AutocompleteItem {
	const value = `+${command.name}`;
	const description = command.description ? `${command.source} — ${command.description}` : command.source;
	return { value, label: value, description };
}

function matchesQuery(value: string, query: string): boolean {
	if (!query) return true;
	const haystack = value.toLowerCase();
	const needle = query.toLowerCase();
	if (haystack.includes(needle)) return true;

	let index = 0;
	for (const char of needle) {
		index = haystack.indexOf(char, index);
		if (index === -1) return false;
		index++;
	}
	return true;
}

function score(value: string, query: string): number {
	if (!query) return 0;
	const haystack = value.toLowerCase();
	const needle = query.toLowerCase();
	if (haystack === needle) return 0;
	if (haystack.startsWith(needle)) return 1;
	if (haystack.includes(needle)) return 2;
	return 3;
}

function plusItems(commands: CommandInfo[]): AutocompleteItem[] {
	const commandItems = commands.map(commandItem);
	return [...MACRO_ITEMS, ...commandItems];
}

function findCommandAlias(text: string, commands: CommandInfo[]): { command: CommandInfo; rewritten: string } | undefined {
	const commandsByName = new Map(commands.map((command) => [command.name, command]));

	for (const match of text.matchAll(PLUS_COMMAND_TOKEN)) {
		const leading = match[1] ?? "";
		const name = match[2] ?? "";
		if (MACRO_NAMES.has(name)) continue;

		const command = commandsByName.get(name);
		if (!command) continue;

		const tokenStart = (match.index ?? 0) + leading.length;
		const tokenEnd = tokenStart + name.length + 1;
		const before = text.slice(0, tokenStart).trim();
		const after = text.slice(tokenEnd).trim();
		const args = [before, after].filter(Boolean).join(" ");
		return {
			command,
			rewritten: `/${name}${args ? ` ${args}` : ""}`,
		};
	}

	return undefined;
}

export default function (pi: ExtensionAPI) {
	pi.on("session_start", (_event, ctx) => {
		ctx.ui.addAutocompleteProvider((current) => ({
			triggerCharacters: ["+"],
			async getSuggestions(lines, cursorLine, cursorCol, options) {
				const line = lines[cursorLine] ?? "";
				const beforeCursor = line.slice(0, cursorCol);
				const match = beforeCursor.match(PLUS_PREFIX);
				if (!match) {
					return current.getSuggestions(lines, cursorLine, cursorCol, options);
				}

				const query = match[1] ?? "";
				const items = plusItems(pi.getCommands())
					.filter((item) => matchesQuery(item.value.slice(1), query))
					.sort((a, b) => score(a.value.slice(1), query) - score(b.value.slice(1), query) || a.value.localeCompare(b.value));

				if (items.length === 0) return null;
				return { prefix: `+${query}`, items };
			},
			applyCompletion(lines, cursorLine, cursorCol, item, prefix) {
				if (!prefix.startsWith("+")) {
					return current.applyCompletion(lines, cursorLine, cursorCol, item, prefix);
				}

				const line = lines[cursorLine] ?? "";
				const beforePrefix = line.slice(0, cursorCol - prefix.length);
				const afterCursor = line.slice(cursorCol);
				const suffix = afterCursor.startsWith(" ") ? "" : " ";
				const newLines = [...lines];
				newLines[cursorLine] = `${beforePrefix}${item.value}${suffix}${afterCursor}`;
				return {
					lines: newLines,
					cursorLine,
					cursorCol: beforePrefix.length + item.value.length + suffix.length,
				};
			},
			shouldTriggerFileCompletion(lines, cursorLine, cursorCol) {
				return current.shouldTriggerFileCompletion?.(lines, cursorLine, cursorCol) ?? true;
			},
		}));
	});

	pi.on("input", async (event) => {
		if (event.source === "extension") return { action: "continue" };

		const alias = findCommandAlias(event.text, pi.getCommands());
		if (!alias) return { action: "continue" };

		if (alias.command.source === "extension") {
			pi.sendUserMessage(alias.rewritten);
			return { action: "handled" };
		}

		return { action: "transform", text: alias.rewritten };
	});
}
