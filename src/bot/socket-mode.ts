// Minimal Slack Socket Mode client: no public URL, inbound events over a WebSocket opened with the app-level token.
// Each envelope is acknowledged; the handler's return value becomes the ack payload (e.g. view_submission responses).

export interface Envelope { envelope_id?: string; type: string; payload?: any; reason?: string }
type Handler = (envelope: Envelope) => unknown | Promise<unknown>;

const ACK_WITHIN_MS = 2500; // Slack expects an ack within 3 seconds.

export class SocketMode {
  private stopped = false;
  constructor(private appToken: string, private handle: Handler, private log = console, private onConnected: () => void = () => {}) {}

  async run(): Promise<void> {
    let delay = 1000;
    while (!this.stopped) {
      const started = Date.now();
      try { await this.connectOnce(); }
      catch (error) { this.log.error(JSON.stringify({ event: "socket_mode_error", error: String(error).slice(0, 200) })); }
      if (Date.now() - started > 60_000) delay = 1000;
      await new Promise(resolve => setTimeout(resolve, delay));
      delay = Math.min(delay * 2, 60_000);
    }
  }
  stop() { this.stopped = true; }

  private async connectOnce(): Promise<void> {
    const response = await fetch("https://slack.com/api/apps.connections.open", {
      method: "POST", headers: { authorization: `Bearer ${this.appToken}`, "content-type": "application/x-www-form-urlencoded" },
      signal: AbortSignal.timeout(15_000),
    });
    const opened = await response.json() as { ok: boolean; url?: string; error?: string };
    if (!opened.ok || !opened.url) throw new Error(`apps.connections.open: ${opened.error ?? response.status}`);
    const ws = new WebSocket(opened.url);
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => { this.log.info(JSON.stringify({ event: "socket_mode_connected" })); this.onConnected(); });
      ws.addEventListener("close", () => resolve());
      ws.addEventListener("error", () => reject(new Error("websocket error")));
      ws.addEventListener("message", message => { void this.receive(ws, String(message.data)); });
    });
  }

  private async receive(ws: WebSocket, data: string) {
    let envelope: Envelope;
    try { envelope = JSON.parse(data); } catch { return; }
    if (envelope.type === "hello") return;
    if (envelope.type === "disconnect") { ws.close(); return; } // Slack is rotating the connection; reconnect.
    if (!envelope.envelope_id) return;
    let payload: unknown;
    try {
      payload = await Promise.race([Promise.resolve(this.handle(envelope)), new Promise(resolve => setTimeout(resolve, ACK_WITHIN_MS))]);
    } catch (error) { this.log.error(JSON.stringify({ event: "handler_failed", type: envelope.type, error: String(error).slice(0, 200) })); }
    if (ws.readyState === WebSocket.OPEN)
      ws.send(JSON.stringify({ envelope_id: envelope.envelope_id, ...(payload && typeof payload === "object" ? { payload } : {}) }));
  }
}
