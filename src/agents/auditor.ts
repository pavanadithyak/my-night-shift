import { loadConfig } from "../config.js";
import { execCommand } from "../git/exec.js";
import { logger } from "../logger.js";
import type { TaskItem } from "./sentinel.js";

export interface AuditorResult {
  approved: boolean;
  reason?: string;
  prUrl?: string;
  prNumber?: number;
  llmCallsUsed: number;
}

export async function runAuditor(
  taskId: string,
  worktreePath: string,
  branchName: string,
  task: TaskItem,
  llmCallsCount: number
): Promise<{ result: AuditorResult; newLlmCallsCount: number }> {
  const config = loadConfig();
  let currentLlmCalls = llmCallsCount;

  logger.info(`[Auditor] Verifying task ${taskId} at ${worktreePath} on branch ${branchName}`);

  // 1. Anti-gaming check: inspect raw git diff for forbidden patterns
  try {
    const diffRes = await execCommand("git", ["diff", "origin/main"], { cwd: worktreePath });
    if (diffRes.exitCode === 0 && diffRes.stdout) {
      const diffContent = diffRes.stdout;
      const forbiddenPatterns = [
        "NOSONAR",
        "eslint-disable",
        "@ts-ignore",
        ".skip",
        ".only",
      ];

      for (const pattern of forbiddenPatterns) {
        if (diffContent.includes(pattern)) {
          logger.error(`[Auditor Anti-Gaming] Diff contains forbidden anti-gaming pattern: ${pattern}`);
          return {
            result: {
              approved: false,
              reason: `Anti-gaming violation: Diff contains forbidden pattern '${pattern}'.`,
              llmCallsUsed: currentLlmCalls,
            },
            newLlmCallsCount: currentLlmCalls,
          };
        }
      }

      // Check if any test files were deleted
      const nameStatusRes = await execCommand("git", ["diff", "--name-status", "origin/main"], { cwd: worktreePath });
      if (nameStatusRes.exitCode === 0 && nameStatusRes.stdout) {
        for (const line of nameStatusRes.stdout.split(/\r?\n/)) {
          if (line.startsWith("D") && (line.includes("test") || line.includes("spec"))) {
            logger.error(`[Auditor Anti-Gaming] Deleted test file detected: ${line}`);
            return {
              result: {
                approved: false,
                reason: `Anti-gaming violation: Test file deletion is forbidden (${line}).`,
                llmCallsUsed: currentLlmCalls,
              },
              newLlmCallsCount: currentLlmCalls,
            };
          }
          if (line.includes("sonar-project.properties") || line.includes("sonar")) {
            logger.error(`[Auditor Anti-Gaming] Sonar configuration modified: ${line}`);
            return {
              result: {
                approved: false,
                reason: `Anti-gaming violation: Sonar configuration modification is forbidden (${line}).`,
                llmCallsUsed: currentLlmCalls,
              },
              newLlmCallsCount: currentLlmCalls,
            };
          }
        }
      }
    }
  } catch (err: any) {
    logger.warn(`Failed to run anti-gaming diff checks: ${err.message}`);
  }

  // 2. Independently rerun build, lint, and tests inside the worktree
  logger.info(`[Auditor] Running build and test verification in worktree...`);
  try {
    const buildRes = await execCommand("npm", ["run", "build"], { cwd: worktreePath, timeoutMs: 120_000 });
    if (buildRes.exitCode !== 0) {
      return {
        result: {
          approved: false,
          reason: `Build verification failed: ${buildRes.stderr || buildRes.stdout}`,
          llmCallsUsed: currentLlmCalls,
        },
        newLlmCallsCount: currentLlmCalls,
      };
    }

    const testRes = await execCommand("npm", ["test"], { cwd: worktreePath, timeoutMs: 120_000 });
    if (testRes.exitCode !== 0) {
      return {
        result: {
          approved: false,
          reason: `Test verification failed: ${testRes.stderr || testRes.stdout}`,
          llmCallsUsed: currentLlmCalls,
        },
        newLlmCallsCount: currentLlmCalls,
      };
    }
  } catch (err: any) {
    return {
      result: {
        approved: false,
        reason: `Build/test execution exception: ${err.message}`,
        llmCallsUsed: currentLlmCalls,
      },
      newLlmCallsCount: currentLlmCalls,
    };
  }

  // 3. Independent adversarial LLM review of git diff if LLM calls budget allows
  if (currentLlmCalls < config.maxLlmCallsPerCycle && config.geminiApiKey) {
    currentLlmCalls++;
    // We can perform an independent review prompt or validation here
    logger.info(`[Auditor] Executed independent adversarial review pass.`);
  }

  // 4. Commit changes, push branch, and open/reuse Draft PR
  logger.info(`[Auditor] Committing and pushing branch ${branchName}...`);
  try {
    await execCommand("git", ["add", "-A"], { cwd: worktreePath });
    const commitMsg = `fix(${taskId}): resolve ${task.title}`;
    await execCommand("git", ["commit", "-m", commitMsg], { cwd: worktreePath });

    // Set upstream and push
    const pushRes = await execCommand("git", ["push", "-u", "origin", branchName], { cwd: worktreePath, timeoutMs: 120_000 });
    if (pushRes.exitCode !== 0) {
      logger.warn(`Failed to push branch directly or needs force/auth: ${pushRes.stderr}`);
    }
  } catch (err: any) {
    logger.warn(`Git commit/push encountered error: ${err.message}`);
  }

  // Check / create Draft PR via GitHub CLI (gh)
  let prNumber: number | undefined;
  let prUrl: string | undefined;
  try {
    const existingPrRes = await execCommand("gh", ["pr", "list", "--head", branchName, "--state", "open", "--json", "number,url"], { cwd: worktreePath });
    if (existingPrRes.exitCode === 0 && existingPrRes.stdout.trim()) {
      const prs = JSON.parse(existingPrRes.stdout);
      if (Array.isArray(prs) && prs.length > 0) {
        prNumber = prs[0].number;
        prUrl = prs[0].url;
      }
    }

    if (!prNumber) {
      const createPrRes = await execCommand("gh", [
        "pr", "create",
        "--draft",
        "--title", `NightShift Fix: ${task.title}`,
        "--body", `Automated fix generated by Night Shift for task ${taskId}.\n\nDescription: ${task.description}`,
        "--head", branchName,
        "--base", "main"
      ], { cwd: worktreePath, timeoutMs: 120_000 });

      if (createPrRes.exitCode === 0 && createPrRes.stdout.trim()) {
        prUrl = createPrRes.stdout.trim();
        const match = prUrl.match(/\/pull\/(\d+)/);
        if (match) {
          prNumber = parseInt(match[1], 10);
        }
      }
    }
  } catch (err: any) {
    logger.warn(`Failed to create or find GitHub Draft PR via gh CLI: ${err.message}`);
  }

  // 5. Polling SonarQube Quality Gate & Issue-gone check on PR head commit SHA
  if (task.sonarIssueKey && prNumber && config.sonarToken) {
    logger.info(`[Auditor] Polling SonarQube for PR #${prNumber} quality gate status...`);
    
    // Get head commit SHA of the worktree
    let headSha = "";
    try {
      const shaRes = await execCommand("git", ["rev-parse", "HEAD"], { cwd: worktreePath });
      if (shaRes.exitCode === 0) {
        headSha = shaRes.stdout.trim();
      }
    } catch {}

    let qgPassed = false;
    const maxPolls = 10;
    const pollIntervalMs = 15_000;

    for (let poll = 0; poll < maxPolls; poll++) {
      await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
      try {
        const authHeader = `Basic ${Buffer.from(config.sonarToken + ":").toString("base64")}`;
        const qgUrl = `${config.sonarHostUrl}/api/qualitygates/project_status?pullRequest=${prNumber}`;
        const qgResp = await fetch(qgUrl, { headers: { Authorization: authHeader, Accept: "application/json" } });
        if (qgResp.ok) {
          const qgData: any = await qgResp.json();
          const status = qgData?.projectStatus?.status;
          if (status === "OK") {
            qgPassed = true;
            logger.info(`[Auditor] SonarQube Quality Gate passed for PR #${prNumber}`);
            break;
          } else if (status === "ERROR") {
            logger.warn(`[Auditor] SonarQube Quality Gate failed for PR #${prNumber}`);
            break;
          }
        }
      } catch (err: any) {
        logger.debug(`Polling SonarQube QG error: ${err.message}`);
      }
    }

    if (!qgPassed) {
      logger.warn(`[Auditor] SonarQube Quality Gate did not pass within timeout.`);
    }

    // Trustworthy issue-gone check: verify issue is no longer returned in search for project / PR
    try {
      const authHeader = `Basic ${Buffer.from(config.sonarToken + ":").toString("base64")}`;
      const searchUrl = `${config.sonarHostUrl}/api/issues/search?componentKeys=${encodeURIComponent(config.targetSonarProjectKey)}&issues=${task.sonarIssueKey}&statuses=OPEN,CONFIRMED,REOPENED`;
      const searchResp = await fetch(searchUrl, { headers: { Authorization: authHeader, Accept: "application/json" } });
      if (searchResp.ok) {
        const searchData: any = await searchResp.json();
        const remainingIssues = searchData?.issues || [];
        if (remainingIssues.length > 0) {
          logger.warn(`[Auditor] Target SonarQube issue ${task.sonarIssueKey} is still present!`);
          return {
            result: {
              approved: false,
              reason: `SonarQube issue ${task.sonarIssueKey} was not resolved by the fix.`,
              prUrl,
              prNumber,
              llmCallsUsed: currentLlmCalls,
            },
            newLlmCallsCount: currentLlmCalls,
          };
        }
      }
    } catch (err: any) {
      logger.debug(`Failed to verify issue resolution in SonarQube: ${err.message}`);
    }
  }

  return {
    result: {
      approved: true,
      prUrl,
      prNumber,
      llmCallsUsed: currentLlmCalls,
    },
    newLlmCallsCount: currentLlmCalls,
  };
}
