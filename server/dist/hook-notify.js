import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
const TERMINAL_STATES = new Set([
    "completed",
    "failed",
    "stopped",
    "timed_out",
]);
const RUN_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_SESSION_ID_LENGTH = 512;
const DAY_MS = 24 * 60 * 60 * 1000;
/**
 * Filesystem-only notification state store shared by the MCP server and hooks.
 * State is private to the current user and every write is an atomic rename.
 */
export class HookNotifyStore {
    rootDir;
    runsDir;
    sessionsDir;
    constructor(options) {
        this.rootDir = path.resolve(options.rootDir);
        this.runsDir = path.join(this.rootDir, "runs");
        this.sessionsDir = path.join(this.rootDir, "sessions");
        fs.mkdirSync(this.runsDir, { recursive: true, mode: 0o700 });
        fs.mkdirSync(this.sessionsDir, { recursive: true, mode: 0o700 });
    }
    /** Create or advance a run record. Only opt-in runs are tracked. */
    trackRun(runId, state) {
        if (!isRunId(runId))
            return undefined;
        const now = Date.now();
        const existing = this.readRun(runId);
        if (existing) {
            const nextState = isTerminal(existing.state) && !isTerminal(state)
                ? existing.state
                : state;
            if (nextState === existing.state)
                return existing;
            return this.writeRun({
                ...existing,
                state: nextState,
                updated_at: now,
                terminal_at: isTerminal(nextState)
                    ? (existing.terminal_at ?? now)
                    : undefined,
            });
        }
        return this.writeRun({
            version: 1,
            run_id: runId.toLowerCase(),
            state,
            owner_pid: process.pid,
            created_at: now,
            updated_at: now,
            terminal_at: isTerminal(state) ? now : undefined,
        });
    }
    /** Publish the terminal state for a tracked run. Untracked runs are ignored. */
    publishTerminal(runId, state) {
        if (!isRunId(runId) || !isTerminal(state))
            return;
        const existing = this.readRun(runId);
        if (!existing)
            return;
        if (existing.state === state)
            return;
        const now = Date.now();
        this.writeRun({
            ...existing,
            state,
            updated_at: now,
            terminal_at: existing.terminal_at ?? now,
        });
    }
    readRun(runId) {
        if (!isRunId(runId))
            return undefined;
        const record = readJson(this.runPath(runId));
        if (!record ||
            record.version !== 1 ||
            !isRunId(record.run_id) ||
            record.run_id.toLowerCase() !== runId.toLowerCase() ||
            typeof record.state !== "string") {
            return undefined;
        }
        return record;
    }
    isTerminal(runId) {
        const record = this.readRun(runId);
        return Boolean(record && isTerminal(record.state));
    }
    isUnreadTerminal(runId) {
        const record = this.readRun(runId);
        return Boolean(record && isTerminal(record.state) && !this.isRead(runId));
    }
    isRead(runId) {
        if (!isRunId(runId))
            return false;
        return fs.existsSync(this.readMarkerPath(runId));
    }
    /** Atomically publish the result-read marker. Idempotent and opt-in only. */
    markRead(runId) {
        const record = this.readRun(runId);
        if (!record || !isTerminal(record.state))
            return false;
        if (this.isRead(runId))
            return true;
        try {
            writeMarker(this.readMarkerPath(runId), {
                run_id: record.run_id,
                read_at: Date.now(),
            });
            return true;
        }
        catch {
            return false;
        }
    }
    /**
     * Register an opt-in run for a Codex session. Session ids are hashed so no
     * caller-controlled text ever becomes part of a filesystem path.
     */
    registerSessionRun(sessionId, runId) {
        if (!isSessionId(sessionId) || !isRunId(runId))
            return false;
        if (!this.readRun(runId))
            return false;
        const target = this.sessionRunPath(sessionId, runId);
        const existing = readJson(target);
        if (existing?.run_id.toLowerCase() === runId.toLowerCase())
            return true;
        atomicWriteJson(target, {
            version: 1,
            run_id: runId.toLowerCase(),
            registered_at: Date.now(),
        });
        return true;
    }
    sessionRunIds(sessionId) {
        if (!isSessionId(sessionId))
            return [];
        const directory = this.sessionDir(sessionId);
        let names;
        try {
            names = fs.readdirSync(directory);
        }
        catch {
            return [];
        }
        return names
            .filter((name) => name.endsWith(".json"))
            .map((name) => name.slice(0, -".json".length))
            .filter(isRunId)
            .map((runId) => runId.toLowerCase())
            .sort();
    }
    stopClaimed(sessionId, runId) {
        return fs.existsSync(this.stopMarkerPath(sessionId, runId));
    }
    /** Claim the one allowed Stop continuation for a run. */
    claimStopContinuation(sessionId, runId) {
        if (!isSessionId(sessionId) || !isRunId(runId))
            return false;
        try {
            writeMarker(this.stopMarkerPath(sessionId, runId), {
                run_id: runId.toLowerCase(),
                claimed_at: Date.now(),
            });
            return true;
        }
        catch (error) {
            if (isAlreadyExists(error))
                return false;
            throw error;
        }
    }
    /** Claim the single async completion notification for a run. */
    claimNotification(runId) {
        if (!isRunId(runId) || !this.readRun(runId))
            return false;
        try {
            writeMarker(this.notifiedMarkerPath(runId), {
                run_id: runId.toLowerCase(),
                claimed_at: Date.now(),
            });
            return true;
        }
        catch (error) {
            if (isAlreadyExists(error))
                return false;
            throw error;
        }
    }
    releaseNotification(runId) {
        if (!isRunId(runId))
            return;
        fs.rmSync(this.notifiedMarkerPath(runId), { force: true });
    }
    sessionDir(sessionId) {
        if (!isSessionId(sessionId))
            throw new Error("Invalid session_id.");
        const digest = crypto
            .createHash("sha256")
            .update(sessionId, "utf8")
            .digest("hex");
        return path.join(this.sessionsDir, digest.slice(0, 32));
    }
    /**
     * Remove expired terminal results, orphaned running records, stale session
     * references, and session directories that no longer reference a live run.
     */
    prune(options = {}) {
        const now = options.now ?? Date.now();
        const maxTerminalAgeMs = options.maxTerminalAgeMs ?? 7 * DAY_MS;
        const staleRunningAgeMs = options.staleRunningAgeMs ?? DAY_MS;
        const maxSessionAgeMs = options.maxSessionAgeMs ?? 14 * DAY_MS;
        for (const runId of this.runIds()) {
            const record = this.readRun(runId);
            if (!record) {
                this.removeRunFiles(runId);
                continue;
            }
            const age = now - (record.terminal_at ?? record.updated_at);
            if ((isTerminal(record.state) && age > maxTerminalAgeMs) ||
                (!isTerminal(record.state) && age > staleRunningAgeMs)) {
                this.removeRunFiles(runId);
                continue;
            }
        }
        let sessionNames;
        try {
            sessionNames = fs.readdirSync(this.sessionsDir);
        }
        catch {
            return;
        }
        for (const name of sessionNames) {
            const directory = path.join(this.sessionsDir, name);
            let stat;
            try {
                stat = fs.lstatSync(directory);
            }
            catch {
                continue;
            }
            if (!stat.isDirectory())
                continue;
            let entries;
            try {
                entries = fs.readdirSync(directory);
            }
            catch {
                continue;
            }
            for (const entry of entries) {
                if (!entry.endsWith(".json") && !entry.endsWith(".stop"))
                    continue;
                const id = entry.slice(0, -5);
                if (!isRunId(id))
                    continue;
                const file = path.join(directory, entry);
                const info = fs.statSync(file, { throwIfNoEntry: false });
                if (info && (!this.readRun(id) || now - info.mtimeMs > maxSessionAgeMs))
                    fs.rmSync(file, { force: true });
            }
            if (now - stat.mtimeMs > maxSessionAgeMs) {
                try {
                    fs.rmdirSync(directory);
                }
                catch {
                    /* Live or concurrently updated session. */
                }
            }
        }
    }
    runIds() {
        let names;
        try {
            names = fs.readdirSync(this.runsDir);
        }
        catch {
            return [];
        }
        return names
            .filter((name) => name.endsWith(".json"))
            .map((name) => name.slice(0, -".json".length))
            .filter(isRunId);
    }
    writeRun(record) {
        atomicWriteJson(this.runPath(record.run_id), record);
        return record;
    }
    runPath(runId) {
        if (!isRunId(runId))
            throw new Error("Invalid run_id.");
        return path.join(this.runsDir, `${runId.toLowerCase()}.json`);
    }
    readMarkerPath(runId) {
        if (!isRunId(runId))
            throw new Error("Invalid run_id.");
        return path.join(this.runsDir, `${runId.toLowerCase()}.read`);
    }
    notifiedMarkerPath(runId) {
        if (!isRunId(runId))
            throw new Error("Invalid run_id.");
        return path.join(this.runsDir, `${runId.toLowerCase()}.notified`);
    }
    sessionRunPath(sessionId, runId) {
        return path.join(this.sessionDir(sessionId), `${runId.toLowerCase()}.json`);
    }
    stopMarkerPath(sessionId, runId) {
        return path.join(this.sessionDir(sessionId), `${runId.toLowerCase()}.stop`);
    }
    removeRunFiles(runId) {
        if (!isRunId(runId))
            return;
        fs.rmSync(this.runPath(runId), { force: true });
        fs.rmSync(this.readMarkerPath(runId), { force: true });
        fs.rmSync(this.notifiedMarkerPath(runId), { force: true });
    }
}
/**
 * Resolve when any run reaches a terminal state, using fs.watch rather than
 * polling. Completion before the watcher is installed is checked explicitly.
 */
export function waitForTerminal(store, runIds, timeoutMs) {
    const uniqueIds = [...new Set(runIds)].filter(isRunId);
    if (uniqueIds.length === 0)
        return Promise.resolve(false);
    const check = () => uniqueIds.some((runId) => store.isTerminal(runId));
    if (check())
        return Promise.resolve(true);
    if (timeoutMs <= 0)
        return Promise.resolve(false);
    return new Promise((resolve) => {
        let watcher;
        let timer;
        let settled = false;
        const finish = (value) => {
            if (settled)
                return;
            settled = true;
            if (timer)
                clearTimeout(timer);
            watcher?.close();
            resolve(value);
        };
        try {
            watcher = fs.watch(store.runsDir, { persistent: true }, () => {
                if (check())
                    finish(true);
            });
            watcher.on("error", () => finish(check()));
        }
        catch {
            finish(false);
            return;
        }
        timer = setTimeout(() => finish(check()), timeoutMs);
        // Close the race between the first check and installing the watcher.
        if (check())
            finish(true);
    });
}
export function isRunId(value) {
    return typeof value === "string" && RUN_ID_PATTERN.test(value);
}
export function isTerminal(state) {
    return TERMINAL_STATES.has(state);
}
function isSessionId(value) {
    return (typeof value === "string" &&
        value.length > 0 &&
        value.length <= MAX_SESSION_ID_LENGTH &&
        !value.includes("\0"));
}
function readJson(filePath) {
    try {
        return JSON.parse(fs.readFileSync(filePath, "utf8"));
    }
    catch {
        return undefined;
    }
}
function atomicWriteJson(filePath, value) {
    atomicWrite(filePath, `${JSON.stringify(value)}\n`);
}
function writeMarker(filePath, value) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
    const fd = fs.openSync(filePath, "wx", 0o600);
    try {
        fs.writeFileSync(fd, `${JSON.stringify(value)}\n`, "utf8");
        fs.fsyncSync(fd);
    }
    finally {
        fs.closeSync(fd);
    }
}
function atomicWrite(filePath, content) {
    const directory = path.dirname(filePath);
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const temporary = path.join(directory, `.${path.basename(filePath)}.${process.pid}.${crypto.randomUUID()}.tmp`);
    let fd;
    try {
        fd = fs.openSync(temporary, "wx", 0o600);
        fs.writeFileSync(fd, content, "utf8");
        fs.fsyncSync(fd);
        fs.closeSync(fd);
        fd = undefined;
        fs.renameSync(temporary, filePath);
    }
    catch (error) {
        if (fd !== undefined) {
            try {
                fs.closeSync(fd);
            }
            catch { }
        }
        fs.rmSync(temporary, { force: true });
        throw error;
    }
}
function isAlreadyExists(error) {
    return (error instanceof Error &&
        "code" in error &&
        error.code === "EEXIST");
}
