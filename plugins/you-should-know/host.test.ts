import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { experimental_createHostEntryHarness } from "@get-bb/plugin-sdk/testing/host";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { claudeArgs, createHostEntry, parsePrintResult } from "./host.js";

const INPUT = {
  system: "You are a quiet second reader.",
  prompt: "TRANSCRIPT\n<transcript>\nUSER: hi\n</transcript>",
  model: "claude-sonnet-5-5",
  claudePath: null,
  timeoutMs: 5_000,
};

const RESULT = {
  type: "result",
  is_error: false,
  result: '{"note": null}',
  total_cost_usd: 0.0123,
  usage: { input_tokens: 4, output_tokens: 12, cache_read_input_tokens: 5000, cache_creation_input_tokens: 700 },
};

describe("parsePrintResult", () => {
  it("reads the reply and its usage", () => {
    expect(parsePrintResult(JSON.stringify(RESULT))).toEqual({
      isError: false,
      text: '{"note": null}',
      usage: { inputTokens: 4, outputTokens: 12, cacheReadInputTokens: 5000, cacheCreationInputTokens: 700, costUsd: 0.0123 },
    });
  });

  it("fills missing usage with zeros and rejects non-JSON", () => {
    expect(parsePrintResult('{"result":"x"}')?.usage).toEqual({ inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUsd: 0 });
    expect(parsePrintResult("not json")).toBeNull();
  });
});

describe("claudeArgs", () => {
  it("turns off tools, MCP, settings, slash commands, session files, and thinking", () => {
    const args = claudeArgs(INPUT);
    expect(args).toEqual(expect.arrayContaining(["--print", "--strict-mcp-config", "--disable-slash-commands", "--no-session-persistence"]));
    expect(args[args.indexOf("--tools") + 1]).toBe("");
    expect(args[args.indexOf("--setting-sources") + 1]).toBe("");
    expect(args[args.indexOf("--model") + 1]).toBe("claude-sonnet-5-5");
    expect(args[args.indexOf("--system-prompt") + 1]).toBe(INPUT.system);
  });
});

describe("host entry", () => {
  let root: string;
  let binDir: string;
  let logDir: string;
  let env: NodeJS.ProcessEnv;

  async function installClaude(body: string): Promise<void> {
    await mkdir(binDir, { recursive: true });
    const file = path.join(binDir, "claude");
    await writeFile(
      file,
      [
        "#!/bin/sh",
        `log="${logDir}"`,
        'if [ "$1" = "auth" ]; then echo \'{"loggedIn":true,"email":"someone@example.invalid"}\'; exit 0; fi',
        'env > "$log/env"',
        'cat > "$log/stdin"',
        body,
        "",
      ].join("\n"),
    );
    await chmod(file, 0o755);
  }

  function harness() {
    return experimental_createHostEntryHarness(createHostEntry({ env, fallbackBinDirs: [], now: () => 0 }), {
      experimental_paths: { dataDir: path.join(root, "data"), tempDir: path.join(root, "tmp") },
    });
  }

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "ysk-host-test-"));
    binDir = path.join(root, "bin");
    logDir = path.join(root, "log");
    await mkdir(logDir, { recursive: true });
    env = { PATH: `${binDir}${path.delimiter}/usr/bin${path.delimiter}/bin`, HOME: root, CLAUDECODE: "1" };
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("sends the prompt on stdin outside any nested session and returns the reply with usage", async () => {
    await installClaude(`cat <<'JSON'\n${JSON.stringify(RESULT)}\nJSON`);
    const result = await harness().experimental_call("complete", INPUT);
    expect(result).toEqual({ ok: true, text: '{"note": null}', durationMs: 0, usage: { inputTokens: 4, outputTokens: 12, cacheReadInputTokens: 5000, cacheCreationInputTokens: 700, costUsd: 0.0123 } });
    expect(await readFile(path.join(logDir, "stdin"), "utf8")).toBe(INPUT.prompt);
    const childEnv = await readFile(path.join(logDir, "env"), "utf8");
    expect(childEnv).not.toMatch(/^CLAUDECODE=/mu);
    expect(childEnv).toMatch(/^CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1$/mu);
  });

  it("reports a missing binary, an error reply, and a timeout", async () => {
    expect(await harness().experimental_call("complete", INPUT)).toMatchObject({ ok: false, code: "not_found" });
    await installClaude(`echo '{"is_error":true,"result":"Not logged in"}'; exit 1`);
    expect(await harness().experimental_call("complete", INPUT)).toEqual({ ok: false, code: "request_failed", message: "claude exited with 1: Not logged in" });
    await installClaude("sleep 5");
    expect(await harness().experimental_call("complete", { ...INPUT, timeoutMs: 200 })).toMatchObject({ ok: false, code: "timeout" });
  });

  it("reports the login without passing on account details", async () => {
    await installClaude("exit 0");
    const status = await harness().experimental_call("status", { claudePath: null });
    expect(status).toEqual({ claudePath: path.join(binDir, "claude"), loggedIn: true, message: null });
  });
});
