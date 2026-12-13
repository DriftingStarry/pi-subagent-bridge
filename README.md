# Pi Subagent Bridge

Codex plugin marketplace repo that exposes a bundled MCP stdio server for managing Pi coding-agent subprocesses.

> Status: v0.5.1. Linux and macOS are supported; Windows has not yet been tested. Node.js 22+, Python 3, Git, Codex, and the `pi` CLI are required.

## What changed in this fork

Based on [Relic-a/pi-subagent-bridge](https://github.com/Relic-a/pi-subagent-bridge), this fork adds event-driven completion and recovery for Codex.

| Goal | Use |
| --- | --- |
| Continue other work while Pi runs | `pi_start` with `hook_notify: true`, then `pi_read_result` on notification |
| Wait for the first of several tasks without hooks | `pi_wait_any` with the outstanding run IDs |
| Restore files after an implementation timeout | `resume_from_run_id` with the original run ID |
| Continue a conversation across worktrees | `session_id` with the latest Pi session ID |

Connection errors and empty answers now produce `failed`. A valid response can still succeed with no file changes. Internal `.pi-bridge/` artifacts stay out of generated patches.

## Codex completion hooks

After installation, open `/hooks` in Codex and review the bundled PostToolUse and Stop commands. Trust the hooks before using this mode. Review again after updates when prompted. No edits to your global skills or hook configuration are needed.

Prefer `pi_start` with `hook_notify: true` for tasks whose results belong in this turn. Continue other work while Pi runs. The background hook adds the run ID and terminal state to Codex context at a safe point. If Codex reaches Stop with outstanding work, the synchronous hook can wait and request continuation. Read each result with `pi_read_result` and verify the work. The hooks cannot restart a closed session.

Example arguments for `pi_start` (replace the working directory with your project path)

```json
{
  "agent": "implement",
  "task": "Fix the failing parser test and run the parser suite.",
  "working_directory": "/absolute/path/to/project",
  "hook_notify": true
}
```

The bridge writes status files and watches for filesystem events. The notification contains the run ID and state. Reading a terminal result via `pi_read_result`, `pi_wait` or `pi_wait_any` marks it handled. Stop requests at most one continuation per unread run in the originating Codex session.

For detached work, omit `hook_notify`. For hosts without trusted hooks, use `pi_run`, `pi_wait` or `pi_wait_any`. The separate `notify_on_completion` option targets custom MCP clients.

## What It Provides

- `pi_list_models`: searches Pi's structured RPC model catalog. Pass `query` for focused selection such as `gpt 5.5 reasoning`; the server does not scrape terminal-formatted output.
- `pi_run`: blocking one-call delegation API. It starts Pi, waits internally, and returns structured result and workspace metadata.
- `pi_doctor`: checks the Pi executable, bridge state, allowed roots, and git availability.
- `pi_start`: starts one `pi --mode rpc` subprocess per run and returns a stable `run_id` immediately. Pass `session_id` to continue a previous Pi session. By default, git-backed workspaces run in an isolated `git worktree`.
- `pi_wait_any` blocks on 1–64 run IDs from this bridge. It returns one terminal result in the same shape as `pi_wait`. Remove that ID and repeat for the rest. A positive `timeout_ms` can return a running heartbeat. Zero or omission waits indefinitely. Cancelling the wait leaves the runs active.
- With `notify_on_completion: true`, `pi_start` sends a best-effort MCP notification on the same connection after the result is available. Subscribe before starting. For example, `{"jsonrpc":"2.0","method":"notifications/pi/run_completed","params":{"run_id":"…","state":"completed"}}`. Fetch the result with `pi_read_result`. Clients may ignore custom notifications. This cannot guarantee waking an ended Codex turn.
- `pi_wait`: waits for a run to reach `completed`, `failed`, `stopped`, or `timed_out`, plus any Pi `session_id` and compact workspace change references. When `timeout_ms` is provided, it may instead return a non-terminal heartbeat with `progress.elapsed_ms` and `progress.tool_calls_count`; call `pi_wait` again with the same `run_id` to continue waiting.
- `pi_get_run_status`: returns a bounded activity snapshot for deciding whether and how to steer a run.
- `pi_get_run_events`: returns a sanitized cursor-based event feed when the status snapshot is insufficient.
- `pi_steer`: injects a follow-up instruction into a `running` Pi session. Its acknowledgement confirms RPC acceptance; inspect subsequent status/events or the final result to verify that the agent acted on it.
- `pi_stop`: sends Pi's RPC abort command, waits for the grace period, then terminates the child process group if needed.
- `pi_recent_tool_calls`: returns timestamped, ordered, sanitized `tool_execution_start` audit entries only.
- `pi_get_run`: diagnostic state for recovery and debugging, including any Pi `session_id`.
- `pi_read_result`: reads a terminal result after a completion notice or interrupted wait, including any Pi `session_id`.
- `pi_apply_changes`: conflict-checks and applies a completed isolated run's patch to the coordinator checkout. Pass `dry_run: true` to perform only the checks.
- `pi_discard_workspace`: removes a completed run's isolated worktree and branch.

## Execution Profiles

`pi_run` and `pi_start` accept an optional `agent` profile. Profiles supply Pi's
tools, workspace mode, and role instructions at the bridge layer, so task text
should describe the desired outcome without restating the role:

- `explore`: inspect and map relevant code, data flow, conventions, and risks.
  It runs in the current workspace with `read`, `grep`, `find`, and `ls` only.
- `review`: independently audit correctness, regressions, security, and missing
  verification. It has the same read-only tools and reports findings by severity.
- `implement`: make and verify scoped changes with read/write tools in an
  isolated git worktree.

The selected profile overrides a caller-supplied `workspace_mode`. Explore and
Review are read-only at the Pi tool layer; they are not an operating-system
sandbox for untrusted repositories or tool implementations.

## Session Continuation

`pi_start` accepts an optional `session_id`. When omitted, Pi creates a normal persistent session. The bridge captures session ids from Pi RPC responses/events and returns them from `pi_wait`, `pi_read_result`, and `pi_get_run`. Pass that value as `session_id` on a later `pi_start` to continue the same Pi conversation.

Use the original working directory and agent profile. The bridge checks that the previous run has ended and its history file is unambiguous. In the same directory, Pi reuses the ID. When isolation changes directories, the bridge forks the history with `--fork` and returns a new session ID. Use that new ID for further follow-ups. Conversation continuation alone does not transfer edited files.

### Recovering timed-out work

For a timed-out `implement` run, pass `resume_from_run_id` to `pi_start` or `pi_run` together with the same working directory, agent and a task describing the remaining work. Keep the original workspace until verification. The bridge checks the repository HEAD and applies the saved patch in a fresh isolated worktree. Missing, empty or conflicting patches fail the request. The new session starts with the restored files and a new runtime budget. Its patch includes both rounds. Conversation history is separate, so omit `session_id`.

An assistant error, unexpected abort or empty final answer yields `failed`. A valid answer can succeed without file changes. Inspect the workspace before retrying.

## Workspace Isolation

`pi_start` accepts `workspace_mode`:

- `auto` (default): create an isolated snapshot worktree containing current tracked and untracked coordinator state. Pi's returned patch contains only changes made after that snapshot.
- `snapshot`: require the snapshot behavior used by `auto` for git workspaces.
- `clean_head`: create the isolated worktree from clean `HEAD`, excluding uncommitted coordinator state.
- `worktree`: require git worktree isolation and fail if `working_directory` is not in a git repo.
- `direct`: run in `working_directory`.

Worktree results do not inline full diffs into MCP responses. Instead, `pi_start`, `pi_wait`, `pi_get_run`, and `pi_read_result` return compact `workspace` metadata with paths and commands:

- `agent_working_directory`: where Pi actually ran.
- `branch`, `base_commit`, `target_commit`, and `worktree_path`.
- `changed_files`, `untracked_files`, and `has_changes`.
- `status_path`, `patch_path`, and `metadata_path` under `.pi-bridge/` in the worktree.
- `status_command`, `diff_command`, `apply_command`, and `merge_command`.

This lets the coordinator inspect changes with normal git commands, or apply the generated patch, without loading every changed line into the context window. In `auto` and `snapshot` modes, the worktree receives a private snapshot commit containing eligible coordinator changes; returned patches and `diff_command` show only the agent's changes after that snapshot.

## Install or update this fork

Run these commands from a checkout of [DriftingStarry/pi-subagent-bridge](https://github.com/DriftingStarry/pi-subagent-bridge) with Node.js 22 or later. The local tarball includes this fork's hooks and skill. Installing the registry package by name can replace them with upstream code.

```bash
npm ci
npm install --global "./$(npm pack --silent)"
```

The global install registers the local marketplace and enables the plugin. If lifecycle scripts were disabled, run `pi-subagent-bridge install` after rebuilding native dependencies. Start a new Codex thread, review the commands in `/hooks`, and run `pi_doctor`. If Pi is missing, install it with `npm install --global @earendil-works/pi-coding-agent` or set `PI_EXECUTABLE`.

Do not install from `~/.codex/plugins/cache`; that directory is a local installed copy generated by Codex. The shareable package is this repository's marketplace layout:

- `.agents/plugins/marketplace.json`
- `plugins/pi-subagent-bridge/.codex-plugin/plugin.json`
- `plugins/pi-subagent-bridge/.mcp.json`
- `plugins/pi-subagent-bridge/hooks/`
- `plugins/pi-subagent-bridge/skills/`
- `plugins/pi-subagent-bridge/server/`

The root `.codex-plugin`, `.mcp.json`, `skills/`, and `server/` directories mirror the plugin for local development.

## Development Setup

```bash
cd server
npm install
npm run build
```

For marketplace installation testing, build the nested plugin server too:

```bash
cd plugins/pi-subagent-bridge/server
npm install
npm run build
```

The root server and skill directories are canonical. After building, synchronize the installable plugin bundle with:

```bash
node scripts/sync-plugin.mjs
node scripts/sync-plugin.mjs --check
```

## Configuration

Environment variables:

- `PI_EXECUTABLE`: optional Pi executable override. By default the bridge detects `pi` on `PATH` and in common user-local install locations, then uses its absolute path. When Pi is found outside the inherited `PATH`, its bin directory is placed first for Pi so `#!/usr/bin/env node` launchers use the matching Node runtime.
- `PI_RPC_ARGS`: override Pi RPC args. Default: `--mode rpc`.
- `PI_RPC_SESSION_ID_FLAG`: flag used when `pi_start.session_id` is provided. Default: `--session-id`.
- `PI_RPC_NO_SESSION_FLAG`: optional flag to append for starts without `session_id`. Leave unset for persistent Pi sessions; set to `--no-session` to force ephemeral sessions.
- `PI_RPC_MODEL_LIST_METHOD`: default `get_available_models`.
- `PI_RPC_START_METHOD`: default `prompt`.
- `PI_RPC_STEER_METHOD`: RPC method used for steering. Defaults to `PI_RPC_START_METHOD`.
- `PI_RPC_ABORT_METHOD`: default `abort`.
- `PI_ALLOWED_ROOTS`: path-delimited roots allowed for `working_directory`. Default: the current user's home directory.
- `PI_BRIDGE_WORKTREE_ROOT_NAME`: repo-local directory name for isolated git worktrees. Default: `.pi-subagent-runs`.
- `PI_BRIDGE_DATA_DIR`: SQLite state directory. Default: `$XDG_STATE_HOME/pi-subagent-bridge`, then `$HOME/.local/state/pi-subagent-bridge`, with the OS temporary directory as a fallback.
- `PI_CODING_AGENT_DIR` and `PI_CODING_AGENT_SESSION_DIR`: optional Pi state overrides. When the agent directory is unset, the bridge reuses an existing `$HOME/.pi/agent` (or the process account's home) so Pi authentication, providers, and models match the user's CLI; otherwise it falls back to `PI_BRIDGE_DATA_DIR/pi-agent`. Sessions default to `PI_BRIDGE_DATA_DIR/pi-agent/sessions` and remain separate from interactive Pi sessions.
- `PI_BRIDGE_MAX_RUNTIME_MS`: default `1800000`.
- `PI_BRIDGE_HOOK_TIMEOUT_SEC` bounds each hook wait (1–14400 seconds, default 14400). This does not extend the Pi runtime budget. If a hook expires, recover outstanding IDs with `pi_wait_any`. Both hooks and the MCP server must resolve the same state directory. Set overrides in the Codex launch environment, including `PI_BRIDGE_DATA_DIR` if configured.
- `PI_BRIDGE_STOP_GRACE_MS`: default `5000`.
- `PI_BRIDGE_MAX_TOOL_CALLS`: default `1000`.
- `PI_BRIDGE_MAX_RUNS`: default `200`.
- `PI_BRIDGE_MAX_CONCURRENT_RUNS`: default `4`; additional starts fail with `RUN_CONCURRENCY_LIMIT`.
- `PI_BRIDGE_KILL_GRACE_MS`: delay between terminal `SIGTERM` and fallback `SIGKILL`. Default: `500`.
- `PI_BRIDGE_MODEL_CACHE_TTL_MS`: model catalog cache TTL. Default: `60000`.

- `PI_RPC_REQUEST_TIMEOUT_MS`: timeout for an individual RPC request. Default: `120000`.
- `PI_RPC_IGNORE_NON_JSON_NOISE`: set to `1` to ignore non-JSON stdout lines instead of failing the run.
- `PI_BRIDGE_MAX_SNAPSHOT_FILE_BYTES`: maximum copied untracked-file size. Default: `10485760`; `.env*` and common private-key files are always skipped.

The bridge preserves the environment that found Pi when launching it, so a Pi
launcher using `#!/usr/bin/env node` can select its compatible bundled Node.js
runtime. `pi_doctor` reports the resolved Node.js and Pi executable paths.
- `PI_BRIDGE_REDACT_FINAL_ANSWERS`: set to `1` to redact likely secrets before persisting final answers. Returned live answers are unchanged.
- `PI_BRIDGE_AUTO_DISCARD_AFTER_APPLY`: set to `1` to remove a worktree after its patch applies successfully.

## Development

```bash
cd server
npm run format
npm run format:check
npm run typecheck
npm test
```

Tests use `server/test/fixtures/fake-pi.py`, a deterministic JSONL executable that mimics Pi RPC behavior.

Before opening a pull request, also validate that the checked-in installable bundle matches the development source:

```bash
node scripts/sync-plugin.mjs --check
node scripts/validate-plugin.mjs
```

## Security Notes

- MCP protocol responses are written only to stdout. Operational logs are structured JSON lines on stderr.
- Working directories are restricted to configured allowed roots, reject `..` traversal segments, and are checked through canonical paths to prevent symlink escapes.
- Tool-call audit storage records only `tool_execution_start` metadata. It never persists tool results, output chunks, or `tool_execution_end` result content.
- Arguments are redacted for likely credentials, tokens, passwords, authorization headers, and common API-key patterns before persistence.
- Completed model responses are persisted only as final answers for interrupted-wait recovery.
- Final answers may contain secrets. Enable `PI_BRIDGE_REDACT_FINAL_ANSWERS=1` when recovery fidelity is less important than minimizing persisted secret risk.
- Report suspected vulnerabilities privately as described in [SECURITY.md](SECURITY.md).

## License

MIT. See [LICENSE](LICENSE).

## Troubleshooting

- If `pi_list_models` fails, confirm your Pi RPC model-list method matches `PI_RPC_MODEL_LIST_METHOD`.
- If `pi_start` fails immediately, verify `PI_EXECUTABLE`, `PI_RPC_ARGS`, and `PI_ALLOWED_ROOTS`.
- If a run times out, keep the workspace and try `resume_from_run_id` for implementation tasks. For future runs, raise `PI_BRIDGE_MAX_RUNTIME_MS` or inspect `pi_get_run`.
- If cancellation seems slow, lower `PI_BRIDGE_STOP_GRACE_MS`; the server escalates only after the grace period.
