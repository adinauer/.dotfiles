import * as path from "node:path";
import * as fsp from "node:fs/promises";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { type CandidatePatch, ensureDir, expandHome, truncateText } from "./state";

export interface ExecOk {
  stdout: string;
  stderr: string;
}

export async function execGit(pi: ExtensionAPI, cwd: string, args: string[], signal?: AbortSignal): Promise<ExecOk> {
  const result = await pi.exec("git", ["-C", cwd, ...args], { signal });
  if (result.code !== 0) {
    throw new Error(`git ${args.join(" ")} failed\n${truncateText(result.stderr || result.stdout || "", 4000)}`);
  }
  return { stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

export async function validateRepo(pi: ExtensionAPI, repoInput: string, signal?: AbortSignal): Promise<string> {
  const repo = path.resolve(expandHome(repoInput));
  const root = (await execGit(pi, repo, ["rev-parse", "--show-toplevel"], signal)).stdout.trim();
  if (!root) throw new Error(`Not a git repository: ${repo}`);
  const name = path.basename(root);
  if (name !== "sentry-java") throw new Error(`Expected sentry-java repository, got ${root}`);
  return root;
}

export async function resolveRef(pi: ExtensionAPI, repo: string, ref: string, signal?: AbortSignal): Promise<string> {
  return (await execGit(pi, repo, ["rev-parse", "--verify", `${ref}^{commit}`], signal)).stdout.trim();
}

export async function isDirty(pi: ExtensionAPI, repo: string, signal?: AbortSignal): Promise<boolean> {
  const status = (await execGit(pi, repo, ["status", "--porcelain"], signal)).stdout.trim();
  return status.length > 0;
}

export async function createWorktree(pi: ExtensionAPI, repo: string, worktreePath: string, branchName: string, baselineSha: string, signal?: AbortSignal): Promise<void> {
  await ensureDir(path.dirname(worktreePath));
  try {
    await fsp.access(worktreePath);
    throw new Error(`Worktree already exists: ${worktreePath}`);
  } catch (error: any) {
    if (error?.code !== "ENOENT") throw error;
  }
  await execGit(pi, repo, ["worktree", "add", "-b", branchName, worktreePath, baselineSha], signal);
}

export async function currentCommit(pi: ExtensionAPI, worktreePath: string, signal?: AbortSignal): Promise<string> {
  return (await execGit(pi, worktreePath, ["rev-parse", "HEAD"], signal)).stdout.trim();
}

export async function worktreeDirty(pi: ExtensionAPI, worktreePath: string, signal?: AbortSignal): Promise<boolean> {
  return isDirty(pi, worktreePath, signal);
}

export async function candidatePatch(pi: ExtensionAPI, worktreePath: string, baseCommitSha: string, signal?: AbortSignal, contextLines = 12): Promise<CandidatePatch> {
  const diff = await execGit(pi, worktreePath, [
    "diff",
    `--unified=${contextLines}`,
    "--no-ext-diff",
    baseCommitSha,
    "--",
    ".",
    ":(exclude).autoresearch",
    ":(exclude)autoresearch.md",
    ":(exclude)autoresearch.jsonl",
    ":(exclude)autoresearch.ideas.md",
    ":(exclude)autoresearch-report.html",
  ], signal);
  return { baseCommitSha, contextLines, diff: diff.stdout };
}

function splitNullDelimited(value: string): string[] {
  return value.split("\0").filter(Boolean);
}

function preserveAutoresearchFile(file: string): boolean {
  return file === ".autoresearch" ||
    file.startsWith(".autoresearch/") ||
    file === ".claude/settings.json" ||
    file.startsWith(".pi/") ||
    file === "autoresearch.md" ||
    file === "autoresearch.jsonl" ||
    file === "autoresearch.ideas.md" ||
    file === "autoresearch-report.html";
}

export async function resetToCommit(pi: ExtensionAPI, worktreePath: string, sha: string, signal?: AbortSignal): Promise<void> {
  const tracked = new Set<string>();
  const diff = await execGit(pi, worktreePath, ["diff", "--name-only", "-z", sha, "--", "."], signal);
  const cached = await execGit(pi, worktreePath, ["diff", "--cached", "--name-only", "-z", sha, "--", "."], signal);
  for (const file of [...splitNullDelimited(diff.stdout), ...splitNullDelimited(cached.stdout)]) {
    if (!preserveAutoresearchFile(file)) tracked.add(file);
  }

  const files = [...tracked];
  for (let i = 0; i < files.length; i += 100) {
    await execGit(pi, worktreePath, ["checkout", sha, "--", ...files.slice(i, i + 100)], signal);
  }

  const untracked = await execGit(pi, worktreePath, ["ls-files", "--others", "--exclude-standard", "-z"], signal);
  for (const file of splitNullDelimited(untracked.stdout)) {
    if (preserveAutoresearchFile(file)) continue;
    await fsp.rm(path.join(worktreePath, file), { force: true, recursive: true });
  }
}

export async function tagCandidate(pi: ExtensionAPI, worktreePath: string, tagName: string, sha: string, signal?: AbortSignal): Promise<void> {
  await execGit(pi, worktreePath, ["tag", "-f", tagName, sha], signal);
}

export async function commitCandidate(pi: ExtensionAPI, worktreePath: string, baseSha: string, summary: string, signal?: AbortSignal): Promise<string> {
  await execGit(pi, worktreePath, ["add", "-A"], signal);
  await execGit(pi, worktreePath, ["restore", "--staged", "--", ".autoresearch", "autoresearch.md", "autoresearch.jsonl", "autoresearch.ideas.md", "autoresearch-report.html"], signal);

  const diff = await execGit(pi, worktreePath, ["diff", "--cached", "--name-only"], signal);
  if (!diff.stdout.trim()) {
    return baseSha;
  }

  const subject = `autoresearch: ${summary.replace(/\s+/g, " ").trim().slice(0, 72) || "candidate"}`;
  const tree = (await execGit(pi, worktreePath, ["write-tree"], signal)).stdout.trim();
  return (await execGit(pi, worktreePath, ["commit-tree", tree, "-p", baseSha, "-m", subject], signal)).stdout.trim();
}
