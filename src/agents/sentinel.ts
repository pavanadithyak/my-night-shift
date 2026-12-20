import fs from "node:fs";
import path from "node:path";
import { loadConfig } from "../config.js";
import { execCommand } from "../git/exec.js";
import { logger } from "../logger.js";
import { checkExistingPr } from "../git/worktree.js";

// Try importing omega-memory safely with local fallback
let rememberFailure: (repo: string, ruleKey: string) => void = () => {};
let getQuarantinedRules: (repo: string) => Set<string> = () => new Set();

try {
  // @ts-ignore
  const omegaMemory = await import("@future-agi/omega-memory");
  if (omegaMemory && typeof omegaMemory.recordFailure === "function") {
    rememberFailure = (repo, ruleKey) => omegaMemory.recordFailure(repo, ruleKey);
  }
  if (omegaMemory && typeof omegaMemory.getQuarantinedRules === "function") {
    getQuarantinedRules = (repo) => new Set(omegaMemory.getQuarantinedRules(repo) || []);
  }
} catch {
  // Local fallback persistence for quarantined rules in state/quarantine.json
  const quarantinePath = path.resolve("state", "quarantine.json");
  rememberFailure = (repo, ruleKey) => {
    try {
      if (!fs.existsSync("state")) fs.mkdirSync("state", { recursive: true });
      let data: Record<string, string[]> = {};
      if (fs.existsSync(quarantinePath)) {
        data = JSON.parse(fs.readFileSync(quarantinePath, "utf8"));
      }
      data[repo] = data[repo] || [];
      if (!data[repo].includes(ruleKey)) data[repo].push(ruleKey);
      fs.writeFileSync(quarantinePath, JSON.stringify(data, null, 2), "utf8");
    } catch {}
  };
  getQuarantinedRules = (repo) => {
    try {
      if (fs.existsSync(quarantinePath)) {
        const data = JSON.parse(fs.readFileSync(quarantinePath, "utf8"));
        return new Set(data[repo] || []);
      }
    } catch {}
    return new Set();
  };
}

export { rememberFailure, getQuarantinedRules };

export interface SonarIssue {
  key: string;
  rule: string;
  severity: string;
  component: string;
  message: string;
  effort?: string;
  type?: string;
}

export interface TaskItem {
  id: string;
  type: "sonar" | "churn" | "doc-drift";
  title: string;
  description: string;
  targetFile?: string;
  sonarIssueKey?: string;
  sonarRuleKey?: string;
  severity: string;
  score: number;
  effortEstimateMinutes: number;
}

export async function fetchSonarIssues(): Promise<SonarIssue[]> {
  const config = loadConfig();
  if (!config.sonarToken) {
    logger.warn("SONAR_TOKEN not set. Skipping SonarQube issue fetching.");
    return [];
  }

  try {
    const authHeader = `Basic ${Buffer.from(config.sonarToken + ":").toString("base64")}`;
    const url = `${config.sonarHostUrl}/api/issues/search?componentKeys=${encodeURIComponent(config.targetSonarProjectKey)}&statuses=OPEN,CONFIRMED,REOPENED&ps=50`;
    
    logger.info(`Fetching SonarQube issues from ${url}`);
    const response = await fetch(url, {
      headers: {
        Authorization: authHeader,
        Accept: "application/json",
      },
    });

    if (!response.ok) {
      logger.warn(`SonarQube API returned status ${response.status}: ${response.statusText}`);
      return [];
    }

    const data: any = await response.json();
    if (data && Array.isArray(data.issues)) {
      return data.issues.map((i: any) => ({
        key: i.key,
        rule: i.rule,
        severity: i.severity || "MAJOR",
        component: i.component || "",
        message: i.message || "",
        effort: i.effort || "15min",
        type: i.type || "CODE_SMELL",
      }));
    }
  } catch (err: any) {
    logger.error(`Failed to fetch SonarQube issues: ${err.message}`);
  }

  return [];
}

export async function getGitChurn(repoPath: string): Promise<Map<string, number>> {
  const churnMap = new Map<string, number>();
  try {
    const res = await execCommand("git", ["log", "--pretty=format:", "--name-only", "-n", "50"], { cwd: repoPath });
    if (res.exitCode === 0 && res.stdout.trim()) {
      for (const line of res.stdout.split(/\r?\n/)) {
        const file = line.trim();
        if (file) {
          churnMap.set(file, (churnMap.get(file) || 0) + 1);
        }
      }
    }
  } catch (err: any) {
    logger.debug(`Failed to compute git log churn: ${err.message}`);
  }
  return churnMap;
}

export function checkDocDrift(repoPath: string): TaskItem[] {
  const tasks: TaskItem[] = [];
  try {
    const packageJsonPath = path.join(repoPath, "package.json");
    const readmePath = path.join(repoPath, "README.md");
    const envExamplePath = path.join(repoPath, ".env.example");

    if (fs.existsSync(packageJsonPath) && fs.existsSync(readmePath)) {
      const packageJson = JSON.parse(fs.readFileSync(packageJsonPath, "utf8"));
      const readmeContent = fs.readFileSync(readmePath, "utf8");
      const scripts = packageJson.scripts || {};

      for (const scriptName of Object.keys(scripts)) {
        if (!readmeContent.includes(scriptName)) {
          tasks.push({
            id: `doc-drift-script-${scriptName}`,
            type: "doc-drift",
            title: `Document missing script npm run ${scriptName} in README.md`,
            description: `Script '${scriptName}' exists in package.json but is not mentioned in README.md`,
            targetFile: "README.md",
            severity: "INFO",
            score: 20,
            effortEstimateMinutes: 10,
          });
        }
      }
    }
  } catch (err: any) {
    logger.debug(`Doc drift check encountered error: ${err.message}`);
  }
  return tasks;
}

function parseEffortToMinutes(effort: string): number {
  if (!effort) return 15;
  const match = effort.match(/^(\d+)(min|h|d)$/);
  if (!match) return 15;
  const val = parseInt(match[1], 10);
  const unit = match[2];
  if (unit === "h") return val * 60;
  if (unit === "d") return val * 440;
  return val;
}

function severityScore(severity: string): number {
  switch (severity.toUpperCase()) {
    case "BLOCKER": return 100;
    case "CRITICAL": return 80;
    case "MAJOR": return 60;
    case "MINOR": return 40;
    case "INFO": return 20;
    default: return 50;
  }
}

export async function scanAndRankTasks(targetRepoPath: string): Promise<TaskItem[]> {
  const allTasks: TaskItem[] = [];
  const churnMap = await getGitChurn(targetRepoPath);
  const sonarIssues = await fetchSonarIssues();

  const config = loadConfig();
  const quarantinedRules = getQuarantinedRules(config.targetRepo);

  for (const issue of sonarIssues) {
    if (quarantinedRules.has(issue.rule)) {
      logger.info(`Skipping quarantined Sonar rule: ${issue.rule}`);
      continue;
    }

    // Extract relative file path from component (e.g. projectKey:src/index.ts -> src/index.ts)
    let targetFile = issue.component;
    const colonIdx = targetFile.indexOf(":");
    if (colonIdx !== -1) {
      targetFile = targetFile.substring(colonIdx + 1);
    }

    // Check if open PR already exists for this branch/task prefix
    const shortKey = issue.key.substring(0, 10).toLowerCase();
    const branchName = `nightshift/fix-sonar-${shortKey}`;
    const hasPr = await checkExistingPr(branchName);
    if (hasPr) {
      logger.info(`Open PR already exists for Sonar issue ${issue.key}. Skipping.`);
      continue;
    }

    const sevScore = severityScore(issue.severity);
    const churn = churnMap.get(targetFile) || 1;
    const effortMins = parseEffortToMinutes(issue.effort || "15min");

    // Deterministic scoring formula: severity score + (churn * 5) - (effort / 2)
    const score = sevScore + (churn * 5) - Math.floor(effortMins / 10);

    allTasks.push({
      id: `sonar-${shortKey}`,
      type: "sonar",
      title: `Fix SonarQube [${issue.severity}] ${issue.rule}: ${issue.message.substring(0, 60)}`,
      description: issue.message,
      targetFile,
      sonarIssueKey: issue.key,
      sonarRuleKey: issue.rule,
      severity: issue.severity,
      score: Math.max(1, score),
      effortEstimateMinutes: effortMins,
    });
  }

  // Add doc drift tasks
  const docTasks = checkDocDrift(targetRepoPath);
  for (const dt of docTasks) {
    const hasPr = await checkExistingPr(`nightshift/fix-${dt.id}`);
    if (!hasPr) {
      allTasks.push(dt);
    }
  }

  // Sort descending by deterministic score
  allTasks.sort((a, b) => b.score - a.score);

  logger.info(`Scanned and ranked ${allTasks.length} tasks.`);
  return allTasks;
}
