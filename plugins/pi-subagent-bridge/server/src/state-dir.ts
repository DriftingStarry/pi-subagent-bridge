import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export function bridgeDataDirCandidates(
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  if (env.PI_BRIDGE_DATA_DIR) {
    return [path.resolve(env.PI_BRIDGE_DATA_DIR)];
  }
  const stateRoot =
    env.XDG_STATE_HOME ??
    (env.HOME ? path.join(env.HOME, ".local", "state") : "");
  return [
    ...(stateRoot ? [path.join(stateRoot, "pi-subagent-bridge")] : []),
    path.join(os.tmpdir(), "pi-subagent-bridge"),
  ];
}

export function prepareBridgeDataDir(
  env: NodeJS.ProcessEnv = process.env,
): string {
  const errors: string[] = [];
  for (const candidate of bridgeDataDirCandidates(env)) {
    try {
      fs.mkdirSync(candidate, { recursive: true, mode: 0o700 });
      fs.accessSync(candidate, fs.constants.R_OK | fs.constants.W_OK);
      return candidate;
    } catch (error) {
      errors.push(
        `${candidate}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  throw new Error(
    `No writable Pi bridge data directory found: ${errors.join("; ")}`,
  );
}
