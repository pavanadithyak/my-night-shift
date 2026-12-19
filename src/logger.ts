import fs from "node:fs";
import path from "node:path";
import { redactObject } from "./config.js";

export type LogLevel = "DEBUG" | "INFO" | "WARN" | "ERROR";

export class Logger {
  private logFilePath: string;

  constructor(logDir: string = "runs", logFileName: string = "nightshift.jsonl") {
    if (!fs.existsSync(logDir)) {
      fs.mkdirSync(logDir, { recursive: true });
    }
    this.logFilePath = path.join(logDir, logFileName);
  }

  private write(level: LogLevel, message: string, meta?: Record<string, any>) {
    const entry = {
      timestamp: new Date().toISOString(),
      level,
      message: redactObject(message),
      meta: meta ? redactObject(meta) : undefined,
    };
    const line = JSON.stringify(entry) + "\n";
    try {
      fs.appendFileSync(this.logFilePath, line, "utf8");
    } catch (err) {
      console.error(`Failed to write log: ${err}`);
    }

    const consoleMsg = `[${entry.timestamp}] [${level}] ${message}`;
    if (level === "ERROR") {
      console.error(consoleMsg, meta ? meta : "");
    } else if (level === "WARN") {
      console.warn(consoleMsg, meta ? meta : "");
    } else {
      console.log(consoleMsg, meta ? meta : "");
    }
  }

  debug(message: string, meta?: Record<string, any>) {
    this.write("DEBUG", message, meta);
  }

  info(message: string, meta?: Record<string, any>) {
    this.write("INFO", message, meta);
  }

  warn(message: string, meta?: Record<string, any>) {
    this.write("WARN", message, meta);
  }

  error(message: string, meta?: Record<string, any>) {
    this.write("ERROR", message, meta);
  }
}

export const logger = new Logger();
