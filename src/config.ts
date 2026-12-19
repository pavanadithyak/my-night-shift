import dotenv from "dotenv";
import path from "node:path";

dotenv.config();

export interface Config {
  sonarToken: string;
  sonarOrg: string;
  sonarProjectKey: string;
  targetSonarProjectKey: string;
  sonarHostUrl: string;
  geminiApiKey: string;
  targetRepo: string;
  targetRepoPath: string;
  loopInterval: string;
  maxRuntime: string;
  maxFiles: number;
  maxLines: number;
  maxLlmCallsPerCycle: number;
  maxChaosKills: number;
}

export function loadConfig(): Config {
  const sonarToken = process.env.SONAR_TOKEN || "";
  const sonarOrg = process.env.SONAR_ORG || "pavanadithyak";
  const sonarProjectKey = process.env.SONAR_PROJECT_KEY || "pavanadithyak_my-night-shift";
  const targetSonarProjectKey = process.env.TARGET_SONAR_PROJECT_KEY || "pavanadithyak_devlog-ai";
  const sonarHostUrl = process.env.SONAR_HOST_URL || "https://sonarcloud.io";
  const geminiApiKey = process.env.GEMINI_API_KEY || "";
  const targetRepo = process.env.TARGET_REPO || "pavanadithyak/devlog-ai";
  const targetRepoPath = process.env.TARGET_REPO_PATH || path.resolve("..", "devlog-ai");
  const loopInterval = process.env.LOOP_INTERVAL || "20m";
  const maxRuntime = process.env.MAX_RUNTIME || "6.5h";
  const maxFiles = parseInt(process.env.MAX_FILES || "3", 10);
  const maxLines = parseInt(process.env.MAX_LINES || "60", 10);
  const maxLlmCallsPerCycle = parseInt(process.env.MAX_LLM_CALLS_PER_CYCLE || "10", 10);
  const maxChaosKills = parseInt(process.env.MAX_CHAOS_KILLS || "5", 10);

  return {
    sonarToken,
    sonarOrg,
    sonarProjectKey,
    targetSonarProjectKey,
    sonarHostUrl,
    geminiApiKey,
    targetRepo,
    targetRepoPath,
    loopInterval,
    maxRuntime,
    maxFiles,
    maxLines,
    maxLlmCallsPerCycle,
    maxChaosKills,
  };
}

export function redactSecrets(input: string): string {
  if (!input) return input;
  let redacted = input;
  
  // Redact common secret patterns (tokens, API keys, Authorization headers)
  redacted = redacted.replace(/(bearer\s+)[a-zA-Z0-9_\-\.]+/gi, "$1[REDACTED]");
  redacted = redacted.replace(/(api[-_]?key['":\s]+)[a-zA-Z0-9_\-\.]+/gi, "$1[REDACTED]");
  redacted = redacted.replace(/(token['":\s]+)[a-zA-Z0-9_\-\.]+/gi, "$1[REDACTED]");
  redacted = redacted.replace(/(password['":\s]+)[a-zA-Z0-9_\-\.]+/gi, "$1[REDACTED]");
  redacted = redacted.replace(/sqp_[a-zA-Z0-9]+/g, "sqp_[REDACTED]");
  redacted = redacted.replace(/gh[pousr]_[a-zA-Z0-9]+/g, "gh[pousr]_[REDACTED]");
  redacted = redacted.replace(/AIzaSy[a-zA-Z0-9_\-]+/g, "AIzaSy[REDACTED]");

  return redacted;
}

export function redactObject<T>(obj: T): T {
  if (obj === null || obj === undefined) return obj;
  if (typeof obj === "string") {
    return redactSecrets(obj) as unknown as T;
  }
  if (Array.isArray(obj)) {
    return obj.map(item => redactObject(item)) as unknown as T;
  }
  if (typeof obj === "object") {
    const clone: Record<string, any> = {};
    for (const [key, val] of Object.entries(obj)) {
      const lowerKey = key.toLowerCase();
      if (lowerKey.includes("token") || lowerKey.includes("key") || lowerKey.includes("secret") || lowerKey.includes("password") || lowerKey.includes("auth")) {
        clone[key] = "[REDACTED]";
      } else {
        clone[key] = redactObject(val);
      }
    }
    return clone as T;
  }
  return obj;
}
