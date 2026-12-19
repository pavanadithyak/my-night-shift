import path from "node:path";
import { loadConfig } from "../config.js";
import { execCommand } from "../git/exec.js";
import { logger } from "../logger.js";
import { createCheckpoint } from "../state/checkpoint.js";
import { checkDiffBudget, type DiffBudgetCheck } from "../git/worktree.js";
import type { TaskItem } from "./sentinel.js";

export interface SurgeonResult {
  success: boolean;
  error?: string;
  diffBudget?: DiffBudgetCheck;
  llmCallsUsed: number;
}

export async function runSurgeon(
  taskId: string,
  worktreePath: string,
  task: TaskItem,
  llmCallsCount: number
): Promise<{ result: SurgeonResult; newLlmCallsCount: number }> {
  const config = loadConfig();
  let currentLlmCalls = llmCallsCount;

  if (currentLlmCalls >= config.maxLlmCallsPerCycle) {
    return {
      result: {
        success: false,
        error: `Max LLM calls per cycle (${config.maxLlmCallsPerCycle}) reached. Surgeon aborted.`,
        llmCallsUsed: currentLlmCalls,
      },
      newLlmCallsCount: currentLlmCalls,
    };
  }

  logger.info(`[Surgeon] Starting work on task ${taskId} at ${worktreePath}`, { taskTitle: task.title });

  // Save atomic checkpoint before execution
  try {
    await createCheckpoint(worktreePath, `pre-surgeon-${taskId}`);
  } catch (err: any) {
    logger.warn(`Failed to create pre-surgeon checkpoint: ${err.message}`);
  }

  // Construct prompt for tirion or LLM fix execution
  const promptText = `You are a precision code surgeon fixing a bug or code smell in a TypeScript/Node.js repository.
Task: ${task.title}
Description: ${task.description}
Target File: ${task.targetFile || "Unknown"}
Instructions:
1. Make the most minimal, robust, and targeted fix possible.
2. Do NOT touch lockfiles (.lock, package-lock.json), .env files, or CI workflow files.
3. Do NOT exceed the change budget (max ${config.maxFiles} files, max ${config.maxLines} total insertions+deletions).
4. Do NOT add NOSONAR, eslint-disable, @ts-ignore, or skip tests.`;

  let success = false;
  let errorMsg: string | undefined;

  try {
    currentLlmCalls++;
    // Execute tirion prompt or specialized node script / LLM invocation
    // Here we invoke tirion or use a deterministic / LLM script execution
    const tirionRes = await execCommand("npx", ["tsx", "quickstart.ts", "--prompt", promptText], {
      cwd: worktreePath,
      timeoutMs: 180_000, // 3 minutes timeout
    });

    if (tirionRes.exitCode === 0) {
      success = true;
    } else {
      errorMsg = `Tirion execution exited with code ${tirionRes.exitCode}: ${tirionRes.stderr || tirionRes.stdout}`;
      logger.warn(errorMsg);
    }
  } catch (err: any) {
    errorMsg = `Surgeon execution exception: ${err.message}`;
    logger.error(errorMsg);
  }

  // Save atomic checkpoint after execution
  try {
    await createCheckpoint(worktreePath, `post-surgeon-${taskId}`);
  } catch (err: any) {
    logger.warn(`Failed to create post-surgeon checkpoint: ${err.message}`);
  }

  // Enforce diff budget
  const diffBudget = await checkDiffBudget(worktreePath);
  if (!diffBudget.valid) {
    logger.error(`[Surgeon] Diff budget violation: ${diffBudget.reason}`);
    // Revert changes via git reset hard
    try {
      await execCommand("git", ["reset", "--hard", "HEAD"], { cwd: worktreePath });
      await execCommand("git", ["clean", "-fd"], { cwd: worktreePath });
    } catch {}

    return {
      result: {
        success: false,
        error: `Diff budget exceeded: ${diffBudget.reason}`,
        diffBudget,
        llmCallsUsed: currentLlmCalls,
      },
      newLlmCallsCount: currentLlmCalls,
    };
  }

  if (!success) {
    return {
      result: {
        success: false,
        error: errorMsg || "Surgeon failed to execute fix successfully.",
        diffBudget,
        llmCallsUsed: currentLlmCalls,
      },
      newLlmCallsCount: currentLlmCalls,
    };
  }

  return {
    result: {
      success: true,
      diffBudget,
      llmCallsUsed: currentLlmCalls,
    },
    newLlmCallsCount: currentLlmCalls,
  };
}
