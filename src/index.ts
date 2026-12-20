import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { loadConfig } from "./config.js";
import { logger } from "./logger.js";
import { execCommand } from "./git/exec.js";
import { ensureTargetRepo, prepareWorktree } from "./git/worktree.js";
import { scanAndRankTasks, type TaskItem } from "./agents/sentinel.js";
import { runSurgeon } from "./agents/surgeon.js";
import { runAuditor } from "./agents/auditor.js";
import { generateMorningReport } from "./report.js";
import { rememberFailure } from "./agents/sentinel.js";

const STATE_FILE = path.resolve("state", "nightshift-state.json");

interface NightShiftState {
  currentStep: "IDLE" | "SENTINEL_DONE" | "WORKTREE_CREATED" | "SURGEON_DONE" | "PUSHED" | "PR_OPENED";
  activeTaskId?: string;
  chaosKillsCount: number;
  circuitOpenUntil?: number;
  cycleStartTime: number;
  prLedger: Array<{
    prUrl?: string;
    prNumber?: number;
    issueKey?: string;
    title: string;
    headSha?: string;
    status: string;
  }>;
  needsHumanQueue: Array<{
    taskId: string;
    title: string;
    reason: string;
  }>;
  timeline: Array<{
    timestamp: string;
    event: string;
  }>;
}

function loadState(): NightShiftState {
  try {
    if (fs.existsSync(STATE_FILE)) {
      return JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
    }
  } catch {}
  return {
    currentStep: "IDLE",
    chaosKillsCount: 0,
    cycleStartTime: Date.now(),
    prLedger: [],
    needsHumanQueue: [],
    timeline: [],
  };
}

function saveState(state: NightShiftState) {
  try {
    if (!fs.existsSync("state")) {
      fs.mkdirSync("state", { recursive: true });
    }
    fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2), "utf8");
  } catch (err: any) {
    logger.error(`Failed to save state: ${err.message}`);
  }
}

async function runPreflight(): Promise<boolean> {
  const config = loadConfig();
  logger.info(`Running Night Shift Preflight Checks...`);
  let ok = true;

  // Check git
  try {
    const gitRes = await execCommand("git", ["--version"]);
    if (gitRes.exitCode === 0) {
      logger.info(`[Preflight] git: OK (${gitRes.stdout.trim()})`);
    } else {
      logger.error(`[Preflight] git check failed.`);
      ok = false;
    }
  } catch {
    logger.error(`[Preflight] git not found.`);
    ok = false;
  }

  // Check gh CLI auth status
  try {
    const ghRes = await execCommand("gh", ["auth", "status"]);
    if (ghRes.exitCode === 0) {
      logger.info(`[Preflight] gh CLI auth: OK`);
    } else {
      logger.warn(`[Preflight] gh CLI auth warning/failure: ${ghRes.stderr || ghRes.stdout}`);
    }
  } catch {
    logger.warn(`[Preflight] gh CLI not available or not logged in.`);
  }

  // Check tirion / node
  try {
    if (fs.existsSync("quickstart.ts")) {
      logger.info(`[Preflight] tirion quickstart.ts: OK`);
    } else {
      logger.error(`[Preflight] quickstart.ts missing.`);
      ok = false;
    }
  } catch {
    ok = false;
  }

  // Check Sonar tokens & reachability
  if (!config.sonarToken) {
    logger.error(`[Preflight] SONAR_TOKEN is missing.`);
    ok = false;
  } else {
    try {
      const authHeader = `Basic ${Buffer.from(config.sonarToken + ":").toString("base64")}`;
      const url = `${config.sonarHostUrl}/api/project_analyses/search?project=${encodeURIComponent(config.targetSonarProjectKey)}&ps=1`;
      const res = await fetch(url, { headers: { Authorization: authHeader } });
      if (res.ok) {
        logger.info(`[Preflight] SonarQube target project reachable: ${config.targetSonarProjectKey}`);
      } else {
        logger.warn(`[Preflight] SonarQube target project check returned status ${res.status}`);
      }
    } catch (err: any) {
      logger.warn(`[Preflight] SonarQube reachability check warning: ${err.message}`);
    }
  }

  // Check Gemini API key
  if (!config.geminiApiKey) {
    logger.warn(`[Preflight] GEMINI_API_KEY is not set. LLM features will be limited.`);
  } else {
    logger.info(`[Preflight] GEMINI_API_KEY: Present`);
  }

  return ok;
}

async function runCycle(isChaosEnabled: boolean): Promise<void> {
  const config = loadConfig();
  const state = loadState();

  // Check circuit breaker
  if (state.circuitOpenUntil && Date.now() < state.circuitOpenUntil) {
    logger.warn(`[Circuit Breaker] OPEN. Pausing cycle until ${new Date(state.circuitOpenUntil).toISOString()}`);
    return;
  }

  state.timeline.push({ timestamp: new Date().toISOString(), event: `Cycle started at step ${state.currentStep}` });
  saveState(state);

  // Ensure target repo exists
  let targetRepoPath: string;
  try {
    targetRepoPath = await ensureTargetRepo();
  } catch (err: any) {
    logger.error(`Failed to ensure target repo: ${err.message}`);
    return;
  }

  // 1. Sentinel / Task scanning & ranking
  let tasks: TaskItem[] = [];
  if (state.currentStep === "IDLE") {
    logger.info(`[Sentinel] Scanning and ranking tasks...`);
    tasks = await scanAndRankTasks(targetRepoPath);
    if (tasks.length === 0) {
      logger.info(`[Sentinel] No tasks found to process.`);
      return;
    }
    const bestTask = tasks[0];
    state.activeTaskId = bestTask.id;
    state.currentStep = "SENTINEL_DONE";
    state.timeline.push({ timestamp: new Date().toISOString(), event: `SENTINEL_DONE: Selected task ${bestTask.id} (${bestTask.title})` });
    saveState(state);

    if (isChaosEnabled && Math.random() < 0.25 && state.chaosKillsCount < config.maxChaosKills) {
      state.chaosKillsCount++;
      saveState(state);
      logger.warn(`[CHAOS] Triggered chaos kill at SENTINEL_DONE! Exiting 137.`);
      process.exit(137);
    }
  }

  // Find active task item if recovering
  const allTasks = await scanAndRankTasks(targetRepoPath);
  const activeTask = allTasks.find(t => t.id === state.activeTaskId) || allTasks[0];
  if (!activeTask) {
    logger.info(`No active task found to execute.`);
    state.currentStep = "IDLE";
    saveState(state);
    return;
  }

  // 2. Worktree creation
  let worktreePath = "";
  let branchName = "";
  if (state.currentStep === "SENTINEL_DONE") {
    logger.info(`[Worktree] Preparing worktree for task ${activeTask.id}...`);
    const wt = await prepareWorktree(activeTask.id);
    worktreePath = wt.worktreePath;
    branchName = wt.branchName;
    state.currentStep = "WORKTREE_CREATED";
    state.timeline.push({ timestamp: new Date().toISOString(), event: `WORKTREE_CREATED: Prepared at ${worktreePath}` });
    saveState(state);

    if (isChaosEnabled && Math.random() < 0.25 && state.chaosKillsCount < config.maxChaosKills) {
      state.chaosKillsCount++;
      saveState(state);
      logger.warn(`[CHAOS] Triggered chaos kill at WORKTREE_CREATED! Exiting 137.`);
      process.exit(137);
    }
  } else {
    const wt = await prepareWorktree(activeTask.id);
    worktreePath = wt.worktreePath;
    branchName = wt.branchName;
  }

  // 3. Surgeon execution
  let llmCallsCount = 0;
  if (state.currentStep === "WORKTREE_CREATED") {
    logger.info(`[Surgeon] Executing surgeon for task ${activeTask.id}...`);
    const surgeonRes = await runSurgeon(activeTask.id, worktreePath, activeTask, llmCallsCount);
    llmCallsCount = surgeonRes.newLlmCallsCount;

    if (!surgeonRes.result.success) {
      logger.error(`[Surgeon] Failed: ${surgeonRes.result.error}`);
      state.needsHumanQueue.push({
        taskId: activeTask.id,
        title: activeTask.title,
        reason: surgeonRes.result.error || "Surgeon failed",
      });
      if (activeTask.sonarRuleKey) {
        rememberFailure(config.targetRepo, activeTask.sonarRuleKey);
      }
      state.currentStep = "IDLE";
      saveState(state);
      return;
    }

    state.currentStep = "SURGEON_DONE";
    state.timeline.push({ timestamp: new Date().toISOString(), event: `SURGEON_DONE: Successfully modified code for ${activeTask.id}` });
    saveState(state);

    if (isChaosEnabled && Math.random() < 0.25 && state.chaosKillsCount < config.maxChaosKills) {
      state.chaosKillsCount++;
      saveState(state);
      logger.warn(`[CHAOS] Triggered chaos kill at SURGEON_DONE! Exiting 137.`);
      process.exit(137);
    }
  }

  // 4. Auditor verification & PR creation
  if (state.currentStep === "SURGEON_DONE" || state.currentStep === "PUSHED" || state.currentStep === "PR_OPENED") {
    logger.info(`[Auditor] Verifying task ${activeTask.id}...`);
    const auditorRes = await runAuditor(activeTask.id, worktreePath, branchName, activeTask, llmCallsCount);
    llmCallsCount = auditorRes.newLlmCallsCount;

    if (!auditorRes.result.approved) {
      logger.error(`[Auditor] Rejected: ${auditorRes.result.reason}`);
      state.needsHumanQueue.push({
        taskId: activeTask.id,
        title: activeTask.title,
        reason: auditorRes.result.reason || "Auditor rejected change",
      });
      if (activeTask.sonarRuleKey) {
        rememberFailure(config.targetRepo, activeTask.sonarRuleKey);
      }
      state.currentStep = "IDLE";
      saveState(state);
      return;
    }

    state.prLedger.push({
      prUrl: auditorRes.result.prUrl,
      prNumber: auditorRes.result.prNumber,
      issueKey: activeTask.sonarIssueKey,
      title: activeTask.title,
      status: "Draft PR Open & Verified",
    });

    state.currentStep = "IDLE";
    state.timeline.push({ timestamp: new Date().toISOString(), event: `PR_OPENED: Draft PR #${auditorRes.result.prNumber || "unknown"} created and verified.` });
    saveState(state);
  }

  // Generate morning report update
  try {
    generateMorningReport(state);
  } catch (err: any) {
    logger.warn(`Failed to generate morning report: ${err.message}`);
  }
}

async function main() {
  const args = process.argv.slice(2);
  const isPreflight = args.includes("--preflight");
  const isOnce = args.includes("--once");
  const isChaos = args.includes("--chaos");

  if (isPreflight) {
    const success = await runPreflight();
    process.exit(success ? 0 : 1);
  }

  const state = loadState();
  if (state.currentStep !== "IDLE") {
    logger.info(`[RECOVERED] Resuming from step '${state.currentStep}' with active task ID '${state.activeTaskId || "none"}'`);
  }

  if (isOnce) {
    logger.info(`Running single Night Shift cycle (--once)...`);
    await runCycle(isChaos);
    generateMorningReport(loadState());
    logger.info(`Single cycle completed.`);
    return;
  }

  // Overnight supervisor loop: 6.5 hours total runtime, 20-minute cycle interval
  const maxRuntimeMs = 6.5 * 60 * 60 * 1000;
  const cycleIntervalMs = 20 * 60 * 1000;
  const startTime = Date.now();

  logger.info(`Starting Night Shift overnight supervisor loop (max runtime 6.5h, interval 20m)...`);

  while (Date.now() - startTime < maxRuntimeMs) {
    try {
      await runCycle(isChaos);
    } catch (err: any) {
      logger.error(`Cycle error: ${err.message}`);
    }

    logger.info(`Sleeping for 20 minutes until next cycle...`);
    await new Promise((resolve) => setTimeout(resolve, cycleIntervalMs));
  }

  generateMorningReport(loadState());
  logger.info(`Night Shift overnight session completed successfully.`);
}

const isDirectRun =
  Boolean(process.argv[1]) &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectRun) {
  main().catch((err) => {
    logger.error(`Fatal error in main: ${err.message}`);
    try {
      const state = loadState();
      state.timeline.push({ timestamp: new Date().toISOString(), event: `FATAL_ERROR: ${err.message}` });
      generateMorningReport(state);
    } catch {}
    // Allow pending logs/handles to flush gracefully before exiting
    setTimeout(() => {
      process.exit(1);
    }, 500);
  });
}
