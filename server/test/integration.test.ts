import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { describe, expect, it } from "vitest";

const serverEntry = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const pythonProbe = fileURLToPath(
  new URL("./python_mcp_probe.py", import.meta.url),
);
const fakePi = fileURLToPath(new URL("./fixtures/fake-pi.py", import.meta.url));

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
    { name: "pi-bridge-integration", version: "0.0.0" },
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

describe("MCP server integration", () => {
  it("handshakes from a real external MCP client process", () => {
    const result = spawnSync(
      "python3",
      [pythonProbe, process.execPath, serverEntry],
      {
        cwd: "/tmp",
        encoding: "utf8",
      },
    );

    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    const response = JSON.parse(result.stdout);
    expect(response).toMatchObject({
      jsonrpc: "2.0",
      id: 1,
      result: {
        capabilities: { tools: {} },
        serverInfo: { name: "pi-subagent-bridge" },
      },
    });
  });

  it("starts with default state outside a read-only current directory", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-bridge-mcp-"));
    const readOnlyCwd = path.join(tmp, "readonly");
    const stateRoot = path.join(tmp, "state");
    fs.mkdirSync(readOnlyCwd);
    fs.chmodSync(readOnlyCwd, 0o555);
    try {
      const env = { ...process.env };
      delete env.PI_BRIDGE_DATA_DIR;
      env.PI_BRIDGE_PROBE_CWD = readOnlyCwd;
      env.PI_BRIDGE_PROBE_NO_DATA_DIR = "1";
      env.XDG_STATE_HOME = stateRoot;
      const result = spawnSync(
        "python3",
        [pythonProbe, process.execPath, serverEntry],
        {
          cwd: readOnlyCwd,
          env,
          encoding: "utf8",
        },
      );

      expect(result.stderr).toBe("");
      expect(result.status).toBe(0);
      expect(
        fs.existsSync(
          path.join(stateRoot, "pi-subagent-bridge", "state.sqlite"),
        ),
      ).toBe(true);
    } finally {
      fs.chmodSync(readOnlyCwd, 0o755);
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("exposes only the event-driven API and rejects removed calls", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-api-"));
    const client = await connectBridge(tmp);
    try {
      const { tools } = await client.listTools();
      expect(tools.map((t) => t.name).sort()).toEqual([
        "pi_apply_changes",
        "pi_discard_workspace",
        "pi_doctor",
        "pi_get_run",
        "pi_get_run_events",
        "pi_list_models",
        "pi_read_result",
        "pi_start",
        "pi_steer",
        "pi_stop",
      ]);
      const properties = tools.find((t) => t.name === "pi_start")!.inputSchema
        .properties;
      expect(properties?.hook_notify).toMatchObject({ default: true });
      expect(properties).not.toHaveProperty("notify_on_completion");
      for (const name of [
        "pi_wait",
        "pi_wait_any",
        "pi_run",
        "pi_recent_tool_calls",
        "pi_get_run_status",
      ]) {
        expect((await callTool(client, name, {})).text).toContain(
          "Unknown tool",
        );
      }
      expect(
        (
          await callTool(client, "pi_start", {
            task: "obsolete",
            working_directory: tmp,
            notify_on_completion: true,
          })
        ).isError,
      ).toBe(true);
    } finally {
      await client.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
