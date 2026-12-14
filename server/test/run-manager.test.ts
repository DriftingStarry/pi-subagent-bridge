import fs from "node:fs";
import { execFileSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { RunManager } from "../src/run-manager.js";
import { ToolCallStore } from "../src/tool-call-store.js";

const fakePi = fileURLToPath(new URL("./fixtures/fake-pi.py", import.meta.url));
let tmp: string;
let store: ToolCallStore;
let manager: RunManager;

function execGit(cwd: string, args: string[]) {
  execFileSync("git", args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
}

function initGitRepo(
  dir: string,
  files: Record<string, string> = { "tracked.txt": "base\n" },
) {
  for (const [name, content] of Object.entries(files)) {
    fs.writeFileSync(path.join(dir, name), content);
  }
  execGit(dir, ["init"]);
  execGit(dir, ["add", ...Object.keys(files)]);
  execGit(dir, [
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.com",
    "commit",
    "-m",
    "base",
  ]);
}

async function waitForReadableResult(runId: string, timeoutMs = 1000) {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      return manager.readResult(runId);
    } catch (error) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }
  throw lastError;
}

async function waitForFile(filePath: string, timeoutMs = 1000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(filePath)) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for ${filePath}`);
}

async function waitForFileContent(
  filePath: string,
  expected: string,
  timeoutMs = 1000,
) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (
      fs.existsSync(filePath) &&
      fs.readFileSync(filePath, "utf8").includes(expected)
    ) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for ${expected} in ${filePath}`);
}

async function waitForRunState(
  runId: string,
  expected: "running" | "completed",
  timeoutMs = 1000,
) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (manager.getRun(runId).state === expected) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for run ${runId} to become ${expected}`);
}

function makeManager(
  extraEnv?: NodeJS.ProcessEnv,
  overrides?: Partial<ConstructorParameters<typeof RunManager>[0]>,
) {
  store = new ToolCallStore(path.join(tmp, "state.sqlite"));
  manager = new RunManager({
    store,
    piExecutable: "python3",
    piArgs: [fakePi],
    allowedRoots: [tmp],
    maxRuntimeMs: 1000,
    stopGraceMs: 50,
    startMethod: "prompt",
    abortMethod: "abort",
    sessionIdFlag: "--session-id",
    ...overrides,
  });
  if (extraEnv) Object.assign(process.env, extraEnv);
  return manager;
}

describe("RunManager", () => {
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-bridge-"));
    makeManager();
  });

  afterEach(async () => {
    await manager.shutdown().catch(() => undefined);
    fs.rmSync(tmp, { recursive: true, force: true });
    delete process.env.FAKE_PI_IGNORE_ABORT;
    delete process.env.FAKE_PI_ABORT_FILE;
    delete process.env.FAKE_PI_ARGS_FILE;
    delete process.env.FAKE_PI_PROMPT_FILE;
    delete process.env.FAKE_PI_PROMPT_REQUEST_FILE;
    delete process.env.FAKE_PI_SIGNAL_FILE;
    delete process.env.FAKE_PI_SESSION_DIR;
    delete process.env.FAKE_PI_SUPPRESS_SESSION_RPC;
    delete process.env.FAKE_PI_IGNORE_SIGTERM;
    delete process.env.FAKE_PI_PID_FILE;
    delete process.env.FAKE_PI_EXIT_ON_PROMPT;
    delete process.env.FAKE_PI_DELAY_MS;
    delete process.env.FAKE_PI_END_BEFORE_STEER_RESPONSE;
    delete process.env.FAKE_PI_AGENT_END_MODE;
  });

  it("returns from start before fake agent completes and wait resolves on agent_end", async () => {
    const started = await manager.start({
      task: "finish later",
      working_directory: tmp,
    });
    const diag = manager.getRun(started.run_id);
    expect(["starting", "running"]).toContain(diag.state);
    const result = await manager.wait(started.run_id);
    expect(result).toMatchObject({
      state: "completed",
      final_answer: "fake final answer",
    });
  });

  it("multiple waiters share the same result without corrupting state", async () => {
    const { run_id } = await manager.start({
      task: "multi waiter",
      working_directory: tmp,
    });
    const results = await Promise.all([
      manager.wait(run_id),
      manager.wait(run_id),
    ]);
    expect(results[0]).toEqual(results[1]);
    expect(manager.getRun(run_id).state).toBe("completed");
  });

  it("enforces the configured concurrent run limit", async () => {
    await manager.shutdown();
    makeManager(undefined, { maxConcurrentRuns: 1 });
    const first = await manager.start({
      task: "never occupy slot",
      working_directory: tmp,
      workspace_mode: "direct",
    });
    await expect(
      manager.start({ task: "second", working_directory: tmp }),
    ).rejects.toThrow(/RUN_CONCURRENCY_LIMIT/);
    await manager.stop(first.run_id);
    await manager.wait(first.run_id);
  });

  it("emits one terminal event with only run_id and state after the result is readable", async () => {
    await manager.shutdown();
    const events: Array<{ run_id: string; state: string }> = [];
    let snapshot: ReturnType<RunManager["readResult"]> | undefined;
    makeManager(undefined, {
      onTerminal: (event) => {
        events.push(event);
        snapshot = manager.readResult(event.run_id);
      },
    });
    const { run_id } = await manager.start({
      task: "notify once",
      working_directory: tmp,
      workspace_mode: "direct",
    });
    const result = await manager.wait(run_id);
    expect(result.state).toBe("completed");
    expect(events).toHaveLength(1);
    expect(events[0]).toEqual({ run_id, state: "completed" });
    expect(Object.keys(events[0]).sort()).toEqual(["run_id", "state"]);
    expect(snapshot?.run_id).toBe(run_id);
    expect(snapshot?.workspace).toBeDefined();
  });

  it("keeps runs usable when terminal listeners throw", async () => {
    await manager.shutdown();
    makeManager(undefined, {
      onTerminal: () => {
        throw new Error("terminal listener boom");
      },
    });
    const { run_id } = await manager.start({
      task: "listener failure",
      working_directory: tmp,
      workspace_mode: "direct",
    });
    const unsubscribe = manager.subscribeCompletion(run_id, () => {
      throw new Error("completion listener boom");
    });
    const result = await manager.wait(run_id);
    expect(result.state).toBe("completed");
    expect(manager.readResult(run_id).final_answer).toBe("fake final answer");
    unsubscribe();
  });

  it("wait_any returns an already completed run immediately", async () => {
    const { run_id } = await manager.start({
      task: "already complete",
      working_directory: tmp,
      workspace_mode: "direct",
    });
    await manager.wait(run_id);
    const startedAt = Date.now();
    const result = await manager.waitAny([run_id], 5000);
    expect(result).toMatchObject({
      run_id,
      state: "completed",
      final_answer: "fake final answer",
    });
    expect(Date.now() - startedAt).toBeLessThan(250);
  });

  it("wait_any blocks on terminal events and returns the first finished run", async () => {
    process.env.FAKE_PI_DELAY_MS = "400";
    const first = await manager.start({
      task: "first to finish",
      working_directory: tmp,
      workspace_mode: "direct",
    });
    const second = await manager.start({
      task: "second to finish",
      working_directory: tmp,
      workspace_mode: "direct",
    });
    expect(["starting", "running"]).toContain(
      manager.getRun(first.run_id).state,
    );
    const result = await manager.waitAny([first.run_id, second.run_id]);
    expect([first.run_id, second.run_id]).toContain(result.run_id);
    expect(result.state).toBe("completed");
  });

  it("wait_any returns a running heartbeat on timeout and stays reusable", async () => {
    process.env.FAKE_PI_DELAY_MS = "400";
    const { run_id } = await manager.start({
      task: "slow run",
      working_directory: tmp,
      workspace_mode: "direct",
    });
    const startedAt = Date.now();
    const controller = new AbortController();
    const pending = manager.waitAny([run_id], 0, controller.signal);
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(manager["completionListeners"].size).toBe(0);
    const heartbeat = await manager.waitAny([run_id], 100);
    expect(heartbeat.state).toBe("running");
    expect(heartbeat.run_id).toBe(run_id);
    expect(heartbeat.final_answer).toBe("");
    expect(Date.now() - startedAt).toBeLessThan(350);
    const completed = await manager.waitAny([run_id], 5000);
    expect(completed.state).toBe("completed");
  });

  it("wait_any rejects unknown run ids", async () => {
    await expect(
      manager.waitAny(["00000000-0000-4000-8000-000000000000"]),
    ).rejects.toThrow(/Unknown run_id/);
  });

  it("emits terminal events for failed and stopped runs", async () => {
    await manager.shutdown();
    const events: Array<{ run_id: string; state: string }> = [];
    makeManager(undefined, { onTerminal: (event) => events.push(event) });
    process.env.FAKE_PI_EXIT_ON_PROMPT = "1";
    const failed = await manager.start({
      task: "fail me",
      working_directory: tmp,
      workspace_mode: "direct",
    });
    expect((await manager.wait(failed.run_id)).state).toBe("failed");
    delete process.env.FAKE_PI_EXIT_ON_PROMPT;
    const stopped = await manager.start({
      task: "stop me",
      working_directory: tmp,
      workspace_mode: "direct",
    });
    await manager.stop(stopped.run_id);
    expect((await manager.wait(stopped.run_id)).state).toBe("stopped");
    expect(events).toEqual([
      { run_id: failed.run_id, state: "failed" },
      { run_id: stopped.run_id, state: "stopped" },
    ]);
  });

  it("emits a timed out terminal event", async () => {
    await manager.shutdown();
    const events: Array<{ run_id: string; state: string }> = [];
    makeManager(undefined, {
      maxRuntimeMs: 100,
      onTerminal: (event) => events.push(event),
    });
    process.env.FAKE_PI_DELAY_MS = "5000";
    const { run_id } = await manager.start({
      task: "time out",
      working_directory: tmp,
      workspace_mode: "direct",
    });
    expect((await manager.wait(run_id)).state).toBe("timed_out");
    expect(events).toEqual([{ run_id, state: "timed_out" }]);
  });

  it("interrupted wait does not stop the agent", async () => {
    const { run_id } = await manager.start({
      task: "interrupted wait",
      working_directory: tmp,
    });
    void manager.wait(run_id);
    expect((await waitForReadableResult(run_id)).state).toBe("completed");
  });

  it("duplicate stop calls are idempotent", async () => {
    await manager.shutdown();
    makeManager(undefined, { stopGraceMs: 500 });
    const { run_id } = await manager.start({
      task: "never stop",
      working_directory: tmp,
    });
    const startedAt = Date.now();
    await Promise.all([manager.stop(run_id), manager.stop(run_id)]);
    const result = await manager.wait(run_id);
    expect(result.state).toBe("stopped");
    expect(Date.now() - startedAt).toBeLessThan(250);
  });

  it("stop escalates after abort grace when Pi ignores abort", async () => {
    await manager.shutdown();
    makeManager(undefined, { stopGraceMs: 100 });
    process.env.FAKE_PI_IGNORE_ABORT = "1";
    const abortFile = path.join(tmp, "abort.log");
    const signalFile = path.join(tmp, "signals.log");
    const pidFile = path.join(tmp, "pi.pid");
    process.env.FAKE_PI_ABORT_FILE = abortFile;
    process.env.FAKE_PI_SIGNAL_FILE = signalFile;
    process.env.FAKE_PI_PID_FILE = pidFile;
    const { run_id } = await manager.start({
      task: "never ignore abort",
      working_directory: tmp,
    });
    await waitForFile(pidFile);
    const startedAt = Date.now();
    await manager.stop(run_id);
    const result = await manager.wait(run_id);
    expect(result.state).toBe("stopped");
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(100);
    await waitForFileContent(abortFile, "abort");
    await waitForFileContent(signalFile, "SIGTERM");
  });

  it("server shutdown resolves active children as stopped", async () => {
    const { run_id } = await manager.start({
      task: "never shutdown",
      working_directory: tmp,
    });
    const wait = manager.wait(run_id);
    await manager.shutdown();
    await expect(wait).resolves.toHaveProperty("state", "stopped");
  });

  it("records bounded run events and exposes a coordinator snapshot", async () => {
    const { run_id } = await manager.start({
      task: "audit",
      working_directory: tmp,
    });
    await manager.wait(run_id);
    const events = manager.getRunEvents(run_id);
    expect(events.map((event) => event.kind)).toEqual(
      expect.arrayContaining(["run_state", "tool_started", "terminal"]),
    );
    expect(JSON.stringify(events)).not.toContain("SECRET OUTPUT");
    const snapshot = manager.getRunSnapshot(run_id);
    expect(snapshot).toMatchObject({ run_id, state: "completed" });
    expect(snapshot.tool_calls_count).toBe(1);
    expect(snapshot.event_cursor).toBeGreaterThan(0);
  });

  it("steers an active run through its live RPC client and records acknowledgement", async () => {
    process.env.FAKE_PI_DELAY_MS = "500";
    const promptFile = path.join(tmp, "prompt.txt");
    const promptRequestFile = path.join(tmp, "prompt-requests.jsonl");
    process.env.FAKE_PI_PROMPT_FILE = promptFile;
    process.env.FAKE_PI_PROMPT_REQUEST_FILE = promptRequestFile;
    const { run_id } = await manager.start({
      task: "finish later",
      working_directory: tmp,
    });
    await waitForRunState(run_id, "running");
    const response = await manager.steer(
      run_id,
      "Run focused tests before finishing.",
    );
    expect(response).toMatchObject({ run_id, delivery: "acknowledged" });
    expect(fs.readFileSync(promptFile, "utf8")).toContain(
      "Coordinator steering",
    );
    const promptRequests = fs
      .readFileSync(promptRequestFile, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(promptRequests.at(-1)).toMatchObject({
      type: "prompt",
      streamingBehavior: "steer",
    });
    expect(manager.getRunEvents(run_id).map((event) => event.kind)).toEqual(
      expect.arrayContaining(["steer_sent", "steer_acknowledged"]),
    );
    await manager.stop(run_id);
  });

  it("does not acknowledge a steer after the run becomes terminal", async () => {
    process.env.FAKE_PI_END_BEFORE_STEER_RESPONSE = "1";
    const { run_id } = await manager.start({
      task: "never finish without steering",
      working_directory: tmp,
    });
    await waitForRunState(run_id, "running");

    await expect(manager.steer(run_id, "finish now")).rejects.toThrow(
      "RUN_NOT_ACTIVE_AFTER_STEER",
    );
    await expect(manager.wait(run_id)).resolves.toHaveProperty(
      "state",
      "completed",
    );
    expect(manager.getRunEvents(run_id).map((event) => event.kind)).toEqual(
      expect.arrayContaining(["steer_sent", "steer_failed", "terminal"]),
    );
    expect(
      manager.getRunEvents(run_id).map((event) => event.kind),
    ).not.toContain("steer_acknowledged");
  });

  it("rejects steering a completed run", async () => {
    const { run_id } = await manager.start({
      task: "finish later",
      working_directory: tmp,
    });
    await manager.wait(run_id);
    await expect(manager.steer(run_id, "too late")).rejects.toThrow(
      "RUN_NOT_ACTIVE",
    );
  });

  it("tool starts are timestamped, ordered, sanitized, and results are not persisted", async () => {
    const { run_id } = await manager.start({
      task: "audit",
      working_directory: tmp,
    });
    await manager.wait(run_id);
    const calls = manager.recentToolCalls(10, run_id);
    expect(calls).toHaveLength(1);
    expect(calls[0].sequence).toBeGreaterThan(0);
    expect(calls[0].timestamp).toMatch(/Z$/);
    expect(JSON.stringify(calls[0])).toContain("[REDACTED]");
    expect(JSON.stringify(calls[0])).not.toContain("SECRET OUTPUT");
  });

  it("child crash transitions the run to failed", async () => {
    const { run_id } = await manager.start({
      task: "please crash",
      working_directory: tmp,
    });
    const result = await manager.wait(run_id);
    expect(result.state).toBe("failed");
  });

  it("includes Pi stderr when a startup crash fails the run", async () => {
    process.env.FAKE_PI_EXIT_ON_PROMPT = "1";
    const { run_id } = await manager.start({
      task: "show startup diagnostics",
      working_directory: tmp,
    });

    await expect(manager.wait(run_id)).resolves.toMatchObject({
      state: "failed",
      error: expect.stringMatching(/stderr: intentional Pi prompt failure/),
    });
  });

  it("fails a real connection error and then succeeds on retry", async () => {
    await manager.shutdown();
    makeManager(undefined, {
      piExecutable: path.join(tmp, "missing-pi-executable"),
    });
    const first = await manager.start({
      task: "connect to a missing Pi",
      working_directory: tmp,
      workspace_mode: "direct",
    });
    const failed = await manager.wait(first.run_id);
    expect(failed.state).toBe("failed");
    expect(failed.error).toMatch(/Pi start failed|not accepting input|ENOENT/);

    await manager.shutdown();
    makeManager();
    const retried = await manager.start({
      task: "retry succeeds",
      working_directory: tmp,
      workspace_mode: "direct",
    });
    await expect(manager.wait(retried.run_id)).resolves.toMatchObject({
      state: "completed",
      final_answer: "fake final answer",
    });
  });

  it("fails agent_end with a retryable provider error, redacted and length bounded", async () => {
    process.env.FAKE_PI_AGENT_END_MODE = "error";
    const started = await manager.start({
      task: "provider errors",
      working_directory: tmp,
      workspace_mode: "direct",
    });
    const failed = await manager.wait(started.run_id);

    expect(failed.state).toBe("failed");
    expect(failed.final_answer).toBe("");
    expect(failed.error).toMatch(/provider failed/);
    expect(failed.error).toContain("[REDACTED]");
    expect(failed.error).not.toContain("sk-AAAA");
    expect(failed.error!.length).toBeLessThanOrEqual(1000);

    delete process.env.FAKE_PI_AGENT_END_MODE;
    const retried = await manager.start({
      task: "provider retry succeeds",
      working_directory: tmp,
      workspace_mode: "direct",
    });
    await expect(manager.wait(retried.run_id)).resolves.toMatchObject({
      state: "completed",
      final_answer: "fake final answer",
    });
  });

  it("fails an aborted last assistant without recovering an older answer", async () => {
    process.env.FAKE_PI_AGENT_END_MODE = "aborted-old-answer";
    const started = await manager.start({
      task: "aborted turn",
      working_directory: tmp,
      workspace_mode: "direct",
    });
    const failed = await manager.wait(started.run_id);

    expect(failed.state).toBe("failed");
    expect(failed.final_answer).toBe("");
    expect(failed.final_answer).not.toContain("stale old answer");
    expect(failed.error).toMatch(/aborted/);
  });

  it("fails closed on an agent_end without valid answer text", async () => {
    process.env.FAKE_PI_AGENT_END_MODE = "empty";
    const started = await manager.start({
      task: "empty answer",
      working_directory: tmp,
      workspace_mode: "direct",
    });
    const failed = await manager.wait(started.run_id);

    expect(failed.state).toBe("failed");
    expect(failed.final_answer).toBe("");
    expect(failed.error).toMatch(/PI_EMPTY_FINAL_ANSWER/);
  });

  it("fails agent_end when only the top-level error is present", async () => {
    process.env.FAKE_PI_AGENT_END_MODE = "top-error";
    const started = await manager.start({
      task: "top level error",
      working_directory: tmp,
      workspace_mode: "direct",
    });
    const failed = await manager.wait(started.run_id);

    expect(failed.state).toBe("failed");
    expect(failed.final_answer).toBe("");
    expect(failed.error).toMatch(/top-level failure/);
    expect(failed.error).toContain("[REDACTED]");
    expect(failed.error!.length).toBeLessThanOrEqual(1000);
  });

  it("timeout limit works", async () => {
    await manager.shutdown();
    store = new ToolCallStore(path.join(tmp, "state2.sqlite"));
    manager = new RunManager({
      store,
      piExecutable: "python3",
      piArgs: [fakePi],
      allowedRoots: [tmp],
      maxRuntimeMs: 80,
      stopGraceMs: 20,
      startMethod: "prompt",
      abortMethod: "abort",
      sessionIdFlag: "--session-id",
    });
    const first = await manager.start({
      task: "never one",
      working_directory: tmp,
    });
    await expect(manager.wait(first.run_id)).resolves.toHaveProperty(
      "state",
      "timed_out",
    );
  });

  it("timeout escalates to SIGKILL and does not orphan the process group", async () => {
    await manager.shutdown();
    const pidFile = path.join(tmp, "pi.pid");
    process.env.FAKE_PI_PID_FILE = pidFile;
    process.env.FAKE_PI_IGNORE_SIGTERM = "1";
    process.env.FAKE_PI_IGNORE_ABORT = "1";
    makeManager(undefined, { maxRuntimeMs: 500, killGraceMs: 40 });
    const { run_id } = await manager.start({
      task: "never survive timeout",
      working_directory: tmp,
      workspace_mode: "direct",
    });
    await expect(manager.wait(run_id)).resolves.toHaveProperty(
      "state",
      "timed_out",
    );
    const pid = Number(fs.readFileSync(pidFile, "utf8"));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(() => process.kill(pid, 0)).toThrow();
  });

  it("exposes session_id in diagnostics and results when run without explicit session", async () => {
    const started = await manager.start({
      task: "session test",
      working_directory: tmp,
    });
    const deadline = Date.now() + 1000;
    while (
      !manager.getRun(started.run_id).session_id &&
      Date.now() < deadline
    ) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    const diag = manager.getRun(started.run_id);
    expect(diag.session_id).toBeDefined();
    expect(typeof diag.session_id).toBe("string");
    const result = await manager.wait(started.run_id);
    expect(result.session_id).toBe(diag.session_id);
    expect(result.session_id?.startsWith("session-")).toBe(true);
  });

  it("infers Pi's real session_id from the session file when RPC omits it", async () => {
    const sessionDir = path.join(tmp, "sessions");
    process.env.FAKE_PI_SESSION_DIR = sessionDir;
    process.env.FAKE_PI_SUPPRESS_SESSION_RPC = "1";
    await manager.shutdown();
    makeManager(undefined, { piSessionDir: sessionDir });

    const started = await manager.start({
      task: "session file only",
      working_directory: tmp,
    });

    const result = await manager.wait(started.run_id);
    expect(result.session_id).toBe("019ebd7c-ff7f-7d72-a11d-81e5d8d4d87c");
    expect(manager.getRun(started.run_id).session_id).toBe(result.session_id);
    expect(manager.readResult(started.run_id).session_id).toBe(
      result.session_id,
    );
  });

  it("starts new runs without disabling Pi session persistence", async () => {
    const argsFile = path.join(tmp, "args.jsonl");
    process.env.FAKE_PI_ARGS_FILE = argsFile;
    const { run_id } = await manager.start({
      task: "new persisted session",
      working_directory: tmp,
    });
    await manager.wait(run_id);

    const [args] = fs
      .readFileSync(argsFile, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as string[]);
    expect(args).not.toContain("--no-session");
    expect(args).not.toContain("--session-id");
  });

  it("isolates git-backed runs in worktrees and returns compact change references", async () => {
    fs.writeFileSync(path.join(tmp, "tracked.txt"), "base\n");
    execGit(tmp, ["init"]);
    execGit(tmp, ["add", "tracked.txt"]);
    execGit(tmp, [
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "-m",
      "base",
    ]);

    const started = await manager.start({
      task: "write workspace files",
      working_directory: tmp,
    });
    expect(started.workspace.mode).toBe("worktree");
    expect(started.workspace.agent_working_directory).not.toBe(tmp);

    const result = await manager.wait(started.run_id);

    expect(fs.readFileSync(path.join(tmp, "tracked.txt"), "utf8")).toBe(
      "base\n",
    );
    expect(fs.existsSync(path.join(tmp, "new-file.txt"))).toBe(false);
    expect(result.workspace?.mode).toBe("worktree");
    expect(result.workspace?.has_changes).toBe(true);
    expect(result.workspace?.changed_files).toEqual(
      expect.arrayContaining(["tracked.txt", "new-file.txt"]),
    );
    expect(result.workspace?.untracked_files).toEqual(["new-file.txt"]);
    const snapshot = manager.getRunSnapshot(started.run_id);
    expect(snapshot.phase).toBe("terminal");
    expect(snapshot.total_changed_files).toBe(2);
    expect(snapshot.changed_files.map((file) => file.path)).not.toContain(
      ".pi-bridge/status.txt",
    );
    expect(JSON.stringify(snapshot.recent_progress)).not.toContain(
      "synthetic-test-value",
    );
    expect(result.workspace?.patch_path).toBeDefined();
    expect(result.workspace?.diff_command).toContain("git -C");
    expect(result.workspace?.diff_command).not.toContain("pi edit");
    expect(fs.readFileSync(result.workspace!.status_path!, "utf8")).toContain(
      "tracked.txt",
    );
    expect(fs.readFileSync(result.workspace!.patch_path!, "utf8")).toContain(
      "pi edit",
    );
  });

  it("snapshots dirty tracked and untracked coordinator files without returning them as Pi changes", async () => {
    fs.writeFileSync(path.join(tmp, "tracked.txt"), "base\n");
    execGit(tmp, ["init"]);
    execGit(tmp, ["add", "tracked.txt"]);
    execGit(tmp, [
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "-m",
      "base",
    ]);
    fs.writeFileSync(path.join(tmp, "tracked.txt"), "coordinator edit\n");
    fs.writeFileSync(path.join(tmp, "context.txt"), "untracked context\n");

    const started = await manager.start({
      task: "write workspace files",
      working_directory: tmp,
    });
    expect(started.workspace.snapshot_applied).toBe(true);
    expect(
      fs.readFileSync(
        path.join(started.workspace.agent_working_directory, "context.txt"),
        "utf8",
      ),
    ).toBe("untracked context\n");
    const result = await manager.wait(started.run_id);

    expect(result.workspace?.source_base_commit).toBeDefined();
    expect(result.workspace?.base_commit).not.toBe(
      result.workspace?.source_base_commit,
    );
    expect(result.workspace?.diff_command).toContain(
      result.workspace!.base_commit!,
    );
    expect(result.workspace?.diff_command).not.toContain(
      result.workspace!.source_base_commit!,
    );
    expect(result.workspace?.changed_files).not.toContain("context.txt");
    expect(fs.readFileSync(path.join(tmp, "tracked.txt"), "utf8")).toBe(
      "coordinator edit\n",
    );
  });

  it("resumes a timed-out implement run in a new worktree and returns the combined patch", async () => {
    initGitRepo(tmp);
    await manager.shutdown();
    makeManager(undefined, { maxRuntimeMs: 250 });
    const source = await manager.start({
      agent: "implement",
      task: "write workspace files never finish",
      working_directory: tmp,
    });
    const sourceResult = await manager.wait(source.run_id);
    expect(sourceResult.state).toBe("timed_out");
    const sourceWorkspace = sourceResult.workspace!;
    const sourcePatchBefore = fs.readFileSync(
      sourceWorkspace.patch_path!,
      "utf8",
    );
    expect(sourcePatchBefore).toContain("pi edit");
    expect(sourcePatchBefore).not.toContain(".pi-bridge/");
    // Older bridge versions embedded internal artifact files in changes.patch.
    // Resume must filter that legacy section instead of restoring it.
    const withLegacyArtifact = `${sourcePatchBefore}diff --git a/.pi-bridge/legacy-only.txt b/.pi-bridge/legacy-only.txt
new file mode 100644
index 0000000..6b1b0b1
--- /dev/null
+++ b/.pi-bridge/legacy-only.txt
@@ -0,0 +1 @@
+legacy internal artifact
`;
    fs.writeFileSync(sourceWorkspace.patch_path!, withLegacyArtifact);
    expect(fs.existsSync(sourceWorkspace.worktree_path!)).toBe(true);

    await manager.shutdown();
    makeManager();
    const resumed = await manager.start({
      agent: "implement",
      task: "write workspace files",
      working_directory: tmp,
      resume_from_run_id: source.run_id,
    });
    expect(resumed.workspace.worktree_path).not.toBe(
      sourceWorkspace.worktree_path,
    );
    expect(resumed.workspace.resumed_from_run_id).toBe(source.run_id);
    expect(resumed.workspace.resumed_base_commit).toBe(
      sourceWorkspace.base_commit,
    );
    expect(resumed.workspace.agent_working_directory).not.toBe(
      sourceWorkspace.agent_working_directory,
    );
    expect(
      fs.existsSync(
        path.join(
          resumed.workspace.worktree_path!,
          ".pi-bridge",
          "legacy-only.txt",
        ),
      ),
    ).toBe(false);

    const result = await manager.wait(resumed.run_id);
    expect(result.state).toBe("completed");
    expect(result.workspace?.patch_path).not.toBe(sourceWorkspace.patch_path);
    const combined = fs.readFileSync(result.workspace!.patch_path!, "utf8");
    expect((combined.match(/^\+pi edit$/gm) ?? []).length).toBe(2);
    expect(combined).toContain("new-file.txt");
    expect(combined).not.toContain(".pi-bridge/");
    expect(result.workspace?.changed_files).toEqual(
      expect.arrayContaining(["tracked.txt", "new-file.txt"]),
    );
    expect(result.session_id).toBeDefined();
    expect(result.session_id).not.toBe(sourceResult.session_id);

    expect(fs.existsSync(sourceWorkspace.worktree_path!)).toBe(true);
    expect(fs.readFileSync(sourceWorkspace.patch_path!, "utf8")).toBe(
      withLegacyArtifact,
    );

    expect(manager.applyChanges(resumed.run_id, true)).toMatchObject({
      applied: false,
    });
    expect(manager.applyChanges(resumed.run_id)).toMatchObject({
      applied: true,
      changed_files: expect.arrayContaining(["tracked.txt", "new-file.txt"]),
    });
    expect(fs.readFileSync(path.join(tmp, "tracked.txt"), "utf8")).toBe(
      "base\npi edit\npi edit\n",
    );
    expect(fs.readFileSync(path.join(tmp, "new-file.txt"), "utf8")).toBe(
      "new from pi\n",
    );
    expect(fs.existsSync(sourceWorkspace.worktree_path!)).toBe(true);
  });

  it("rejects unsafe or incomplete resume sources without starting from scratch", async () => {
    initGitRepo(tmp);
    await manager.shutdown();
    makeManager(undefined, { maxRuntimeMs: 250 });
    const source = await manager.start({
      agent: "implement",
      task: "write workspace files never finish",
      working_directory: tmp,
    });
    const sourceResult = await manager.wait(source.run_id);
    expect(sourceResult.state).toBe("timed_out");
    const sourcePatch = sourceResult.workspace!.patch_path!;
    const worktreesBefore = execFileSync("git", ["worktree", "list"], {
      cwd: tmp,
      encoding: "utf8",
    });

    await expect(
      manager.start({
        agent: "implement",
        task: "mixed session",
        working_directory: tmp,
        session_id: "existing-session",
        resume_from_run_id: source.run_id,
      }),
    ).rejects.toThrow(/RESUME_SESSION_ID_CONFLICT/);

    await expect(
      manager.start({
        agent: "review",
        task: "wrong role",
        working_directory: tmp,
        resume_from_run_id: source.run_id,
      }),
    ).rejects.toThrow(/RESUME_AGENT_MUST_BE_IMPLEMENT/);

    const otherCwd = path.join(tmp, "other-cwd");
    fs.mkdirSync(otherCwd);
    await expect(
      manager.start({
        agent: "implement",
        task: "wrong cwd",
        working_directory: otherCwd,
        resume_from_run_id: source.run_id,
      }),
    ).rejects.toThrow(/RESUME_WORKING_DIRECTORY_MISMATCH/);

    const movedPatch = `${sourcePatch}.moved`;
    fs.renameSync(sourcePatch, movedPatch);
    await expect(
      manager.start({
        agent: "implement",
        task: "missing patch",
        working_directory: tmp,
        resume_from_run_id: source.run_id,
      }),
    ).rejects.toThrow(/RESUME_PATCH_MISSING/);
    fs.renameSync(movedPatch, sourcePatch);

    const originalPatch = fs.readFileSync(sourcePatch, "utf8");
    fs.writeFileSync(sourcePatch, "");
    await expect(
      manager.start({
        agent: "implement",
        task: "empty patch",
        working_directory: tmp,
        resume_from_run_id: source.run_id,
      }),
    ).rejects.toThrow(/RESUME_PATCH_EMPTY/);
    fs.writeFileSync(
      sourcePatch,
      [
        "diff --git a/tracked.txt b/tracked.txt",
        "--- a/tracked.txt",
        "+++ b/tracked.txt",
        "@@ -1,1 +1,2 @@",
        "-this context does not exist",
        "+replaced",
        "",
      ].join("\n"),
    );
    await expect(
      manager.start({
        agent: "implement",
        task: "conflicting patch",
        working_directory: tmp,
        resume_from_run_id: source.run_id,
      }),
    ).rejects.toThrow(/RESUME_PATCH_CONFLICT/);
    fs.writeFileSync(sourcePatch, originalPatch);

    const worktreesAfter = execFileSync("git", ["worktree", "list"], {
      cwd: tmp,
      encoding: "utf8",
    });
    expect(worktreesAfter).toBe(worktreesBefore);

    fs.writeFileSync(path.join(tmp, "advance.txt"), "next baseline\n");
    execGit(tmp, ["add", "advance.txt"]);
    execGit(tmp, [
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "-m",
      "advance",
    ]);
    await expect(
      manager.start({
        agent: "implement",
        task: "changed baseline",
        working_directory: tmp,
        resume_from_run_id: source.run_id,
      }),
    ).rejects.toThrow(/RESUME_BASELINE_CHANGED/);
  });

  it("rejects resuming a run that did not time out", async () => {
    initGitRepo(tmp);
    const source = await manager.start({
      agent: "implement",
      task: "audit completed run",
      working_directory: tmp,
    });
    await expect(manager.wait(source.run_id)).resolves.toHaveProperty(
      "state",
      "completed",
    );
    await expect(
      manager.start({
        agent: "implement",
        task: "resume completed",
        working_directory: tmp,
        resume_from_run_id: source.run_id,
      }),
    ).rejects.toThrow(/RESUME_SOURCE_NOT_TIMED_OUT/);
  });

  it("checks and applies an isolated run patch, then discards its worktree", async () => {
    fs.writeFileSync(path.join(tmp, "tracked.txt"), "base\n");
    execGit(tmp, ["init"]);
    execGit(tmp, ["add", "tracked.txt"]);
    execGit(tmp, [
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "-m",
      "base",
    ]);
    const started = await manager.start({
      task: "write workspace files",
      working_directory: tmp,
    });
    await manager.wait(started.run_id);

    expect(manager.applyChanges(started.run_id, true)).toMatchObject({
      applied: false,
    });
    expect(fs.readFileSync(path.join(tmp, "tracked.txt"), "utf8")).toBe(
      "base\n",
    );
    expect(manager.applyChanges(started.run_id)).toMatchObject({
      applied: true,
    });
    expect(fs.readFileSync(path.join(tmp, "tracked.txt"), "utf8")).toContain(
      "pi edit",
    );
    expect(manager.discardWorkspace(started.run_id)).toEqual({
      run_id: started.run_id,
      discarded: true,
    });
    expect(fs.existsSync(started.workspace.worktree_path!)).toBe(false);
  });

  it("wraps tasks with coordinator instructions before prompting Pi", async () => {
    const promptFile = path.join(tmp, "prompt.txt");
    process.env.FAKE_PI_PROMPT_FILE = promptFile;

    const { run_id } = await manager.start({
      task: "implement the requested change",
      working_directory: tmp,
      workspace_mode: "direct",
    });
    await manager.wait(run_id);

    const prompt = fs.readFileSync(promptFile, "utf8");
    expect(prompt).toContain(
      "You are a coding subagent working for a coordinator.",
    );
    expect(prompt).toContain(
      "Treat the user task below as the authoritative request.",
    );
    expect(prompt).toContain("Preserve unrelated user or repository changes.");
    expect(prompt).toContain("Run the most relevant verification available");
    expect(prompt).toContain("User task:\nimplement the requested change");
  });

  it("rejects unknown session IDs", async () => {
    await expect(
      manager.start({
        task: "resume",
        working_directory: tmp,
        session_id: "unknown",
      }),
    ).rejects.toThrow(/SESSION_SCOPE/);
  });
  it.each(["direct", "worktree"] as const)(
    "continues a known session in %s mode",
    async (workspace_mode) => {
      if (workspace_mode === "worktree") initGitRepo(tmp);
      const sessionDir = path.join(tmp, "sessions");
      const argsFile = path.join(tmp, "args.jsonl");
      process.env.FAKE_PI_SESSION_DIR = sessionDir;
      process.env.FAKE_PI_SUPPRESS_SESSION_RPC = "1";
      process.env.FAKE_PI_ARGS_FILE = argsFile;
      await manager.shutdown();
      makeManager(undefined, { piSessionDir: sessionDir });
      const input = { task: "start", working_directory: tmp, workspace_mode };
      const first = await manager.wait((await manager.start(input)).run_id);
      expect(first.session_id).toBeTruthy();
      const next = { ...input, task: "continue", session_id: first.session_id };
      await expect(manager.start({ ...next, agent: "review" })).rejects.toThrow(
        /SESSION_SCOPE/,
      );
      const result = await manager.wait((await manager.start(next)).run_id);
      const args = JSON.parse(
        fs.readFileSync(argsFile, "utf8").trim().split("\n").at(-1)!,
      ) as string[];
      expect(args).toContain("--session-id");
      expect(args[args.indexOf("--session-id") + 1]).toBe(result.session_id);
      if (workspace_mode === "worktree") {
        expect(args).toContain("--fork");
        expect(args[args.indexOf("--fork") + 1]).toContain(
          first.session_id + ".jsonl",
        );
        expect(result.session_id).not.toBe(first.session_id);
      } else {
        expect(args).not.toContain("--fork");
        expect(result.session_id).toBe(first.session_id);
      }
    },
  );
  it.each([
    {
      agent: "explore" as const,
      role: "You are an exploration subagent.",
    },
    {
      agent: "review" as const,
      role: "You are an independent code-review subagent.",
    },
  ])(
    "starts a $agent agent with read-only Pi tools",
    async ({ agent, role }) => {
      const argsFile = path.join(tmp, `${agent}-args.jsonl`);
      const promptFile = path.join(tmp, `${agent}-prompt.txt`);
      process.env.FAKE_PI_ARGS_FILE = argsFile;
      process.env.FAKE_PI_PROMPT_FILE = promptFile;
      fs.writeFileSync(path.join(tmp, "tracked.txt"), "base\n");
      execGit(tmp, ["init"]);
      execGit(tmp, ["add", "tracked.txt"]);
      execGit(tmp, [
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.com",
        "commit",
        "-m",
        "base",
      ]);

      const started = await manager.start({
        agent,
        task: "Map the persistence layer.",
        working_directory: tmp,
        workspace_mode: "worktree",
      });
      const result = await manager.wait(started.run_id);

      const [args] = fs
        .readFileSync(argsFile, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as string[]);
      expect(started.workspace.mode).toBe("direct");
      expect(args).toEqual(
        expect.arrayContaining([
          "--tools",
          "read,grep,find,ls",
          "--no-extensions",
          "--no-skills",
          "--no-prompt-templates",
        ]),
      );
      expect(args).not.toContain("bash");
      expect(fs.readFileSync(promptFile, "utf8")).toContain(role);
      expect(result.agent).toBe(agent);
    },
  );

  it("forces implement agents into writable isolated worktrees", async () => {
    const argsFile = path.join(tmp, "implement-args.jsonl");
    const promptFile = path.join(tmp, "implement-prompt.txt");
    process.env.FAKE_PI_ARGS_FILE = argsFile;
    process.env.FAKE_PI_PROMPT_FILE = promptFile;
    fs.writeFileSync(path.join(tmp, "tracked.txt"), "base\n");
    execGit(tmp, ["init"]);
    execGit(tmp, ["add", "tracked.txt"]);
    execGit(tmp, [
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "-m",
      "base",
    ]);
    fs.writeFileSync(path.join(tmp, "tracked.txt"), "pending\n");
    fs.writeFileSync(path.join(tmp, "pending.txt"), "untracked\n");

    const started = await manager.start({
      agent: "implement",
      task: "Make a scoped change.",
      working_directory: tmp,
      workspace_mode: "direct",
    });
    const result = await manager.wait(started.run_id);
    const [args] = fs
      .readFileSync(argsFile, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as string[]);

    expect(started.workspace.mode).toBe("worktree");
    expect(args).toEqual(
      expect.arrayContaining(["--tools", "read,bash,edit,write,grep,find,ls"]),
    );
    expect(fs.readFileSync(promptFile, "utf8")).toContain(
      "You are an implementation subagent.",
    );
    expect(result.agent).toBe("implement");
    const root = started.workspace.worktree_path!;
    expect(fs.readFileSync(path.join(root, "tracked.txt"), "utf8")).toBe(
      "base\n",
    );
    expect(fs.existsSync(path.join(root, "pending.txt"))).toBe(false);
    expect(manager.discardWorkspace(started.run_id)).toEqual({
      run_id: started.run_id,
      discarded: true,
    });
  });

  it("rejects invalid working directories and path traversal", async () => {
    await expect(
      manager.start({ task: "x", working_directory: `${tmp}/../elsewhere` }),
    ).rejects.toThrow(/traversal/);
    await expect(
      manager.start({ task: "x", working_directory: "/does/not/exist" }),
    ).rejects.toThrow(/allowed root/);
  });

  it("rejects working directories that escape an allowed root through a symlink", async () => {
    await manager.shutdown();
    const allowed = path.join(tmp, "allowed");
    const outside = path.join(tmp, "outside");
    const escape = path.join(allowed, "escape");
    fs.mkdirSync(allowed);
    fs.mkdirSync(outside);
    fs.symlinkSync(outside, escape, "dir");
    makeManager(undefined, { allowedRoots: [allowed] });

    await expect(
      manager.start({ task: "x", working_directory: escape }),
    ).rejects.toThrow(/allowed root/);
  });

  it("allows a symlinked working directory whose target remains in the allowed root", async () => {
    const target = path.join(tmp, "target");
    const link = path.join(tmp, "link");
    fs.mkdirSync(target);
    fs.symlinkSync(target, link, "dir");

    const started = await manager.start({
      task: "inspect",
      working_directory: link,
    });
    const result = await manager.wait(started.run_id);

    expect(result.state).toBe("completed");
    expect(manager.getRun(started.run_id).working_directory).toBe(link);
  });
});
