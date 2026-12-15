import { RpcError } from "../rpc.ts";

/** A notification received for a subscription, with the time it arrived. */
export interface Notification<T = unknown> {
  result: T;
  receivedAt: number;
}

/**
 * JSON-RPC over WebSocket with eth_subscribe support, on Bun's built-in WebSocket. Notifications are
 * recorded per subscription ID, including any that arrive after eth_unsubscribe, so a test can check
 * that none did.
 */
export class WsClient {
  private nextId = 1;
  private readonly pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; method: string }>();
  readonly notifications = new Map<string, Notification[]>();
  /** When each subscription's eth_unsubscribe returned. */
  readonly unsubscribedAt = new Map<string, number>();

  private constructor(private readonly ws: WebSocket) {
    ws.addEventListener("message", (ev) => this.onMessage(String(ev.data)));
    ws.addEventListener("close", () => {
      for (const p of this.pending.values()) p.reject(new Error(`websocket closed during ${p.method}`));
      this.pending.clear();
    });
  }

  static async connect(url: string, timeoutMs = 10_000): Promise<WsClient> {
    const ws = new WebSocket(url);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`websocket ${url}: no connection after ${timeoutMs}ms`)), timeoutMs);
      ws.addEventListener("open", () => (clearTimeout(timer), resolve()));
      ws.addEventListener("error", () => (clearTimeout(timer), reject(new Error(`websocket ${url}: connection error`))));
    });
    return new WsClient(ws);
  }

  private onMessage(text: string): void {
    const msg = JSON.parse(text) as { id?: number; result?: unknown; error?: { code: number; message: string }; method?: string; params?: { subscription: string; result: unknown } };
    if (msg.method === "eth_subscription" && msg.params) {
      const list = this.notifications.get(msg.params.subscription) ?? [];
      list.push({ result: msg.params.result, receivedAt: Date.now() });
      this.notifications.set(msg.params.subscription, list);
      return;
    }
    if (msg.id === undefined) return;
    const p = this.pending.get(msg.id);
    if (!p) return;
    this.pending.delete(msg.id);
    if (msg.error) p.reject(new RpcError(p.method, msg.error.message, msg.error.code));
    else p.resolve(msg.result);
  }

  request<T>(method: string, params: unknown[] = []): Promise<T> {
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, method });
      this.ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    });
  }

  /** eth_subscribe; returns the subscription ID. Notifications are recorded from the moment it exists. */
  async subscribe(kind: string, ...args: unknown[]): Promise<string> {
    const id = await this.request<string>("eth_subscribe", [kind, ...args]);
    if (!this.notifications.has(id)) this.notifications.set(id, []);
    return id;
  }

  async unsubscribe(id: string): Promise<boolean> {
    const ok = await this.request<boolean>("eth_unsubscribe", [id]);
    this.unsubscribedAt.set(id, Date.now());
    return ok;
  }

  /** Notifications of `id` received so far. */
  received<T>(id: string): Notification<T>[] {
    return (this.notifications.get(id) ?? []) as Notification<T>[];
  }

  close(): void {
    this.ws.close();
  }
}
