import fs from "node:fs";
import path from "node:path";
import { logger } from "../logger.js";

export interface LockData {
  pid: number;
  heartbeat: string;
  startedAt: string;
}

export class LockManager {
  private lockFilePath: string;
  private heartbeatIntervalMs: number;
  private staleThresholdMs: number;
  private timer: NodeJS.Timeout | null = null;

  constructor(lockDir: string = "state", lockFileName: string = "nightshift.lock", heartbeatIntervalMs: number = 20_000, staleThresholdMs: number = 90_000) {
    if (!fs.existsSync(lockDir)) {
      fs.mkdirSync(lockDir, { recursive: true });
    }
    this.lockFilePath = path.join(lockDir, lockFileName);
    this.heartbeatIntervalMs = heartbeatIntervalMs;
    this.staleThresholdMs = staleThresholdMs;
  }

  private isPidAlive(pid: number): boolean {
    try {
      // process.kill(pid, 0) checks if process exists without killing it
      return process.kill(pid, 0);
    } catch (e: any) {
      return e.code === "EPERM";
    }
  }

  acquire(): boolean {
    const now = new Date();
    
    if (fs.existsSync(this.lockFilePath)) {
      try {
        const content = fs.readFileSync(this.lockFilePath, "utf8");
        const lockData: LockData = JSON.parse(content);
        const heartbeatTime = new Date(lockData.heartbeat).getTime();
        const ageMs = now.getTime() - heartbeatTime;
        const pidAlive = this.isPidAlive(lockData.pid);

        if (!pidAlive || ageMs > this.staleThresholdMs) {
          logger.warn("LOCK_STALE_TAKEOVER", {
            existingPid: lockData.pid,
            pidAlive,
            ageMs,
            staleThresholdMs: this.staleThresholdMs,
          });
          // Stale lock, take over
          this.writeLock(now);
          this.startHeartbeat();
          return true;
        } else {
          logger.error("Lock acquisition failed: active instance running", { lockData });
          return false;
        }
      } catch (err) {
        // Corrupt lock file, take over
        logger.warn("Lock file corrupt or unreadable, taking over", { error: err });
        this.writeLock(now);
        this.startHeartbeat();
        return true;
      }
    } else {
      this.writeLock(now);
      this.startHeartbeat();
      return true;
    }
  }

  updateHeartbeat() {
    if (!fs.existsSync(this.lockFilePath)) return;
    try {
      const content = fs.readFileSync(this.lockFilePath, "utf8");
      const lockData: LockData = JSON.parse(content);
      lockData.heartbeat = new Date().toISOString();
      fs.writeFileSync(this.lockFilePath, JSON.stringify(lockData, null, 2), "utf8");
    } catch (err) {
      logger.error("Failed to update heartbeat", { error: err });
    }
  }

  private writeLock(now: Date) {
    const lockData: LockData = {
      pid: process.pid,
      heartbeat: now.toISOString(),
      startedAt: now.toISOString(),
    };
    fs.writeFileSync(this.lockFilePath, JSON.stringify(lockData, null, 2), "utf8");
  }

  private startHeartbeat() {
    if (this.timer) clearInterval(this.timer);
    this.timer = setInterval(() => {
      this.updateHeartbeat();
    }, this.heartbeatIntervalMs);
    // Do not keep process alive solely for heartbeat
    if (this.timer.unref) {
      this.timer.unref();
    }
  }

  release() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (fs.existsSync(this.lockFilePath)) {
      try {
        const content = fs.readFileSync(this.lockFilePath, "utf8");
        const lockData: LockData = JSON.parse(content);
        if (lockData.pid === process.pid) {
          fs.unlinkSync(this.lockFilePath);
          logger.info("Lock released successfully");
        }
      } catch (err) {
        logger.error("Failed to release lock", { error: err });
      }
    }
  }
}
