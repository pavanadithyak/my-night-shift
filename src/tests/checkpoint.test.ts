import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { CheckpointManager, calculateChecksum, makeTaskId, resetDirtyTargetTree } from "../state/checkpoint.js";
import { LockManager } from "../state/lock.js";

describe("Checkpoint & State Manager", () => {
  const testStateDir = path.resolve("state_test");

  beforeEach(() => {
    if (fs.existsSync(testStateDir)) {
      fs.rmSync(testStateDir, { recursive: true, force: true });
    }
  });

  afterEach(() => {
    if (fs.existsSync(testStateDir)) {
      fs.rmSync(testStateDir, { recursive: true, force: true });
    }
  });

  it("saves and loads valid checkpoints correctly", async () => {
    const manager = new CheckpointManager(testStateDir);
    await manager.save({
      completedIssues: ["ISSUE-1"],
      queue: ["ISSUE-2", "ISSUE-3"],
      lastProcessedIssueKey: "ISSUE-1",
    });

    const loaded = manager.load();
    expect(loaded.completedIssues).toEqual(["ISSUE-1"]);
    expect(loaded.queue).toEqual(["ISSUE-2", "ISSUE-3"]);
    expect(loaded.lastProcessedIssueKey).toEqual("ISSUE-1");
    expect(loaded.version).toEqual(1);
    expect(loaded.checksum).toBeDefined();
  });

  it("recovers from corrupt checkpoint file using backup", async () => {
    const manager = new CheckpointManager(testStateDir);
    await manager.save({
      completedIssues: ["ISSUE-GOOD"],
      queue: [],
    });

    // Corrupt checkpoint.json
    const checkpointPath = path.join(testStateDir, "checkpoint.json");
    fs.writeFileSync(checkpointPath, "{ invalid json", "utf8");

    const loaded = manager.load();
    expect(loaded.completedIssues).toEqual(["ISSUE-GOOD"]);
  });

  it("handles deterministic makeTaskId stability", () => {
    const id1 = makeTaskId("pavanadithyak/devlog-ai", "PROJ-123");
    const id2 = makeTaskId("pavanadithyak/devlog-ai", "PROJ-123");
    const id3 = makeTaskId("pavanadithyak/devlog-ai", "PROJ-456");

    expect(id1).toEqual(id2);
    expect(id1).not.toEqual(id3);
    expect(id1.length).toEqual(16);
  });

  it("refuses resetDirtyTargetTree on my-night-shift repository", async () => {
    const currentRepo = process.cwd();
    await expect(resetDirtyTargetTree(currentRepo)).rejects.toThrow(/SAFETY VIOLATION/);
  });

  it("manages locks and detects stale locks", () => {
    const lockManager = new LockManager(testStateDir, "test.lock", 20000, 100); // 100ms stale threshold for test
    const acquired1 = lockManager.acquire();
    expect(acquired1).toBe(true);

    // Immediate re-acquire should fail because current process holds it and it's fresh
    const acquired2 = lockManager.acquire();
    expect(acquired2).toBe(false);

    lockManager.release();
  });
});
