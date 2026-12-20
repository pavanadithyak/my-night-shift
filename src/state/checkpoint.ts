import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { logger } from "../logger.js";
import { execCommand } from "../git/exec.js";

export interface CheckpointData {
  version: number;
  lastProcessedIssueKey?: string;
  completedIssues: string[];
  queue: string[];
  updatedAt: string;
  checksum?: string;
}

const CURRENT_VERSION = 1;

export function calculateChecksum(data: Omit<CheckpointData, "checksum">): string {
  const content = JSON.stringify({
    version: data.version,
    lastProcessedIssueKey: data.lastProcessedIssueKey,
    completedIssues: data.completedIssues,
    queue: data.queue,
    updatedAt: data.updatedAt,
  });
  return crypto.createHash("sha256").update(content).digest("hex");
}

export function makeTaskId(repo: string, issueKey: string): string {
  const raw = `${repo}::${issueKey}`;
  return crypto.createHash("sha256").update(raw).digest("hex").slice(0, 16);
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class CheckpointManager {
  private stateDir: string;
  private checkpointPath: string;
  private backupPath: string;

  constructor(stateDir: string = "state") {
    this.stateDir = stateDir;
    if (!fs.existsSync(this.stateDir)) {
      fs.mkdirSync(this.stateDir, { recursive: true });
    }
    this.checkpointPath = path.join(this.stateDir, "checkpoint.json");
    this.backupPath = path.join(this.stateDir, "checkpoint.json.bak");
  }

  async save(data: Omit<CheckpointData, "version" | "checksum" | "updatedAt"> & { updatedAt?: string }): Promise<void> {
    const fullData: Omit<CheckpointData, "checksum"> = {
      version: CURRENT_VERSION,
      lastProcessedIssueKey: data.lastProcessedIssueKey,
      completedIssues: data.completedIssues || [],
      queue: data.queue || [],
      updatedAt: data.updatedAt || new Date().toISOString(),
    };

    const checksum = calculateChecksum(fullData);
    const checkpointData: CheckpointData = {
      ...fullData,
      checksum,
    };

    const jsonString = JSON.stringify(checkpointData, null, 2);
    const tempFileName = path.join(this.stateDir, `checkpoint.json.tmp.${process.pid}.${crypto.randomBytes(6).toString("hex")}`);

    // Write temp file, fsync, close, then rename with retry loop for Windows EPERM / EBUSY / EACCES
    let fd: number | null = null;
    try {
      fd = fs.openSync(tempFileName, "w");
      fs.writeSync(fd, jsonString, 0, "utf8");
      fs.fsyncSync(fd);
    } finally {
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch {}
      }
    }

    // Keep existing backup if checkpoint exists
    if (fs.existsSync(this.checkpointPath)) {
      try {
        fs.copyFileSync(this.checkpointPath, this.backupPath);
      } catch (err) {
        logger.warn("Failed to create checkpoint backup", { error: err });
      }
    }

    const maxRetries = 6;
    let attempt = 0;
    let success = false;
    let lastError: any = null;

    while (attempt < maxRetries) {
      attempt++;
      try {
        fs.renameSync(tempFileName, this.checkpointPath);
        success = true;
        break;
      } catch (err: any) {
        lastError = err;
        if (err.code === "EPERM" || err.code === "EBUSY" || err.code === "EACCES") {
          logger.warn(`Rename retry ${attempt}/${maxRetries} due to ${err.code}`, { path: this.checkpointPath });
          await sleep(50 * Math.pow(1.5, attempt)); // 50ms, ~75ms, ~112ms, etc.
        } else {
          break;
        }
      }
    }

    if (!success) {
      // Clean up temp file
      try {
        if (fs.existsSync(tempFileName)) fs.unlinkSync(tempFileName);
      } catch {}
      throw new Error(`Failed to atomically rename checkpoint after ${maxRetries} attempts: ${lastError?.message || lastError}`);
    }

    // Now update backup as well so backup matches the valid saved state
    try {
      fs.copyFileSync(this.checkpointPath, this.backupPath);
    } catch (err) {
      logger.warn("Failed to update checkpoint backup after save", { error: err });
    }
  }

  load(): CheckpointData {
    let rawData: string | null = null;
    let usedBackup = false;

    try {
      if (fs.existsSync(this.checkpointPath)) {
        rawData = fs.readFileSync(this.checkpointPath, "utf8");
      } else if (fs.existsSync(this.backupPath)) {
        logger.warn("Checkpoint missing, falling back to backup checkpoint.json.bak");
        rawData = fs.readFileSync(this.backupPath, "utf8");
        usedBackup = true;
      } else {
        return this.defaultCheckpoint();
      }

      const parsed = JSON.parse(rawData);
      
      // Validate checksum and version
      const { checksum, ...rest } = parsed;
      const expectedChecksum = calculateChecksum(rest);

      if (parsed.version !== CURRENT_VERSION || (checksum && checksum !== expectedChecksum)) {
        logger.warn("CHECKPOINT_RECOVERED", {
          reason: parsed.version !== CURRENT_VERSION ? "version mismatch" : "checksum mismatch",
          usedBackup,
        });
        if (!usedBackup && fs.existsSync(this.backupPath)) {
          const backupRaw = fs.readFileSync(this.backupPath, "utf8");
          const backupParsed = JSON.parse(backupRaw);
          const { checksum: bChecksum, ...bRest } = backupParsed;
          if (backupParsed.version === CURRENT_VERSION && (!bChecksum || bChecksum === calculateChecksum(bRest))) {
            return backupParsed as CheckpointData;
          }
        }
        return this.defaultCheckpoint();
      }

      return parsed as CheckpointData;
    } catch (err) {
      logger.warn("CHECKPOINT_RECOVERED", { error: err instanceof Error ? err.message : String(err), action: "reset to default" });
      if (!usedBackup && fs.existsSync(this.backupPath)) {
        try {
          const backupRaw = fs.readFileSync(this.backupPath, "utf8");
          const backupParsed = JSON.parse(backupRaw);
          return backupParsed as CheckpointData;
        } catch {}
      }
      return this.defaultCheckpoint();
    }
  }

  private defaultCheckpoint(): CheckpointData {
    return {
      version: CURRENT_VERSION,
      completedIssues: [],
      queue: [],
      updatedAt: new Date().toISOString(),
    };
  }
}

export async function resetDirtyTargetTree(targetPath: string, commitSha?: string): Promise<void> {
  const resolvedTarget = path.resolve(targetPath);
  const currentDir = path.resolve(process.cwd());

  // Safety rule: must NEVER run inside my-night-shift
  if (resolvedTarget === currentDir || currentDir.startsWith(resolvedTarget + path.sep)) {
    throw new Error(`SAFETY VIOLATION: resetDirtyTargetTree refused to run inside my-night-shift repository (${currentDir}).`);
  }

  if (!fs.existsSync(resolvedTarget) || !fs.existsSync(path.join(resolvedTarget, ".git"))) {
    throw new Error(`Target path ${resolvedTarget} is not a valid Git repository.`);
  }

  logger.info("Resetting dirty target tree", { resolvedTarget, commitSha });

  // Clean untracked files and reset modified tracked files
  await execCommand("git", ["reset", "--hard", commitSha || "HEAD"], { cwd: resolvedTarget });
  await execCommand("git", ["clean", "-fd"], { cwd: resolvedTarget });
}
