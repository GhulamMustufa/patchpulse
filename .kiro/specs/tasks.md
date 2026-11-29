# Implementation Plan: PatchPulse

## Overview
Implementation plan covering foundation ingestion, Python AST/AI diagnosis and repair, isolated Python 3.12 Seatbelt/Docker execution, multi-language Node.js 20/TypeScript 5.9 sandbox support, and operational CI verification for PatchPulse.

## Tasks

- [x] 1. Foundation, Ingestion, Diagnosis & AI Repair
  - [x] 1.1 Fix critical defects and implement GitHub/ZIP repository ingestion
  - [x] 1.2 Implement Python diagnosis, Gemini + AST repair, and non-executing verification prep

- [x] 2. Isolated Python Execution Sandbox
  - [x] 2.1 Build standalone Python 3.12 sandbox worker (`sandbox-worker/runner.py`, `executor.mjs`, `server.mjs`, `Dockerfile`), controlled dependency policy, and job API (`/api/sandbox/execute`, `/api/sandbox/jobs/[id]`)
  - [x] 2.2 Verify local Seatbelt isolation tests (`sandbox_security.test.ts` 9/9 passing) and create threat model and architecture docs

- [x] 3. JavaScript & TypeScript Multi-Language Support
  - [x] 3.1 Build dedicated Node.js 20.19.4 + TypeScript 5.9.3 sandbox worker (`sandbox-worker/node/`)
  - [x] 3.2 Implement language/framework detector (`language-detector.ts`) and strict Node dependency policy (`node-dependency-policy.ts`)
  - [x] 3.3 Extend diagnosis, deterministic/AI repair, unified sandbox routing, and UI telemetry (`node-diagnoser.ts`, `node-repair.ts`, `sandbox-jobs.ts`, `page.tsx`)
  - [x] 3.4 Verify JS, TS, dependency policy, and malicious isolation tests (`node_ts_sandbox_security.test.ts`)

- [ ] 4. Remaining Operational Verification
  - [ ] 4.1 Run Docker container isolation suite against a live Linux Docker daemon before public internet deployment
  - [ ] 4.2 Install Playwright Chromium (`npx playwright install chromium`) and run browser E2E suite in CI

## Notes
- Tasks 1 through 3 are complete and verified locally.
- Task 4.1 requires a live Linux Docker daemon prior to production deployment.
- Task 4.2 requires Playwright Chromium binaries in the CI environment.

## Task Dependency Graph
```json
{
  "waves": [
    ["1.1", "1.2"],
    ["2.1", "2.2"],
    ["3.1", "3.2", "3.3", "3.4"],
    ["4.1", "4.2"]
  ]
}
```