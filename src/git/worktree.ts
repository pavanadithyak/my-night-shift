import fs from "node:fs";
import path from "node:path";
import { execCommand } from "./exec.js";
import { logger } from "../logger.js";
import { loadConfig } from "../config.js";

export interface WorktreeResult {
  worktreePath: string;
  branchName: string;
}

export async function ensureTargetRepo(): Promise<string> {
  const config = loadConfig();
  const repoPath = path.resolve(config.targetRepoPath);
  const parentDir = path.dirname(repoPath);

  if (!fs.existsSync(parentDir)) {
    fs.mkdirSync(parentDir, { recursive: true });
  }

  if (fs.existsSync(path.join(repoPath, ".git"))) {
    logger.info(`Target repo exists at ${repoPath}. Fetching origin...`, { repoPath });
    try {
      await execCommand("git", ["fetch", "origin"], { cwd: repoPath });
    } catch (err: any) {
      logger.warn(`Failed to fetch origin in target repo: ${err.message}`);
    }
    return repoPath;
  }

  logger.info(`Target repo not found at ${repoPath}. Cloning https://github.com/${config.targetRepo}.git...`);
  if (!fs.existsSync(parentDir)) {
    fs.mkdirSync(parentDir, { recursive: true });
  }

  const cloneRes = await execCommand("git", ["clone", `https://github.com/${config.targetRepo}.git`, repoPath], { timeoutMs: 300_000 });
  if (cloneRes.exitCode !== 0) {
    throw new Error(`Failed to clone target repo ${config.targetRepo}: ${cloneRes.stderr || cloneRes.stdout}`);
  }

  return repoPath;
}

export async function prepareWorktree(taskId: string): Promise<WorktreeResult> {
  const repoPath = await ensureTargetRepo();
  const branchName = `nightshift/fix-${taskId}`;
  const worktreePath = path.resolve(repoPath, "..", "worktrees", `fix-${taskId}`);

  if (!fs.existsSync(path.dirname(worktreePath))) {
    fs.mkdirSync(path.dirname(worktreePath), { recursive: true });
  }

  // Check if branch already exists locally or remotely
  let branchExists = false;
  try {
    const showRef = await execCommand("git", ["show-ref", "--verify", `--quiet`, `refs/heads/${branchName}`], { cwd: repoPath });
    if (showRef.exitCode === 0) {
      branchExists = true;
    }
  } catch {}

  if (!branchExists) {
    try {
      const lsRemote = await execCommand("git", ["ls-remote", "--exit-code", "origin", `refs/heads/${branchName}`], { cwd: repoPath });
      if (lsRemote.exitCode === 0) {
        branchExists = true;
      }
    } catch {}
  }

  // If worktree directory already exists, prune or remove if stale
  if (fs.existsSync(worktreePath)) {
    logger.info(`Worktree already exists at ${worktreePath}. Reusing or pruning...`, { worktreePath });
    try {
      await execCommand("git", ["worktree", "prune"], { cwd: repoPath });
    } catch {}
  } else {
    // Ensure origin/main is up to date
    try {
      await execCommand("git", ["fetch", "origin", "main"], { cwd: repoPath });
    } catch {}

    const worktreeArgs = ["worktree", "add"];
    if (branchExists) {
      worktreeArgs.push(worktreePath, branchName);
    } else {
      worktreeArgs.push("-b", branchName, worktreePath, "origin/main");
    }

    const wtRes = await execCommand("git", worktreeArgs, { cwd: repoPath });
    if (wtRes.exitCode !== 0) {
      // If worktree add failed because branch already checked out elsewhere, try detaching or forcing / cleaning
      throw new Error(`Failed to create git worktree for ${taskId}: ${wtRes.stderr || wtRes.stdout}`);
    }
  }

  return { worktreePath, branchName };
}

export async function checkExistingPr(branchName: string): Promise<boolean> {
  const repoPath = await ensureTargetRepo();
  try {
    const prRes = await execCommand("gh", ["pr", "list", "--head", branchName, "--state", "open", "--json", "number"], { cwd: repoPath });
    if (prRes.exitCode === 0 && prRes.stdout.trim()) {
      const prs = JSON.parse(prRes.stdout);
      return Array.isArray(prs) && prs.length > 0;
    }
  } catch (err: any) {
    logger.debug(`Could not check existing PR via gh CLI: ${err.message}`);
  }
  return false;
}

export interface DiffBudgetCheck {
  valid: boolean;
  changedFilesCount: number;
  insertions: number;
  deletions: number;
  reason?: string;
}

export async function checkDiffBudget(worktreePath: string): Promise<DiffBudgetCheck> {
  const config = loadConfig();
  const diffStatRes = await execCommand("git", ["diff", "--stat", "origin/main"], { cwd: worktreePath });
  if (diffStatRes.exitCode !== 0) {
    // If no upstream comparison or fresh, compare against HEAD or staged/unstaged
    const statusRes = await execCommand("git", ["status", "--porcelain"], { cwd: worktreePath });
    if (!statusRes.stdout.trim()) {
      return { valid: true, changedFilesCount: 0, insertions: 0, deletions: 0 };
    }
  }

  // Get list of changed files compared to origin/main or HEAD
  const diffNameRes = await execCommand("git", ["diff", "--name-only", "origin/main"], { cwd: worktreePath });
  const unstagedRes = await execCommand("git", ["ls-files", "--others", "--exclude-standard"], { cwd: worktreePath });
  
  const changedFiles = new Set<string>();
  if (diffNameRes.exitCode === 0 && diffNameRes.stdout.trim()) {
    diffNameRes.stdout.split(/\r?\n/).forEach(f => { if (f.trim()) changedFiles.add(f.trim()); });
  }
  if (unstagedRes.exitCode === 0 && unstagedRes.stdout.trim()) {
    unstagedRes.stdout.split(/\r?\n/).forEach(f => { if (f.trim()) changedFiles.add(f.trim()); });
  }

  const changedFilesCount = changedFiles.size;
  if (changedFilesCount > config.maxFiles) {
    return {
      valid: false,
      changedFilesCount,
      insertions: 0,
      deletions: 0,
      reason: `Changed files count (${changedFilesCount}) exceeds maxFiles budget (${config.maxFiles}).`,
    };
  }

  // Check forbidden files (.env, lockfiles, CI workflows)
  for (const file of changedFiles) {
    const lower = file.toLowerCase();
    if (lower.includes(".env") || lower.includes("package-lock.json") || lower.includes("yarn.lock") || lower.includes("pnpm-lock.yaml") || lower.includes(".github/workflows")) {
      return {
        valid: false,
        changedFilesCount,
        insertions: 0,
        deletions: 0,
        reason: `Forbidden file touched in diff: ${file}`,
      };
    }
  }

  // Check total insertions + deletions
  const diffNumRes = await execCommand("git", ["diff", "--numstat", "origin/main"], { cwd: worktreePath });
  let insertions = 0;
  let deletions = 0;

  if (diffNumRes.exitCode === 0 && diffNumRes.stdout.trim()) {
    for (const line of diffNumRes.stdout.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const parts = line.split(/\s+/);
      if (parts.length >= 2) {
        const ins = parseInt(parts[0], 10);
        const del = parseInt(parts[1], 10);
        if (!isNaN(ins)) insertions += ins;
        if (!isNaN(del)) deletions += del;
      }
    }
  }

  const totalLines = insertions + deletions;
  if (totalLines > config.maxLines) {
    return {
      valid: false,
      changedFilesCount,
      insertions,
      deletions,
      reason: `Total insertions + deletions (${totalLines}) exceeds maxLines budget (${config.maxLines}).`,
    };
  }

  return {
    valid: true,
    changedFilesCount,
    insertions,
    deletions,
  };
}
