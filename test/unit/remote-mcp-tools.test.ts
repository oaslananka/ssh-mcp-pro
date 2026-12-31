import Ajv from "ajv/dist/2020.js";
import { describe, expect, test } from "vitest";
import { platformShell } from "../../src/remote/agent-executor-helpers.js";
import { listRemoteToolDescriptors, remoteToolAnnotations } from "../../src/remote/mcp-tools.js";
import { REMOTE_CAPABILITIES, REMOTE_TOOLS, TOOL_CAPABILITY_MAP } from "../../src/remote/types.js";

describe("remote MCP tool descriptors", () => {
  test("returns only descriptors granted by caller capabilities", () => {
    const tools = listRemoteToolDescriptors(["hosts.read", "shell.exec"]);

    expect(tools.map((tool) => tool.name)).toEqual([
      "list_hosts",
      "run_shell",
      "process_start",
      "process_read",
      "process_input",
      "process_stop",
    ]);
    expect(tools).toEqual([
      expect.objectContaining({
        name: "list_hosts",
        capability: "hosts.read",
        inputSchema: expect.objectContaining({ additionalProperties: false }),
      }),
      expect.objectContaining({
        name: "run_shell",
        capability: "shell.exec",
        inputSchema: expect.objectContaining({
          required: ["agent_id_or_alias", "command"],
        }),
      }),
      ...(["process_start", "process_read", "process_input", "process_stop"] as const).map((name) =>
        expect.objectContaining({ name, capability: "shell.exec" }),
      ),
    ]);
  });

  test("describes the structured outputs of every hosted MCP tool", () => {
    const ajv = new Ajv();
    const tools = listRemoteToolDescriptors(REMOTE_CAPABILITIES);
    for (const tool of tools) {
      expect(ajv.validateSchema(tool.outputSchema), tool.name).toBe(true);
      expect(tool.outputSchema.type, tool.name).toBe("object");
      expect(tool.outputSchema.properties, tool.name).toEqual(expect.any(Object));
    }

    for (const [name, sample] of [
      ["list_hosts", { hosts: [] }],
      ["list_agents", { agents: [] }],
      [
        "create_enrollment_token",
        {
          alias: "dev",
          dashboard_url: "https://example.org/dashboard#enroll=dev",
          requires_confirmation: true,
          next_step: "Confirm",
        },
      ],
      [
        "get_agent_install_command",
        { agent_id: "id", alias: "dev", commands: {}, token_recoverable: false },
      ],
      ["get_audit_events", { events: [] }],
      ["update_agent_policy", { agent: {} }],
      ["revoke_agent", { agent: {} }],
      ["run_shell", { action: {} }],
    ] as const) {
      const schema = tools.find((tool) => tool.name === name)?.outputSchema;
      expect(ajv.validate(schema, sample), name).toBe(true);
      if (name === "create_enrollment_token") {
        expect(ajv.validate(schema, { ...sample, token: "unexpected" })).toBe(false);
      }
    }
  });

  test("maps every remote tool to the descriptor capability table", () => {
    const tools = listRemoteToolDescriptors(REMOTE_CAPABILITIES);

    expect(tools.map((tool) => tool.name)).toEqual(
      REMOTE_TOOLS.filter((name) => !name.startsWith("docker_") && name !== "browser_screenshot"),
    );
    for (const tool of tools) {
      expect(tool.capability).toBe(TOOL_CAPABILITY_MAP[tool.name]);
      expect(tool.description).toEqual(expect.any(String));
      expect(tool.inputSchema).toEqual(expect.objectContaining({ type: "object" }));
    }
  });

  test("tells AI apps which shell runs their command", () => {
    const tools = listRemoteToolDescriptors(["shell.exec"]);
    for (const name of ["run_shell", "process_start"]) {
      const description = tools.find((tool) => tool.name === name)?.description;
      expect(description, name).toContain("Windows PowerShell on Windows and in /bin/sh elsewhere");
      expect(description, name).toContain("not wrapped in powershell -Command");
    }
    // The advice only holds while the agent starts these shells itself.
    expect(platformShell("command").command).toBe(
      process.platform === "win32" ? "powershell.exe" : "/bin/sh",
    );
  });

  test("limits reviewers to the explicit sample catalog regardless of extra grants", () => {
    const tools = listRemoteToolDescriptors(REMOTE_CAPABILITIES, "demo");

    expect(tools).toHaveLength(61);
    expect(listRemoteToolDescriptors(["shell.exec"], "demo")).toEqual([]);
    expect(listRemoteToolDescriptors(["agents.read"], "demo").map((t) => t.name)).toEqual([
      "list_agents",
    ]);
    for (const tool of tools.filter((t) =>
      ["list_agents", "list_hosts", "get_system_status"].includes(t.name),
    )) {
      expect(tool.outputSchema.properties).toEqual(
        expect.objectContaining({
          sample_data: { type: "boolean" },
          source: { type: "string", enum: ["synthetic"] },
        }),
      );
    }
    const ajv = new Ajv();
    for (const [name, data] of [
      ["list_hosts", { hosts: [] }],
      ["list_agents", { agents: [] }],
      ["get_system_status", { action: { status: "ok" } }],
    ] as const) {
      const schema = tools.find((tool) => tool.name === name)?.outputSchema;
      expect(ajv.validate(schema, { ...data, sample_data: true, source: "synthetic" }), name).toBe(
        true,
      );
    }
  });

  test("returns no descriptors when no capabilities are granted", () => {
    expect(listRemoteToolDescriptors([])).toEqual([]);
  });

  test("advertises generic file operations without app-specific Docker tool names", () => {
    const names = listRemoteToolDescriptors(REMOTE_CAPABILITIES).map((tool) => tool.name);
    expect(names).toContain("file_inspect");
    expect(names).toContain("file_manage");
    expect(names.some((name) => name.startsWith("docker_"))).toBe(false);
    // Legacy signed requests can still be understood by already connected clients.
    expect(REMOTE_TOOLS).toContain("docker_ps");
    expect(listRemoteToolDescriptors(["files.read"]).map((tool) => tool.name)).toContain(
      "file_inspect",
    );
    expect(listRemoteToolDescriptors(["files.write"]).map((tool) => tool.name)).toContain(
      "file_manage",
    );
    expect(listRemoteToolDescriptors(["files.read"]).map((tool) => tool.name)).not.toContain(
      "file_manage",
    );
  });

  test("marks potentially destructive remote actions for MCP clients", () => {
    const tools = listRemoteToolDescriptors(REMOTE_CAPABILITIES);
    const byName = new Map(tools.map((tool) => [tool.name, tool]));

    for (const name of [
      "run_shell",
      "run_shell_as_root",
      "update_agent_policy",
      "revoke_agent",
      "file_write",
      "restart_service",
      "file_manage",
    ] as const) {
      expect(byName.get(name)?.annotations, name).toEqual(
        expect.objectContaining({
          readOnlyHint: false,
          destructiveHint: true,
          openWorldHint: name === "run_shell" || name === "run_shell_as_root",
        }),
      );
    }
  });

  test("exposes a bounded read-only file search tool for clients with file-read access", () => {
    const tools = listRemoteToolDescriptors(["files.read"]);
    expect(tools.map((tool) => tool.name)).toEqual([
      "file_search",
      "file_content_search",
      "file_read",
      "file_inspect",
    ]);
    const search = tools.find((tool) => tool.name === "file_search");
    expect(search?.annotations).toEqual(
      expect.objectContaining({ readOnlyHint: true, destructiveHint: false }),
    );
    expect(search?.inputSchema).toEqual(
      expect.objectContaining({
        required: ["agent_id_or_alias", "name_pattern"],
        additionalProperties: false,
        properties: expect.objectContaining({
          root_path: expect.objectContaining({ type: "string" }),
          max_depth: expect.objectContaining({ maximum: 5 }),
          max_results: expect.objectContaining({ maximum: 50 }),
        }),
      }),
    );
  });

  test("keeps human-facing titles stable for protocol identifiers", () => {
    expect(REMOTE_TOOLS.map((name) => remoteToolAnnotations(name).title)).toEqual([
      "List Hosts",
      "List Devices",
      "Prepare Device Enrollment",
      "Get Device Install Command",
      "Get System Status",
      "Read Recent Logs",
      "Restart Service",
      "List Docker Containers",
      "Read Docker Logs",
      "Restart Docker Container",
      "Find Files",
      "Search File Contents",
      "Read File",
      "Write File",
      "Replace File Content",
      "Inspect File or Folder",
      "Manage Files and Folders",
      "Run Shell Command",
      "Start Process",
      "Read Process Output",
      "Send Process Input",
      "Stop Process",
      "Run Privileged Shell Command",
      "Update Device Permissions",
      "Revoke Device Access",
      "Read Audit Events",
      "Take Desktop Screenshot",
      "List Desktop Windows",
      "Focus Desktop Window",
      "Click on Desktop",
      "Move Mouse Pointer",
      "Drag on Desktop",
      "Scroll on Desktop",
      "Type Text on Desktop",
      "Press Keyboard Keys",
      "Press or Release Mouse Button",
      "Control Desktop Window",
      "Read or Write Clipboard",
      "Launch Application",
      "List Approved Browser Tabs",
      "View Approved Browser Tab",
      "Read Approved Browser Page",
      "Activate Approved Browser Tab",
      "Navigate Approved Browser Tab",
      "Click Approved Page Element",
      "Type Into Approved Page Field",
      "Use Approved Page Navigation Key",
      "Scroll Approved Browser Page",
      "Close Browser Tab",
      "Call Browser Extension API",
      "Send Chrome DevTools Protocol Command",
      "Capture Browser Console and Network",
      "Answer Browser Dialog",
      "Export Browser Tab as PDF",
      "Emulate Device in Browser Tab",
      "Evaluate JavaScript in Browser Tab",
      "Reload Browser Tab",
      "Go Back in Browser Tab",
      "Go Forward in Browser Tab",
      "Duplicate Browser Tab",
      "Move Browser Tab",
      "Pin or Unpin Browser Tab",
      "Mute or Unmute Browser Tab",
      "Set Browser Tab Zoom",
      "List Browser Windows",
      "Focus Browser Window",
      "Set Browser Window State",
    ]);
  });

  test("uses accurate risk hints for account reads and explicit tool titles", () => {
    const tools = listRemoteToolDescriptors(REMOTE_CAPABILITIES);
    const ajv = new Ajv();
    for (const tool of tools) {
      expect(ajv.validateSchema(tool.inputSchema), tool.name).toBe(true);
      expect(ajv.validateSchema(tool.outputSchema), tool.name).toBe(true);
      expect(tool.name.length, tool.name).toBeLessThanOrEqual(64);
      expect(tool.annotations?.title, tool.name).toMatch(/\S/u);
      expect(tool.securitySchemes).toEqual([{ type: "oauth2", scopes: expect.any(Array) }]);
      expect(tool.securitySchemes[0]?.scopes.length).toBeGreaterThan(0);
      expect(tool._meta?.securitySchemes).toEqual(tool.securitySchemes);
      expect(typeof tool.annotations?.idempotentHint, tool.name).toBe("boolean");
    }
    const byName = new Map(tools.map((tool) => [tool.name, tool]));
    for (const name of [
      "get_system_status",
      "tail_logs",
      "file_search",
      "file_content_search",
      "file_read",
      "file_inspect",
      "process_read",
      "list_agents",
      "list_hosts",
      "get_audit_events",
      "get_agent_install_command",
      "create_enrollment_token",
    ] as const) {
      expect(byName.get(name)?.annotations, name).toMatchObject({
        readOnlyHint: true,
        destructiveHint: false,
        openWorldHint: false,
      });
    }
    for (const name of [
      "run_shell",
      "process_start",
      "process_input",
      "restart_service",
      "update_agent_policy",
      "file_manage",
    ] as const) {
      expect(byName.get(name)?.annotations?.idempotentHint, name).toBe(false);
    }
  });

  test("retains read-only metadata for inspection tools", () => {
    const tools = listRemoteToolDescriptors(REMOTE_CAPABILITIES);
    const inspection = tools.filter((tool) =>
      [
        "list_hosts",
        "list_agents",
        "get_system_status",
        "tail_logs",
        "file_read",
        "get_audit_events",
      ].includes(tool.name),
    );
    expect(inspection).toHaveLength(6);
    for (const tool of inspection) {
      expect(tool.annotations).toEqual(
        expect.objectContaining({ readOnlyHint: true, destructiveHint: false }),
      );
    }
  });
});
