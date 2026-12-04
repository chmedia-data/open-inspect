import { ControlPlaneError } from "@open-inspect/shared/control-plane-client";
import { describe, expect, it } from "vitest";
import { parseCommand, UsageError } from "./args";
import { EXIT_FAILED, EXIT_UNREACHABLE, EXIT_USAGE, relativeTime, table } from "./commands";
import { ConfigError, type Config } from "./config";
import { explainError, tokenRequirement } from "./index";
import { SyncError } from "./sync";

const TOKEN = `oi_pat_${"c".repeat(64)}`;
const CONFIG: Config = {
  baseUrl: "http://localhost:8787",
  token: TOKEN,
  tokenSource: "OPEN_INSPECT_TOKEN",
  warnings: [],
};

describe("explainError", () => {
  it("names the control plane and the tunnel when it cannot be reached, never the token", () => {
    const { message, code } = explainError(
      new ControlPlaneError(
        "GET /sessions failed: fetch failed (ECONNREFUSED)",
        null,
        "unreachable"
      ),
      CONFIG
    );
    expect(code).toBe(EXIT_UNREACHABLE);
    expect(message).toMatch(/cannot reach the control plane at http:\/\/localhost:8787/);
    expect(message).toMatch(/ECONNREFUSED/);
    expect(message).toMatch(/tunnel/);
    expect(message).not.toContain(TOKEN);
  });

  it("treats a timeout like an unreachable control plane", () => {
    expect(explainError(new ControlPlaneError("timed out", null, "timeout"), CONFIG).code).toBe(
      EXIT_UNREACHABLE
    );
  });

  it("passes a refusal through with its hint", () => {
    const refusal = new ControlPlaneError(
      "POST /sessions returned 403: ...\nThis token was not granted sessions.create.",
      403
    );
    expect(explainError(refusal, CONFIG)).toEqual({ message: refusal.message, code: EXIT_FAILED });
  });

  it("maps usage and configuration problems to the usage status", () => {
    expect(explainError(new UsageError("bad"), null)).toEqual({
      message: "bad\nRun oi --help for usage.",
      code: EXIT_USAGE,
    });
    expect(explainError(new ConfigError("no url"), null).code).toBe(EXIT_USAGE);
    expect(explainError(new ControlPlaneError("not a token", null, "config"), null).code).toBe(
      EXIT_USAGE
    );
    expect(explainError(new SyncError("dirty"), null)).toEqual({
      message: "dirty",
      code: EXIT_FAILED,
    });
  });
});

describe("explainError on a refusal", () => {
  const skillsImport = parseCommand(["skills", "import", "acme/skills"]);

  it("names the grant this command needs when the control plane did not", () => {
    const refusal = new ControlPlaneError(
      'POST /automations/a1/trigger returned 403: {"reason_code":"missing_permission"}',
      403,
      "http",
      { code: "automation_action_denied", reasonCode: "missing_permission" }
    );
    const { message, code } = explainError(
      refusal,
      CONFIG,
      parseCommand(["automations", "trigger", "a1"])
    );
    expect(code).toBe(EXIT_FAILED);
    expect(message).toContain(refusal.message);
    expect(message).toMatch(
      /oi automations trigger needs a token granted automations\.trigger\.own .*automations\.trigger\.any/
    );
    expect(message).not.toContain(TOKEN);
  });

  it("leaves a permission_required refusal to name its own permission", () => {
    const refusal = new ControlPlaneError(
      "POST /skills/import returned 403: ...\nThis token was not granted skills.manage, or its owner no longer holds it.",
      403,
      "http",
      { code: "permission_required", permission: "skills.manage" }
    );
    expect(explainError(refusal, CONFIG, skillsImport)).toEqual({
      message: refusal.message,
      code: EXIT_FAILED,
    });
  });

  it("relays a session's owner-only refusal without blaming the token", () => {
    const refusal = new ControlPlaneError(
      "POST /sessions/s1/prompt returned 403: This session runs on Ada's Claude account. Only they can prompt it. Start your own session.",
      403,
      "http",
      { code: "PROVIDER_ACCOUNT_OWNER_ONLY" }
    );
    expect(explainError(refusal, CONFIG, parseCommand(["send", "s1", "continue"]))).toEqual({
      message: refusal.message,
      code: EXIT_FAILED,
    });
  });

  it("states every command's requirement as the MCP tool it mirrors does", () => {
    expect(tokenRequirement("skills import")).toBe("skills.read and skills.manage");
    expect(tokenRequirement("show")).toBe("sessions.read");
    expect(tokenRequirement("mcp-servers")).toMatch(/^mcp_servers\.read/);
  });
});

describe("output helpers", () => {
  it("lays out a table and cuts only the last column to the width", () => {
    expect(
      table(
        ["ID", "TITLE"],
        [
          ["a1", "short"],
          ["b22", "a much longer title than fits"],
        ],
        20
      )
    ).toBe("ID   TITLE\na1   short\nb22  a much longer …\n");
  });

  it("says how long ago", () => {
    expect(relativeTime(5_000)).toBe("5s ago");
    expect(relativeTime(5 * 60_000)).toBe("5m ago");
    expect(relativeTime(3 * 3_600_000)).toBe("3h ago");
    expect(relativeTime(72 * 3_600_000)).toBe("3d ago");
  });
});
