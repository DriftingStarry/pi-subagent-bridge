import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { HookNotifyStore, isRunId, isTerminal, waitForTerminal, } from "./hook-notify.js";
import { prepareBridgeDataDir } from "./state-dir.js";
const PI_START_TOOL = /^mcp__pi[_-]subagent[_-]bridge__pi_start$/;
const DEFAULT_HOOK_TIMEOUT_SEC = 4 * 60 * 60;
const MAX_HOOK_TIMEOUT_SEC = 4 * 60 * 60;
const MAX_HOOK_INPUT_BYTES = 1024 * 1024;
export async function runHookCli(argv = process.argv, env = process.env) {
    const mode = argv[2];
    if (mode !== "post-tool-use" &&
        mode !== "post-tool-use-wait" &&
        mode !== "stop") {
        process.stderr.write("usage: hook-cli.js post-tool-use|post-tool-use-wait|stop\n");
        return 2;
    }
    let input;
    try {
        input = parseInput(await readStdin());
    }
    catch {
        return 0;
    }
    const store = new HookNotifyStore({
        rootDir: path.join(prepareBridgeDataDir(env), "hook-notify"),
    });
    if (mode === "stop")
        return runStopHook(store, input, env);
    return runPostToolUseHook(store, input, mode, env);
}
async function runPostToolUseHook(store, input, mode, env) {
    if (input.hook_event_name !== "PostToolUse")
        return 0;
    if (!isPiStartTool(input.tool_name))
        return 0;
    if (!isHookEnabled(input.tool_input))
        return 0;
    const sessionId = input.session_id;
    const runId = extractHookRunId(input.tool_response);
    if (!sessionId || !runId)
        return 0;
    if (!store.readRun(runId))
        return 0;
    try {
        store.registerSessionRun(sessionId, runId);
    }
    catch {
        return 0;
    }
    if (mode === "post-tool-use")
        return 0;
    store.prune();
    if (!store.claimNotification(runId))
        return 0;
    let completed = false;
    try {
        completed = await waitForTerminal(store, [runId], hookTimeoutMs(env));
        const record = store.readRun(runId);
        if (!completed || !record || !isTerminal(record.state)) {
            store.releaseNotification(runId);
            return 0;
        }
        // Give a Stop handler waiting on the same event priority over a queued hint.
        await new Promise((resolve) => setTimeout(resolve, 100));
        if (store.isRead(runId) || store.stopClaimed(sessionId, runId))
            return 0;
        writeJson({
            hookSpecificOutput: {
                hookEventName: "PostToolUse",
                additionalContext: completionMessage(record.run_id, record.state),
            },
        });
        return 0;
    }
    catch {
        store.releaseNotification(runId);
        return 0;
    }
}
async function runStopHook(store, input, env) {
    if (input.hook_event_name !== "Stop")
        return 0;
    const sessionId = input.session_id;
    if (!sessionId)
        return 0;
    store.prune();
    let runIds;
    try {
        runIds = store.sessionRunIds(sessionId);
    }
    catch {
        return 0;
    }
    if (runIds.length === 0)
        return 0;
    const deliver = () => {
        for (const id of runIds) {
            const record = store.readRun(id);
            if (!record || !isTerminal(record.state) || store.isRead(id))
                continue;
            if (!store.claimStopContinuation(sessionId, id))
                continue;
            writeJson({ decision: "block", reason: stopMessage(id, record.state) });
            return true;
        }
        return false;
    };
    if (deliver())
        return 0;
    const pending = runIds.filter((id) => {
        const record = store.readRun(id);
        if (!record || isTerminal(record.state))
            return false;
        if (record.owner_pid) {
            try {
                process.kill(record.owner_pid, 0);
            }
            catch {
                return false;
            }
        }
        return true;
    });
    // A completion can race with the scan above.
    if (!deliver() && pending.length) {
        await waitForTerminal(store, pending, hookTimeoutMs(env));
        deliver();
    }
    return 0;
}
function completionMessage(runId, state) {
    return `Pi subagent run ${runId} finished with state ${state}. Call pi_read_result with run_id ${runId} unless already handled.`;
}
function stopMessage(runId, state) {
    return `Pi subagent run ${runId} is ${state} and its result has not been read. Call pi_read_result with run_id ${runId} before stopping.`;
}
function isPiStartTool(toolName) {
    return typeof toolName === "string" && PI_START_TOOL.test(toolName);
}
function isHookEnabled(toolInput) {
    return (isRecord(toolInput) &&
        (toolInput.hook_notify === undefined || toolInput.hook_notify === true));
}
export function extractHookRunId(value, depth = 0) {
    if (depth > 8)
        return undefined;
    if (typeof value === "string") {
        const trimmed = value.trim();
        if (!trimmed || (!trimmed.startsWith("{") && !trimmed.startsWith("["))) {
            return undefined;
        }
        try {
            return extractHookRunId(JSON.parse(trimmed), depth + 1);
        }
        catch {
            return undefined;
        }
    }
    if (Array.isArray(value)) {
        for (const item of value) {
            const found = extractHookRunId(item, depth + 1);
            if (found)
                return found;
        }
        return undefined;
    }
    if (!isRecord(value))
        return undefined;
    if (isRunId(value.run_id))
        return value.run_id;
    const preferred = ["structuredContent", "result"];
    for (const key of preferred) {
        const found = extractHookRunId(value[key], depth + 1);
        if (found)
            return found;
    }
    for (const item of Object.values(value)) {
        const found = extractHookRunId(item, depth + 1);
        if (found)
            return found;
    }
    return undefined;
}
export function hookTimeoutMs(env = process.env) {
    const parsed = Number.parseInt(env.PI_BRIDGE_HOOK_TIMEOUT_SEC ?? "", 10);
    const seconds = Number.isFinite(parsed)
        ? Math.min(Math.max(parsed, 1), MAX_HOOK_TIMEOUT_SEC)
        : DEFAULT_HOOK_TIMEOUT_SEC;
    return seconds * 1000;
}
function parseInput(text) {
    const value = JSON.parse(text);
    if (!isRecord(value))
        throw new Error("Hook input must be an object.");
    return value;
}
function readStdin() {
    return new Promise((resolve, reject) => {
        const chunks = [];
        let size = 0;
        const timer = setTimeout(() => {
            cleanup();
            reject(new Error("Timed out reading hook input."));
        }, 5000);
        const onData = (chunk) => {
            const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            size += buffer.length;
            if (size > MAX_HOOK_INPUT_BYTES) {
                cleanup();
                reject(new Error("Hook input too large."));
                return;
            }
            chunks.push(buffer);
        };
        const onEnd = () => {
            cleanup();
            resolve(Buffer.concat(chunks).toString("utf8"));
        };
        const onError = (error) => {
            cleanup();
            reject(error);
        };
        const cleanup = () => {
            clearTimeout(timer);
            process.stdin.off("data", onData);
            process.stdin.off("end", onEnd);
            process.stdin.off("error", onError);
        };
        process.stdin.on("data", onData);
        process.stdin.on("end", onEnd);
        process.stdin.on("error", onError);
        process.stdin.resume();
    });
}
function writeJson(value) {
    process.stdout.write(`${JSON.stringify(value)}\n`);
}
function isRecord(value) {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}
const invokedPath = process.argv[1];
if (invokedPath &&
    path.resolve(invokedPath) === fileURLToPath(import.meta.url)) {
    void runHookCli().then((code) => {
        process.exitCode = code;
    }, () => {
        process.exitCode = 0;
    });
}
