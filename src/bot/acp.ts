// A minimal Agent Client Protocol client (https://agentclientprotocol.com): newline-delimited JSON-RPC 2.0 over an
// agent's stdio. Used for Antigravity (`agy acp`), whose permission prompts arrive as session/request_permission.
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";

export interface PermissionOption { optionId: string; name: string; kind: string }
export interface PermissionRequestParams {
  sessionId: string;
  toolCall: { toolCallId?: string; title?: string; kind?: string; rawInput?: unknown; locations?: { path: string }[] };
  options: PermissionOption[];
}
export type PermissionOutcome = { outcome: "selected"; optionId: string } | { outcome: "cancelled" };

export interface AcpHandlers {
  update(params: any): void;                                                 // session/update notifications
  permission(params: PermissionRequestParams): Promise<PermissionOutcome>;   // session/request_permission
}

export class AcpClient {
  private nextId = 1;
  private pending = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void }>();
  readonly closed: Promise<void>;

  constructor(private input: Writable, output: Readable, private handlers: AcpHandlers) {
    input.on("error", () => {});
    this.closed = (async () => {
      for await (const line of createInterface({ input: output, crlfDelay: Infinity })) this.receive(line);
      for (const { reject } of this.pending.values()) reject(new Error("the agent exited"));
      this.pending.clear();
    })();
  }

  request<T = any>(method: string, params: unknown): Promise<T> {
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.write({ jsonrpc: "2.0", id, method, params });
    });
  }

  notify(method: string, params: unknown) { this.write({ jsonrpc: "2.0", method, params }); }

  private write(message: unknown) { if (this.input.writable) this.input.write(JSON.stringify(message) + "\n"); }

  private receive(line: string) {
    let message: any;
    try { message = JSON.parse(line); } catch { return; } // not protocol output
    if (!message || typeof message !== "object") return;
    if (message.method === undefined && typeof message.id === "number") {
      const waiter = this.pending.get(message.id);
      if (!waiter) return;
      this.pending.delete(message.id);
      if (message.error) waiter.reject(new Error(String(message.error.message ?? "ACP error")));
      else waiter.resolve(message.result);
      return;
    }
    if (message.method === "session/update") return void this.handlers.update(message.params);
    if (message.id === undefined) return; // other notifications
    if (message.method === "session/request_permission") {
      void this.handlers.permission(message.params).then(
        outcome => this.write({ jsonrpc: "2.0", id: message.id, result: { outcome } }),
        () => this.write({ jsonrpc: "2.0", id: message.id, result: { outcome: { outcome: "cancelled" } } }));
      return;
    }
    // We advertise no fs or terminal capabilities, so nothing else should be asked of us.
    this.write({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: `Method not found: ${message.method}` } });
  }
}
