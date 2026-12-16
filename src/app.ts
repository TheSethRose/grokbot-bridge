// Start, stop and locate the Grok Bot desktop app on each platform.
import { execFile, spawn } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { CDP, cdpPort, listTargets, serviceAvailable } from "./cdp.ts";
import { APP_READY } from "./page.ts";

const run = promisify(execFile);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const PROCESS_NAME = "Grok Bot";

function appCandidates(): string[] {
  if (process.env.GROKBOT_APP) return [process.env.GROKBOT_APP];
  switch (process.platform) {
    case "darwin":
      return ["/Applications/Grok Bot.app", join(homedir(), "Applications/Grok Bot.app")];
    case "win32": {
      const local = process.env.LOCALAPPDATA ?? join(homedir(), "AppData/Local");
      return [join(local, "Programs/Grok Bot/Grok Bot.exe"), join(process.env.ProgramFiles ?? "C:/Program Files", "Grok Bot/Grok Bot.exe")];
    }
    default:
      return linuxAppCandidates(homedir());
  }
}

// AppImages have no install path: users keep them under any name (grok_bot.appimage, Grok-Bot-1.0.1-x86_64.AppImage).
const APPIMAGE_DIRS = ["Applications", "AppImages", ".local/bin", "Downloads"];
const APPIMAGE_NAME = /^grok[-_ ]?bot.*\.appimage$/i;

export function linuxAppCandidates(home: string): string[] {
  const appImages = APPIMAGE_DIRS.flatMap((dir) => {
    const full = join(home, dir);
    try {
      return readdirSync(full)
        .filter((name) => APPIMAGE_NAME.test(name))
        .map((name) => join(full, name));
    } catch {
      return [];
    }
  });
  return ["/opt/Grok Bot/grok-bot", "/usr/bin/grok-bot", "/usr/local/bin/grok-bot", ...appImages];
}

/** pgrep/pkill arguments that match the running app and nothing else. */
export function processMatchArgs(platform: NodeJS.Platform): string[] {
  // Match the process name exactly (on Linux the .deb, .rpm and AppImage builds all run grok-bot). A -f
  // pattern would also match unrelated command lines that mention it (an editor, a shell, a wrapper
  // script): pkill would kill them, and the service would think the app is already open.
  if (platform === "darwin") return ["-x", PROCESS_NAME];
  return ["-x", "grok-bot"];
}

export function findApp(): string {
  const found = appCandidates().find((p) => existsSync(p));
  if (!found) throw new Error(`Grok Bot app not found. Looked in:\n  ${appCandidates().join("\n  ")}\nSet GROKBOT_APP to its path.`);
  return found;
}

export async function isRunning(): Promise<boolean> {
  try {
    if (process.platform === "win32") {
      const { stdout } = await run("tasklist", ["/FI", `IMAGENAME eq ${PROCESS_NAME}.exe`, "/NH"]);
      return stdout.includes(PROCESS_NAME);
    }
    if (process.platform === "darwin") {
      await run("pgrep", processMatchArgs(process.platform));
      return true;
    }
    const { stdout } = await run("ps", ["-C", "grok-bot", "-o", "stat="]);
    return hasLiveProcess(stdout);
  } catch {
    return false;
  }
}

/**
 * True if `ps -o stat=` output lists a process that isn't a zombie. On Linux the app's helpers stay
 * zombies for seconds after it exits, and pgrep counts them, so quit() used to time out.
 */
export function hasLiveProcess(psStat: string): boolean {
  return psStat.split("\n").some((line) => line.trim() !== "" && !line.trim().startsWith("Z"));
}

async function quit(): Promise<void> {
  if (!(await isRunning())) return;
  if (process.platform === "darwin") await run("osascript", ["-e", `tell application "${PROCESS_NAME}" to quit`]).catch(() => {});
  else if (process.platform === "win32") await run("taskkill", ["/IM", `${PROCESS_NAME}.exe`]).catch(() => {});
  else await run("pkill", ["-TERM", ...processMatchArgs(process.platform)]).catch(() => {});
  // Electron on Linux took 6-10+ s to shut down in testing; 10 s was too tight.
  for (let i = 0; i < 120 && (await isRunning()); i++) await sleep(250);
  if (await isRunning()) throw new Error("Grok Bot didn't quit. Quit it yourself, then rerun.");
}

function start(app: string, args: string[]): void {
  if (process.platform === "darwin") {
    spawn("open", ["-a", app, ...(args.length ? ["--args", ...args] : [])], { detached: true, stdio: "ignore" }).unref();
  } else {
    spawn(app, args, { detached: true, stdio: "ignore" }).unref();
  }
}

export type LaunchResult = { port: number; restarted: boolean; service?: boolean };

export const SERVICE_UNIT = "grokbot.service";
export const SERVICE_LABEL = "grokbot-bridge.service";

/** Where `grokbot service install` writes the launchd agent (macOS) or systemd --user unit (Linux). */
export function serviceUnitPath(): string {
  if (process.platform === "darwin") return join(homedir(), "Library", "LaunchAgents", `${SERVICE_LABEL}.plist`);
  return join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "systemd", "user", SERVICE_UNIT);
}

/** The service's own log on macOS. On Linux it's in the journal. */
export const SERVICE_LOG = join(homedir(), ".grokbot-bridge", "service.log");

function serviceInstalled(): boolean {
  return (process.platform === "darwin" || process.platform === "linux") && existsSync(serviceUnitPath());
}

/** Start the installed service and wait until it accepts connections and the main window is up. */
export async function startService(): Promise<void> {
  if (!serviceInstalled()) throw new Error("The grokbot service isn't installed. Run: grokbot service install");
  if (process.platform === "darwin") {
    const domain = `gui/${process.getuid?.()}`;
    // Reload the agent so a reinstall takes effect. Unloading finishes in the background, so loading may need a retry.
    await run("launchctl", ["bootout", `${domain}/${SERVICE_LABEL}`]).catch(() => {});
    for (let i = 0; ; i++) {
      try {
        await run("launchctl", ["bootstrap", domain, serviceUnitPath()]);
        break;
      } catch (e) {
        if (i >= 10) throw e;
        await sleep(500);
      }
    }
    await run("launchctl", ["kickstart", `${domain}/${SERVICE_LABEL}`]);
  } else await run("systemctl", ["--user", "start", SERVICE_UNIT]);
  for (let i = 0; i < 120 && !(await serviceAvailable()); i++) await sleep(250);
  if (!(await serviceAvailable())) {
    const log = process.platform === "darwin" ? SERVICE_LOG : `journalctl --user -u ${SERVICE_UNIT}`;
    throw new Error(`The grokbot service didn't come up. See: ${log}`);
  }
  await waitForMainWindow(cdpPort());
}

export type LaunchPlan = "use-service" | "start-service" | "use-port" | "restart-with-port";

/**
 * Once the service is installed it is the only way in: falling back to the port would open the
 * very port the service avoids, and leave an app the service can't take over.
 */
export function launchPlan(s: { serviceUp: boolean; serviceInstalled: boolean; portOpen: boolean }): LaunchPlan {
  if (s.serviceUp) return "use-service";
  if (s.serviceInstalled) return "start-service";
  return s.portOpen ? "use-port" : "restart-with-port";
}

/** Ensure Grok Bot is reachable: through `grokbot service` if installed, otherwise on a loopback-only debug port. */
export async function launch(): Promise<LaunchResult> {
  const port = cdpPort();
  const plan = launchPlan({
    serviceUp: await serviceAvailable(),
    serviceInstalled: serviceInstalled(),
    portOpen: (await listTargets(port)) !== null,
  });
  if (plan === "use-service") return { port, restarted: false, service: true };
  if (plan === "use-port") return { port, restarted: false };
  // Either way the app restarts: the service can only own a Grok Bot it starts itself.
  // Find the app before quitting it, so a wrong path doesn't leave it closed.
  const app = plan === "restart-with-port" ? findApp() : null;
  await quit();
  if (!app) {
    await startService();
    return { port, restarted: true, service: true };
  }
  start(app, [`--remote-debugging-port=${port}`, "--remote-debugging-address=127.0.0.1"]);
  for (let i = 0; i < 80; i++) {
    if (await listTargets(port)) {
      await waitForMainWindow(port);
      return { port, restarted: true };
    }
    await sleep(250);
  }
  throw new Error(`Grok Bot started but debug port ${port} never opened.`);
}

// The debug port opens before the renderer has mounted the Bot list, so a command run right after a
// restart failed with "Couldn't reach Grok Bot's conversations". On timeout we return anyway and let
// that command report the real problem (signed out, no Bots, changed app version).
async function waitForMainWindow(port: number): Promise<void> {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const cdp = await CDP.connect(port).catch(() => null);
    // Closing the connection rejects an eval the renderer never answers.
    const timer = setTimeout(() => cdp?.close(), 4000);
    const ready = cdp ? await cdp.eval<boolean>(APP_READY).catch(() => false) : false;
    clearTimeout(timer);
    cdp?.close();
    if (ready) return;
    await sleep(250);
  }
}

/** Relaunch Grok Bot normally, closing the debug port. */
export async function restore(): Promise<void> {
  if (await serviceAvailable())
    throw new Error("Grok Bot runs under the grokbot service, which uses no debug port, so there's nothing to close.");
  const app = findApp();
  await quit();
  start(app, []);
}
