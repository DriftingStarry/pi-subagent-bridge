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
  const notifications: Array<{
    method?: string;
    params?: Record<string, unknown>;
  }> = [];
  const client = new Client(
    { name: "pi-bridge-integration", version: "0.0.0" },
    { capabilities: {} },
  );
  client.fallbackNotificationHandler = async (notification) => {
    notifications.push(notification);
  };
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverEntry],
    cwd: tmp,
    stderr: "pipe",
    env: baseEnv(tmp, extraEnv),
  });
  await client.connect(transport);
  return { client, notifications };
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

  it("notifies pi_start completion and blocks pi_wait_any on terminal events", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-bridge-notify-"));
    const { client, notifications } = await connectBridge(tmp);
    try {
      const tools = await client.listTools();
      expect(tools.tools.map((tool) => tool.name)).toContain("pi_wait_any");

      const notified = await callTool(client, "pi_start", {
        task: "notify me",
        working_directory: tmp,
        workspace_mode: "direct",
        notify_on_completion: true,
      });
      const silent = await callTool(client, "pi_start", {
        task: "stay quiet",
        working_directory: tmp,
        workspace_mode: "direct",
      });
      expect(notified.isError).toBe(false);
      expect(silent.isError).toBe(false);
      const notifiedId = String(notified.structured?.run_id);
      const silentId = String(silent.structured?.run_id);

      const waited = await callTool(client, "pi_wait_any", {
        run_ids: [notifiedId, silentId],
        timeout_ms: 15000,
      });
      expect(waited.isError).toBe(false);
      expect(waited.structured).toMatchObject({ state: "completed" });
      expect([notifiedId, silentId]).toContain(waited.structured?.run_id);

      const rest = await callTool(client, "pi_wait_any", {
        run_ids: [notifiedId, silentId],
      });
      expect(rest.structured).toMatchObject({ state: "completed" });

      const deadline = Date.now() + 5000;
      while (
        !notifications.some(
          (notification) =>
            notification.method === "notifications/pi/run_completed",
        ) &&
        Date.now() < deadline
      ) {
        await delay(25);
      }
      const completions = notifications.filter(
        (notification) =>
          notification.method === "notifications/pi/run_completed",
      );
      expect(completions).toHaveLength(1);
      expect(completions[0].params).toEqual({
        run_id: notifiedId,
        state: "completed",
      });
      expect(Object.keys(completions[0].params ?? {}).sort()).toEqual([
        "run_id",
        "state",
      ]);
    } finally {
      await client.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 20000);

  it("pi_wait_any times out as running and reports unknown or oversized ids", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-bridge-waitany-"));
    const { client } = await connectBridge(tmp, {
      FAKE_PI_DELAY_MS: "1500",
    });
    try {
      const started = await callTool(client, "pi_start", {
        task: "slow to finish",
        working_directory: tmp,
        workspace_mode: "direct",
      });
      const runId = String(started.structured?.run_id);
      const heartbeat = await callTool(client, "pi_wait_any", {
        run_ids: [runId],
        timeout_ms: 100,
      });
      expect(heartbeat.isError).toBe(false);
      expect(heartbeat.structured).toMatchObject({
        run_id: runId,
        state: "running",
        final_answer: "",
      });

      const unknown = await callTool(client, "pi_wait_any", {
        run_ids: ["00000000-0000-4000-8000-000000000000"],
      });
      expect(unknown.isError).toBe(true);
      expect(unknown.text).toContain("Unknown run_id");

      const oversized = await callTool(client, "pi_wait_any", {
        run_ids: Array.from(
          { length: 65 },
          () => "00000000-0000-4000-8000-000000000000",
        ),
      });
      expect(oversized.isError).toBe(true);

      const completed = await callTool(client, "pi_wait_any", {
        run_ids: [runId],
        timeout_ms: 10000,
      });
      expect(completed.structured).toMatchObject({
        run_id: runId,
        state: "completed",
      });
    } finally {
      await client.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 20000);
});
