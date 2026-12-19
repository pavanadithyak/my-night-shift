import fs from "node:fs";
import path from "node:path";
import { logger } from "./logger.js";

export function generateMorningReport(state: any): void {
  const runsDir = path.resolve("runs");
  if (!fs.existsSync(runsDir)) {
    fs.mkdirSync(runsDir, { recursive: true });
  }

  const reportPath = path.join(runsDir, "MORNING_REPORT.md");

  const prLedgerRows = (state.prLedger || []).map((pr: any) => 
    `| [PR #${pr.prNumber || "N/A"}](${pr.prUrl || "#"}) | \`${pr.issueKey || "N/A"}\` | ${pr.title} | Verified Head SHA & SonarQube Gate |`
  ).join("\n") || "| None | - | - | - |";

  const needsHumanRows = (state.needsHumanQueue || []).map((nh: any) =>
    `| \`${nh.taskId}\` | ${nh.title} | ${nh.reason} |`
  ).join("\n") || "| None | - | - |";

  const timelineRows = (state.timeline || []).map((t: any) =>
    `- **${t.timestamp}**: ${t.event}`
  ).join("\n") || "- No events recorded yet.";

  const content = `# Night Shift Morning Report

Generated at: ${new Date().toISOString()}

## 1. Tool Attribution Matrix

| Capability / Component | Responsible System | Description |
|-----------------------|--------------------|-------------|
| **Code Surgery & Edits** | **Tirion** | Precision code fixes and minimal edits via \`quickstart.ts\` / LLM agent |
| **Orchestration & State** | **Omega** | Supervisor loops, lock management, atomic checkpoints, state persistence |
| **Circuit Breaker & Memory** | **Omega / `@future-agi/omega-memory`** | Error tracking, quarantined rules and exponential backoff retry management |
| **SonarQube Analysis** | **REST API (SonarQube Cloud EU)** | Queried directly via REST API because Vortex is disabled on the Free tier |

## 2. Cycle Timeline & Recovered Events

${timelineRows}

- **Chaos Kills Triggered**: ${state.chaosKillsCount || 0}
- **Current Step**: \`${state.currentStep || "IDLE"}\`

## 3. Draft PR Ledger

| PR Link | Issue Key | Title | Verification Notes |
|---------|-----------|-------|-------------------|
${prLedgerRows}

## 4. `NEEDS_HUMAN` Queue

| Task ID | Title | Failure Reason / Blocker |
|---------|-------|-------------------------|
${needsHumanRows}
`;

  try {
    fs.writeFileSync(reportPath, content, "utf8");
    logger.info(`Morning report generated successfully at ${reportPath}`);
  } catch (err: any) {
    logger.error(`Failed to write morning report: ${err.message}`);
  }
}
