// Minimal Chrome DevTools Protocol client for the Grok Bot desktop window.
// Uses the global WebSocket (Node 22+, Bun), so the package has no runtime dependencies.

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

export class NotConnectedError extends Error {
  constructor(port: number) {
    super(`Grok Bot isn't reachable on debug port ${port}. Run \`grokbot launch\` first.`);
    this.name = "NotConnectedError";
  }
}

const PROBE_TIMEOUT_MS = 4000;

function openSocket(url: string): Promise<WebSocket> {
  const ws = new WebSocket(url);
  return new Promise<WebSocket>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error("Timed out opening the CDP websocket"));
      ws.close();
    }, PROBE_TIMEOUT_MS);
    ws.addEventListener("open", () => resolve(ws), { once: true });
    ws.addEventListener("error", () => reject(new Error("Could not open the CDP websocket")), { once: true });
    ws.addEventListener("open", () => clearTimeout(timer), { once: true });
    ws.addEventListener("error", () => clearTimeout(timer), { once: true });
  });
}

/**
 * Content score used to pick the main window among candidate pages: rendered sidebar
 * items dominate, button count breaks ties. Score >= 1000 means "sidebar rendered".
 */
async function probeScore(ws: WebSocket): Promise<number> {
  const expr = `JSON.stringify({ s: document.querySelectorAll(".sand-agent-item[data-agent-id]").length, b: document.querySelectorAll("button").length })`;
  const value = await new Promise<string>((resolve, reject) => {
    const id = Math.floor(Math.random() * 1e9);
    const timer = setTimeout(() => reject(new Error("probe timed out")), PROBE_TIMEOUT_MS);
    const onMessage = (ev: { data: string }) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.id !== id) return;
      clearTimeout(timer);
      ws.removeEventListener("message", onMessage);
      resolve(msg.result?.result?.value ?? "{}");
    };
    ws.addEventListener("message", onMessage);
    ws.send(JSON.stringify({ id, method: "Runtime.evaluate", params: { expression: expr, returnByValue: true } }));
  });
  try {
    const sig = JSON.parse(value) as { s?: number; b?: number };
    return (sig.s || 0) * 1000 + (sig.b || 0);
  } catch {
    return -1;
  }
}

export class CDP {
  private ws: WebSocket;
  private nextId = 0;
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  private bindings = new Map<string, (payload: string) => void>();

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.method === "Runtime.bindingCalled") return this.bindings.get(msg.params.name)?.(msg.params.payload);
      const p = msg.id ? this.pending.get(msg.id) : undefined;
      if (!p) return;
      this.pending.delete(msg.id);
      if (msg.error) p.reject(new Error(msg.error.message));
      else p.resolve(msg.result);
    });
    ws.addEventListener("close", () => {
      for (const p of this.pending.values()) p.reject(new Error("CDP connection closed"));
      this.pending.clear();
    });
  }

  static async connect(port = cdpPort()): Promise<CDP> {
    const targets = await listTargets(port);
    if (!targets) throw new NotConnectedError(port);
    // Candidate pages served from the app bundle. Since Grok Bot 1.11.x the debug port also
    // lists auxiliary pages under the same app.asar path (spotlight/element-pick overlays,
    // chat popouts), so the first regex match is not necessarily the main window: rank
    // renderer documents first, then pick by rendered content (sidebar items, buttons).
    const pages = targets.filter((t) => t.type === "page" && /app\.asar|\/renderer\/index\.html/.test(t.url));
    if (!pages.length) throw new Error(`Debug port ${port} is open, but no Grok Bot window was found on it.`);
    const ranked = [
      ...pages.filter((t) => /\/renderer\/index\.html/.test(t.url) && !/element-pick-overlay/.test(t.url)),
      ...pages.filter((t) => !/\/renderer\/index\.html/.test(t.url)),
    ];
    let best: Target | null = null;
    let bestScore = -1;
    for (const cand of ranked.slice(0, 6)) {
      let ws: WebSocket | null = null;
      try {
        ws = await openSocket(cand.webSocketDebuggerUrl);
        const score = await probeScore(ws);
        if (score > bestScore) {
          bestScore = score;
          best = cand;
        }
        if (score >= 1000) break; // sidebar rendered — this is the main window
      } catch {
        // candidate not reachable — keep probing
      } finally {
        try {
          ws?.close();
        } catch {
          // ignore
        }
      }
    }
    if (!best) throw new Error(`Debug port ${port} is open, but no Grok Bot window was found on it.`);
    return new CDP(await openSocket(best.webSocketDebuggerUrl));
  }

  send<T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    const id = ++this.nextId;
    this.ws.send(JSON.stringify({ id, method, params }));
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
    this.ws.close();
  }
}
