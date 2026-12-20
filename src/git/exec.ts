import { spawn, type SpawnOptions } from "node:child_process";
import path from "node:path";
import { logger } from "../logger.js";

export interface ExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface ExecOptions extends SpawnOptions {
  timeoutMs?: number;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
}

export function execCommand(command: string, args: string[], options: ExecOptions = {}): Promise<ExecResult> {
  const timeoutMs = options.timeoutMs || 120_000; // default 2 minutes
  const cwd = options.cwd || process.cwd();
  const env = options.env || process.env;

  return new Promise((resolve, reject) => {
    logger.debug(`Executing: ${command} ${args.join(" ")}`, { cwd, timeoutMs });

    const child = spawn(command, args, {
      cwd,
      env,
      windowsHide: true,
      shell: process.platform === "win32",
      ...options,
    });

    let stdout = "";
    let stderr = "";

    child.stdout?.on("data", (data) => {
      stdout += data.toString();
    });

    child.stderr?.on("data", (data) => {
      stderr += data.toString();
    });

    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      logger.error(`Command timed out after ${timeoutMs}ms: ${command} ${args.join(" ")}`);
      
      if (child.pid) {
        // Kill Windows process tree robustly using fully qualified system path or taskkill
        const systemRoot = process.env.SystemRoot || "C:\\Windows";
        const taskkillPath = path.join(systemRoot, "System32", "taskkill.exe");
        const killer = spawn(taskkillPath, ["/PID", child.pid.toString(), "/T", "/F"], { windowsHide: true });
        killer.on("error", (err) => {
          logger.error(`Failed to execute taskkill for PID ${child.pid}: ${err.message}`);
        });
      }

      reject(new Error(`Command timed out after ${timeoutMs}ms: ${command} ${args.join(" ")}`));
    }, timeoutMs);

    child.on("error", (err) => {
      clearTimeout(timer);
      if (!timedOut) {
        logger.error(`Command error: ${command} ${args.join(" ")}`, { error: err.message });
        reject(err);
      }
    });

    child.on("close", (code) => {
      clearTimeout(timer);
      if (timedOut) return;

      const exitCode = code !== null ? code : -1;
      logger.debug(`Finished: ${command} ${args.join(" ")} (exit code ${exitCode})`);
      resolve({
        exitCode,
        stdout,
        stderr,
      });
    });
  });
}
