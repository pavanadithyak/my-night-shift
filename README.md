# Night Shift

Autonomous overnight multi-agent code remediation system powered by **Tirion**, **Omega**, and **SonarQube Cloud EU**.

## Architecture Summary

Night Shift operates via an autonomous 3-agent pipeline coordinated by Omega and Tirion:
1. **Sentinel (`src/agents/sentinel.ts`)**: Deterministic task scanner & ranker querying SonarQube Cloud EU `/api/issues/search`, git log churn, and doc-drift checks. Integrates with `@future-agi/omega-memory` to deprioritize/quarantine failing rules.
2. **Surgeon (`src/agents/surgeon.ts`)**: Precision code fixer operating inside isolated git worktrees with atomic checkpoints and strict diff budget enforcement (`<= 3` changed files, `<= 60` lines total).
3. **Auditor (`src/agents/auditor.ts`)**: Independent verifier running anti-gaming guards, build/test validation, adversarial schema-validated JSON diff reviews, Draft PR creation, and SonarQube quality gate / issue-gone verification on PR head commit SHAs.

## Setup & Configuration

1. Copy `.env.example` to `.env` and fill in your credentials:
   ```powershell
   Copy-Item .env.example .env
   ```
2. Disable system sleep (crucial for overnight runs):
   ```powershell
   powercfg /change standby-timeout-ac 0
   ```

## Running Night Shift

- **Preflight Checks**:
  ```powershell
  npm run preflight
  ```
- **Single Cycle**:
  ```powershell
  npm run once
  ```
- **Overnight Supervisor with Chaos Testing**:
  ```powershell
  npm run start -- --chaos
  ```
- **PowerShell Supervisor Script**:
  ```powershell
  powershell -ExecutionPolicy Bypass -File .\scripts\supervise.ps1 -ArgsPass @("--chaos")
  ```

## Reports & State

- **Morning Report**: Generated at `runs/MORNING_REPORT.md` after each cycle.
- **State & Checkpoints**: Persisted in `state/` (gitignored).
