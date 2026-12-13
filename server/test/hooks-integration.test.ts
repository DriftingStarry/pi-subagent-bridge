import { HookNotifyStore } from "../src/hook-notify.js";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { describe, expect, it } from "vitest";

const serverEntry = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const hookEntry = fileURLToPath(
  new URL("../dist/hook-cli.js", import.meta.url),
);
const fakePi = fileURLToPath(new URL("./fixtures/fake-pi.py", import.meta.url));

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function baseEnv(tmp: string, extra: Record<string, string> = {}) {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) env[key] = value;
  }
  return Object.assign(env, {
    PI_BRIDGE_DATA_DIR: path.join(tmp, "state"),
    PI_EXECUTABLE: "python3",
    PI_RPC_ARGS: fakePi,
    PI_ALLOWED_ROOTS: tmp,
    ...extra,
  });
}

async function connectBridge(
  tmp: string,
  extraEnv: Record<string, string> = {},
) {
  const client = new Client(
    { name: "pi-hooks-integration", version: "0.0.0" },
    { capabilities: {} },
  );
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverEntry],
    cwd: tmp,
    stderr: "pipe",
    env: baseEnv(tmp, extraEnv),
  });
  await client.connect(transport);
  return client;
}

async function callTool(
  client: Client,
  name: string,
  args: Record<string, unknown>,
) {
  const result = await client.callTool({ name, arguments: args });
  return {
    isError: result.isError === true,
    text: Array.isArray(result.content)
      ? result.content
          .map((item) =>
            item && typeof item === "object" && "text" in item
              ? String(item.text)
              : "",
          )
          .join("\n")
      : "",
    structured: (result.structuredContent ?? undefined) as
      Record<string, unknown> | undefined,
  };
}

interface HookResult {
  stdout: string;
  stderr: string;
  status: number | null;
  elapsedMs: number;
}

async function runHook(
  mode: string,
  input: Record<string, unknown>,
  env: Record<string, string>,
  timeoutMs = 20000,
): Promise<HookResult> {
  return await new Promise<HookResult>((resolve, reject) => {
    const startedAt = Date.now();
    const child = spawn(process.execPath, [hookEntry, mode], {
      cwd: env.PI_BRIDGE_DATA_DIR ?? process.cwd(),
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`Hook ${mode} exceeded ${timeoutMs}ms: ${stderr}`));
    }, timeoutMs);
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (status) => {
      clearTimeout(timer);
      resolve({
        stdout,
        stderr,
        status,
        elapsedMs: Date.now() - startedAt,
      });
    });
    child.stdin.end(`${JSON.stringify(input)}\n`);
  });
}

function postToolUseInput(
  sessionId: string,
  runId: string,
  hookNotify?: boolean,
): Record<string, unknown> {
  return {
    hook_event_name: "PostToolUse",
    session_id: sessionId,
    tool_name: "mcp__pi_subagent_bridge__pi_start",
    tool_input: {
      task: "notify",
      working_directory: "/tmp",
      hook_notify: hookNotify,
    },
    tool_response: {
      content: [{ type: "text", text: "started" }],
      structuredContent: { run_id: runId },
    },
  };
}

function stopInput(
  sessionId: string,
  stopHookActive = false,
): Record<string, unknown> {
  return {
    hook_event_name: "Stop",
    session_id: sessionId,
    stop_hook_active: stopHookActive,
    last_assistant_message: "done",
  };
}

describe("Codex hook integration", () => {
  it("delivers unread completions before pending work and skips prior continuations", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-multi-"));
    try {
      const env = baseEnv(tmp, { PI_BRIDGE_HOOK_TIMEOUT_SEC: "1" });
      const store = new HookNotifyStore({
        rootDir: path.join(env.PI_BRIDGE_DATA_DIR, "hook-notify"),
      });
      const ids = [1, 2, 3].map(
        (n) => "00000000-0000-4000-8000-00000000000" + n,
      );
      for (const id of ids) {
        store.trackRun(id, "running");
        store.registerSessionRun("multi", id);
      }
      for (const id of ids.slice(1)) {
        store.publishTerminal(id, "completed");
        const result = await runHook("stop", stopInput("multi"), env);
        expect(JSON.parse(result.stdout).reason).toContain(id);
        expect(result.elapsedMs).toBeLessThan(1000);
      }
      expect((await runHook("stop", stopInput("multi"), env)).stdout).toBe("");
      store.publishTerminal(ids[0], "failed");
      expect((await runHook("stop", stopInput("multi"), env)).stdout).toContain(
        ids[0],
      );
      expect(
        (
          await runHook(
            "post-tool-use-wait",
            postToolUseInput("multi", ids[0]),
            env,
          )
        ).stdout,
      ).toBe("");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
  it("keeps detached runs out of hooks and provides optional activity", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-detached-"));
    const client = await connectBridge(tmp);
    try {
      const started = await callTool(client, "pi_start", {
        task: "detached",
        working_directory: tmp,
        workspace_mode: "direct",
        hook_notify: false,
      });
      const run_id = String(started.structured?.run_id);
      const store = new HookNotifyStore({
        rootDir: path.join(baseEnv(tmp).PI_BRIDGE_DATA_DIR, "hook-notify"),
      });
      expect(store.readRun(run_id)).toBeUndefined();
      expect(
        (await callTool(client, "pi_get_run", { run_id })).structured,
      ).not.toHaveProperty("activity");
      expect(
        (await callTool(client, "pi_get_run", { run_id, details: true }))
          .structured,
      ).toMatchObject({
        run_id,
        activity: { run_id, event_cursor: expect.any(Number) },
      });
      expect(
        (
          await runHook(
            "post-tool-use-wait",
            postToolUseInput("detached", run_id, false),
            baseEnv(tmp),
          )
        ).stdout,
      ).toBe("");
    } finally {
      await client.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
  it("notifies an async completion, blocks Stop once, and clears on read", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hooks-async-"));
    const client = await connectBridge(tmp, { FAKE_PI_DELAY_MS: "150" });
    try {
      const started = await callTool(client, "pi_start", {
        task: "notify async",
        working_directory: tmp,
        workspace_mode: "direct",
      });
      const runId = String(started.structured?.run_id);
      const input = postToolUseInput("codex-session-async", runId);

      const registered = await runHook("post-tool-use", input, baseEnv(tmp));
      expect(registered).toMatchObject({ status: 0, stdout: "" });
      expect(registered.elapsedMs).toBeLessThan(1000);

      const notified = await runHook("post-tool-use-wait", input, baseEnv(tmp));
      expect(notified.status).toBe(0);
      const payload = JSON.parse(notified.stdout);
      expect(payload.hookSpecificOutput.hookEventName).toBe("PostToolUse");
      expect(payload.hookSpecificOutput.additionalContext).toContain(runId);
      expect(payload.hookSpecificOutput.additionalContext).toContain(
        "completed",
      );
      expect(payload.hookSpecificOutput.additionalContext).toContain(
        "pi_read_result",
      );
      expect(payload.hookSpecificOutput.additionalContext).not.toContain(
        "fake final answer",
      );

      const firstStop = await runHook(
        "stop",
        stopInput("codex-session-async"),
        baseEnv(tmp),
      );
      const block = JSON.parse(firstStop.stdout);
      expect(block.decision).toBe("block");
      expect(block.reason).toContain(runId);
      expect(block.reason).toContain("pi_read_result");

      const repeatedStop = await runHook(
        "stop",
        stopInput("codex-session-async", true),
        baseEnv(tmp),
      );
      expect(repeatedStop.stdout).toBe("");

      const read = await callTool(client, "pi_read_result", {
        run_id: runId,
      });
      expect(read.isError).toBe(false);
      expect(read.structured).toMatchObject({ state: "completed" });

      const afterRead = await runHook(
        "stop",
        stopInput("codex-session-async"),
        baseEnv(tmp),
      );
      expect(afterRead.stdout).toBe("");
    } finally {
      await client.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 20000);

  it("handles completion before listening and isolates sessions and duplicate notifications", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hooks-before-"));
    const client = await connectBridge(tmp, { FAKE_PI_DELAY_MS: "20" });
    try {
      const first = await callTool(client, "pi_start", {
        task: "first",
        working_directory: tmp,
        workspace_mode: "direct",
        hook_notify: true,
      });
      const second = await callTool(client, "pi_start", {
        task: "second",
        working_directory: tmp,
        workspace_mode: "direct",
        hook_notify: true,
      });
      const firstId = String(first.structured?.run_id);
      const secondId = String(second.structured?.run_id);
      await delay(250);

      const firstInput = postToolUseInput("codex-session-a", firstId);
      const secondInput = postToolUseInput("codex-session-b", secondId);
      await runHook("post-tool-use", firstInput, baseEnv(tmp));
      await runHook("post-tool-use", secondInput, baseEnv(tmp));

      const notified = await runHook(
        "post-tool-use-wait",
        firstInput,
        baseEnv(tmp),
      );
      expect(notified.elapsedMs).toBeLessThan(1000);
      expect(notified.stdout).toContain(firstId);
      expect(notified.stdout).toContain("completed");

      const duplicate = await runHook(
        "post-tool-use-wait",
        firstInput,
        baseEnv(tmp),
      );
      expect(duplicate.status).toBe(0);
      expect(duplicate.stdout).toBe("");

      const stopA = await runHook(
        "stop",
        stopInput("codex-session-a"),
        baseEnv(tmp),
      );
      expect(JSON.parse(stopA.stdout).reason).toContain(firstId);
      expect(JSON.parse(stopA.stdout).reason).not.toContain(secondId);

      await callTool(client, "pi_read_result", { run_id: firstId });
      const stopARead = await runHook(
        "stop",
        stopInput("codex-session-a"),
        baseEnv(tmp),
      );
      expect(stopARead.stdout).toBe("");

      const stopB = await runHook(
        "stop",
        stopInput("codex-session-b"),
        baseEnv(tmp),
      );
      expect(JSON.parse(stopB.stdout).reason).toContain(secondId);
    } finally {
      await client.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 20000);

  it("Stop waits for a cancelled run and the hook timeout is finite", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hooks-stop-"));
    const client = await connectBridge(tmp, { FAKE_PI_DELAY_MS: "5000" });
    try {
      const started = await callTool(client, "pi_start", {
        task: "cancel while stopping",
        working_directory: tmp,
        workspace_mode: "direct",
        hook_notify: true,
      });
      const runId = String(started.structured?.run_id);
      const input = postToolUseInput("codex-session-cancel", runId);
      await runHook("post-tool-use", input, baseEnv(tmp));

      const stopping = runHook(
        "stop",
        stopInput("codex-session-cancel"),
        baseEnv(tmp, { PI_BRIDGE_HOOK_TIMEOUT_SEC: "10" }),
      );
      await delay(100);
      const stopped = await callTool(client, "pi_stop", { run_id: runId });
      expect(stopped.isError).toBe(false);

      const stopResult = await stopping;
      const block = JSON.parse(stopResult.stdout);
      expect(block.decision).toBe("block");
      expect(block.reason).toContain(runId);
      expect(block.reason).toContain("stopped");

      const timeoutStarted = await callTool(client, "pi_start", {
        task: "time out while waiting in a hook",
        working_directory: tmp,
        workspace_mode: "direct",
        hook_notify: true,
      });
      const timeoutRunId = String(timeoutStarted.structured?.run_id);
      const timedOut = await runHook(
        "post-tool-use-wait",
        postToolUseInput("codex-session-timeout", timeoutRunId),
        baseEnv(tmp, { PI_BRIDGE_HOOK_TIMEOUT_SEC: "1" }),
        5000,
      );
      expect(timedOut.status).toBe(0);
      expect(timedOut.stdout).toBe("");
      expect(timedOut.elapsedMs).toBeGreaterThanOrEqual(900);
      expect(timedOut.elapsedMs).toBeLessThan(4000);
      await callTool(client, "pi_stop", { run_id: timeoutRunId });

      const read = await callTool(client, "pi_read_result", {
        run_id: runId,
      });
      expect(read.structured).toMatchObject({ state: "stopped" });
    } finally {
      await client.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 20000);
});
