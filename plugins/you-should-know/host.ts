import { spawn } from "node:child_process";
import { constants as fsConstants } from "node:fs";
import { access, mkdir, mkdtemp, rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import {
  experimental_defineHostEntry,
  type ExperimentalHostPaths,
} from "@get-bb/plugin-sdk/host";
import {
  hostContract,
  type CompleteInput,
  type CompleteOutput,
  type FailureCode,
  type HostStatus,
  type Usage,
} from "./contract.js";

const CLAUDE_NAME = "claude";
const AUTH_STATUS_TIMEOUT_MS = 5_000;
const STDERR_TAIL_CHARS = 400;
const INSTALL_HINT =
  "Install Claude Code (https://claude.com/claude-code) or set the claude path in the plugin settings.";

export interface HostDependencies {
  readonly env: NodeJS.ProcessEnv;
  readonly fallbackBinDirs: readonly string[];
  now(): number;
}

interface CommandRequest {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly stdin: string | null;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
}

interface CommandResult {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  readonly aborted: boolean;
}

class ClaudeFailure extends Error {
  readonly code: FailureCode;

  constructor(code: FailureCode, message: string) {
    super(message);
    this.name = "ClaudeFailure";
    this.code = code;
  }
}

async function isExecutable(filePath: string): Promise<boolean> {
  try {
    await access(filePath, fsConstants.X_OK);
    return (await stat(filePath)).isFile();
  } catch {
    return false;
  }
}

export async function resolveClaude(
  deps: Pick<HostDependencies, "env" | "fallbackBinDirs">,
  override: string | null,
): Promise<string | null> {
  if (override !== null) {
    return (await isExecutable(override)) ? override : null;
  }
  const fromPath = (deps.env.PATH ?? "")
    .split(path.delimiter)
    .filter((entry) => entry.length > 0);
  for (const directory of new Set([...fromPath, ...deps.fallbackBinDirs])) {
    const candidate = path.join(directory, CLAUDE_NAME);
    if (await isExecutable(candidate)) return candidate;
  }
  return null;
}

/**
 * The host's environment minus the variables that make claude think it is
 * nested in another Claude Code session, with update checks and telemetry off.
 */
export function claudeEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const { CLAUDECODE: _nested, CLAUDE_CODE_ENTRYPOINT: _entry, ...rest } = env;
  return { ...rest, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" };
}

/**
 * Runs a command in its own process group, so a timeout or abort kills claude
 * and anything it started, and settles at once.
 */
function runCommand(request: CommandRequest): Promise<CommandResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(request.command, [...request.args], {
      cwd: request.cwd,
      env: request.env,
      detached: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
    child.stdin.on("error", () => {});
    child.stdin.end(request.stdin ?? "");
    let timedOut = false;
    let aborted = false;
    let settled = false;
    const settle = (exitCode: number | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      request.signal?.removeEventListener("abort", onAbort);
      resolve({
        exitCode,
        stdout: Buffer.concat(stdout).toString("utf8"),
        stderr: Buffer.concat(stderr).toString("utf8"),
        timedOut,
        aborted,
      });
    };
    const killGroup = (): void => {
      try {
        if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
      settle(null);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killGroup();
    }, request.timeoutMs);
    timer.unref();
    const onAbort = (): void => {
      aborted = true;
      killGroup();
    };
    if (request.signal?.aborted) onAbort();
    request.signal?.addEventListener("abort", onAbort, { once: true });
    child.once("error", (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      request.signal?.removeEventListener("abort", onAbort);
      reject(error);
    });
    child.once("close", settle);
  });
}

function stderrTail(stderr: string): string {
  const trimmed = stderr.trim();
  return trimmed.length > STDERR_TAIL_CHARS
    ? trimmed.slice(trimmed.length - STDERR_TAIL_CHARS)
    : trimmed;
}

/**
 * Flags for one tool-less request: no tools, MCP servers, slash commands,
 * user or project settings, session file, or extended thinking.
 */
export function claudeArgs(input: Pick<CompleteInput, "model" | "system">): string[] {
  return [
    "--print",
    "--model",
    input.model,
    "--output-format",
    "json",
    "--tools",
    "",
    "--strict-mcp-config",
    "--setting-sources",
    "",
    "--disable-slash-commands",
    "--no-session-persistence",
    "--settings",
    JSON.stringify({ alwaysThinkingEnabled: false }),
    "--system-prompt",
    input.system,
  ];
}

interface PrintResult {
  readonly isError: boolean;
  readonly text: string;
  readonly usage: Usage;
}

function count(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.round(value)
    : 0;
}

/** Reads `result`, `is_error`, `usage`, and `total_cost_usd` from claude's JSON. */
export function parsePrintResult(stdout: string): PrintResult | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const record = parsed as Record<string, unknown>;
  const usage =
    typeof record.usage === "object" && record.usage !== null
      ? (record.usage as Record<string, unknown>)
      : {};
  const cost = record.total_cost_usd;
  return {
    isError: record.is_error === true,
    text: typeof record.result === "string" ? record.result : "",
    usage: {
      inputTokens: count(usage.input_tokens),
      outputTokens: count(usage.output_tokens),
      cacheReadInputTokens: count(usage.cache_read_input_tokens),
      cacheCreationInputTokens: count(usage.cache_creation_input_tokens),
      costUsd: typeof cost === "number" && Number.isFinite(cost) && cost >= 0 ? cost : 0,
    },
  };
}

function firstLine(text: string): string {
  return (
    text
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .find((line) => line.length > 0) ?? ""
  );
}

function describeFailure(result: CommandResult, reply: PrintResult | null): string {
  const exit =
    result.exitCode === null ? "was killed" : `exited with ${result.exitCode}`;
  const detail = firstLine(reply?.text ?? "") || stderrTail(result.stderr);
  return detail.length > 0 ? `claude ${exit}: ${detail}` : `claude ${exit}`;
}

async function requireClaude(deps: HostDependencies, override: string | null): Promise<string> {
  const claude = await resolveClaude(deps, override);
  if (claude === null) {
    throw new ClaudeFailure(
      "not_found",
      override === null
        ? `claude was not found on this host. ${INSTALL_HINT}`
        : `${override} is not an executable file. ${INSTALL_HINT}`,
    );
  }
  return claude;
}

/**
 * Runs claude from an empty temporary directory so no project CLAUDE.md,
 * settings, or MCP configuration applies. The prompt goes on stdin.
 */
async function complete(
  deps: HostDependencies,
  paths: ExperimentalHostPaths,
  input: CompleteInput,
  signal: AbortSignal,
): Promise<Extract<CompleteOutput, { ok: true }>> {
  const claude = await requireClaude(deps, input.claudePath);
  await mkdir(paths.tempDir, { recursive: true });
  const workDir = await mkdtemp(path.join(paths.tempDir, "check-"));
  const startedAt = deps.now();
  try {
    const result = await runCommand({
      command: claude,
      args: claudeArgs(input),
      cwd: workDir,
      env: claudeEnv(deps.env),
      stdin: input.prompt,
      timeoutMs: input.timeoutMs,
      signal,
    });
    if (result.aborted) {
      throw new ClaudeFailure("request_failed", "The request was cancelled");
    }
    if (result.timedOut) {
      throw new ClaudeFailure("timeout", `claude did not answer within ${input.timeoutMs}ms`);
    }
    const reply = parsePrintResult(result.stdout);
    if (result.exitCode !== 0 || reply === null || reply.isError) {
      throw new ClaudeFailure("request_failed", describeFailure(result, reply));
    }
    const text = reply.text.trim();
    if (text.length === 0) {
      throw new ClaudeFailure("request_failed", "claude returned an empty reply");
    }
    return { ok: true, text, durationMs: deps.now() - startedAt, usage: reply.usage };
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}

function toFailure(error: unknown): Extract<CompleteOutput, { ok: false }> {
  if (error instanceof ClaudeFailure) {
    return { ok: false, code: error.code, message: error.message };
  }
  const message = error instanceof Error ? error.message : String(error);
  return { ok: false, code: "request_failed", message: message || "claude failed" };
}

/**
 * Reads only `loggedIn` from `claude auth status --json`; the account details
 * in the rest of its output are never stored or returned.
 */
async function status(
  deps: HostDependencies,
  paths: ExperimentalHostPaths,
  override: string | null,
): Promise<HostStatus> {
  const claude = await resolveClaude(deps, override);
  if (claude === null) return { claudePath: null, loggedIn: null, message: INSTALL_HINT };
  await mkdir(paths.tempDir, { recursive: true });
  try {
    const result = await runCommand({
      command: claude,
      args: ["auth", "status", "--json"],
      cwd: paths.tempDir,
      env: claudeEnv(deps.env),
      stdin: null,
      timeoutMs: AUTH_STATUS_TIMEOUT_MS,
    });
    const parsed = JSON.parse(result.stdout) as { loggedIn?: unknown } | null;
    const loggedIn = parsed?.loggedIn;
    if (typeof loggedIn !== "boolean") {
      return { claudePath: claude, loggedIn: null, message: "claude auth status did not report loggedIn" };
    }
    return {
      claudePath: claude,
      loggedIn,
      message: loggedIn ? null : "Claude Code is not logged in. Run: claude auth login",
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { claudePath: claude, loggedIn: null, message: `claude auth status failed: ${message}` };
  }
}

export function createHostEntry(deps: HostDependencies) {
  return experimental_defineHostEntry({
    contract: hostContract,
    handlers: {
      complete: async (input, context): Promise<CompleteOutput> => {
        try {
          return await complete(deps, context.experimental_paths, input, context.signal);
        } catch (error) {
          return toFailure(error);
        }
      },
      status: (input, context) => status(deps, context.experimental_paths, input.claudePath),
    },
  });
}

const home = homedir();

export default createHostEntry({
  env: process.env,
  fallbackBinDirs: [
    path.join(home, ".local", "bin"),
    path.join(home, ".claude", "local"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
  ],
  now: () => Date.now(),
});
