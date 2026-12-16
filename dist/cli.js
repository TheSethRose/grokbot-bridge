#!/usr/bin/env node

// src/app.ts
import { execFile, spawn } from "node:child_process";
import { existsSync as existsSync2, readdirSync } from "node:fs";
import { homedir as homedir2 } from "node:os";
import { join as join2 } from "node:path";
import { promisify } from "node:util";

// src/cdp.ts
import { existsSync } from "node:fs";
import { createConnection } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";

// src/pipe-mux.ts
function onFrames(stream, cb) {
  let buf = "";
  stream.setEncoding("utf8");
  stream.on("data", (text) => {
    buf += text;
    for (let i = buf.indexOf("\x00");i >= 0; i = buf.indexOf("\x00")) {
      const frame = buf.slice(0, i);
      buf = buf.slice(i + 1);
      cb(frame);
    }
  });
}

class PipeMux {
  toBrowser;
  nextClient = 0;
  nextId = 0;
  clients = new Map;
  pending = new Map;
  sessions = new Map;
  constructor(toBrowser) {
    this.toBrowser = toBrowser;
  }
  addClient(write) {
    const id = ++this.nextClient;
    this.clients.set(id, write);
    return id;
  }
  fromClient(client, raw) {
    let msg;
    try {
      msg = JSON.parse(raw);
      if (typeof msg !== "object" || msg === null)
        throw new Error("not an object");
    } catch {
      this.clients.get(client)?.(JSON.stringify({ error: { message: `invalid CDP message: received ${JSON.stringify(raw.slice(0, 80))}, expected a JSON object` } }));
      return;
    }
    if (typeof msg.id !== "number")
      return;
    const id = ++this.nextId;
    this.pending.set(id, { client, id: msg.id, attach: msg.method === "Target.attachToTarget" });
    this.toBrowser(JSON.stringify({ ...msg, id }));
  }
  fromBrowser(raw) {
    const msg = JSON.parse(raw);
    if (typeof msg.id === "number") {
      const p = this.pending.get(msg.id);
      if (!p)
        return;
      this.pending.delete(msg.id);
      const sessionId = msg.result?.sessionId;
      if (p.attach && sessionId)
        this.sessions.set(sessionId, p.client);
      this.clients.get(p.client)?.(JSON.stringify({ ...msg, id: p.id }));
      return;
    }
    const owner = msg.sessionId ? this.sessions.get(msg.sessionId) : undefined;
    if (owner !== undefined)
      this.clients.get(owner)?.(raw);
  }
  removeClient(client) {
    this.clients.delete(client);
    for (const [id, p] of this.pending)
      if (p.client === client)
        this.pending.delete(id);
    for (const [sessionId, owner] of this.sessions) {
      if (owner !== client)
        continue;
      this.sessions.delete(sessionId);
      this.toBrowser(JSON.stringify({ id: ++this.nextId, method: "Target.detachFromTarget", params: { sessionId } }));
    }
  }
}

// src/cdp.ts
var DEFAULT_PORT = 9333;
function cdpPort() {
  const n = Number(process.env.GROKBOT_CDP_PORT || DEFAULT_PORT);
  if (!Number.isInteger(n) || n < 1 || n > 65535)
    throw new Error(`Invalid GROKBOT_CDP_PORT: ${process.env.GROKBOT_CDP_PORT}`);
  return n;
}
async function listTargets(port = cdpPort()) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(2000) });
    return await res.json();
  } catch {
    return null;
  }
}
function serviceSocketPath() {
  if (process.env.GROKBOT_SOCKET)
    return process.env.GROKBOT_SOCKET;
  const runtime = process.env.XDG_RUNTIME_DIR;
  return runtime ? join(runtime, "grokbot", "cdp.sock") : join(homedir(), ".grokbot-bridge", "cdp.sock");
}
function socketTransport(path) {
  return new Promise((resolve, reject) => {
    const sock = createConnection(path);
    const listeners = [];
    onFrames(sock, (text) => {
      for (const l of listeners)
        l(text);
    });
    sock.once("error", reject);
    sock.once("connect", () => resolve({
      send: (text) => sock.write(`${text}\x00`),
      close: () => sock.end(),
      onMessage: (cb) => listeners.push(cb),
      onClose: (cb) => sock.on("close", cb)
    }));
  });
}
function wsTransport(ws) {
  return {
    send: (text) => ws.send(text),
    close: () => ws.close(),
    onMessage: (cb) => ws.addEventListener("message", (ev) => cb(String(ev.data))),
    onClose: (cb) => ws.addEventListener("close", cb)
  };
}
async function serviceAvailable() {
  const path = serviceSocketPath();
  if (!existsSync(path))
    return false;
  try {
    (await socketTransport(path)).close();
    return true;
  } catch {
    return false;
  }
}
var PROBE_TIMEOUT_MS = 4000;
function withTimeout(work, what) {
  let timer;
  const expired = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Timed out ${what}`)), PROBE_TIMEOUT_MS);
  });
  return Promise.race([work, expired]).finally(() => clearTimeout(timer));
}
function openSocket(url) {
  const ws = new WebSocket(url);
  const opened = new Promise((resolve, reject) => {
    ws.addEventListener("open", () => resolve(ws), { once: true });
    ws.addEventListener("error", () => reject(new Error("Could not open the CDP websocket")), { once: true });
  });
  return withTimeout(opened, "opening the CDP websocket").catch((e) => {
    ws.close();
    throw e;
  });
}
var WINDOW_SCORE = `document.querySelectorAll(".sand-agent-item[data-agent-id]").length * 1000 + document.querySelectorAll("button").length`;
async function pickWindow(targets, score) {
  const isRenderer = (t) => /\/renderer\/index\.html/.test(t.url);
  const pages = targets.filter((t) => t.type === "page" && (isRenderer(t) || /app\.asar/.test(t.url)));
  let best = null;
  let bestScore = -1;
  for (const page of [...pages.filter(isRenderer), ...pages.filter((t) => !isRenderer(t))].slice(0, 6)) {
    const n = await score(page).catch(() => -1);
    if (n > bestScore) {
      bestScore = n;
      best = page;
    }
    if (n >= 1000)
      break;
  }
  return best;
}

class NotConnectedError extends Error {
  constructor(port) {
    super(`Grok Bot isn't reachable on debug port ${port}. Run \`grokbot launch\` first.`);
    this.name = "NotConnectedError";
  }
}

class CDP {
  io;
  sessionId;
  nextId = 0;
  pending = new Map;
  bindings = new Map;
  constructor(io) {
    this.io = io;
    io.onMessage((text) => {
      const msg = JSON.parse(text);
      if (msg.method === "Runtime.bindingCalled")
        return this.bindings.get(msg.params.name)?.(msg.params.payload);
      const p = msg.id ? this.pending.get(msg.id) : undefined;
      if (!p)
        return;
      this.pending.delete(msg.id);
      if (msg.error)
        p.reject(new Error(msg.error.message));
      else
        p.resolve(msg.result);
    });
    io.onClose(() => {
      for (const p of this.pending.values())
        p.reject(new Error("CDP connection closed"));
      this.pending.clear();
    });
  }
  static async connect(port = cdpPort()) {
    if (await serviceAvailable())
      return CDP.connectService();
    const targets = await listTargets(port);
    if (!targets)
      throw new NotConnectedError(port);
    const open = async (t) => new CDP(wsTransport(await openSocket(t.webSocketDebuggerUrl)));
    const page = await pickWindow(targets, async (t) => {
      const cdp = await open(t);
      try {
        return await withTimeout(cdp.eval(WINDOW_SCORE), "reading a Grok Bot window");
      } finally {
        cdp.close();
      }
    });
    if (!page)
      throw new Error(`Debug port ${port} is open, but no Grok Bot window was found on it.`);
    return open(page);
  }
  static async connectService() {
    const cdp = new CDP(await socketTransport(serviceSocketPath()));
    try {
      const { targetInfos } = await withTimeout(cdp.send("Target.getTargets"), "listing Grok Bot's windows");
      const sessions = new Map;
      const page = await pickWindow(targetInfos, async ({ targetId }) => {
        cdp.sessionId = undefined;
        const attach = cdp.send("Target.attachToTarget", { targetId, flatten: true });
        const { sessionId } = await withTimeout(attach, "attaching to a Grok Bot window");
        sessions.set(targetId, sessionId);
        cdp.sessionId = sessionId;
        return withTimeout(cdp.eval(WINDOW_SCORE), "reading a Grok Bot window");
      });
      if (!page)
        throw new Error("The grokbot service is running, but no Grok Bot window was found.");
      cdp.sessionId = sessions.get(page.targetId);
      return cdp;
    } catch (e) {
      cdp.close();
      throw e;
    }
  }
  send(method, params = {}) {
    const id = ++this.nextId;
    this.io.send(JSON.stringify({ id, method, params, ...this.sessionId ? { sessionId: this.sessionId } : {} }));
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
    });
  }
  async eval(expression) {
    const r = await this.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails)
      throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  }
  call(fn, ...args) {
    return this.eval(`(${fn})(...${JSON.stringify(args)})`);
  }
  async bind(fn) {
    const name = `__grokbot_${process.pid}_${this.bindings.size}`;
    this.bindings.set(name, fn);
    await this.send("Runtime.addBinding", { name });
    return name;
  }
  close() {
    this.io.close();
  }
}

// src/page.ts
function contextValue(test) {
  return `(() => {
    for (const start of [document.querySelector(".sand-agent-item[data-agent-id]"), document.querySelector("button")]) {
      const key = start && Object.keys(start).find((k) => k.startsWith("__reactFiber"));
      for (let f = key ? start[key] : null; f; f = f.return) {
        const v = f.memoizedProps && f.memoizedProps.value;
        if (v && typeof v === "object" && (${test})) return v;
      }
    }
    return null;
  })()`;
}
var APP_READY = `document.querySelector(".sand-agent-item[data-agent-id]") !== null`;
function store(name, method) {
  const n = JSON.stringify(name);
  return `(${contextValue(`v[${n}] && typeof v[${n}][${JSON.stringify(method)}] === "function"`)} || {})[${n}] || null`;
}
var ACCOUNT_SLOT = `(${contextValue(`typeof v.accountSlot === "string"`)} || {}).accountSlot || null`;
var BOX_PHASE = `((${contextValue(`v.boxHostPhase && v.boxHostPhase.snapshots && typeof v.boxHostPhase.snapshots.get === "function"`)} || {}).boxHostPhase || { snapshots: { get: () => null } }).snapshots.get()`;
var PAGE_ERROR = `(e) => {
  const f = e && e.failure;
  if (f && f.code === "sand-box-blocked" && /PARK/.test(f.sandBoxBlockReason || ""))
    return "Grok Bot has put the Bot's computer to sleep because its window hasn't been in front for 10 minutes (" + f.sandBoxBlockReason + "). This change needs the computer, so it will work after you next open Grok Bot.";
  if (f && f.code) return f.code + (e.message && e.message !== f.code ? ": " + e.message : "");
  return String((e && e.message) || e);
}`;
var PAGE_AWAKE = `async (id, fn) => {
  for (let i = 0; ; i++) {
    await Promise.resolve(window.desktop?.main?.signalBoxIntent?.({ agentId: id, intent: "composer_focus" })).catch(() => {});
    try { return await fn(); } catch (e) {
      const f = e && e.failure;
      // Away-park lasts until the Grok Bot window is in front again, so retrying won't help.
      if (i >= 8 || !(f && f.code === "sand-box-blocked") || f.sandBoxBlockReason === "SAND_AWAY_PARK") throw e;
      await new Promise((s) => setTimeout(s, 1500));
    }
  }
}`;

// src/app.ts
var run = promisify(execFile);
var sleep = (ms) => new Promise((r) => setTimeout(r, ms));
var PROCESS_NAME = "Grok Bot";
function appCandidates() {
  if (process.env.GROKBOT_APP)
    return [process.env.GROKBOT_APP];
  switch (process.platform) {
    case "darwin":
      return ["/Applications/Grok Bot.app", join2(homedir2(), "Applications/Grok Bot.app")];
    case "win32": {
      const local = process.env.LOCALAPPDATA ?? join2(homedir2(), "AppData/Local");
      return [join2(local, "Programs/Grok Bot/Grok Bot.exe"), join2(process.env.ProgramFiles ?? "C:/Program Files", "Grok Bot/Grok Bot.exe")];
    }
    default:
      return linuxAppCandidates(homedir2());
  }
}
var APPIMAGE_DIRS = ["Applications", "AppImages", ".local/bin", "Downloads"];
var APPIMAGE_NAME = /^grok[-_ ]?bot.*\.appimage$/i;
function linuxAppCandidates(home) {
  const appImages = APPIMAGE_DIRS.flatMap((dir) => {
    const full = join2(home, dir);
    try {
      return readdirSync(full).filter((name) => APPIMAGE_NAME.test(name)).map((name) => join2(full, name));
    } catch {
      return [];
    }
  });
  return ["/opt/Grok Bot/grok-bot", "/usr/bin/grok-bot", "/usr/local/bin/grok-bot", ...appImages];
}
function processMatchArgs(platform) {
  if (platform === "darwin")
    return ["-x", PROCESS_NAME];
  return ["-x", "grok-bot"];
}
function findApp() {
  const found = appCandidates().find((p) => existsSync2(p));
  if (!found)
    throw new Error(`Grok Bot app not found. Looked in:
  ${appCandidates().join(`
  `)}
Set GROKBOT_APP to its path.`);
  return found;
}
async function isRunning() {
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
function hasLiveProcess(psStat) {
  return psStat.split(`
`).some((line) => line.trim() !== "" && !line.trim().startsWith("Z"));
}
async function quit() {
  if (!await isRunning())
    return;
  if (process.platform === "darwin")
    await run("osascript", ["-e", `tell application "${PROCESS_NAME}" to quit`]).catch(() => {});
  else if (process.platform === "win32")
    await run("taskkill", ["/IM", `${PROCESS_NAME}.exe`]).catch(() => {});
  else
    await run("pkill", ["-TERM", ...processMatchArgs(process.platform)]).catch(() => {});
  for (let i = 0;i < 120 && await isRunning(); i++)
    await sleep(250);
  if (await isRunning())
    throw new Error("Grok Bot didn't quit. Quit it yourself, then rerun.");
}
function start(app, args) {
  if (process.platform === "darwin") {
    spawn("open", ["-a", app, ...args.length ? ["--args", ...args] : []], { detached: true, stdio: "ignore" }).unref();
  } else {
    spawn(app, args, { detached: true, stdio: "ignore" }).unref();
  }
}
var SERVICE_UNIT = "grokbot.service";
var SERVICE_LABEL = "grokbot-bridge.service";
function serviceUnitPath() {
  if (process.platform === "darwin")
    return join2(homedir2(), "Library", "LaunchAgents", `${SERVICE_LABEL}.plist`);
  return join2(process.env.XDG_CONFIG_HOME || join2(homedir2(), ".config"), "systemd", "user", SERVICE_UNIT);
}
var SERVICE_LOG = join2(homedir2(), ".grokbot-bridge", "service.log");
function serviceInstalled() {
  return (process.platform === "darwin" || process.platform === "linux") && existsSync2(serviceUnitPath());
}
async function startService() {
  if (!serviceInstalled())
    throw new Error("The grokbot service isn't installed. Run: grokbot service install");
  if (process.platform === "darwin") {
    const domain = `gui/${process.getuid?.()}`;
    await run("launchctl", ["bootout", `${domain}/${SERVICE_LABEL}`]).catch(() => {});
    for (let i = 0;; i++) {
      try {
        await run("launchctl", ["bootstrap", domain, serviceUnitPath()]);
        break;
      } catch (e) {
        if (i >= 10)
          throw e;
        await sleep(500);
      }
    }
    await run("launchctl", ["kickstart", `${domain}/${SERVICE_LABEL}`]);
  } else
    await run("systemctl", ["--user", "start", SERVICE_UNIT]);
  for (let i = 0;i < 120 && !await serviceAvailable(); i++)
    await sleep(250);
  if (!await serviceAvailable()) {
    const log = process.platform === "darwin" ? SERVICE_LOG : `journalctl --user -u ${SERVICE_UNIT}`;
    throw new Error(`The grokbot service didn't come up. See: ${log}`);
  }
  await waitForMainWindow(cdpPort());
}
function launchPlan(s) {
  if (s.serviceUp)
    return "use-service";
  if (s.serviceInstalled)
    return "start-service";
  return s.portOpen ? "use-port" : "restart-with-port";
}
async function launch() {
  const port = cdpPort();
  const plan = launchPlan({
    serviceUp: await serviceAvailable(),
    serviceInstalled: serviceInstalled(),
    portOpen: await listTargets(port) !== null
  });
  if (plan === "use-service")
    return { port, restarted: false, service: true };
  if (plan === "use-port")
    return { port, restarted: false };
  const app = plan === "restart-with-port" ? findApp() : null;
  await quit();
  if (!app) {
    await startService();
    return { port, restarted: true, service: true };
  }
  start(app, [`--remote-debugging-port=${port}`, "--remote-debugging-address=127.0.0.1"]);
  for (let i = 0;i < 80; i++) {
    if (await listTargets(port)) {
      await waitForMainWindow(port);
      return { port, restarted: true };
    }
    await sleep(250);
  }
  throw new Error(`Grok Bot started but debug port ${port} never opened.`);
}
async function waitForMainWindow(port) {
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    const cdp = await CDP.connect(port).catch(() => null);
    const timer = setTimeout(() => cdp?.close(), 4000);
    const ready = cdp ? await cdp.eval(APP_READY).catch(() => false) : false;
    clearTimeout(timer);
    cdp?.close();
    if (ready)
      return;
    await sleep(250);
  }
}
async function restore() {
  if (await serviceAvailable())
    throw new Error("Grok Bot runs under the grokbot service, which uses no debug port, so there's nothing to close.");
  const app = findApp();
  await quit();
  start(app, []);
}

// src/bot.ts
import { mkdir, open as openFile, readFile, stat } from "node:fs/promises";
import { basename, extname, join as join3, resolve } from "node:path";
var sleep2 = (ms) => new Promise((r) => setTimeout(r, ms));
var LIB = `
  const roster = ${store("roster", "createAgent")};
  const transcript = ${store("transcript", "snapshotsFor")};
  if (!roster || !transcript) throw new Error("Couldn't reach Grok Bot's conversations. Is the app signed in and showing its main window? This app version may also have changed.");
  const errorText = ${PAGE_ERROR};
  const pause = (ms) => new Promise((r) => setTimeout(r, ms));
  const rows = () => roster.snapshots.get().agents.rows.filter((r) => !r.isGroup);
  const rowOf = (id) => roster.snapshots.get().agentsById.get(id);
  const busy = (r) => !!(r && (r.isRunning || r.isRunningTurn || r.isComposingMessage));
  const iso = (ms) => (typeof ms === "number" && ms > 0 ? new Date(ms).toISOString() : null);
  const toBot = (r) => ({ id: r.id, name: r.name, description: r.description || "", hidden: !!r.isHiddenFromSidebar,
    running: busy(r), needsInput: r.awaitingUserResponse != null, unread: r.unreadCount || 0,
    lastActivity: iso(r.lastActivityAt), preview: r.lastMessagePreview ?? null });
  const snap = (id) => transcript.snapshotsFor(id).get();
  const isUser = (e) => (e.kind === "message" && e.role === "user") || e.kind === "user-attachment";
  // Tool-call rows are the Bot's internal steps; the app folds them away too.
  const hidden = (e) => e.kind === "tool-call";
  const urls = (t) => [...new Set((t.match(/https?:\\/\\/[^\\s<>()\\[\\]"']+/g) || []).map((u) => u.replace(/[.,;:!?]+$/, "")))];
  const label = (o) => { for (const k of ["title", "summary", "text", "content", "prompt", "label", "name"]) if (typeof o[k] === "string" && o[k]) return " " + o[k].slice(0, 500); return ""; };
  const toMessage = (e) => {
    const m = e.message;
    let role = "card", text, file = null;
    if (e.kind === "message") { role = e.role === "user" ? "user" : "assistant"; text = e.content || ""; }
    else if (e.kind === "user-attachment") { role = "user"; text = "[file] " + (e.file_name || e.file_path || ""); file = e.file_path; }
    else if (e.kind === "send-message" && m && m.type === "text") { role = "assistant"; text = m.content || ""; }
    else if (e.kind === "send-message" && m && m.type === "attachment") {
      role = "assistant";
      if (typeof m.url === "string" && m.url.startsWith("file://")) { file = decodeURIComponent(m.url.slice(7)); text = "[file] " + (m.file_name || file.split("/").pop()); }
      else text = "[attachment] " + (m.file_name || m.alt || "") + (m.url ? " " + m.url : "");
    }
    else if (e.kind === "send-message" && m && m.type === "widget" && m.widget) {
      const opts = (m.widget.options || []).map((o) => o.label).filter(Boolean);
      text = (m.widget.prompt || "[question]") + (opts.length ? "\\nOptions: " + opts.join(" / ") : "");
    } else text = "[" + (m ? m.type : e.kind) + "]" + label(m || e);
    text = text.trim();
    const out = { key: e.id, role, kind: m ? e.kind + "/" + m.type : e.kind, text, links: urls(text), at: iso(e.timestampMs),
      ...(file ? { file: { name: (m && m.file_name) || e.file_name || file.split("/").pop(), path: file } } : {}) };
    return e.isStreaming ? { ...out, streaming: true } : out;
  };
  // Load a Bot's transcript into the store (the app loads only the ones you open) and keep it live until release().
  const open = async (id) => {
    const release = transcript.observeEntries(id, () => {});
    try {
      if (snap(id).loadState !== "ready") transcript.load(id);
      for (const t0 = Date.now(); snap(id).loadState !== "ready"; await pause(150)) {
        const s = snap(id);
        if (s.failure) throw new Error("Couldn't load the conversation: " + errorText(s.failure));
        if (Date.now() - t0 > 20000) throw new Error("Timed out loading the conversation (" + s.loadState + ").");
      }
    } catch (e) { release(); throw e; }
    return release;
  };
  const indexOf = (entries, key) => entries.findIndex((e) => e.id === key || (e.clientNonce != null && e.clientNonce === key));
  // The CLI's heartbeat keeps long waits alive (without it, the CLI exited and the page cleans up)
  // and drives their clock: the app's window timers are throttled while it's in the background.
  const alive = (name) => !name || Date.now() - ((window.__grokbot || {})[name] || Date.now()) < 45000;
  const onBeat = (name, fn) => { const g = (window.__grokbot = window.__grokbot || {}); g.ticks = g.ticks || {}; g.ticks[name] = fn; return () => { delete g.ticks[name]; delete g[name]; }; };
  const emitter = (name) => (ev) => { try { if (name && typeof window[name] === "function") window[name](JSON.stringify(ev)); } catch {} };
  const listen = (subscribable, fn) => { const u = subscribable.subscribe(fn); return typeof u === "function" ? u : () => {}; };
`;
var page = (args, body) => `async (${args}) => {${LIB}
${body}
}`;
var PAGE_BOTS = page("", "return rows().map(toBot);");
var PAGE_READ = page("id, limit, since", `const release = await open(id);
  try {
    const visible = () => snap(id).entries.filter((e) => !hidden(e));
    if (since) {
      const all = snap(id).entries, i = indexOf(all, since);
      if (i < 0) throw new Error("No message with key " + since + " in this conversation.");
      const after = all.slice(i + 1).filter((e) => !hidden(e)).map(toMessage);
      return limit ? after.slice(-limit) : after;
    }
    for (let n = 0; n < 20 && visible().length < limit && snap(id).hasOlder; n++) await transcript.loadOlder(id);
    return visible().slice(-limit).map(toMessage);
  } finally { release(); }`);
var PAGE_SEND = page("id, prompt, uploads", `const journal = ${store("sendJournal", "sendPrompt")};
  const stager = ${store("desktop", "stageAttachmentFile")};
  if (!journal) throw new Error("Couldn't reach Grok Bot's send queue. This app version may not support it.");
  const release = await open(id);
  try {
    await Promise.resolve(window.desktop?.main?.signalBoxIntent?.({ agentId: id, intent: "composer_focus" })).catch(() => {});
    const attachments = [];
    for (const f of uploads) {
      const bytes = Uint8Array.from(atob(f.data), (c) => c.charCodeAt(0));
      const blob = new Blob([bytes], { type: f.type });
      const staged = stager ? await stager.stageAttachmentFile({ filename: f.name, file: blob }) : await window.desktop.local.stageAttachmentFile(f.name, blob);
      if (!staged || !staged.ok) throw new Error("Grok Bot wouldn't accept " + f.name + ": " + errorText((staged && (staged.error || staged.reason)) || "staging failed"));
      attachments.push({ path: staged.path, name: f.name, size: bytes.length });
    }
    let nonce = null;
    try {
      await journal.sendPrompt({ agentId: id, prompt, attachments, onNonceAssigned: (n) => { nonce = n.nonce; } });
    } catch (e) { throw new Error("Grok Bot didn't send the message: " + errorText(e)); }
    for (let n = 0; n < 50; n++) {
      const entry = snap(id).entries.find((e) => e.clientNonce === nonce);
      if (entry) return entry.clientNonce;
      await pause(100);
    }
    return nonce;
  } finally { release(); }`);
var PAGE_WAIT = page("id, since, timeoutMs, settleMs, beat, sink", `const emit = emitter(sink);
  const release = await open(id);
  const entries0 = snap(id).entries;
  let anchor = since;
  if (anchor && indexOf(entries0, anchor) < 0) { release(); throw new Error("No message with key " + anchor + " in this conversation."); }
  if (!anchor) { const last = [...entries0].reverse().find(isUser); anchor = last ? (last.clientNonce || last.id) : null; }
  return await new Promise((resolve) => {
    const t0 = Date.now(), seen = new Map();
    let lastBusy = 0, finished = false;
    const stops = [];
    const finish = (status) => {
      if (finished) return;
      finished = true;
      stops.forEach((s) => s());
      release();
      resolve({ status, messages: [...seen.values()], elapsedMs: Date.now() - t0 });
    };
    const tick = () => {
      if (finished) return;
      const row = rowOf(id);
      if (!row) return finish("done");
      const all = snap(id).entries, i = anchor ? indexOf(all, anchor) : -1;
      for (const e of i >= 0 ? all.slice(i + 1) : anchor ? [] : all) {
        if (isUser(e) || hidden(e)) continue;
        const m = toMessage(e), prev = seen.get(m.key);
        if (prev && prev.text === m.text && !!prev.streaming === !!m.streaming) continue;
        seen.set(m.key, m);
        if (!m.streaming) emit(m);
      }
      if (row.awaitingUserResponse != null) return finish("needs_input");
      const replies = [...seen.values()];
      if (busy(row) || replies.some((m) => m.streaming)) lastBusy = Date.now();
      // Done once idle for settleMs after replying, or after working without a reply (e.g. stopped).
      else if (replies.length || lastBusy) {
        const idleSince = Math.max(lastBusy, row.lastActivityAt || 0, ...replies.map((m) => Date.parse(m.at || "") || 0));
        if (Date.now() - idleSince >= settleMs) return finish("done");
      }
      if (Date.now() - t0 >= timeoutMs || !alive(beat)) finish("timeout");
    };
    stops.push(listen(roster.snapshots, tick), listen(transcript.snapshotsFor(id), tick), onBeat(beat, tick));
    const iv = setInterval(tick, 1000);
    stops.push(() => clearInterval(iv));
    tick();
  });`);
var PAGE_WATCH = page("only, settleMs, beat, sink", `const emit = emitter(sink);
  const watched = new Map();
  const now = () => new Date().toISOString();
  const track = async (r) => {
    if (watched.has(r.id)) return;
    const w = { name: r.name, seen: new Map(), state: null, lastBusy: 0, release: () => {}, ready: false };
    watched.set(r.id, w);
    try { w.release = await open(r.id); } catch { return; }
    for (const e of snap(r.id).entries) w.seen.set(e.id, toMessage(e).text);
    w.state = r.awaitingUserResponse != null ? "needs_input" : busy(r) ? "working" : "idle";
    w.ready = true;
    stops.push(listen(transcript.snapshotsFor(r.id), tick));
  };
  const stops = [];
  const tick = () => {
    for (const r of rows()) {
      if (only && r.id !== only) continue;
      const w = watched.get(r.id);
      if (!w) { track(r); continue; }
      if (!w.ready) continue;
      w.name = r.name;
      for (const e of snap(r.id).entries) {
        if (isUser(e) || hidden(e)) continue;
        const m = toMessage(e);
        if (m.streaming || w.seen.get(m.key) === m.text) continue;
        w.seen.set(m.key, m.text);
        emit({ type: "message", bot: r.name, ...m });
      }
      let state = r.awaitingUserResponse != null ? "needs_input" : busy(r) ? "working" : null;
      if (state === "working") w.lastBusy = Date.now();
      if (!state) state = w.state === "working" && Date.now() - w.lastBusy < settleMs ? "working" : "idle";
      if (state !== w.state) { w.state = state; emit({ type: state, bot: r.name, at: now() }); }
    }
  };
  stops.push(listen(roster.snapshots, tick), onBeat(beat, tick));
  tick();
  await new Promise((resolve) => {
    const iv = setInterval(() => { if (!alive(beat)) { clearInterval(iv); resolve(); } }, 5000);
  });
  stops.forEach((s) => s());
  for (const w of watched.values()) w.release();`);
var PAGE_STOP = page("id", `const row = rowOf(id);
  if (!busy(row)) return false;
  const sessions = row.runningSessionIds || [];
  try {
    if (!sessions.length) await roster.interruptAgentRun({ agentId: id });
    else await Promise.allSettled(sessions.map((s) => roster.interruptAgentRun({ agentId: id, sessionId: s })));
  } catch (e) { throw new Error("Grok Bot couldn't stop the Bot: " + errorText(e)); }
  return true;`);
var PAGE_DOWNLOAD = page("id, path, maxBytes", `const files = ${store("desktop", "readAttachmentBytes")};
  const slot = ${ACCOUNT_SLOT};
  if (!files || !slot) throw new Error("Couldn't reach Grok Bot's file reader. This app version may not support it.");
  let r;
  try { r = await files.readAttachmentBytes({ path, agentId: id, maxBytes, viewSlot: slot }); }
  catch (e) { throw new Error("Couldn't read " + path + " from the Bot's computer: " + errorText(e)); }
  if (!r || r.kind !== "bytes") throw new Error("Couldn't read " + path + (r && r.kind ? " (" + r.kind + ")" : ""));
  const bytes = r.bytes instanceof Uint8Array ? r.bytes : new Uint8Array(r.bytes);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(bin);`);
async function listBots(cdp) {
  const bots = await cdp.call(PAGE_BOTS);
  if (!bots.length)
    throw new Error("No Bots found. Is Grok Bot signed in and showing its main window?");
  return bots;
}
function matchBot(bots, query) {
  const q = query.trim().toLowerCase();
  const exact = bots.filter((b) => b.id === query.trim() || b.name.toLowerCase() === q);
  if (exact.length === 1)
    return exact[0];
  const partial = bots.filter((b) => b.name.toLowerCase().startsWith(q));
  if (exact.length === 0 && partial.length === 1)
    return partial[0];
  const names = bots.map((b) => b.name).join(", ");
  throw new Error(exact.length + partial.length > 1 ? `"${query}" matches several Bots: ${names}` : `No Bot named "${query}". Bots: ${names}`);
}
async function findBot(cdp, query) {
  return matchBot(await listBots(cdp), query);
}
async function read(cdp, botQuery, opts = {}) {
  const bot = await findBot(cdp, botQuery);
  const limit = opts.limit ?? (opts.since ? 0 : 10);
  const messages = await cdp.call(PAGE_READ, bot.id, limit, opts.since ?? null);
  return { bot: bot.name, messages };
}
var MAX_FILE_BYTES = 25 * 1024 * 1024;
var TYPES = {
  txt: "text/plain",
  md: "text/markdown",
  csv: "text/csv",
  json: "application/json",
  pdf: "application/pdf",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  html: "text/html"
};
async function loadFiles(paths) {
  return Promise.all(paths.map(async (p) => {
    const info = await stat(p).catch(() => null);
    if (!info?.isFile())
      throw new Error(`Not a file: ${p}`);
    if (info.size > MAX_FILE_BYTES)
      throw new Error(`${p} is over 25 MB.`);
    const name = basename(p);
    const type = TYPES[name.split(".").pop()?.toLowerCase() ?? ""] ?? "application/octet-stream";
    return { name, type, data: (await readFile(p)).toString("base64") };
  }));
}
async function send(cdp, botQuery, text, files = []) {
  if (!text.trim() && !files.length)
    throw new Error("Message is empty.");
  const bot = await findBot(cdp, botQuery);
  const key = await cdp.call(PAGE_SEND, bot.id, text.trim(), await loadFiles(files));
  return { bot: bot.name, key };
}
async function withHeartbeat(cdp, fn) {
  const beat = `beat_${process.pid}_${Date.now()}`;
  const name = JSON.stringify(beat);
  const touch = () => cdp.eval(`{ const g = (window.__grokbot = window.__grokbot || {}); g[${name}] = Date.now(); g.ticks?.[${name}]?.(); }`).catch(() => {});
  await touch();
  const iv = setInterval(touch, 1000);
  try {
    return await fn(beat);
  } finally {
    clearInterval(iv);
  }
}
async function wait(cdp, botQuery, opts = {}) {
  const bot = await findBot(cdp, botQuery);
  const sink = opts.onUpdate ? await cdp.bind((p) => opts.onUpdate?.(JSON.parse(p))) : null;
  const r = await withHeartbeat(cdp, (beat) => cdp.call(PAGE_WAIT, bot.id, opts.since ?? null, opts.timeoutMs ?? 1800000, opts.settleMs ?? 8000, beat, sink));
  return { bot: bot.name, ...r };
}
async function ask(cdp, botQuery, text, opts = {}) {
  const t0 = Date.now();
  const sent = await send(cdp, botQuery, text, opts.files);
  const r = await wait(cdp, sent.bot, {
    ...opts,
    since: sent.key,
    timeoutMs: Math.max(1000, (opts.timeoutMs ?? 300000) - (Date.now() - t0))
  });
  return { ...r, key: sent.key, elapsedMs: Date.now() - t0 };
}
async function watch(cdp, botQuery, onEvent, settleMs = 8000) {
  const only = botQuery ? (await findBot(cdp, botQuery)).id : null;
  await cdp.send("Runtime.enable");
  const sink = await cdp.bind((p) => onEvent(JSON.parse(p)));
  await withHeartbeat(cdp, (beat) => cdp.call(PAGE_WATCH, only, settleMs, beat, sink));
}
async function stop(cdp, botQuery) {
  const bot = await findBot(cdp, botQuery);
  return { bot: bot.name, stopped: await cdp.call(PAGE_STOP, bot.id) };
}
var MAX_DOWNLOAD_BYTES = 100 * 1024 * 1024;
async function writeNew(dir, name, data) {
  await mkdir(dir, { recursive: true });
  const ext = extname(name);
  const stem = name.slice(0, name.length - ext.length) || "file";
  for (let n = 0;; n++) {
    const target = join3(dir, n ? `${stem} (${n})${ext}` : name);
    const fh = await openFile(target, "wx").catch((e) => {
      if (e.code === "EEXIST")
        return null;
      throw e;
    });
    if (!fh)
      continue;
    try {
      await fh.writeFile(data);
    } finally {
      await fh.close();
    }
    return target;
  }
}
async function download(cdp, botQuery, keys, outDir = ".") {
  const { bot, messages } = await read(cdp, botQuery, { limit: 1000 });
  const id = (await findBot(cdp, bot)).id;
  const withFiles = messages.filter((m) => m.file);
  const picked = keys.length ? keys.map((k) => {
    const m = messages.find((x) => x.key === k);
    if (!m)
      throw new Error(`No message with key ${k} in ${bot}'s conversation.`);
    if (!m.file)
      throw new Error(`Message ${k} has no file.`);
    return m;
  }) : withFiles.filter((m) => m.role === "assistant").slice(-1);
  if (!picked.length)
    throw new Error(`${bot} hasn't sent any files.`);
  const files = [];
  for (const m of picked) {
    const file = m.file;
    const data = Buffer.from(await cdp.call(PAGE_DOWNLOAD, id, file.path, MAX_DOWNLOAD_BYTES), "base64");
    const savedTo = await writeNew(resolve(outDir), basename(file.name), data);
    files.push({ name: file.name, from: file.path, savedTo, bytes: data.length });
  }
  return { bot, files };
}
async function usage(cdp) {
  const get = () => cdp.call(`async () => { const m = window.desktop?.main; return m?.getCursorUsageSummary ? await m.getCursorUsageSummary() : null; }`);
  const s = await get().catch(async (e) => {
    await sleep2(2000);
    return get().catch(() => {
      throw new Error(`Couldn't read usage from Grok Bot: ${e.message}`);
    });
  });
  if (!s || typeof s.sandUsagePercent !== "number")
    throw new Error("Couldn't read usage. This Grok Bot version may not support it.");
  return {
    percentUsed: Math.round(s.sandUsagePercent * 100) / 100,
    resetsAt: s.sandUsageResetTimestampMs ? new Date(s.sandUsageResetTimestampMs).toISOString() : null,
    plan: s.grokPlanLabel ?? null,
    hasAvailableUsage: s.hasAvailableUsage !== false,
    onDemand: s.onDemand ? { enabled: !!s.onDemandSettings?.enabled, usedCents: s.onDemand.usedCents ?? 0, limitCents: s.onDemand.limitCents ?? null } : null
  };
}
async function status(cdp) {
  const bots = await listBots(cdp);
  return { bots, busy: bots.some((b) => b.running), usage: await usage(cdp).catch(() => null) };
}

// src/mcp.ts
import { createInterface } from "node:readline";

// src/roster.ts
var sleep3 = (ms) => new Promise((r) => setTimeout(r, ms));
var NO_ROSTER = "Couldn't reach Grok Bot's Bot list. This app version may not support managing Bots.";
var PAGE_OP = `async (op, arg) => {
  const roster = ${store("roster", "createAgent")};
  if (!roster) return { error: ${JSON.stringify(NO_ROSTER)} };
  const profile = (r) => ({ id: r.id, name: r.name, description: r.description || "", hidden: !!r.isHiddenFromSidebar, running: !!r.isRunning });
  const message = ${PAGE_ERROR};
  const awake = ${PAGE_AWAKE};
  try {
    if (op === "create") {
      const res = await roster.createAgent({ name: arg.name, description: arg.description, origin: "user", isKickstartRequested: false });
      return { value: profile(res.agent) };
    }
    if (op === "update") {
      await awake(arg.id, () => roster.updateAgent(arg.id, { name: arg.name, description: arg.description }));
      const row = roster.snapshots.get().agentsById.get(arg.id);
      return { value: row ? profile(row) : { id: arg.id, name: arg.name, description: arg.description, hidden: false, running: false } };
    }
    if (op === "delete") {
      const res = await awake(arg.id, () => roster.deleteAgents([arg.id]));
      const refused = (res && res.refusedAgentIds) || [], failed = (res && res.failedAgentIds) || [];
      if (refused.includes(arg.id)) return { error: "Grok Bot refused to delete this Bot. Your main Bot can't be deleted; choose another main Bot in the app first." };
      if (failed.includes(arg.id)) return { error: "Grok Bot couldn't delete this Bot. Try again, or delete it in the app." };
      return { value: true };
    }
    return { error: "Unknown roster operation " + op };
  } catch (e) {
    return { error: message(e) };
  }
}`;
async function op(cdp, name, arg) {
  const r = await cdp.call(PAGE_OP, name, arg ?? null);
  if (r.error !== undefined)
    throw new Error(r.error);
  return r.value;
}
async function createBot(cdp, input) {
  const name = input.name.trim();
  if (!name)
    throw new Error("A Bot needs a name.");
  const profiles = await listBots(cdp).catch(() => []);
  if (profiles.some((p) => p.name.toLowerCase() === name.toLowerCase()))
    throw new Error(`You already have a Bot named "${name}".`);
  const bot = await op(cdp, "create", { name, description: input.description?.trim() ?? "" });
  for (let i = 0;i < 25; i++) {
    if ((await listBots(cdp).catch(() => [])).some((b) => b.id === bot.id))
      break;
    await sleep3(400);
  }
  return bot;
}
async function updateBot(cdp, query, changes) {
  const current = matchBot(await listBots(cdp), query);
  const name = changes.name?.trim() || current.name;
  const description = changes.description?.trim() ?? current.description;
  if (name === current.name && description === current.description) {
    return { id: current.id, name, description, hidden: current.hidden, running: current.running };
  }
  return op(cdp, "update", { id: current.id, name, description });
}
async function deleteBot(cdp, query) {
  const q = query.trim().toLowerCase();
  const matches = (await listBots(cdp)).filter((p) => p.id === query.trim() || p.name.toLowerCase() === q);
  if (matches.length !== 1) {
    throw new Error(matches.length ? `"${query}" matches several Bots. Use the Bot's id.` : `No Bot named exactly "${query}".`);
  }
  const [bot] = matches;
  await op(cdp, "delete", { id: bot.id });
  return { id: bot.id, name: bot.name };
}

// src/routines.ts
var PAGE_ROUTINES = `async (op, id, arg) => {
  const phase = ${BOX_PHASE};
  if (phase !== "settled") return { asleep: phase || "unknown" };
  const routines = ${store("automations", "snapshotsFor")};
  if (!routines) return { error: "Couldn't reach Grok Bot's routines. This app version may not support them." };
  const errorText = ${PAGE_ERROR};
  const iso = (ms) => (typeof ms === "number" && ms > 0 ? new Date(ms).toISOString() : typeof ms === "string" ? ms : null);
  const trigger = (t) => !t ? "" : t.type === "cron" ? "cron " + t.schedule : t.type === "group" ? (t.listeners || []).map(trigger).join(" + ") : t.type;
  const toRoutine = (a) => {
    const runs = Array.isArray(a.runs) ? a.runs : [];
    const last = runs.slice().sort((x, y) => (Date.parse(iso(y.startedAt ?? y.createdAt ?? y.at) || "") || 0) - (Date.parse(iso(x.startedAt ?? x.createdAt ?? x.at) || "") || 0))[0];
    const spec = a.spec || a;
    return { id: a.id, name: spec.name ?? a.name ?? "", prompt: spec.prompt ?? a.prompt ?? "", trigger: trigger(spec.trigger ?? a.trigger),
      enabled: (a.isEnabled ?? spec.isEnabled ?? a.enabled) !== false,
      lastRun: last ? { at: iso(last.startedAt ?? last.createdAt ?? last.at), status: last.status ?? last.state ?? last.outcome ?? null, trigger: last.trigger ?? null } : null };
  };
  routines.connect();
  const snaps = routines.snapshotsFor(id);
  const unsubscribe = snaps.subscribe(() => {});
  const installed = () => { const s = snaps.get() || {}; return s.installed ?? (s.value && s.value.installed) ?? (Array.isArray(s.value) ? s.value : []); };
  try {
    routines.refresh(id);
    for (const t0 = Date.now(); ; await new Promise((r) => setTimeout(r, 200))) {
      const s = snaps.get() || {};
      if (s.status !== "loading" && s.status !== "idle") {
        if (s.status === "failed") throw new Error("Couldn't load routines: " + errorText(s.failure || s.error || "failed"));
        break;
      }
      if (Date.now() - t0 > 20000) throw new Error("Timed out loading routines.");
    }
    // The computer can fall asleep while loading, which also reads as no routines.
    if (${BOX_PHASE} !== "settled") return { asleep: ${BOX_PHASE} || "unknown" };
    if (op === "list") return { value: installed().map(toRoutine) };
    if (op === "run") {
      const target = installed().find((a) => a.id === arg);
      if (!target) return { error: "That routine is gone." };
      await routines.runNow(id, target.id);
      return { value: toRoutine(target) };
    }
    return { error: "Unknown routines operation " + op };
  } catch (e) {
    return { error: errorText(e) };
  } finally {
    unsubscribe();
  }
}`;
function asleepMessage(bot, phase) {
  return `${bot}'s computer is asleep (Grok Bot phase "${phase}"), so Grok Bot can't show its routines right now. It wakes the next time you open Grok Bot. Routine changes still work: they go through the Bot.`;
}
async function pageOp(cdp, op, bot, arg) {
  const r = await cdp.call(PAGE_ROUTINES, op, bot.id, arg ?? null);
  if (r.asleep !== undefined) {
    throw new Error(op === "run" ? `${bot.name}'s computer is asleep, and Bots can't start a routine on demand. It will run on its schedule, or run this again after you next open Grok Bot.` : asleepMessage(bot.name, r.asleep));
  }
  if (r.error !== undefined)
    throw new Error(r.error);
  return r.value;
}
async function listRoutines(cdp, botQuery) {
  const bot = await findBot(cdp, botQuery);
  return { bot: bot.name, routines: await pageOp(cdp, "list", bot) };
}
function matchRoutine(routines, query) {
  const q = query.trim().toLowerCase();
  const hits = routines.filter((r) => r.id === query.trim() || r.name.toLowerCase() === q);
  if (hits.length === 1)
    return hits[0];
  const partial = hits.length ? [] : routines.filter((r) => r.name.toLowerCase().startsWith(q));
  if (partial.length === 1)
    return partial[0];
  const names = routines.map((r) => `${r.name} (${r.id})`).join(", ") || "none";
  throw new Error(hits.length + partial.length > 1 ? `"${query}" matches several routines. Use the id: ${names}` : `No routine "${query}". Routines: ${names}`);
}
async function runRoutine(cdp, botQuery, routineQuery) {
  const bot = await findBot(cdp, botQuery);
  const target = matchRoutine(await pageOp(cdp, "list", bot), routineQuery);
  return { bot: bot.name, routine: await pageOp(cdp, "run", bot, target.id) };
}
var RESULT_TAG = "GROKBOT_RESULT";
function instruction(change, target) {
  const q = (s) => JSON.stringify(s);
  const match = (s) => `the routine whose id or name is exactly ${q(s)} (name match ignores case). If no routine or more than one matches, change nothing and say so`;
  if (change === "add") {
    const s = target;
    return [
      "Create a routine with these exact settings:",
      `- Name: ${q(s.name)}`,
      `- Schedule (cron): ${q(s.schedule)}`,
      `- State: ${s.enabled === false ? "paused" : "active"}`,
      `- Prompt, used word for word: ${q(s.prompt)}`
    ].join(`
`);
  }
  const verb = { enable: "Resume (turn on)", disable: "Pause (turn off)", remove: "Delete" }[change];
  return `${verb} ${match(target)}.`;
}
function parseResult(messages) {
  const text = messages.filter((m) => m.role === "assistant" && m.text).map((m) => m.text).join(`
`);
  let result = null;
  const lines = text.split(`
`);
  for (const line of lines) {
    const at = line.indexOf(RESULT_TAG);
    if (at < 0)
      continue;
    try {
      const v = JSON.parse(line.slice(at + RESULT_TAG.length).trim().replace(/^`+|`+$/g, ""));
      if (v && typeof v === "object")
        result = v;
    } catch {}
  }
  return {
    result,
    reply: lines.filter((l) => !l.includes(RESULT_TAG)).join(`
`).trim()
  };
}
async function changeRoutine(cdp, botQuery, change, target, opts = {}) {
  if (change === "add") {
    const s = target;
    const spec = { ...s, name: s.name.trim(), prompt: s.prompt.trim(), schedule: s.schedule.trim() };
    if (!spec.name || !spec.prompt || !spec.schedule)
      throw new Error("A routine needs a name, a prompt and a schedule.");
    if (spec.schedule.split(/\s+/).length !== 5)
      throw new Error(`"${spec.schedule}" isn't a 5-field cron schedule, e.g. "0 9 * * 1-5".`);
    target = spec;
  } else if (!target.trim()) {
    throw new Error("Which routine? Give its name or id.");
  }
  const message = [
    "Request from grokbot, the command-line tool the user runs on their Mac. Use your routine tools and change nothing else.",
    "",
    instruction(change, target),
    "",
    `When you're done, end your reply with exactly one line: ${RESULT_TAG} followed by JSON, either {"ok":true,"routine":{"id":"…","name":"…","schedule":"…","enabled":true}} or {"ok":false,"error":"what went wrong"}.`
  ].join(`
`);
  const r = await ask(cdp, botQuery, message, { timeoutMs: 300000, ...opts });
  const { result, reply } = parseResult(r.messages);
  const routine = result && typeof result.routine === "object" ? result.routine : null;
  const ok = r.status === "done" && result?.ok === true;
  const error = ok ? null : typeof result?.error === "string" ? result.error : r.status === "needs_input" ? `${r.bot} is waiting for you to approve the change in Grok Bot.` : r.status === "timeout" ? `${r.bot} hasn't finished yet. Run \`grokbot wait ${r.bot}\` to see its reply.` : `${r.bot} didn't confirm the change. Check its reply.`;
  return { bot: r.bot, status: r.status, ok, routine, error, reply, key: r.key };
}

// src/version.ts
var VERSION = "0.1.0";

// src/mcp.ts
var TOOLS = [
  {
    name: "grokbot_list_bots",
    description: "List the Grok Bots in the user's Grok Bot desktop app: name, description, id, and whether each is working, needs the user's input, or has unread messages.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false }
  },
  {
    name: "grokbot_ask",
    description: "Send a message to a Grok Bot and wait for its reply. Bots run on a cloud computer with a browser and can research the web and X, use connected apps, and do multi-step work. Returns the Bot's reply messages and the sent message's key. Status 'timeout' means it's still working: call grokbot_wait with since=key. Status 'needs_input' means the Bot is waiting on the user in the app.",
    inputSchema: {
      type: "object",
      properties: {
        bot: { type: "string", description: "Bot name (e.g. 'Chief') or id" },
        message: { type: "string", description: "The message to send, written like a request to a teammate" },
        files: { type: "array", items: { type: "string" }, description: "Optional absolute paths of local files to attach (25 MB each)" },
        timeout_seconds: { type: "number", description: "Max seconds to wait for replies (default 300, max 1800)" },
        settle_seconds: { type: "number", description: "Idle seconds before the reply counts as finished (default 8)" }
      },
      required: ["bot", "message"],
      additionalProperties: false
    }
  },
  {
    name: "grokbot_send",
    description: "Send a message to a Grok Bot without waiting. Returns the message key; pass it to grokbot_wait or grokbot_read as 'since' to collect the reply.",
    inputSchema: {
      type: "object",
      properties: {
        bot: { type: "string" },
        message: { type: "string" },
        files: { type: "array", items: { type: "string" }, description: "Optional absolute paths of local files to attach" }
      },
      required: ["bot", "message"],
      additionalProperties: false
    }
  },
  {
    name: "grokbot_wait",
    description: "Wait for a Grok Bot to finish replying (to the message at 'since', or the user's latest message) and return its replies. Event-driven, no polling. Returns status 'done', 'timeout' (still working) or 'needs_input' (waiting on the user in the app).",
    inputSchema: {
      type: "object",
      properties: {
        bot: { type: "string" },
        since: { type: "string", description: "Message key from grokbot_send or grokbot_ask" },
        timeout_seconds: { type: "number", description: "Max seconds to wait (default 600, max 3600)" },
        settle_seconds: { type: "number", description: "Idle seconds before the reply counts as finished (default 8)" }
      },
      required: ["bot"],
      additionalProperties: false
    }
  },
  {
    name: "grokbot_stop",
    description: "Interrupt what a Grok Bot is doing, like the app's Stop button. Use when the user asks, or a task is clearly running away.",
    inputSchema: { type: "object", properties: { bot: { type: "string" } }, required: ["bot"], additionalProperties: false }
  },
  {
    name: "grokbot_download",
    description: "Save files from a Grok Bot conversation to a local folder: the messages with these keys (from grokbot_read; file messages have a 'file' field), or by default the newest file the Bot sent. Never overwrites existing files. Returns the saved paths.",
    inputSchema: {
      type: "object",
      properties: {
        bot: { type: "string" },
        keys: { type: "array", items: { type: "string" }, description: "Message keys of file messages" },
        out_dir: { type: "string", description: "Absolute folder to save into (default: the server's working folder)" }
      },
      required: ["bot"],
      additionalProperties: false
    }
  },
  {
    name: "grokbot_routines",
    description: "Manage a Grok Bot's routines (prompts it runs on a schedule). 'add', 'enable', 'disable' and 'remove' ask the Bot to make the change with its own tools, so they work while Grok Bot is in the background; each is one short Bot turn and returns ok, the routine, the Bot's reply and its status ('needs_input' means the user must approve the change in Grok Bot). 'list' and 'run' read the app directly and fail with an 'asleep' error while Grok Bot has put the Bot's computer to sleep; don't retry those in a loop. 'add' needs name, schedule (5-field cron) and prompt; the others need routine (name or id; remove needs the exact name or id and confirm repeating it). Routines use the user's Grok Bot usage, so only change them when the user asked.",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["list", "add", "run", "enable", "disable", "remove"] },
        bot: { type: "string" },
        routine: { type: "string", description: "Routine name or id (run/enable/disable/remove)" },
        confirm: { type: "string", description: "remove: repeat the routine value" },
        name: { type: "string", description: "add: routine name" },
        schedule: { type: "string", description: "add: cron schedule, e.g. '0 9 * * 1-5'" },
        prompt: { type: "string", description: "add: what the Bot does each run" },
        enabled: { type: "boolean", description: "add: start turned on (default true)" },
        timeout_seconds: { type: "number", description: "add/enable/disable/remove: max seconds to wait for the Bot (default 300)" }
      },
      required: ["action", "bot"],
      additionalProperties: false
    }
  },
  {
    name: "grokbot_create_bot",
    description: "Create a new Grok Bot. It starts working when it gets its first message (use grokbot_ask). Each Bot uses the user's Grok Bot usage, so only create one when the user asked for it.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Name shown in the sidebar" },
        description: { type: "string", description: "Optional: what the Bot is for" }
      },
      required: ["name"],
      additionalProperties: false
    }
  },
  {
    name: "grokbot_update_bot",
    description: "Rename a Grok Bot or change its description. Omitted fields stay the same.",
    inputSchema: {
      type: "object",
      properties: {
        bot: { type: "string", description: "Current Bot name or id" },
        name: { type: "string", description: "New name" },
        description: { type: "string", description: "New description" }
      },
      required: ["bot"],
      additionalProperties: false
    }
  },
  {
    name: "grokbot_delete_bot",
    description: "Permanently delete a Grok Bot and its conversation. Only use when the user explicitly asked to delete this Bot. 'bot' must be the exact name or id, and 'confirm' must repeat it.",
    inputSchema: {
      type: "object",
      properties: {
        bot: { type: "string", description: "Exact Bot name or id" },
        confirm: { type: "string", description: "Repeat the same value as 'bot' to confirm" }
      },
      required: ["bot", "confirm"],
      additionalProperties: false
    }
  },
  {
    name: "grokbot_usage",
    description: "Get the user's Grok Bot weekly usage limit: percent used, when it resets, plan, and on-demand spend. Check it before handing a Bot long or heavy work.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false }
  },
  {
    name: "grokbot_read",
    description: "Read messages in a Grok Bot conversation without switching the app's view: the most recent ones, or everything after a message key.",
    inputSchema: {
      type: "object",
      properties: {
        bot: { type: "string" },
        limit: { type: "number", description: "Max messages (default 10)" },
        since: { type: "string", description: "Only messages after this key" }
      },
      required: ["bot"],
      additionalProperties: false
    }
  }
];
var launching = null;
async function withApp(fn) {
  launching ??= launch().finally(() => {
    launching = null;
  });
  await launching;
  const cdp = await CDP.connect();
  try {
    return await fn(cdp);
  } finally {
    cdp.close();
  }
}
async function callTool(name, args) {
  const str = (k) => {
    const v = args[k];
    if (typeof v !== "string" || !v.trim())
      throw new Error(`"${k}" is required`);
    return v;
  };
  const opt = (k) => typeof args[k] === "string" ? args[k] : undefined;
  const files = Array.isArray(args.files) ? args.files.map(String) : [];
  const seconds = (k, def, min, max) => Math.min(Math.max(Number(args[k] ?? def) || def, min), max) * 1000;
  switch (name) {
    case "grokbot_list_bots":
      return withApp((c) => listBots(c));
    case "grokbot_ask":
      return withApp((c) => ask(c, str("bot"), opt("message") ?? "", {
        files,
        timeoutMs: seconds("timeout_seconds", 300, 10, 1800),
        settleMs: seconds("settle_seconds", 8, 2, 120)
      }));
    case "grokbot_send":
      return withApp((c) => send(c, str("bot"), opt("message") ?? "", files));
    case "grokbot_wait":
      return withApp((c) => wait(c, str("bot"), {
        since: opt("since"),
        timeoutMs: seconds("timeout_seconds", 600, 10, 3600),
        settleMs: seconds("settle_seconds", 8, 2, 120)
      }));
    case "grokbot_download": {
      const keys = Array.isArray(args.keys) ? args.keys.map(String) : [];
      return withApp((c) => download(c, str("bot"), keys, opt("out_dir")));
    }
    case "grokbot_routines": {
      const action = str("action");
      if (action === "list")
        return withApp((c) => listRoutines(c, str("bot")));
      if (action === "run")
        return withApp((c) => runRoutine(c, str("bot"), str("routine")));
      const timeoutSeconds = Number(args.timeout_seconds);
      const timing = { timeoutMs: (Number.isFinite(timeoutSeconds) && timeoutSeconds > 0 ? timeoutSeconds : 300) * 1000 };
      if (action === "add") {
        const spec = { name: str("name"), schedule: str("schedule"), prompt: str("prompt"), enabled: args.enabled !== false };
        return withApp((c) => changeRoutine(c, str("bot"), "add", spec, timing));
      }
      if (!["enable", "disable", "remove"].includes(action))
        throw new Error(`Unknown action "${action}".`);
      if (action === "remove" && str("confirm") !== str("routine"))
        throw new Error('"confirm" must repeat the "routine" value exactly.');
      return withApp((c) => changeRoutine(c, str("bot"), action, str("routine"), timing));
    }
    case "grokbot_stop":
      return withApp((c) => stop(c, str("bot")));
    case "grokbot_create_bot":
      return withApp((c) => createBot(c, { name: str("name"), description: opt("description") }));
    case "grokbot_update_bot": {
      const name = opt("name");
      const description = opt("description");
      if (name === undefined && description === undefined)
        throw new Error('Pass "name" or "description" to change.');
      return withApp((c) => updateBot(c, str("bot"), { name, description }));
    }
    case "grokbot_delete_bot":
      if (str("confirm") !== str("bot"))
        throw new Error('"confirm" must repeat the "bot" value exactly.');
      return withApp((c) => deleteBot(c, str("bot")));
    case "grokbot_usage":
      return withApp((c) => usage(c));
    case "grokbot_read":
      return withApp((c) => read(c, str("bot"), { limit: args.limit === undefined ? undefined : Number(args.limit) || 10, since: opt("since") }));
    default:
      throw new Error(`Unknown tool ${name}`);
  }
}
function serveMcp() {
  const write = (msg) => process.stdout.write(`${JSON.stringify(msg)}
`);
  const rl = createInterface({ input: process.stdin });
  rl.on("line", async (line) => {
    if (!line.trim())
      return;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      write({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
      return;
    }
    const { id, method, params } = msg;
    if (id === undefined)
      return;
    const reply = (result) => write({ jsonrpc: "2.0", id, result });
    try {
      switch (method) {
        case "initialize":
          return reply({
            protocolVersion: params?.protocolVersion ?? "2025-06-18",
            capabilities: { tools: {} },
            serverInfo: { name: "grokbot-bridge", version: VERSION }
          });
        case "ping":
          return reply({});
        case "tools/list":
          return reply({ tools: TOOLS });
        case "tools/call": {
          try {
            const out = await callTool(params?.name ?? "", params?.arguments ?? {});
            return reply({ content: [{ type: "text", text: JSON.stringify(out, null, 2) }] });
          } catch (e) {
            return reply({ content: [{ type: "text", text: String(e.message ?? e) }], isError: true });
          }
        }
        default:
          write({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } });
      }
    } catch (e) {
      write({ jsonrpc: "2.0", id, error: { code: -32603, message: String(e.message ?? e) } });
    }
  });
}

// src/service.ts
import { spawn as spawn2 } from "node:child_process";
import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { dirname, join as join4 } from "node:path";
var SERVICE_CONFLICT_EXIT = 2;
async function runService() {
  const path = serviceSocketPath();
  const conflict = await serviceAvailable() ? `The grokbot service is already running (${path}).` : await isRunning() ? "Grok Bot is already open without the service. Quit it, then start the service." : null;
  if (conflict) {
    console.error(`grokbot: ${conflict}`);
    process.exitCode = SERVICE_CONFLICT_EXIT;
    return;
  }
  mkdirSync(dirname(path), { recursive: true, mode: 448 });
  chmodSync(dirname(path), 448);
  rmSync(path, { force: true });
  const found = findApp();
  const mac = process.platform === "darwin";
  const output = mac ? "ignore" : "inherit";
  const bin = mac && found.endsWith(".app") ? join4(found, "Contents/MacOS/Grok Bot") : found;
  const app = spawn2(bin, ["--remote-debugging-pipe"], { stdio: ["ignore", output, output, "pipe", "pipe"] });
  const toApp = app.stdio[3];
  toApp.on("error", () => {});
  const mux = new PipeMux((text) => toApp.write(`${text}\x00`));
  onFrames(app.stdio[4], (text) => mux.fromBrowser(text));
  const clients = new Set;
  const server = createServer((sock) => {
    clients.add(sock);
    const client = mux.addClient((text) => sock.write(`${text}\x00`));
    onFrames(sock, (text) => mux.fromClient(client, text));
    sock.on("close", () => {
      clients.delete(sock);
      mux.removeClient(client);
    });
    sock.on("error", () => sock.destroy());
  });
  await new Promise((resolve) => server.listen(path, resolve));
  chmodSync(path, 384);
  console.error(`[grokbot] Service ready on ${path}.`);
  const stopApp = () => app.kill("SIGTERM");
  process.once("SIGTERM", stopApp);
  process.once("SIGINT", stopApp);
  const code = await new Promise((resolve) => app.once("exit", (c, signal) => resolve(c ?? signal ?? "unknown")));
  console.error(`[grokbot] Grok Bot exited (${code}); stopping the service.`);
  server.close();
  for (const sock of clients)
    sock.destroy();
  rmSync(path, { force: true });
}
async function openApp(args) {
  if (!await serviceAvailable() && !await isRunning()) {
    await startService();
    if (!args.length)
      return;
  }
  const [cmd, cmdArgs] = process.platform === "darwin" ? ["open", ["-a", findApp(), ...args]] : [findApp(), args];
  spawn2(cmd, cmdArgs, { detached: true, stdio: "ignore" }).unref();
}
function stableNodePath(path) {
  return path.replace(/\/Cellar\/([^/]+)\/[^/]+\//, "/opt/$1/");
}
function systemdUnit(cliPath) {
  const env = process.env.GROKBOT_APP ? `Environment=${JSON.stringify(`GROKBOT_APP=${process.env.GROKBOT_APP}`)}
` : "";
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
function launchdPlist(cliPath) {
  const str = (v) => `<string>${v.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")}</string>`;
  const env = process.env.GROKBOT_APP ? `  <key>EnvironmentVariables</key>
  <dict><key>GROKBOT_APP</key>${str(process.env.GROKBOT_APP)}</dict>
` : "";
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
function installService(cliPath) {
  const mac = process.platform === "darwin";
  if (!mac && process.platform !== "linux")
    throw new Error("grokbot service works on macOS and Linux only.");
  const path = serviceUnitPath();
  mkdirSync(dirname(path), { recursive: true });
  if (mac)
    mkdirSync(dirname(SERVICE_LOG), { recursive: true, mode: 448 });
  writeFileSync(path, mac ? launchdPlist(cliPath) : systemdUnit(cliPath));
  return path;
}

// src/cli.ts
var USAGE = `grokbot ${VERSION} — talk to your Grok Bots from the terminal or any agent

Usage:
  grokbot ask <bot> <message...>    Send a message and wait for the reply
  grokbot send <bot> <message...>   Send without waiting; prints the message key
  grokbot wait <bot>                Wait for the Bot to finish replying to your latest message
  grokbot read <bot>                Show recent messages in a conversation
  grokbot watch [bot]               Stream new replies and working/idle changes as JSON lines
  grokbot stop <bot>                Interrupt what the Bot is doing (like the Stop button)
  grokbot download <bot> [key...]   Save files from the conversation (default: the newest one the Bot sent)
  grokbot routines <bot>            List the Bot's routines (needs its computer awake)
  grokbot routines add <bot> --name <n> --schedule "<cron>" --prompt <text>   Ask the Bot to add a scheduled routine
  grokbot routines enable|disable <bot> <routine>   Ask the Bot to turn a routine on or off
  grokbot routines remove <bot> <routine> --yes   Ask the Bot to delete a routine (exact name or id)
  grokbot routines run <bot> <routine>   Run a routine now (needs its computer awake)
  grokbot bots                      List your Bots and what each is doing
  grokbot create <name>             Create a Bot (--description <text>)
  grokbot update <bot>              Rename a Bot or change its description (--name, --description)
  grokbot delete <bot> --yes        Permanently delete a Bot (exact name or id)
  grokbot usage                     Show your weekly usage limit
  grokbot status                    Check the connection
  grokbot launch                    (Re)start Grok Bot with the local debug port
  grokbot restore                   Restart Grok Bot normally (closes the port)
  grokbot mcp                       Run as an MCP server over stdio
  grokbot service                   Run Grok Bot with a private debug pipe instead of a port (started by launchd or systemd)
  grokbot service install           Set up the service (macOS and Linux)
  grokbot open [url]                Open Grok Bot through the service

Options:
  --file <path>     ask/send: attach a file (repeat for several, 25 MB each)
  --timeout <sec>   ask/wait/routine changes: max seconds to wait (ask and routines 300, wait 1800)
  --settle <sec>    ask/wait/watch: idle seconds before a reply counts as finished (default 8)
  --since <key>     wait/read: messages after this message key (from send/ask/read --json)
  --limit <n>       read: number of messages (default 10)
  --out <dir>       download: where to save (default: current folder; never overwrites)
  --schedule <cron> routines add: 5-field cron schedule, e.g. "0 9 * * 1-5"
  --prompt <text>   routines add: what the Bot does each run ("-" reads stdin)
  --disabled        routines add: create it turned off
  --name <text>     update: new name
  --description <t> create/update: what the Bot is for
  --yes             delete, routines remove: confirm
  --json            Machine-readable output
  --quiet           ask/wait: don't stream progress to stderr
  -v, --version     Print version
  -h, --help        Show this help

Use "-" as the message to read it from stdin.
Exit codes for ask/wait and routine changes: 0 finished, 2 still working at the timeout, 3 the Bot needs your input in the app.
Routine changes are made by the Bot itself, so they work while Grok Bot is in the background; each is one short Bot turn.
Env: GROKBOT_CDP_PORT (default 9333), GROKBOT_APP (path to the app)`;
function parse(argv) {
  const flags = {};
  const files = [];
  const rest = [];
  for (let i = 0;i < argv.length; i++) {
    const a = argv[i];
    if (a === "--json" || a === "--quiet" || a === "--yes" || a === "--disabled")
      flags[a.slice(2)] = true;
    else if (a === "--file")
      files.push(argv[++i] ?? "");
    else if (["--timeout", "--limit", "--settle", "--since", "--name", "--description", "--out", "--schedule", "--prompt"].includes(a))
      flags[a.slice(2)] = argv[++i] ?? "";
    else if (a === "-h" || a === "--help")
      flags.help = true;
    else if (a === "-v" || a === "--version")
      flags.version = true;
    else
      rest.push(a);
  }
  return { flags, files, cmd: rest[0], args: rest.slice(1) };
}
async function readMessage(parts) {
  if (parts.length === 1 && parts[0] === "-") {
    const chunks = [];
    for await (const c of process.stdin)
      chunks.push(c);
    return Buffer.concat(chunks).toString("utf8").trim();
  }
  return parts.join(" ").trim();
}
var str = (v) => typeof v === "string" ? v : undefined;
function positiveNumber(v, name, fallback) {
  if (v === undefined)
    return fallback;
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0)
    throw new Error(`--${name} must be a positive number`);
  return n;
}
function formatUsage(u) {
  const parts = [`Weekly usage: ${u.percentUsed}% used`];
  if (u.resetsAt) {
    const days = Math.max(0, Math.round((Date.parse(u.resetsAt) - Date.now()) / 86400000));
    parts.push(`resets ${new Date(u.resetsAt).toLocaleString()} (${days === 0 ? "within a day" : `in ${days} day${days === 1 ? "" : "s"}`})`);
  }
  if (u.plan)
    parts.push(`plan: ${u.plan}`);
  if (!u.hasAvailableUsage)
    parts.push("limit reached");
  if (u.onDemand?.enabled) {
    const limit = u.onDemand.limitCents == null ? "no limit" : `$${(u.onDemand.limitCents / 100).toFixed(2)} limit`;
    parts.push(`on-demand: $${(u.onDemand.usedCents / 100).toFixed(2)} spent, ${limit}`);
  }
  return parts.join(" · ");
}
var progress = (m) => console.error(`[grokbot] ${m.role === "card" ? "card" : "reply"}: ${m.text.slice(0, 100).replace(/\s+/g, " ")}`);
function printReplies(r, json, extra = {}) {
  if (json)
    console.log(JSON.stringify({ ...r, ...extra }, null, 2));
  else {
    const body = r.messages.map((m) => m.role === "card" ? `[card] ${m.text}` : m.text).join(`

`);
    const tail = r.status === "timeout" ? `

[grokbot] ${r.bot} hasn't finished after ${Math.round(r.elapsedMs / 1000)}s. Run \`grokbot wait ${r.bot}\` to keep waiting.` : r.status === "needs_input" ? `

[grokbot] ${r.bot} is waiting for you in the Grok Bot app (an approval or question). Answer it there.` : "";
    console.log((body || (r.status === "done" ? "(The Bot finished without replying.)" : "(no reply yet)")) + tail);
  }
  if (r.status !== "done")
    process.exitCode = r.status === "needs_input" ? 3 : 2;
}
function formatRoutine(r) {
  const last = r.lastRun?.at ? ` · last run ${new Date(r.lastRun.at).toLocaleString()}${r.lastRun.status ? ` (${r.lastRun.status})` : ""}` : "";
  return `${r.name}  (${r.id})  [${r.enabled ? "on" : "off"}] ${r.trigger}${last}
    ${r.prompt.replace(/\s+/g, " ").slice(0, 200)}`;
}
function printChange(r, done, json) {
  if (json)
    console.log(JSON.stringify(r, null, 2));
  else if (r.ok) {
    const x = r.routine;
    const what = x?.name ? `${x.name}${x.id ? ` (${x.id})` : ""}${x.schedule ? ` cron ${x.schedule}` : ""}${x.enabled === undefined ? "" : x.enabled ? " [on]" : " [off]"}` : "the routine";
    console.log(`${done} ${what} for ${r.bot}.`);
  } else
    console.log(`${r.reply ? `${r.reply}

` : ""}[grokbot] ${r.error}`);
  if (!r.ok)
    process.exitCode = r.status === "needs_input" ? 3 : r.status === "timeout" ? 2 : 1;
}
async function withApp2(fn) {
  const { restarted, service } = await launch();
  if (restarted)
    console.error(service ? "[grokbot] Started Grok Bot through the grokbot service." : "[grokbot] Restarted Grok Bot with the local debug port.");
  const cdp = await CDP.connect();
  try {
    return await fn(cdp);
  } finally {
    cdp.close();
  }
}
async function main() {
  const { flags, files, cmd, args } = parse(process.argv.slice(2));
  if (flags.version)
    return console.log(VERSION);
  if (flags.help || !cmd)
    return console.log(USAGE);
  const out = (v, text) => console.log(flags.json ? JSON.stringify(v, null, 2) : text());
  switch (cmd) {
    case "mcp":
      return serveMcp();
    case "service": {
      if (args[0] !== "install")
        return runService();
      const unit = installService(process.argv[1]);
      return out({ unit }, () => process.platform === "darwin" ? `Wrote ${unit}. Start it with:
  grokbot open` : `Wrote ${unit}. Start it with:
  systemctl --user daemon-reload && systemctl --user enable --now ${SERVICE_UNIT}`);
    }
    case "open":
      return openApp(args);
    case "launch": {
      const r = await launch();
      return out(r, () => r.service ? r.restarted ? "Started Grok Bot through the grokbot service." : "Already connected through the grokbot service." : r.restarted ? `Grok Bot restarted with debug port ${r.port} (127.0.0.1 only).` : `Already connected on port ${r.port}.`);
    }
    case "restore":
      await restore();
      return out({ ok: true }, () => "Grok Bot restarted normally. The debug port is closed.");
    case "status": {
      const port = cdpPort();
      const service = await serviceAvailable();
      const via = service ? "through the grokbot service" : `on port ${port}`;
      if (!service && !await listTargets(port))
        return out({ connected: false, port }, () => `Not connected (port ${port}). Run: grokbot launch`);
      const cdp = await CDP.connect();
      try {
        const s = await status(cdp);
        return out({ connected: true, port, service, ...s }, () => `Connected ${via}. ${s.bots.length} Bot(s): ${s.bots.map((b) => b.name).join(", ")}${s.busy ? " · a Bot is working" : ""}${s.usage ? `
${formatUsage(s.usage)}` : ""}`);
      } finally {
        cdp.close();
      }
    }
    case "bots": {
      const bots = await withApp2(listBots);
      return out(bots, () => bots.map((b) => {
        const state = [
          b.needsInput ? "needs your input" : b.running ? "working" : "idle",
          b.unread ? `${b.unread} unread` : "",
          b.hidden ? "hidden" : ""
        ];
        return `${b.name}${b.description ? ` — ${b.description}` : ""}  (${b.id})  [${state.filter(Boolean).join(", ")}]`;
      }).join(`
`));
    }
    case "usage": {
      const u = await withApp2(usage);
      return out(u, () => formatUsage(u));
    }
    case "create": {
      const name = args.join(" ").trim();
      if (!name)
        throw new Error("Usage: grokbot create <name> [--description <text>]");
      const b = await withApp2((c) => createBot(c, { name, description: str(flags.description) }));
      return out(b, () => `Created ${b.name} (${b.id}). It starts working when you send it a message.`);
    }
    case "update": {
      const bot = args.join(" ").trim();
      const name = str(flags.name);
      const description = str(flags.description);
      if (!bot || name === undefined && description === undefined) {
        throw new Error("Usage: grokbot update <bot> [--name <new name>] [--description <text>]");
      }
      const b = await withApp2((c) => updateBot(c, bot, { name, description }));
      return out(b, () => `Updated ${b.name}${b.description ? ` — ${b.description}` : ""}`);
    }
    case "delete": {
      const bot = args.join(" ").trim();
      if (!bot)
        throw new Error("Usage: grokbot delete <bot> --yes");
      if (!flags.yes)
        throw new Error(`This permanently deletes "${bot}" and its conversation. Run again with --yes to confirm.`);
      const b = await withApp2((c) => deleteBot(c, bot));
      return out(b, () => `Deleted ${b.name}.`);
    }
    case "read": {
      const bot = args.join(" ").trim();
      if (!bot)
        throw new Error("Usage: grokbot read <bot> [--limit <n>] [--since <key>]");
      const since = str(flags.since);
      const limit = flags.limit === undefined ? undefined : positiveNumber(flags.limit, "limit", 10);
      const r = await withApp2((c) => read(c, bot, { limit, since }));
      return out(r, () => r.messages.map((m) => `[${m.role === "user" ? "you" : m.role === "card" ? "card" : r.bot}] ${m.text}`).join(`

`));
    }
    case "send": {
      const [bot, ...rest] = args;
      const msg = await readMessage(rest);
      if (!bot || !msg && !files.length)
        throw new Error("Usage: grokbot send <bot> <message...> [--file <path>]");
      const r = await withApp2((c) => send(c, bot, msg, files));
      return out(r, () => `Sent to ${r.bot} (key ${r.key}). Run \`grokbot wait ${r.bot}\` for the reply.`);
    }
    case "wait": {
      const bot = args.join(" ").trim();
      if (!bot)
        throw new Error("Usage: grokbot wait <bot> [--since <key>] [--timeout <sec>]");
      const r = await withApp2((c) => wait(c, bot, {
        since: str(flags.since),
        timeoutMs: positiveNumber(flags.timeout, "timeout", 1800) * 1000,
        settleMs: positiveNumber(flags.settle, "settle", 8) * 1000,
        onUpdate: flags.quiet ? undefined : progress
      }));
      return printReplies(r, !!flags.json);
    }
    case "watch": {
      const bot = args.join(" ").trim() || null;
      const line = (e) => console.log(flags.json || e.type !== "message" ? JSON.stringify(e) : `[${e.bot}] ${e.role === "card" ? "[card] " : ""}${e.text}`);
      await withApp2((c) => {
        console.error(`[grokbot] Watching ${bot ?? "all Bots"}. Press Ctrl-C to stop.`);
        return watch(c, bot, line, positiveNumber(flags.settle, "settle", 8) * 1000);
      });
      return;
    }
    case "download": {
      const [bot, ...keys] = args;
      if (!bot)
        throw new Error("Usage: grokbot download <bot> [message key...] [--out <dir>]");
      const r = await withApp2((c) => download(c, bot, keys, str(flags.out)));
      return out(r, () => r.files.map((f) => `Saved ${f.name} (${f.bytes} bytes) to ${f.savedTo}`).join(`
`));
    }
    case "routines": {
      const actions = ["add", "run", "enable", "disable", "remove"];
      const action = actions.includes(args[0]) ? args[0] : "list";
      const [bot, ...rest] = action === "list" ? args : args.slice(1);
      if (!bot)
        throw new Error("Usage: grokbot routines <bot> | routines add|run|enable|disable|remove <bot> ...");
      if (action === "list") {
        const r = await withApp2((c) => listRoutines(c, bot));
        return out(r, () => r.routines.length ? r.routines.map(formatRoutine).join(`
`) : `${r.bot} has no routines.`);
      }
      const timing = {
        timeoutMs: positiveNumber(flags.timeout, "timeout", 300) * 1000,
        settleMs: positiveNumber(flags.settle, "settle", 8) * 1000,
        onUpdate: flags.quiet ? undefined : progress
      };
      if (action === "add") {
        const name = str(flags.name);
        const schedule = str(flags.schedule);
        const prompt = str(flags.prompt) === "-" ? await readMessage(["-"]) : str(flags.prompt);
        if (!name || !schedule || !prompt)
          throw new Error('Usage: grokbot routines add <bot> --name <name> --schedule "<cron>" --prompt <text> [--disabled]');
        const r = await withApp2((c) => changeRoutine(c, bot, "add", { name, schedule, prompt, enabled: !flags.disabled }, timing));
        return printChange(r, "Added", !!flags.json);
      }
      const routine = rest.join(" ").trim();
      if (!routine)
        throw new Error(`Usage: grokbot routines ${action} <bot> <routine>${action === "remove" ? " --yes" : ""}`);
      if (action === "remove" && !flags.yes)
        throw new Error(`This permanently deletes the routine "${routine}". Run again with --yes to confirm.`);
      if (action === "run") {
        const r = await withApp2((c) => runRoutine(c, bot, routine));
        return out(r, () => `Started ${r.routine.name} for ${r.bot}. Run \`grokbot wait ${r.bot}\` for the result.`);
      }
      const r = await withApp2((c) => changeRoutine(c, bot, action, routine, timing));
      return printChange(r, { enable: "Turned on", disable: "Turned off", remove: "Deleted" }[action], !!flags.json);
    }
    case "stop": {
      const bot = args.join(" ").trim();
      if (!bot)
        throw new Error("Usage: grokbot stop <bot>");
      const r = await withApp2((c) => stop(c, bot));
      return out(r, () => r.stopped ? `Stopped ${r.bot}.` : `${r.bot} wasn't working.`);
    }
    case "ask": {
      const [bot, ...rest] = args;
      const msg = await readMessage(rest);
      if (!bot || !msg && !files.length)
        throw new Error("Usage: grokbot ask <bot> <message...> [--file <path>]");
      const r = await withApp2((c) => ask(c, bot, msg, {
        files,
        timeoutMs: positiveNumber(flags.timeout, "timeout", 300) * 1000,
        settleMs: positiveNumber(flags.settle, "settle", 8) * 1000,
        onUpdate: flags.quiet ? undefined : progress
      }));
      return printReplies(r, !!flags.json);
    }
    default:
      throw new Error(`Unknown command "${cmd}".

${USAGE}`);
  }
}
main().catch((e) => {
  console.error(`grokbot: ${e?.message ?? e}`);
  process.exit(1);
});
