import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  HookNotifyStore,
  isRunId,
  waitForTerminal,
} from "../src/hook-notify.js";
import { extractHookRunId, hookTimeoutMs } from "../src/hook-cli.js";

const runId = "11111111-1111-4111-8111-111111111111";
const otherRunId = "22222222-2222-4222-8222-222222222222";
let tmp: string;
let store: HookNotifyStore;

describe("hook notification state", () => {
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hook-notify-"));
    store = new HookNotifyStore({ rootDir: path.join(tmp, "hook-notify") });
  });

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("publishes terminal state and a separate idempotent read marker", () => {
    expect(store.trackRun(runId, "running")).toMatchObject({
      run_id: runId,
      state: "running",
    });
    store.publishTerminal(runId, "completed");

    expect(store.readRun(runId)?.state).toBe("completed");
    expect(store.isTerminal(runId)).toBe(true);
    expect(store.isUnreadTerminal(runId)).toBe(true);
    expect(store.markRead(runId)).toBe(true);
    expect(store.markRead(runId)).toBe(true);
    expect(store.isUnreadTerminal(runId)).toBe(false);
    expect(
      fs.readdirSync(store.runsDir).filter((name) => name.endsWith(".read")),
    ).toHaveLength(1);
  });

  it("never publishes or registers runs that did not opt in", () => {
    store.publishTerminal(runId, "completed");
    expect(store.readRun(runId)).toBeUndefined();
    expect(store.markRead(runId)).toBe(false);
    expect(store.registerSessionRun("session-a", runId)).toBe(false);
    expect(store.claimNotification(runId)).toBe(false);
    expect(store.sessionRunIds("session-a")).toEqual([]);
  });

  it("hashes session ids and rejects run path injection", () => {
    store.trackRun(runId, "running");
    const directory = store.sessionDir("../../escape/ session ");
    expect(directory.startsWith(`${store.sessionsDir}${path.sep}`)).toBe(true);
    expect(directory).not.toContain("..");
    expect(store.registerSessionRun("session-a", "../../escape")).toBe(false);
    expect(store.trackRun("../escape", "running")).toBeUndefined();
    expect(isRunId(runId)).toBe(true);
    expect(isRunId("../escape")).toBe(false);
  });

  it("keeps sessions isolated and deduplicates notification claims", () => {
    store.trackRun(runId, "running");
    store.trackRun(otherRunId, "running");
    expect(store.registerSessionRun("session-a", runId)).toBe(true);
    expect(store.registerSessionRun("session-a", runId)).toBe(true);
    expect(store.registerSessionRun("session-b", otherRunId)).toBe(true);
    expect(store.sessionRunIds("session-a")).toEqual([runId]);
    expect(store.sessionRunIds("session-b")).toEqual([otherRunId]);

    expect(store.claimNotification(runId)).toBe(true);
    expect(store.claimNotification(runId)).toBe(false);
    expect(store.claimStopContinuation("session-a", runId)).toBe(true);
    expect(store.claimStopContinuation("session-a", runId)).toBe(false);
    expect(store.claimStopContinuation("session-b", otherRunId)).toBe(true);
  });

  it("returns immediately when completion happened before listening", async () => {
    store.trackRun(runId, "running");
    store.publishTerminal(runId, "completed");
    const startedAt = Date.now();
    await expect(waitForTerminal(store, [runId], 5000)).resolves.toBe(true);
    expect(Date.now() - startedAt).toBeLessThan(250);
  });

  it("uses fs.watch completion events after the listener is installed", async () => {
    store.trackRun(runId, "running");
    const waiting = waitForTerminal(store, [runId], 5000);
    setTimeout(() => store.publishTerminal(runId, "stopped"), 25);
    await expect(waiting).resolves.toBe(true);
    expect(store.readRun(runId)?.state).toBe("stopped");
  });

  it("finishes a finite wait without polling when the run stays active", async () => {
    store.trackRun(runId, "running");
    const startedAt = Date.now();
    await expect(waitForTerminal(store, [runId], 50)).resolves.toBe(false);
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(40);
  });

  it("prunes expired terminal runs, orphaned running runs, and sessions", () => {
    store.trackRun(runId, "running");
    store.registerSessionRun("session-a", runId);
    store.publishTerminal(runId, "completed");
    store.trackRun(otherRunId, "running");
    store.registerSessionRun("session-b", otherRunId);
    const sessionA = store.sessionDir("session-a");
    const sessionB = store.sessionDir("session-b");
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(store.rootDir, old, old);
    fs.utimesSync(sessionA, old, old);
    fs.utimesSync(sessionB, old, old);

    store.prune({
      now: Date.now() + 60_000,
      maxTerminalAgeMs: 1,
      staleRunningAgeMs: 1,
      maxSessionAgeMs: 60_000,
    });

    expect(store.readRun(runId)).toBeUndefined();
    expect(store.readRun(otherRunId)).toBeUndefined();
    expect(store.sessionRunIds("session-a")).toEqual([]);
    expect(store.sessionRunIds("session-b")).toEqual([]);
  });

  it("extracts only a valid started run id from hook responses", () => {
    expect(extractHookRunId({ structuredContent: { run_id: runId } })).toBe(
      runId,
    );
    expect(
      extractHookRunId(
        JSON.stringify({
          content: [{ type: "text", text: "completed" }],
          structuredContent: { run_id: runId },
        }),
      ),
    ).toBe(runId);
    expect(extractHookRunId({ run_id: "../escape" })).toBeUndefined();
    expect(extractHookRunId("plain text")).toBeUndefined();
  });

  it("bounds the hook timeout in seconds and supports four hours", () => {
    expect(hookTimeoutMs({})).toBe(4 * 60 * 60 * 1000);
    expect(hookTimeoutMs({ PI_BRIDGE_HOOK_TIMEOUT_SEC: "5" })).toBe(5000);
    expect(hookTimeoutMs({ PI_BRIDGE_HOOK_TIMEOUT_SEC: "999999" })).toBe(
      4 * 60 * 60 * 1000,
    );
  });
});
