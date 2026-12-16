---
name: pi-subagent
description: Use Pi coding-agent subprocesses when the user explicitly requests Pi or requests a model unavailable through the host's built-in delegation tools.
---

# Pi Subagent

## Routing

The host's built-in delegation system is the default. Do not use Pi
for ordinary task decomposition, parallel work, or coding delegation merely
because Pi is available.

Use this skill only when one of these conditions is true:

- The user explicitly asks to use Pi, the Pi subagent, the Pi bridge, or a Pi
  tool/session.
- The user explicitly requests a model that is not available through the host's
  built-in subagent system. Use Pi to access that model.

If neither condition applies, use the host's built-in delegation system instead.
If it is unclear whether a requested model is available to the host's built-in
subagents, do not assume Pi; use the built-in system unless the user clarifies
that they want Pi.

Once Pi is selected under the rules above, use this skill to delegate coding
work, compare Pi models, or inspect Pi subagent activity.

## Execution Profiles

Pass `agent` to `pi_start` when the task benefits from a predefined
role and permission set:

- Use `agent: "explore"` to map code, data flow, conventions, and risks with
  read-only Pi tools in the current workspace.
- Use `agent: "review"` to perform an independent, severity-ordered code review
  with the same read-only Pi tools.
- Use `agent: "implement"` to make scoped changes with write tools in an
  isolated git worktree from HEAD; staged, unstaged and untracked changes stay
  behind, so compare `workspace.source_base_commit` with the HEAD you meant to
  build on.

Write a neutral task that states the desired outcome. Do not repeat or simulate
the profile instructions in the task; the bridge injects them and forces the
profile's workspace mode. Treat the read-only profiles as Pi tool restrictions,
not as an operating-system sandbox for untrusted repositories.

## Workflow

- Prefer the default Pi model unless the task clearly needs a particular provider, context size, reasoning support, or input capability.
- Use `pi_list_models` only when model selection is necessary. Prefer a focused `query` such as `"gpt 5.5 reasoning"` instead of listing every model.
- Pass an absolute `working_directory`. Without a profile, prefer
  `workspace_mode: "auto"`: in a git repository it uses an isolated snapshot
  worktree that includes current tracked and untracked coordinator changes and
  returns only Pi's delta; outside git it runs in place. Require `"snapshot"` or
  `"clean_head"` when isolation is mandatory, and use `"direct"` only when
  editing the primary checkout is authorized and isolation is optional.

### Hook-driven completion

- Start each task with `pi_start` and retain its run ID. Completion notifications
  are enabled by default. Continue independent work without checking Pi progress.
- Never call `wait_agent` to wait for Pi, even once. It waits for the host's
  built-in subagents. Do not use sleeps, timers or idle tool calls to wait for Pi.
- When only Pi work remains, end the current turn with a brief progress update.
  Make no further tool calls to wait. With notifications enabled and hooks active,
  the Stop hook waits for an unread result and requests continuation.
  Keep the task pending until you verify the result.
- On a completion notification or Stop hook continuation, match the run ID and
  call `pi_read_result` directly once. Ignore duplicate notices for handled runs.
  Check the terminal state and verify the work before reporting success.
  If other Pi runs remain, follow the same workflow again.

### Status and recovery

- If hooks are unavailable or `hook_notify` is false, retain the run ID for
  manual recovery. Do not simulate notifications with a waiting loop.
- Do not poll. Call `pi_get_run` once per explicit user status request, concrete intervention requiring missing context, recovery of an interrupted or detached run, or diagnosed failure. A repeat requires new evidence or a new request. Elapsed time, silence, routine progress updates and local checks do not justify inspection, and never append speculative status checks to builds, tests or reviews. Do not use event queries, result reads, workspace checks or sleep loops to wait, and never start a duplicate run to recover status.

### Steering

- Send a clear correction or new requirement directly with `pi_steer`; the server checks that the run is running. If the correction depends on missing activity, call `pi_get_run` with `details: true` first. Use `pi_get_run_events` only if the snapshot leaves a specific question unresolved.
- An acknowledgement confirms RPC acceptance only. Verify the correction in the final result without a follow-up status check.
- If steering fails because the run is not active (`RUN_NOT_ACTIVE` or `RUN_NOT_ACTIVE_AFTER_STEER`), inspect the run once with `pi_get_run`; if it is terminal, read the result with `pi_read_result` and check whether the correction took effect.

### Recovery and integration

- Use the `session_id` from `pi_read_result` or a recovery snapshot. Continuing that session with `pi_start` requires the same `working_directory` and the same `agent`, and it reads Pi history stored with the previous workspace: do not `pi_discard_workspace` a run you intend to continue. A new worktree forks that history.
- Continuing a session restores the conversation, not files. To rework a finished `implement` run, keep its workspace, start from the same HEAD, and have the worker apply the reviewed `workspace.patch_path` before changing anything; then verify the returned patch covers every round and stop if the baseline or the restored changes are incomplete.
- After an implement timeout, preserve the source workspace. To finish saved changes, use resume_from_run_id with the same working_directory and agent, describe remaining work and omit session_id. Verify the combined patch before discarding either workspace. If recovery fails, inspect the original patch before considering a restart.
- When a result includes `workspace`, inspect changes through `workspace.status_command`, `workspace.diff_command`, `workspace.patch_path`, or the listed `changed_files`. Do not request or paste the full patch into model context unless the task specifically needs it.
- Integrate Pi work deliberately from the primary checkout by applying `workspace.patch_path`, merging `workspace.branch`, or manually porting selected files.
- Prefer `pi_apply_changes` for a checked patch application; use `dry_run: true` when only conflict validation is wanted. After verifying integration or explicitly abandoning the result, call `pi_discard_workspace` unless the branch is intentionally retained for review.
- Use `pi_doctor` when Pi cannot start, model discovery fails, or bridge configuration is suspect; it checks the executable, RPC model listing, state directory, allowed roots, and git.
- Use `pi_stop` only when the user explicitly asks to cancel a Pi run.

## Safety

- Avoid exposing credentials or complete sensitive command arguments in Pi prompts.
- Do not paste complete secret-bearing tool arguments back to the user.
- Treat `pi_get_run_events` entries as sanitized summaries, not authoritative raw command logs.
