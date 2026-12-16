import { describe, expect, test } from "bun:test";
import { launchPlan } from "../src/app.ts";
import { launchdPlist, SERVICE_CONFLICT_EXIT, stableNodePath, systemdUnit } from "../src/service.ts";

describe("launchPlan", () => {
  test("uses the running service and never opens a port", () => {
    expect(launchPlan({ serviceUp: true, serviceInstalled: true, portOpen: false })).toBe("use-service");
  });

  // /verify, 17/11/2026: with the app closed, an agent call reopened Grok Bot with port 9333
  // outside the installed service, and the service then failed in a restart loop.
  test("starts the installed service instead of reopening the app with a port", () => {
    expect(launchPlan({ serviceUp: false, serviceInstalled: true, portOpen: false })).toBe("start-service");
    expect(launchPlan({ serviceUp: false, serviceInstalled: true, portOpen: true })).toBe("start-service");
  });

  test("keeps the port flow when the service isn't installed", () => {
    expect(launchPlan({ serviceUp: false, serviceInstalled: false, portOpen: true })).toBe("use-port");
    expect(launchPlan({ serviceUp: false, serviceInstalled: false, portOpen: false })).toBe("restart-with-port");
  });
});

describe("service definitions", () => {
  test("tells systemd not to restart the service when Grok Bot is already open without it", () => {
    const unit = systemdUnit("/opt/grokbot/cli.js");

    expect(unit).toContain(`RestartPreventExitStatus=${SERVICE_CONFLICT_EXIT}`);
    expect(unit).toContain("Restart=on-failure");
    expect(unit).toContain('"/opt/grokbot/cli.js" service');
  });

  test("launchd runs the service on demand and escapes paths", () => {
    const plist = launchdPlist("/Users/a&b/cli.js");

    expect(plist).toContain("<string>/Users/a&amp;b/cli.js</string><string>service</string>");
    expect(plist).not.toContain("KeepAlive");
    expect(plist).not.toContain("RunAtLoad");
  });

  test("uses Homebrew's stable link so a Node upgrade doesn't break the service", () => {
    expect(stableNodePath("/opt/homebrew/Cellar/node/26.1.0/bin/node")).toBe("/opt/homebrew/opt/node/bin/node");
    expect(stableNodePath("/usr/bin/node")).toBe("/usr/bin/node");
  });
});
