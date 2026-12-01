import { describe, expect, it } from "vitest";
import { ConfigError, defaultTokenFile, loadConfig, sessionLink } from "./config";

const TOKEN = `oi_pat_${"b".repeat(64)}`;
const URL = "http://localhost:8787";

describe("loadConfig", () => {
  it("reads the URL and token from the environment, --url winning over the env URL", () => {
    const config = loadConfig({
      env: { OPEN_INSPECT_CONTROL_PLANE_URL: URL, OPEN_INSPECT_TOKEN: TOKEN },
      url: "https://cp.example.com",
    });
    expect(config).toMatchObject({
      baseUrl: "https://cp.example.com",
      token: TOKEN,
      tokenSource: "OPEN_INSPECT_TOKEN",
    });
  });

  it("falls back to the token file under XDG_CONFIG_HOME and warns when others can read it", () => {
    const files: Record<string, string> = { "/cfg/open-inspect/token": `${TOKEN}\n` };
    const config = loadConfig({
      env: { OPEN_INSPECT_CONTROL_PLANE_URL: URL, XDG_CONFIG_HOME: "/cfg" },
      readFile: (path) => files[path],
      fileMode: (path) => (path in files ? 0o100644 : null),
    });
    expect(config.token).toBe(TOKEN);
    expect(config.tokenSource).toBe("/cfg/open-inspect/token");
    expect(config.warnings).toEqual([expect.stringContaining("chmod 600")]);
  });

  it("uses OPEN_INSPECT_TOKEN_FILE when set, and defaults to ~/.config", () => {
    expect(defaultTokenFile({}, "/home/me")).toBe("/home/me/.config/open-inspect/token");
    const config = loadConfig({
      env: { OPEN_INSPECT_CONTROL_PLANE_URL: URL, OPEN_INSPECT_TOKEN_FILE: "/secrets/oi" },
      readFile: () => TOKEN,
      fileMode: () => 0o100600,
    });
    expect(config).toMatchObject({ tokenSource: "/secrets/oi", warnings: [] });
  });

  it("explains a missing URL or token without echoing any value", () => {
    expect(() => loadConfig({ env: { OPEN_INSPECT_TOKEN: TOKEN } })).toThrow(ConfigError);
    let message = "";
    try {
      loadConfig({
        env: { OPEN_INSPECT_CONTROL_PLANE_URL: URL },
        home: "/home/me",
        fileMode: () => null,
      });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toMatch(/\/home\/me\/\.config\/open-inspect\/token/);
    expect(() =>
      loadConfig({
        env: { OPEN_INSPECT_CONTROL_PLANE_URL: URL, OPEN_INSPECT_TOKEN_FILE: "/nope" },
        fileMode: () => null,
      })
    ).toThrow(/does not exist/);
  });

  it("builds web links only when the web URL is configured", () => {
    const config = loadConfig({
      env: {
        OPEN_INSPECT_CONTROL_PLANE_URL: URL,
        OPEN_INSPECT_TOKEN: TOKEN,
        OPEN_INSPECT_WEB_URL: "https://agents.example.com/",
      },
    });
    expect(sessionLink(config, "abc")).toBe("https://agents.example.com/session/abc");
    expect(sessionLink({}, "abc")).toBeNull();
  });
});
