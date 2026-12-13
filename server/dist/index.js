import os from "node:os";
import path from "node:path";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema, } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { AGENT_PROFILE_NAMES } from "./agent-profiles.js";
import { HookNotifyStore } from "./hook-notify.js";
import { listModels } from "./model-catalog.js";
import { preparePiEnvironment } from "./pi-environment.js";
import { RunManager } from "./run-manager.js";
import { discoverRuntime, findExecutable } from "./runtime-discovery.js";
import { prepareBridgeDataDir } from "./state-dir.js";
import { ToolCallStore } from "./tool-call-store.js";
const StartSchema = z.object({
    task: z.string().min(1),
    working_directory: z.string().min(1),
    agent: z.enum(AGENT_PROFILE_NAMES).optional(),
    provider: z.string().optional(),
    model_id: z.string().optional(),
    thinking_level: z.string().optional(),
    session_id: z.string().optional(),
    resume_from_run_id: z.string().uuid().optional(),
    workspace_mode: z
        .enum(["auto", "snapshot", "clean_head", "worktree", "direct"])
        .optional(),
    notify_on_completion: z.boolean().optional(),
    hook_notify: z.boolean().optional(),
});
const RunIdSchema = z.object({ run_id: z.string().uuid() });
const WaitAnySchema = z.object({
    run_ids: z.array(z.string().uuid()).min(1).max(64),
    timeout_ms: z.number().int().min(0).optional(),
});
const RecentSchema = z.object({
    run_id: z.string().uuid().optional(),
    limit: z.number().int().min(1).max(500).optional(),
});
const EventsSchema = z.object({
    run_id: z.string().uuid(),
    after: z.number().int().min(0).optional(),
    limit: z.number().int().min(1).max(500).optional(),
});
const SteerSchema = z.object({
    run_id: z.string().uuid(),
    message: z.string().min(1).max(4000),
});
const ModelsSchema = z.object({ query: z.string().optional() });
const dataDir = prepareBridgeDataDir();
const hookNotifyStore = new HookNotifyStore({
    rootDir: path.join(dataDir, "hook-notify"),
});
try {
    hookNotifyStore.prune();
}
catch {
    // Notification state is best effort and must never block MCP startup.
}
const runtime = discoverRuntime();
const piEnvironment = preparePiEnvironment(runtime.env, dataDir);
const piEnv = piEnvironment.env;
const store = new ToolCallStore(path.join(dataDir, "state.sqlite"), {
    maxToolCalls: envInt("PI_BRIDGE_MAX_TOOL_CALLS", 1000),
    maxRuns: envInt("PI_BRIDGE_MAX_RUNS", 200),
});
const manager = new RunManager({
    store,
    piExecutable: runtime.piExecutable,
    piArgs: splitArgs(process.env.PI_RPC_ARGS) ?? ["--mode", "rpc"],
    piEnv,
    piSessionDir: piEnv.PI_CODING_AGENT_SESSION_DIR,
    allowedRoots: (process.env.PI_ALLOWED_ROOTS ?? defaultAllowedRoot())
        .split(path.delimiter)
        .filter(Boolean),
    maxRuntimeMs: envInt("PI_BRIDGE_MAX_RUNTIME_MS", 30 * 60 * 1000),
    stopGraceMs: envInt("PI_BRIDGE_STOP_GRACE_MS", 5000),
    startMethod: process.env.PI_RPC_START_METHOD ?? "prompt",
    abortMethod: process.env.PI_RPC_ABORT_METHOD ?? "abort",
    steerMethod: process.env.PI_RPC_STEER_METHOD ?? "prompt",
    worktreeRootName: process.env.PI_BRIDGE_WORKTREE_ROOT_NAME,
    sessionIdFlag: process.env.PI_RPC_SESSION_ID_FLAG ?? "--session-id",
    noSessionFlag: process.env.PI_RPC_NO_SESSION_FLAG,
    maxConcurrentRuns: envInt("PI_BRIDGE_MAX_CONCURRENT_RUNS", 4),
    killGraceMs: envInt("PI_BRIDGE_KILL_GRACE_MS", 500),
    redactFinalAnswers: process.env.PI_BRIDGE_REDACT_FINAL_ANSWERS === "1",
    onTerminal: (event) => {
        try {
            hookNotifyStore.publishTerminal(event.run_id, event.state);
        }
        catch {
            // Terminal publication is best effort; the MCP result remains canonical.
        }
    },
    onProgress: (event) => {
        void server
            ?.sendLoggingMessage({
            level: "info",
            logger: "pi-subagent-bridge",
            data: event,
        })
            .catch(() => undefined);
    },
});
const server = new Server({ name: "pi-subagent-bridge", version: "0.5.0" }, { capabilities: { tools: {} } });
server.onerror = (error) => {
    console.error(JSON.stringify({
        level: "error",
        component: "mcp",
        message: error instanceof Error ? error.message : String(error),
    }));
};
server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [
        {
            name: "pi_run",
            description: "Blocking fallback for clients without completion hooks. Start a Pi coding subagent, wait for completion, and return its answer and structured workspace handoff.",
            inputSchema: {
                type: "object",
                required: ["task", "working_directory"],
                properties: {
                    task: { type: "string" },
                    working_directory: { type: "string" },
                    agent: agentProfileSchema(),
                    provider: { type: "string" },
                    model_id: { type: "string" },
                    thinking_level: { type: "string" },
                    session_id: { type: "string" },
                    resume_from_run_id: {
                        type: "string",
                        format: "uuid",
                        description: "Resume a timed-out agent=implement run from the same working_directory and git HEAD. The original patch is restored in a new isolated worktree under a fresh session; the original worktree is left untouched.",
                    },
                    workspace_mode: {
                        type: "string",
                        enum: ["auto", "snapshot", "clean_head", "worktree", "direct"],
                    },
                },
                additionalProperties: false,
            },
            outputSchema: runResultSchema(),
            annotations: {
                title: "Delegate to Pi",
                readOnlyHint: false,
                destructiveHint: false,
                idempotentHint: false,
                openWorldHint: false,
            },
        },
        {
            name: "pi_list_models",
            description: "Search Pi's structured RPC model catalog. Use a focused query when selecting a model; do not scrape terminal output.",
            inputSchema: {
                type: "object",
                properties: {
                    query: {
                        type: "string",
                        description: "Optional search text, for example 'gpt 5.5 reasoning'.",
                    },
                },
                additionalProperties: false,
            },
            outputSchema: {
                type: "object",
                properties: { models: { type: "array" } },
                required: ["models"],
            },
            annotations: {
                title: "Search Pi models",
                readOnlyHint: true,
                destructiveHint: false,
                idempotentHint: true,
                openWorldHint: false,
            },
        },
        {
            name: "pi_start",
            description: "Prefer hook_notify=true with trusted Codex hooks. Start a Pi RPC subprocess and return a stable run_id immediately. Optionally pass a session_id to continue that Pi session.",
            inputSchema: {
                type: "object",
                required: ["task", "working_directory"],
                properties: {
                    task: { type: "string" },
                    working_directory: { type: "string" },
                    agent: agentProfileSchema(),
                    provider: { type: "string" },
                    model_id: { type: "string" },
                    thinking_level: { type: "string" },
                    session_id: {
                        type: "string",
                        description: "Optional Pi session ID to continue. When absent Pi creates a new persistent session and returns its ID in diagnostics and results. Cannot be combined with resume_from_run_id.",
                    },
                    resume_from_run_id: {
                        type: "string",
                        format: "uuid",
                        description: "Resume a timed-out agent=implement run from the same working_directory and git HEAD. The original patch is restored in a new isolated worktree under a fresh session; the original worktree is left untouched. Returns a combined two-round patch.",
                    },
                    workspace_mode: {
                        type: "string",
                        enum: ["auto", "snapshot", "clean_head", "worktree", "direct"],
                        description: "Workspace isolation mode. Default auto uses an isolated git worktree when working_directory is in a git repo and returns compact diff/status references instead of inline patches.",
                    },
                    notify_on_completion: {
                        type: "boolean",
                        description: "When true, send one notifications/pi/run_completed MCP notification to this connection after the run reaches a terminal state. The payload contains only run_id and state, never the final answer. Defaults to false.",
                    },
                    hook_notify: {
                        type: "boolean",
                        description: "When true, publish terminal state and a result-read marker for Codex hooks. Defaults to false. Does not expose the final answer through hook state.",
                    },
                },
                additionalProperties: false,
            },
            annotations: {
                title: "Start Pi run",
                readOnlyHint: false,
                destructiveHint: false,
                idempotentHint: false,
                openWorldHint: false,
            },
            outputSchema: {
                type: "object",
                properties: {
                    run_id: { type: "string", format: "uuid" },
                    agent: agentProfileSchema(),
                    session_id: { type: "string" },
                    workspace: { type: "object" },
                },
                required: ["run_id", "workspace"],
            },
        },
        {
            name: "pi_doctor",
            description: "Check bridge, Pi executable, state directory, allowed roots, and git availability.",
            inputSchema: {
                type: "object",
                properties: {},
                additionalProperties: false,
            },
            outputSchema: {
                type: "object",
                properties: { ok: { type: "boolean" }, checks: { type: "array" } },
                required: ["ok", "checks"],
            },
            annotations: {
                title: "Diagnose Pi bridge",
                readOnlyHint: true,
                destructiveHint: false,
                idempotentHint: true,
                openWorldHint: false,
            },
        },
        {
            name: "pi_wait",
            description: "Wait for a Pi run to reach a terminal state. When timeout_ms is set, returns a progress heartbeat before the timeout elapses instead of blocking until completion. This is not a polling API and request cancellation does not stop the Pi run.",
            inputSchema: {
                type: "object",
                required: ["run_id"],
                properties: {
                    run_id: { type: "string", format: "uuid" },
                    timeout_ms: {
                        type: "number",
                        description: "Maximum milliseconds to wait before returning a progress heartbeat with state, elapsed_ms, and tool_calls_count. Omit to block until the run completes.",
                    },
                },
                additionalProperties: false,
            },
            outputSchema: runResultSchema(),
            annotations: standardAnnotations("Wait for Pi run", true),
        },
        {
            name: "pi_wait_any",
            description: "Wait for any of up to 64 Pi runs to reach a terminal state using completion events instead of polling. Already-finished runs return immediately. When timeout_ms is set and no run finishes in time, returns only a running heartbeat for one pending run_id.",
            inputSchema: {
                type: "object",
                required: ["run_ids"],
                properties: {
                    run_ids: {
                        type: "array",
                        items: { type: "string", format: "uuid" },
                        minItems: 1,
                        maxItems: 64,
                    },
                    timeout_ms: {
                        type: "number",
                        description: "Maximum milliseconds to wait before returning a running heartbeat for one pending run. Omit or set to zero to block until any listed run completes.",
                    },
                },
                additionalProperties: false,
            },
            outputSchema: runResultSchema(),
            annotations: standardAnnotations("Wait for any Pi run", true),
        },
        {
            name: "pi_apply_changes",
            description: "Safely apply a completed isolated Pi run's patch after checking the target revision and patch conflicts.",
            inputSchema: {
                type: "object",
                required: ["run_id"],
                properties: {
                    run_id: { type: "string", format: "uuid" },
                    dry_run: { type: "boolean" },
                },
                additionalProperties: false,
            },
            annotations: {
                title: "Apply Pi changes",
                readOnlyHint: false,
                destructiveHint: true,
                idempotentHint: false,
                openWorldHint: false,
            },
        },
        {
            name: "pi_discard_workspace",
            description: "Remove a completed Pi run's isolated worktree and branch.",
            inputSchema: {
                type: "object",
                required: ["run_id"],
                properties: { run_id: { type: "string", format: "uuid" } },
                additionalProperties: false,
            },
            annotations: {
                title: "Discard Pi workspace",
                readOnlyHint: false,
                destructiveHint: true,
                idempotentHint: false,
                openWorldHint: false,
            },
        },
        {
            name: "pi_get_run_status",
            description: "Return a bounded coordinator-ready snapshot of a run: state, recent activity, changed-file counts, and an event cursor. Use this before steering; it never exposes SQL.",
            inputSchema: {
                type: "object",
                required: ["run_id"],
                properties: { run_id: { type: "string", format: "uuid" } },
                additionalProperties: false,
            },
            annotations: standardAnnotations("Get Pi run status", true),
        },
        {
            name: "pi_get_run_events",
            description: "Read a bounded, sanitized, cursor-based run event feed for a specific run. Use after pi_get_run_status only when its snapshot is insufficient.",
            inputSchema: {
                type: "object",
                required: ["run_id"],
                properties: {
                    run_id: { type: "string", format: "uuid" },
                    after: { type: "number", minimum: 0 },
                    limit: { type: "number", minimum: 1, maximum: 500 },
                },
                additionalProperties: false,
            },
            annotations: standardAnnotations("Inspect Pi run events", true),
        },
        {
            name: "pi_steer",
            description: "Inject a bounded follow-up instruction into a running Pi RPC session without stopping or restarting it. Use pi_get_run_status first. Acknowledgement confirms RPC acceptance, not that the agent acted on the instruction.",
            inputSchema: {
                type: "object",
                required: ["run_id", "message"],
                properties: {
                    run_id: { type: "string", format: "uuid" },
                    message: { type: "string", maxLength: 4000 },
                },
                additionalProperties: false,
            },
            annotations: standardAnnotations("Steer active Pi run", false),
        },
        {
            name: "pi_stop",
            description: "Abort a Pi run, then terminate its process group after the configured grace period if needed.",
            inputSchema: {
                type: "object",
                required: ["run_id"],
                properties: { run_id: { type: "string", format: "uuid" } },
                additionalProperties: false,
            },
            annotations: standardAnnotations("Stop Pi run", false),
        },
        {
            name: "pi_recent_tool_calls",
            description: "Return recent sanitized tool_execution_start audit entries. Do not use as a polling loop.",
            inputSchema: {
                type: "object",
                properties: {
                    run_id: { type: "string", format: "uuid" },
                    limit: { type: "number", minimum: 1, maximum: 500 },
                },
                additionalProperties: false,
            },
            outputSchema: {
                type: "object",
                properties: { result: { type: "array" } },
                required: ["result"],
            },
            annotations: standardAnnotations("Inspect Pi activity", true),
        },
        {
            name: "pi_get_run",
            description: "Return diagnostic state including any session_id for recovery and debugging. Not the normal waiting mechanism.",
            inputSchema: {
                type: "object",
                required: ["run_id"],
                properties: { run_id: { type: "string", format: "uuid" } },
                additionalProperties: false,
            },
            outputSchema: runDiagnosticsSchema(),
            annotations: standardAnnotations("Inspect Pi run", true),
        },
        {
            name: "pi_read_result",
            description: "Read a terminal result after a Codex completion hook or an interrupted wait.",
            inputSchema: {
                type: "object",
                required: ["run_id"],
                properties: { run_id: { type: "string", format: "uuid" } },
                additionalProperties: false,
            },
            outputSchema: runResultSchema(),
            annotations: standardAnnotations("Read Pi result", true),
        },
    ],
}));
server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    const { name, arguments: args } = request.params;
    try {
        switch (name) {
            case "pi_run": {
                const { notify_on_completion: _notifyOnCompletion, hook_notify: _hookNotify, ...startInput } = StartSchema.parse(args ?? {});
                const started = await manager.start(startInput);
                return jsonResult(await manager.wait(started.run_id));
            }
            case "pi_list_models":
                return jsonResult(await listModels({
                    executable: runtime.piExecutable,
                    rpcArgs: splitArgs(process.env.PI_RPC_ARGS) ?? ["--mode", "rpc"],
                    cwd: dataDir,
                    env: piEnv,
                    timeoutMs: envInt("PI_BRIDGE_MODEL_LIST_TIMEOUT_MS", 15000),
                    modelListMethod: process.env.PI_RPC_MODEL_LIST_METHOD ?? "get_available_models",
                    cacheTtlMs: envInt("PI_BRIDGE_MODEL_CACHE_TTL_MS", 60_000),
                }, ModelsSchema.parse(args ?? {}).query));
            case "pi_start": {
                const { notify_on_completion: notifyOnCompletion, hook_notify: hookNotify, ...startInput } = StartSchema.parse(args ?? {});
                const started = await manager.start(startInput);
                if (hookNotify) {
                    try {
                        hookNotifyStore.trackRun(started.run_id, manager.getRun(started.run_id).state);
                    }
                    catch {
                        // An unwritable notification directory must not fail the run.
                    }
                }
                if (notifyOnCompletion) {
                    const sendNotification = extra.sendNotification;
                    manager.subscribeCompletion(started.run_id, (event) => {
                        void sendNotification({
                            method: "notifications/pi/run_completed",
                            params: { run_id: event.run_id, state: event.state },
                        }).catch(() => undefined);
                    });
                }
                return jsonResult(started);
            }
            case "pi_doctor":
                return jsonResult(await doctor());
            case "pi_wait": {
                const waitArgs = z
                    .object({
                    run_id: z.string().uuid(),
                    timeout_ms: z.number().int().min(0).optional(),
                })
                    .parse(args ?? {});
                const result = await manager.wait(waitArgs.run_id, waitArgs.timeout_ms);
                markResultRead(result);
                return jsonResult(result);
            }
            case "pi_wait_any": {
                const waitArgs = WaitAnySchema.parse(args ?? {});
                const result = await manager.waitAny(waitArgs.run_ids, waitArgs.timeout_ms, extra.signal);
                markResultRead(result);
                return jsonResult(result);
            }
            case "pi_get_run_status":
                return jsonResult(manager.getRunSnapshot(RunIdSchema.parse(args ?? {}).run_id));
            case "pi_get_run_events": {
                const parsed = EventsSchema.parse(args ?? {});
                return jsonResult(manager.getRunEvents(parsed.run_id, parsed.after, parsed.limit));
            }
            case "pi_steer": {
                const parsed = SteerSchema.parse(args ?? {});
                return jsonResult(await manager.steer(parsed.run_id, parsed.message));
            }
            case "pi_stop":
                return jsonResult(await manager.stop(RunIdSchema.parse(args ?? {}).run_id));
            case "pi_apply_changes": {
                const parsed = z
                    .object({
                    run_id: z.string().uuid(),
                    dry_run: z.boolean().optional(),
                })
                    .parse(args ?? {});
                return jsonResult(manager.applyChanges(parsed.run_id, parsed.dry_run));
            }
            case "pi_discard_workspace":
                return jsonResult(manager.discardWorkspace(RunIdSchema.parse(args ?? {}).run_id));
            case "pi_recent_tool_calls": {
                const parsed = RecentSchema.parse(args ?? {});
                return jsonResult(manager.recentToolCalls(parsed.limit, parsed.run_id));
            }
            case "pi_get_run":
                return jsonResult(manager.getRun(RunIdSchema.parse(args ?? {}).run_id));
            case "pi_read_result": {
                const result = manager.readResult(RunIdSchema.parse(args ?? {}).run_id);
                markResultRead(result);
                return jsonResult(result);
            }
            default:
                throw new Error(`Unknown tool: ${name}`);
        }
    }
    catch (error) {
        return {
            isError: true,
            content: [
                {
                    type: "text",
                    text: error instanceof Error ? error.message : String(error),
                },
            ],
        };
    }
});
process.once("SIGINT", () => void shutdown(0));
process.once("SIGTERM", () => void shutdown(0));
process.once("beforeExit", () => void manager.shutdown());
const keepAlive = setInterval(() => undefined, 1 << 30);
await server.connect(new StdioServerTransport());
process.stdin.resume();
function markResultRead(result) {
    if (result.state !== "completed" &&
        result.state !== "failed" &&
        result.state !== "stopped" &&
        result.state !== "timed_out") {
        return;
    }
    try {
        hookNotifyStore.markRead(result.run_id);
    }
    catch {
        // Read markers are advisory and must not hide a completed result.
    }
}
function jsonResult(value) {
    return {
        content: [{ type: "text", text: summarizeResult(value) }],
        structuredContent: value && typeof value === "object" && !Array.isArray(value)
            ? value
            : { result: value },
    };
}
function summarizeResult(value) {
    if (value && typeof value === "object" && "state" in value) {
        const result = value;
        return [
            String(result.state ?? "unknown"),
            result.final_answer,
            result.error,
        ]
            .filter(Boolean)
            .join("\n\n");
    }
    return JSON.stringify(value, null, 2);
}
function runResultSchema() {
    return {
        type: "object",
        properties: {
            run_id: { type: "string", format: "uuid" },
            state: { type: "string" },
            final_answer: { type: "string" },
            agent: agentProfileSchema(),
            error: { type: "string" },
            session_id: { type: "string" },
            workspace: { type: "object" },
        },
        required: ["run_id", "state", "final_answer"],
    };
}
function runDiagnosticsSchema() {
    return {
        type: "object",
        properties: {
            run_id: { type: "string", format: "uuid" },
            state: { type: "string" },
            created_at: { type: "string" },
            updated_at: { type: "string" },
            working_directory: { type: "string" },
            agent: agentProfileSchema(),
            error: { type: "string" },
            workspace: { type: "object" },
        },
        required: [
            "run_id",
            "state",
            "created_at",
            "updated_at",
            "working_directory",
        ],
    };
}
function agentProfileSchema() {
    return {
        type: "string",
        enum: [...AGENT_PROFILE_NAMES],
        description: "Optional execution profile. Explore and review are read-only in the current workspace; implement uses an isolated worktree with write tools.",
    };
}
function standardAnnotations(title, readOnlyHint) {
    return {
        title,
        readOnlyHint,
        destructiveHint: !readOnlyHint,
        idempotentHint: readOnlyHint,
        openWorldHint: false,
    };
}
async function doctor() {
    const checks = [];
    checks.push({
        name: "node_executable",
        ok: true,
        detail: runtime.nodeExecutable,
    });
    const command = runtime.piExecutable;
    const executable = runtime.piFound;
    checks.push({
        name: "pi_executable",
        ok: executable,
        detail: command,
        code: executable ? undefined : "PI_NOT_FOUND",
    });
    if (executable) {
        try {
            const result = await listModels({
                executable: command,
                rpcArgs: splitArgs(process.env.PI_RPC_ARGS) ?? ["--mode", "rpc"],
                cwd: dataDir,
                env: piEnv,
                timeoutMs: 5000,
                modelListMethod: process.env.PI_RPC_MODEL_LIST_METHOD ?? "get_available_models",
                cacheTtlMs: 5000,
            });
            checks.push({
                name: "pi_rpc",
                ok: true,
                detail: `${result.models.length} models available`,
            });
        }
        catch (error) {
            checks.push({
                name: "pi_rpc",
                ok: false,
                detail: error instanceof Error ? error.message : String(error),
                code: "PI_RPC_UNAVAILABLE",
            });
        }
    }
    checks.push({ name: "state_directory", ok: true, detail: dataDir });
    checks.push({
        name: "pi_agent_directory",
        ok: true,
        detail: `${piEnvironment.agentDir} (${piEnvironment.agentDirSource})`,
    });
    checks.push({
        name: "pi_session_directory",
        ok: true,
        detail: piEnvironment.sessionDir,
    });
    checks.push({
        name: "allowed_roots",
        ok: true,
        detail: process.env.PI_ALLOWED_ROOTS ?? defaultAllowedRoot(),
    });
    const gitPath = findExecutable("git", runtime.env.PATH, runtime.env);
    const git = gitPath !== undefined;
    checks.push({
        name: "git",
        ok: git,
        detail: gitPath ?? "not found",
        code: git ? undefined : "GIT_NOT_FOUND",
    });
    return { ok: checks.every((check) => check.ok), checks };
}
function envInt(name, fallback) {
    const parsed = Number.parseInt(process.env[name] ?? "", 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}
function splitArgs(input) {
    return input ? input.split(/\s+/).filter(Boolean) : undefined;
}
function defaultAllowedRoot() {
    return os.homedir();
}
async function shutdown(code) {
    clearInterval(keepAlive);
    await manager.shutdown();
    process.exit(code);
}
