// Minimal Chrome DevTools Protocol client for the Grok Bot desktop window.
// Uses the global WebSocket (Node 22+, Bun), so the package has no runtime dependencies.
// Two ways in: the grokbot service's Unix socket (no debug port at all), or the debug port.
import { existsSync } from "node:fs";
import { createConnection } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { onFrames } from "./pipe-mux.ts";

export const DEFAULT_PORT = 9333;

export function cdpPort(): number {
  const n = Number(process.env.GROKBOT_CDP_PORT || DEFAULT_PORT);
  if (!Number.isInteger(n) || n < 1 || n > 65535) throw new Error(`Invalid GROKBOT_CDP_PORT: ${process.env.GROKBOT_CDP_PORT}`);
  return n;
}

type Target = { type: string; url: string; title: string; webSocketDebuggerUrl: string };

export async function listTargets(port = cdpPort()): Promise<Target[] | null> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(2000) });
    return (await res.json()) as Target[];
  } catch {
    return null;
  }
}

/** Where `grokbot service` listens (not ~/.grokbot, which is Grok Bot's own data folder). The folder is 0700 and the socket 0600: only your user gets in. */
export function serviceSocketPath(): string {
  if (process.env.GROKBOT_SOCKET) return process.env.GROKBOT_SOCKET;
  const runtime = process.env.XDG_RUNTIME_DIR;
  return runtime ? join(runtime, "grokbot", "cdp.sock") : join(homedir(), ".grokbot-bridge", "cdp.sock");
}

type Transport = { send(text: string): void; close(): void; onMessage(cb: (text: string) => void): void; onClose(cb: () => void): void };

function socketTransport(path: string): Promise<Transport> {
  return new Promise((resolve, reject) => {
    const sock = createConnection(path);
    const listeners: ((text: string) => void)[] = [];
    onFrames(sock, (text) => {
      for (const l of listeners) l(text);
    });
    sock.once("error", reject);
    sock.once("connect", () =>
      resolve({
        send: (text) => sock.write(`${text}\0`),
        close: () => sock.end(),
        onMessage: (cb) => listeners.push(cb),
        onClose: (cb) => sock.on("close", cb),
      }),
    );
  });
}

function wsTransport(ws: WebSocket): Transport {
  return {
    send: (text) => ws.send(text),
    close: () => ws.close(),
    onMessage: (cb) => ws.addEventListener("message", (ev) => cb(String(ev.data))),
    onClose: (cb) => ws.addEventListener("close", cb),
  };
}

/** True if `grokbot service` is running and accepting connections. */
export async function serviceAvailable(): Promise<boolean> {
  const path = serviceSocketPath();
  if (!existsSync(path)) return false;
  try {
    (await socketTransport(path)).close();
    return true;
  } catch {
    return false;
  }
}

const PROBE_TIMEOUT_MS = 4000;

function withTimeout<T>(work: Promise<T>, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Timed out ${what}`)), PROBE_TIMEOUT_MS);
  });
  return Promise.race([work, expired]).finally(() => clearTimeout(timer));
}

function openSocket(url: string): Promise<WebSocket> {
  const ws = new WebSocket(url);
  const opened = new Promise<WebSocket>((resolve, reject) => {
    ws.addEventListener("open", () => resolve(ws), { once: true });
    ws.addEventListener("error", () => reject(new Error("Could not open the CDP websocket")), { once: true });
  });
  return withTimeout(opened, "opening the CDP websocket").catch((e) => {
    ws.close();
    throw e;
  });
}

/** Page-side score for finding the main window: sidebar items dominate, button count breaks ties. */
const WINDOW_SCORE = `document.querySelectorAll(".sand-agent-item[data-agent-id]").length * 1000 + document.querySelectorAll("button").length`;

/**
 * Pick the main window. Since Grok Bot 1.11.x the app also has auxiliary pages under the same
 * app.asar path (spotlight/element-pick overlays, chat popouts), so the first match isn't
 * necessarily the main window: try renderer documents first, then pick by rendered content.
 */
export async function pickWindow<T extends { type: string; url: string }>(
  targets: T[],
  score: (t: T) => Promise<number>,
): Promise<T | null> {
  const isRenderer = (t: T) => /\/renderer\/index\.html/.test(t.url);
  const pages = targets.filter((t) => t.type === "page" && (isRenderer(t) || /app\.asar/.test(t.url)));
  let best: T | null = null;
  let bestScore = -1;
  for (const page of [...pages.filter(isRenderer), ...pages.filter((t) => !isRenderer(t))].slice(0, 6)) {
    // A page that can't be reached or doesn't answer is skipped.
    const n = await score(page).catch(() => -1);
    if (n > bestScore) {
      bestScore = n;
      best = page;
    }
    if (n >= 1000) break;
  }
  return best;
}

export class NotConnectedError extends Error {
  constructor(port: number) {
    super(`Grok Bot isn't reachable on debug port ${port}. Run \`grokbot launch\` first.`);
    this.name = "NotConnectedError";
  }
}

export class CDP {
  private io: Transport;
  private sessionId?: string;
  private nextId = 0;
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  private bindings = new Map<string, (payload: string) => void>();

  private constructor(io: Transport) {
    this.io = io;
    io.onMessage((text) => {
      const msg = JSON.parse(text);
      if (msg.method === "Runtime.bindingCalled") return this.bindings.get(msg.params.name)?.(msg.params.payload);
      const p = msg.id ? this.pending.get(msg.id) : undefined;
      if (!p) return;
      this.pending.delete(msg.id);
      if (msg.error) p.reject(new Error(msg.error.message));
      else p.resolve(msg.result);
    });
    io.onClose(() => {
      for (const p of this.pending.values()) p.reject(new Error("CDP connection closed"));
      this.pending.clear();
    });
  }

  static async connect(port = cdpPort()): Promise<CDP> {
    if (await serviceAvailable()) return CDP.connectService();
    const targets = await listTargets(port);
    if (!targets) throw new NotConnectedError(port);
    const open = async (t: Target) => new CDP(wsTransport(await openSocket(t.webSocketDebuggerUrl)));
    const page = await pickWindow(targets, async (t) => {
      const cdp = await open(t);
      try {
        return await withTimeout(cdp.eval<number>(WINDOW_SCORE), "reading a Grok Bot window");
      } finally {
        cdp.close();
      }
    });
    if (!page) throw new Error(`Debug port ${port} is open, but no Grok Bot window was found on it.`);
    return open(page);
  }

  /** Connect through `grokbot service`, which holds Grok Bot's debug pipe, and attach to the main window. */
  private static async connectService(): Promise<CDP> {
    const cdp = new CDP(await socketTransport(serviceSocketPath()));
    try {
      type Info = { targetId: string; type: string; url: string };
      const { targetInfos } = await withTimeout(cdp.send<{ targetInfos: Info[] }>("Target.getTargets"), "listing Grok Bot's windows");
      const sessions = new Map<string, string>();
      const page = await pickWindow(targetInfos, async ({ targetId }) => {
        cdp.sessionId = undefined;
        const attach = cdp.send<{ sessionId: string }>("Target.attachToTarget", { targetId, flatten: true });
        const { sessionId } = await withTimeout(attach, "attaching to a Grok Bot window");
        sessions.set(targetId, sessionId);
        cdp.sessionId = sessionId;
        return withTimeout(cdp.eval<number>(WINDOW_SCORE), "reading a Grok Bot window");
      });
      if (!page) throw new Error("The grokbot service is running, but no Grok Bot window was found.");
      cdp.sessionId = sessions.get(page.targetId);
      return cdp;
    } catch (e) {
      cdp.close();
      throw e;
    }
  }

  send<T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    const id = ++this.nextId;
    this.io.send(JSON.stringify({ id, method, params, ...(this.sessionId ? { sessionId: this.sessionId } : {}) }));
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
    });
  }

  /** Evaluate an expression in the page and return its JSON value. */
  async eval<T = unknown>(expression: string): Promise<T> {
    const r = await this.send<{ result: { value: T }; exceptionDetails?: { text: string; exception?: { description?: string } } }>(
      "Runtime.evaluate",
      { expression, awaitPromise: true, returnByValue: true },
    );
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  }

  /** Call a function in the page with JSON-serializable arguments. */
  call<T = unknown>(fn: string, ...args: unknown[]): Promise<T> {
    return this.eval<T>(`(${fn})(...${JSON.stringify(args)})`);
  }

  /**
   * Add a page function `window[name](string)` whose calls arrive at `fn`, so page code can
   * push events while a long evaluation is still running. Returns the name to hand to the page.
   */
  async bind(fn: (payload: string) => void): Promise<string> {
    const name = `__grokbot_${process.pid}_${this.bindings.size}`;
    this.bindings.set(name, fn);
    await this.send("Runtime.addBinding", { name });
    return name;
  }

  close(): void {
    this.io.close();
  }
}
