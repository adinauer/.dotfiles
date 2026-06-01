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

const EXCLUDE_PATHSPECS = [
  ":(exclude).autoresearch",
  ":(exclude).claude/settings.json",
  ":(exclude).pi",
  ":(exclude).pi/**",
  ":(exclude)autoresearch.md",
  ":(exclude)autoresearch.jsonl",
  ":(exclude)autoresearch.ideas.md",
  ":(exclude)autoresearch-report.html",
];

export async function candidatePatch(pi: ExtensionAPI, worktreePath: string, baseCommitSha: string, signal?: AbortSignal, contextLines = 12): Promise<CandidatePatch> {
  // Mark untracked new files as intent-to-add so git diff sees them.
  await execGit(pi, worktreePath, ["add", "-N", "--", ".", ...EXCLUDE_PATHSPECS], signal);
  try {
    const diff = await execGit(pi, worktreePath, [
      "diff",
      `--unified=${contextLines}`,
      "--no-ext-diff",
      baseCommitSha,
      "--",
      ".",
      ...EXCLUDE_PATHSPECS,
    ], signal);
    return { baseCommitSha, contextLines, diff: diff.stdout };
  } finally {
    // Remove intent-to-add markers to restore untracked state.
    await execGit(pi, worktreePath, ["reset", "HEAD", "--", "."], signal).catch(() => undefined);
  }
}

export async function currentBranchName(pi: ExtensionAPI, worktreePath: string, signal?: AbortSignal): Promise<string | null> {
  const branch = (await execGit(pi, worktreePath, ["branch", "--show-current"], signal)).stdout.trim();
  return branch || null;
}

async function branchExists(pi: ExtensionAPI, worktreePath: string, branchName: string, signal?: AbortSignal): Promise<boolean> {
  const result = await pi.exec("git", ["-C", worktreePath, "rev-parse", "--verify", "--quiet", `refs/heads/${branchName}`], { signal });
  return result.code === 0;
}

export async function switchToAttemptBranch(pi: ExtensionAPI, worktreePath: string, branchName: string, baselineSha: string, signal?: AbortSignal): Promise<void> {
  if (await branchExists(pi, worktreePath, branchName, signal)) {
    await execGit(pi, worktreePath, ["switch", branchName], signal);
    const head = await currentCommit(pi, worktreePath, signal);
    if (head !== baselineSha) throw new Error(`Attempt branch ${branchName} already exists at ${head}, not baseline ${baselineSha}.`);
    return;
  }
  await execGit(pi, worktreePath, ["switch", "-c", branchName, baselineSha], signal);
}

export async function ensureOnAttemptBranch(pi: ExtensionAPI, worktreePath: string, branchName: string, baselineSha: string, signal?: AbortSignal): Promise<void> {
  const currentBranch = await currentBranchName(pi, worktreePath, signal);
  if (currentBranch === branchName) return;

  const head = await currentCommit(pi, worktreePath, signal);
  if (head !== baselineSha) {
    throw new Error(`Expected attempt ${branchName} to start from baseline ${baselineSha}, but current branch ${currentBranch ?? "detached HEAD"} is at ${head}.`);
  }
  if (await branchExists(pi, worktreePath, branchName, signal)) {
    throw new Error(`Attempt branch already exists but is not checked out: ${branchName}`);
  }
  await execGit(pi, worktreePath, ["switch", "-c", branchName], signal);
}

export async function tagCandidate(pi: ExtensionAPI, worktreePath: string, tagName: string, sha: string, signal?: AbortSignal): Promise<void> {
  await execGit(pi, worktreePath, ["tag", tagName, sha], signal);
}

export async function commitCandidate(pi: ExtensionAPI, worktreePath: string, summary: string, signal?: AbortSignal): Promise<string> {
  await execGit(pi, worktreePath, [
    "add",
    "-A",
    "--",
    ".",
    ":(exclude).autoresearch/**",
    ...EXCLUDE_PATHSPECS,
  ], signal);

  const diff = await execGit(pi, worktreePath, ["diff", "--cached", "--name-only"], signal);
  if (!diff.stdout.trim()) return currentCommit(pi, worktreePath, signal);

  const subject = `autoresearch: ${summary.replace(/\s+/g, " ").trim().slice(0, 72) || "candidate"}`;
  await execGit(pi, worktreePath, ["commit", "--no-verify", "-m", subject], signal);
  return currentCommit(pi, worktreePath, signal);
}
