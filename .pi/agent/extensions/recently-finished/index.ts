import { mkdir, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const STATE_DIR = join(
	process.env.XDG_CACHE_HOME ?? join(homedir(), ".cache"),
	"tmux-fzf-switch",
	"recently-finished",
);

export default function (pi: ExtensionAPI) {
	pi.on("agent_settled", async () => {
		const paneId = process.env.TMUX_PANE;
		if (!process.env.TMUX || !paneId) return;

		await mkdir(STATE_DIR, { recursive: true });
		const path = join(STATE_DIR, paneId.replace(/^%/, ""));
		const temporaryPath = join(dirname(path), `.${process.pid}.tmp`);
		await writeFile(temporaryPath, `${Math.floor(Date.now() / 1000)}\n`, "utf8");
		await rename(temporaryPath, path);
	});
}
