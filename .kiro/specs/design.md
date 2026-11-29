# 🏗️ Technical Architecture & Design: PatchPulse

---

## Overview

PatchPulse is a web-based tool that ingests abandoned or legacy repositories (via GitHub URL or ZIP upload), diagnoses compatibility and dependency issues across Python and Node.js codebases, generates AI-assisted patches to resurrect them, and validates the fixes by running the repaired code in an isolated sandbox.

The system is a Next.js application with a React frontend and a set of API routes backed by the `necro-engine` library. The engine handles ingestion, multi-language diagnosis, deterministic and AI-driven repair, and sandboxed execution. All AI calls go through Google Gemini (`@google/generative-ai`); sandbox isolation uses Docker or macOS `seatbelt` depending on the host.

---

## Architecture

```mermaid
flowchart TD
    User["Developer / Evaluator"] --> UI["PatchPulse UI (/ Landing, /lab Workspace)"]
    UI --> IngestAPI["POST /api/repo/ingest (github.ts + zip.ts)"]
    UI --> DiagnoseAPI["POST /api/diagnose (repo-diagnoser.ts + node-diagnoser.ts)"]
    UI --> ResurrectAPI["POST /api/resurrect (repair.ts + node-repair.ts + ai.ts)"]
    UI --> SandboxAPI["POST /api/sandbox/execute (sandbox-jobs.ts)"]
    UI --> HealthAPI["GET /api/health"]

    IngestAPI --> Schemas["Zod Schemas (schemas.ts)"]
    DiagnoseAPI --> Schemas
    ResurrectAPI --> Schemas
    SandboxAPI --> Worker["Isolated Sandbox Worker (sandbox-worker/)"]
```

**Request flow:** The browser calls each API route in sequence — ingest → diagnose → resurrect → sandbox/execute. Each route validates its input with Zod schemas before handing off to the engine. The sandbox worker runs in a child process with no network access; results are streamed back to the UI.

---

## Components and Interfaces

### API Routes

| Route | Method | Purpose |
|---|---|---|
| `/api/repo/ingest` | POST | Accept a GitHub URL or ZIP; return a normalized file tree |
| `/api/diagnose` | POST | Run language-specific analyzers; return structured findings |
| `/api/resurrect` | POST | Apply deterministic transforms then AI patches; return diffs |
| `/api/sandbox/execute` | POST | Run patched code in isolation; return stdout/stderr/exit code |
| `/api/health` | GET | Liveness check |

### necro-engine Modules

**`schemas.ts`** — Zod schemas shared across all routes. Defines `IngestRequest`, `DiagnosisResult`, `FilePatch`, `SandboxResult`, and related types. Single source of truth for validated shapes.

**`github.ts` / `zip.ts`** — Ingestion adapters. `github.ts` fetches a public repo via the GitHub REST API. `zip.ts` is a zero-dependency ZIP parser that blocks path traversal and symlinks before extracting. Both emit the same `NormalizedRepo` shape.

**`language-detector.ts`** — Detects Python, JavaScript, or TypeScript and infers framework (e.g. Flask, Express, Next.js) from manifest files and directory structure.

**`repo-diagnoser.ts` / `node-diagnoser.ts`** — Analyze an ingested repo for compatibility problems. `repo-diagnoser.ts` handles Python (`ast.parse`, version markers, requirements conflicts). `node-diagnoser.ts` handles Node.js (`node --check`, `tsc --noEmit`, package.json dependency conflicts). Both return a list of `DiagnosisFinding` objects.

**`repair.ts` / `node-repair.ts`** — Apply deterministic AST/codemod transforms for known fix patterns (e.g. deprecated API replacements, syntax upgrades). Emit `FilePatch` objects.

**`ai.ts`** — Calls Google Gemini with the remaining unfixed findings and the relevant source files. Parses the JSON patch response, validates each patch against the Zod schema, and discards malformed results before merging with deterministic patches.

**`sandbox-jobs.ts` / `sandbox-worker/`** — Spin up an isolated Python 3.12 or Node 20 worker. On Linux/CI uses Docker with no network; on macOS uses `seatbelt`. The worker runs the patched entry point and returns stdout, stderr, exit code, and elapsed time.

### UI

Two routes: `/` (landing, repo submission form) and `/lab` (workspace: diagnosis panel, diff viewer, sandbox output). State flows left to right — each panel unlocks after the previous step completes.

---

## Data Models

All types are defined in `src/lib/necro-engine/schemas.ts` and inferred with Zod's `z.infer<>`.

**`NormalizedRepo`**
```ts
{
  source: "github" | "zip";
  files: Array<{ path: string; content: string }>;
  detectedLanguage: "python" | "javascript" | "typescript" | null;
  detectedFramework: string | null;
}
```

**`DiagnosisFinding`**
```ts
{
  id: string;              // stable hash of file + rule
  severity: "error" | "warning" | "info";
  rule: string;            // e.g. "deprecated-api", "version-mismatch"
  file: string;
  line: number | null;
  message: string;
  fixable: boolean;        // true if a deterministic repair exists
}
```

**`FilePatch`**
```ts
{
  file: string;
  original: string;        // full original file content
  patched: string;         // full patched file content
  source: "deterministic" | "ai";
  findingIds: string[];    // which DiagnosisFindings this patch addresses
}
```

**`SandboxResult`**
```ts
{
  exitCode: number;
  stdout: string;
  stderr: string;
  elapsedMs: number;
  timedOut: boolean;
}
```

---

## Correctness Properties

These are invariants the system must maintain:

- **Patch completeness:** Every `FilePatch` must carry the full file content in `patched`, not a diff fragment, so the sandbox always receives a self-contained file tree.
- **Schema validation at every boundary:** All API route inputs and all AI responses are parsed through Zod before use. A parse failure returns a 400 (input) or discards the AI result (output) rather than passing through malformed data.
- **Idempotent ingestion:** Ingesting the same repo twice produces identical `NormalizedRepo` output. No side effects are stored between requests.
- **Sandbox isolation:** The worker process has no outbound network access and no write access outside its temp directory. A timeout of 30 s kills the worker; `timedOut: true` is returned.
- **ZIP safety:** The ZIP parser rejects any entry whose resolved path falls outside the extraction root (path traversal) or that is a symlink.
- **AI patch validation:** Any `FilePatch` returned by Gemini that fails Zod validation or whose `file` path is not in the original repo is silently dropped. The UI surfaces how many AI patches were discarded.

---

## Error Handling

| Failure mode | Behavior |
|---|---|
| GitHub rate limit or private repo | `ingest` returns 400 with `{ error: "GITHUB_FETCH_FAILED", detail: "..." }` |
| ZIP traversal or symlink detected | `ingest` returns 400 with `{ error: "UNSAFE_ZIP" }` |
| Language not supported | `diagnose` returns 200 with an empty findings array and `detectedLanguage: null` |
| `tsc` / `node --check` process failure | Stderr is captured and surfaced as a `DiagnosisFinding` with `severity: "error"` |
| Gemini API error or timeout | `resurrect` falls back to deterministic-only patches; response includes `{ aiStatus: "failed", reason: "..." }` |
| AI patch fails Zod validation | Patch is dropped; `discardedAiPatches` count incremented in response |
| Sandbox timeout (>30 s) | Worker killed; `SandboxResult.timedOut` set to `true` |
| Sandbox non-zero exit | Treated as a test failure, not a server error; full stdout/stderr returned to UI |

All API routes return `{ error: string, detail?: string }` on 4xx/5xx with a consistent shape so the frontend can display actionable messages without parsing free-form text.

---

## Testing Strategy

**Unit tests** (`src/lib/necro-engine/__tests__/`)

- `schemas.test.ts` — Round-trip parse/serialize for all Zod schemas with valid and invalid fixtures.
- `zip.test.ts` — ZIP parser: valid archives, path traversal attempts, symlink entries, nested directories.
- `language-detector.test.ts` — Detection fixtures for each supported language and framework.
- `repo-diagnoser.test.ts` / `node-diagnoser.test.ts` — Synthetic repo snapshots with known issues; assert finding ids, severities, and `fixable` flags.
- `repair.test.ts` / `node-repair.test.ts` — Apply transforms to known-broken snippets; assert patched content matches golden output.
- `ai.test.ts` — Mock Gemini responses (valid, schema-invalid, partial); assert correct merge and discard counts.

**Integration tests** (`tests/integration/`)

- `ingest-diagnose.test.ts` — Spin up the Next.js API routes against a fixture repo; assert end-to-end finding counts.
- `sandbox.test.ts` — Execute a minimal Python and Node script through the sandbox; assert exit code 0 and expected stdout. Skipped if Docker is unavailable.

**Manual / demo path**

The `/lab` workspace is the acceptance test for the hackathon demo. The team runs it against three canonical "dead repos" (one Python Flask app, one Express app, one TypeScript CLI) and verifies that all three reach sandbox exit code 0 after resurrection.

---

## 1. System Architecture (legacy reference)

> The numbered sections below are kept for cross-reference with existing task IDs. The canonical sections above supersede them.

```mermaid
flowchart TD
    User["Developer / Evaluator"] --> UI["PatchPulse UI (/ Landing, /lab Workspace)"]
    UI --> IngestAPI["POST /api/repo/ingest (github.ts + zip.ts)"]
    UI --> DiagnoseAPI["POST /api/diagnose (repo-diagnoser.ts + node-diagnoser.ts)"]
    UI --> ResurrectAPI["POST /api/resurrect (repair.ts + node-repair.ts + ai.ts)"]
    UI --> SandboxAPI["POST /api/sandbox/execute (sandbox-jobs.ts)"]
    UI --> HealthAPI["GET /api/health"]

    IngestAPI --> Schemas["Zod Schemas (schemas.ts)"]
    DiagnoseAPI --> Schemas
    ResurrectAPI --> Schemas
    SandboxAPI --> Worker["Isolated Sandbox Worker (sandbox-worker/)"]
```

---

## 2. Core Modules & API Contracts
* `src/lib/necro-engine/schemas.ts` — Zod schemas for ingestion, diagnosis findings, TypeScript compiler diagnostics, file patches, and sandbox results.
* `src/lib/necro-engine/github.ts` & `zip.ts` — Public GitHub REST ingestion and zero-dependency ZIP parser blocking symlinks and traversal.
* `src/lib/necro-engine/language-detector.ts` — Multi-language and framework detection for Python, JavaScript, and TypeScript.
* `src/lib/necro-engine/repo-diagnoser.ts` & `node-diagnoser.ts` — Multi-file compatibility, dependency conflict, `ast.parse` / `node --check` / `tsc --noEmit`, and test-discovery analyzers.
* `src/lib/necro-engine/repair.ts`, `node-repair.ts` & `src/lib/ai.ts` — Deterministic AST/codemod transforms + `@google/generative-ai` JSON patch generation with syntax validation.
* `src/lib/necro-engine/sandbox-jobs.ts` & `sandbox-worker/` — Isolated offline Python 3.12 & Node 20 execution workers (`docker` or macOS `seatbelt`).

---

## 3. Kiro Artifacts
* `.kiro/specs/requirements.md`, `.kiro/specs/design.md`, `.kiro/specs/tasks.md`
* `.kiro/steering/product.md`, `.kiro/steering/tech.md`
* `.kiro/hooks/validate.json`
