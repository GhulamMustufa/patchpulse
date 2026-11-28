import fs from "node:fs";
import path from "node:path";
import { Sandbox } from "e2b";
import { SandboxWorkerResult } from "./schemas";

const RESULT_PREFIX = "__NECRO_SANDBOX_RESULT__:";
const MAX_OUTPUT_BYTES = 64 * 1024;
const WORKSPACE_ROOT = "/home/user/workspace";
const RUNNER_ROOT = "/home/user/_runner";

function truncateUtf8(text: string): { text: string; truncated: boolean } {
  const buf = Buffer.from(text || "", "utf8");
  if (buf.byteLength <= MAX_OUTPUT_BYTES) {
    return { text: text || "", truncated: false };
  }
  return {
    text: `${buf.subarray(0, MAX_OUTPUT_BYTES).toString("utf8")}\n...[OUTPUT TRUNCATED AT 64KB]`,
    truncated: true,
  };
}

function sanitizeOutput(text: string): string {
  if (!text) return "";
  return text
    .replace(/\u001b\[[0-9;]*[A-Za-z]/g, "")
    .replace(/\b(AIza[0-9A-Za-z_-]{20,}|ghp_[0-9A-Za-z]{20,}|sk-[0-9A-Za-z]{20,}|e2b_[0-9A-Za-z]{12,})\b/g, "[REDACTED_TOKEN]")
    .split(WORKSPACE_ROOT)
    .join("/workspace");
}

function loadRunnerSource(runtime: "python" | "node"): string {
  const relPath =
    runtime === "node"
      ? path.join("sandbox-worker", "node", "runner.mjs")
      : path.join("sandbox-worker", "runner.py");
  return fs.readFileSync(path.join(process.cwd(), relPath), "utf8");
}

export async function runJobInE2BSandbox(params: {
  jobId: string;
  runtime: "python" | "node";
  files: Array<{ path: string; content: string }>;
  timeoutMs: number;
}): Promise<SandboxWorkerResult> {
  const apiKey = process.env.E2B_API_KEY;
  if (!apiKey) {
    throw new Error("E2B_API_KEY is not configured.");
  }

  const startedAt = Date.now();
  const sandbox = await Sandbox.create({
    apiKey,
    timeoutMs: Math.max(60_000, params.timeoutMs + 25_000),
  });

  try {
    const runnerCode = loadRunnerSource(params.runtime);
    const runnerFile =
      params.runtime === "node"
        ? `${RUNNER_ROOT}/runner.mjs`
        : `${RUNNER_ROOT}/runner.py`;

    const entries = [
      { path: runnerFile, data: runnerCode },
      ...params.files.map((f) => ({
        path: `${WORKSPACE_ROOT}/${f.path.replace(/^\/+/, "")}`,
        data: f.content,
      })),
    ];

    await sandbox.files.write(entries);

    const hasTypeScript =
      params.runtime === "node" &&
      params.files.some((f) => /\.(ts|tsx|mts|cts)$/i.test(f.path));

    let shellCommand: string;
    if (params.runtime === "python") {
      shellCommand = `python3 ${runnerFile}`;
    } else if (hasTypeScript) {
      shellCommand = [
        `if [ ! -f ${RUNNER_ROOT}/node_modules/typescript/bin/tsc ]; then`,
        `  npm --prefix ${RUNNER_ROOT} install --no-save --silent typescript@5.9.3 >/dev/null 2>&1;`,
        `fi;`,
        `NECRO_TSC_BIN=${RUNNER_ROOT}/node_modules/typescript/bin/tsc node ${runnerFile}`,
      ].join(" ");
    } else {
      shellCommand = `node ${runnerFile}`;
    }

    let stdout = "";
    let stderr = "";
    let exitCode = 0;
    let timedOut = false;

    try {
      const cmdRes = await sandbox.commands.run(shellCommand, {
        cwd: WORKSPACE_ROOT,
        timeoutMs: Math.min(25_000, Math.max(params.timeoutMs + 5_000, 12_000)),
      });
      stdout = cmdRes.stdout || "";
      stderr = cmdRes.stderr || "";
      exitCode = cmdRes.exitCode ?? 0;
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/timeout|timed out|deadline/i.test(msg)) {
        timedOut = true;
      }
      const errObj = err as { stdout?: string; stderr?: string; exitCode?: number };
      stdout = errObj.stdout || "";
      stderr = errObj.stderr || msg;
      exitCode = typeof errObj.exitCode === "number" ? errObj.exitCode : 1;
    }

    const durationMs = Date.now() - startedAt;
    const cleanStdout = sanitizeOutput(stdout);
    const cleanStderr = sanitizeOutput(stderr);

    const markerLine = cleanStdout
      .split("\n")
      .find((line) => line.startsWith(RESULT_PREFIX));

    if (markerLine && !timedOut) {
      const parsed = JSON.parse(markerLine.slice(RESULT_PREFIX.length));
      const truncLogs = truncateUtf8(parsed.logs || "");
      const truncOut = truncateUtf8(cleanStdout.replace(markerLine, "").trim());
      const truncErr = truncateUtf8(cleanStderr);

      return {
        jobId: params.jobId,
        driver: "e2b",
        driverDetail: "E2B Cloud Micro-VM (Firecracker)",
        status: parsed.status || "FAILED",
        syntaxValid: Boolean(parsed.syntaxValid),
        syntaxErrors: Array.isArray(parsed.syntaxErrors) ? parsed.syntaxErrors : [],
        tsDiagnostics: Array.isArray(parsed.tsDiagnostics) ? parsed.tsDiagnostics : [],
        totalTests: Number(parsed.totalTests || 0),
        passedTests: Number(parsed.passedTests || 0),
        failedTests: Number(parsed.failedTests || 0),
        skippedTests: Number(parsed.skippedTests || 0),
        failures: Array.isArray(parsed.failures) ? parsed.failures : [],
        durationMs,
        exitCode: Number(parsed.exitCode ?? exitCode),
        timedOut: false,
        outputTruncated: truncLogs.truncated || truncOut.truncated || truncErr.truncated,
        cleanupVerified: true,
        logs: truncLogs.text,
        stdout: truncOut.text,
        stderr: truncErr.text,
      };
    }

    const truncOut = truncateUtf8(cleanStdout);
    const truncErr = truncateUtf8(cleanStderr);

    return {
      jobId: params.jobId,
      driver: "e2b",
      driverDetail: "E2B Cloud Micro-VM (Firecracker)",
      status: "FAILED",
      syntaxValid: false,
      syntaxErrors: [],
      tsDiagnostics: [],
      totalTests: 0,
      passedTests: 0,
      failedTests: 0,
      skippedTests: 0,
      failures: [
        {
          test: timedOut ? "execution_timeout" : "e2b_runner_error",
          trace:
            truncErr.text ||
            truncOut.text ||
            `E2B sandbox exited with code ${exitCode}.`,
        },
      ],
      durationMs,
      exitCode,
      timedOut,
      outputTruncated: truncOut.truncated || truncErr.truncated,
      cleanupVerified: true,
      logs: truncErr.text || truncOut.text || "E2B sandbox execution failed.",
      stdout: truncOut.text,
      stderr: truncErr.text,
    };
  } finally {
    try {
      await sandbox.kill();
    } catch {
      // Best-effort cleanup
    }
  }
}
