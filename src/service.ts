// `grokbot service`: runs Grok Bot with Chromium's --remote-debugging-pipe instead of a port and
// shares that pipe over a Unix socket only your user can open. Grok Bot closes when the pipe's
// owner goes away, so this process has to outlive agent sessions: launchd (macOS) or systemd
// --user (Linux) runs it.
import { spawn } from "node:child_process";
import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { dirname, join } from "node:path";
import type { Readable, Writable } from "node:stream";
import { findApp, isRunning, SERVICE_LABEL, SERVICE_LOG, serviceUnitPath, startService } from "./app.ts";
import { serviceAvailable, serviceSocketPath } from "./cdp.ts";
import { onFrames, PipeMux } from "./pipe-mux.ts";

/** Exit code for "another Grok Bot or service is already open": retrying can't fix it, so systemd mustn't. */
export const SERVICE_CONFLICT_EXIT = 2;

export async function runService(): Promise<void> {
  const path = serviceSocketPath();
  const conflict = (await serviceAvailable())
    ? `The grokbot service is already running (${path}).`
    : (await isRunning())
      ? "Grok Bot is already open without the service. Quit it, then start the service."
      : null;
  if (conflict) {
    console.error(`grokbot: ${conflict}`);
    process.exitCode = SERVICE_CONFLICT_EXIT;
    return;
  }
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  chmodSync(dirname(path), 0o700);
  rmSync(path, { force: true });

  const found = findApp();
  const mac = process.platform === "darwin";
  // `open` can't pass a pipe, so on macOS start the executable inside the bundle. Its output would
  // pile up in the service log there; on Linux the journal rotates it.
  const output = mac ? "ignore" : "inherit";
  const bin = mac && found.endsWith(".app") ? join(found, "Contents/MacOS/Grok Bot") : found;
  const app = spawn(bin, ["--remote-debugging-pipe"], { stdio: ["ignore", output, output, "pipe", "pipe"] });
  const toApp = app.stdio[3] as Writable;
  // Writing while the app quits fails with EPIPE; its exit is handled below.
  toApp.on("error", () => {});
  const mux = new PipeMux((text) => toApp.write(`${text}\0`));
  onFrames(app.stdio[4] as Readable, (text) => mux.fromBrowser(text));

  const clients = new Set<Socket>();
  const server = createServer((sock: Socket) => {
    clients.add(sock);
    const client = mux.addClient((text) => sock.write(`${text}\0`));
    onFrames(sock, (text) => mux.fromClient(client, text));
    sock.on("close", () => {
      clients.delete(sock);
      mux.removeClient(client);
    });
    sock.on("error", () => sock.destroy());
  });
  await new Promise<void>((resolve) => server.listen(path, resolve));
  chmodSync(path, 0o600);
  console.error(`[grokbot] Service ready on ${path}.`);

  const stopApp = () => app.kill("SIGTERM");
  process.once("SIGTERM", stopApp);
  process.once("SIGINT", stopApp);
  // Quitting Grok Bot ends the service too, and it must not come back by itself: the app exits
  // with code 1 even on a normal quit, so the exit code can't tell a quit from a crash. Reopening
  // is the launcher's job (`grokbot open`); systemd's Restart=on-failure only covers a failed start.
  const code = await new Promise<number | string>((resolve) => app.once("exit", (c, signal) => resolve(c ?? signal ?? "unknown")));
  console.error(`[grokbot] Grok Bot exited (${code}); stopping the service.`);
  server.close();
  // Without this, a command waiting for an answer would hang and keep the service alive.
  for (const sock of clients) sock.destroy();
  rmSync(path, { force: true });
}

/** What a launcher runs: open Grok Bot through the service, or bring the open window forward. */
export async function openApp(args: string[]): Promise<void> {
  if (!(await serviceAvailable()) && !(await isRunning())) {
    await startService();
    if (!args.length) return;
  }
  // Grok Bot is single-instance: a second start hands its arguments (a grokbot:// link) to the open window and exits.
  const [cmd, cmdArgs] = process.platform === "darwin" ? ["open", ["-a", findApp(), ...args]] : [findApp(), args];
  spawn(cmd, cmdArgs, { detached: true, stdio: "ignore" }).unref();
}

/** Homebrew's versioned Node path disappears on upgrade; its `opt` link doesn't. */
export function stableNodePath(path: string): string {
  return path.replace(/\/Cellar\/([^/]+)\/[^/]+\//, "/opt/$1/");
}

export function systemdUnit(cliPath: string): string {
  const env = process.env.GROKBOT_APP ? `Environment=${JSON.stringify(`GROKBOT_APP=${process.env.GROKBOT_APP}`)}\n` : "";
  return `[Unit]
Description=Grok Bot with a private debug pipe for grokbot-bridge
PartOf=graphical-session.target
After=graphical-session.target

[Service]
${env}ExecStart=${JSON.stringify(stableNodePath(process.execPath))} ${JSON.stringify(cliPath)} service
Restart=on-failure
RestartSec=3
RestartPreventExitStatus=${SERVICE_CONFLICT_EXIT}

[Install]
WantedBy=graphical-session.target
`;
}

/** No RunAtLoad or KeepAlive: Grok Bot opens when a command or `grokbot open` needs it, and stays closed once you quit it. */
export function launchdPlist(cliPath: string): string {
  const str = (v: string) => `<string>${v.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")}</string>`;
  const env = process.env.GROKBOT_APP
    ? `  <key>EnvironmentVariables</key>\n  <dict><key>GROKBOT_APP</key>${str(process.env.GROKBOT_APP)}</dict>\n`
    : "";
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>${str(SERVICE_LABEL)}
  <key>ProgramArguments</key>
  <array>${str(stableNodePath(process.execPath))}${str(cliPath)}<string>service</string></array>
${env}  <key>ProcessType</key><string>Interactive</string>
  <key>StandardErrorPath</key>${str(SERVICE_LOG)}
</dict>
</plist>
`;
}

/** Write the launchd agent or systemd --user unit that runs the service. */
export function installService(cliPath: string): string {
  const mac = process.platform === "darwin";
  if (!mac && process.platform !== "linux") throw new Error("grokbot service works on macOS and Linux only.");
  const path = serviceUnitPath();
  mkdirSync(dirname(path), { recursive: true });
  if (mac) mkdirSync(dirname(SERVICE_LOG), { recursive: true, mode: 0o700 });
  writeFileSync(path, mac ? launchdPlist(cliPath) : systemdUnit(cliPath));
  return path;
}
