import { setTimeout as sleep } from "node:timers/promises";

type Query = Record<string, string | number | boolean | undefined>;
type ClientOptions = {
  fetch?: typeof fetch;
  timeoutMs?: number;
  maxRetryMs?: number;
  sleep?: (ms: number) => Promise<void>;
  // Write methods this client may call; empty (read-only) unless the server enables a write capability.
  writes?: Iterable<string>;
};

// Slack Web API methods this client knows. Reads are always allowed; writes only when passed in `writes`.
export const READ_METHODS = new Set([
  "auth.test", "conversations.info", "conversations.history", "conversations.replies", "users.info", "users.conversations", "users.list", "files.info",
]);
export const WRITE_METHODS = {
  post: ["chat.postMessage"],
  react: ["reactions.add"],
  upload: ["files.getUploadURLExternal", "files.completeUploadExternal"],
  // users.lookupByEmail only reads, but it's only needed (and only allowed) to turn invitees' emails into user IDs.
  channels: ["conversations.create", "conversations.setPurpose", "conversations.setTopic", "conversations.invite", "users.lookupByEmail"],
} as const;
// Methods that only take form/query arguments are sent as GET; the others take a JSON body.
const QUERY_METHODS = new Set([...READ_METHODS, "files.getUploadURLExternal", "users.lookupByEmail"]);

export class SlackClient {
  private queue: Promise<unknown> = Promise.resolve();
  private nextRequestAt = 0;
  private readonly fetcher: typeof fetch;
  private readonly timeout: number;
  private readonly maxRetry: number;
  private readonly wait: (ms: number) => Promise<void>;
  private readonly writes: Set<string>;

  constructor(private readonly token: string, options: ClientOptions = {}) {
    this.fetcher = options.fetch ?? fetch;
    this.timeout = options.timeoutMs ?? 25_000;
    this.maxRetry = options.maxRetryMs ?? 30_000;
    this.wait = options.sleep ?? sleep;
    const known = new Set<string>(Object.values(WRITE_METHODS).flat());
    this.writes = new Set([...(options.writes ?? [])].filter((m) => known.has(m)));
  }

  redact(message: string): string {
    return message.split(this.token).join("[REDACTED]").replace(/xox[a-z]-[A-Za-z0-9-]+/g, "[REDACTED]");
  }

  call<T = Record<string, unknown>>(method: string, args: Record<string, unknown> = {}): Promise<T> {
    const write = this.writes.has(method);
    if (!READ_METHODS.has(method) && !write) return Promise.reject(new Error(`Slack method ${method} is not allowed.`));
    const run = this.queue.then(() => this.execute(method, args, write));
    this.queue = run.catch(() => undefined);
    return run as Promise<T>;
  }

  // Step 2 of Slack's external upload: send the bytes to the pre-signed URL from files.getUploadURLExternal.
  // The URL carries its own authorisation, so the bot token is never sent with it.
  async uploadBytes(uploadUrl: string, bytes: Uint8Array<ArrayBuffer>): Promise<void> {
    if (!this.writes.has("files.completeUploadExternal")) throw new Error("File uploads are not enabled.");
    const url = new URL(uploadUrl);
    if (url.protocol !== "https:" || url.hostname !== "files.slack.com") throw new Error("Slack returned an unexpected upload URL.");
    let response: Response;
    try {
      response = await this.fetcher(url, { method: "POST", body: bytes, redirect: "error", signal: AbortSignal.timeout(60_000) });
      await response.body?.cancel();
    } catch {
      throw new Error("Slack file upload failed. Uploads are not retried; check Slack before repeating.");
    }
    if (!response.ok) throw new Error(`Slack file upload HTTP ${response.status}.`);
  }

  // Download a shared file's bytes (url_private_download from files.info). The token is only ever sent to files.slack.com,
  // redirects are refused (Slack redirects to a login page when the bot can't see the file), and reading stops at maxBytes.
  async downloadBytes(fileUrl: string, maxBytes: number): Promise<{ bytes: Buffer; contentType: string }> {
    const url = new URL(fileUrl);
    if (url.protocol !== "https:" || url.hostname !== "files.slack.com") throw new Error("Slack returned an unexpected file URL.");
    const run = this.queue.then(async () => {
      let response: Response;
      try {
        response = await this.fetcher(url, { headers: { Authorization: `Bearer ${this.token}` }, redirect: "error", signal: AbortSignal.timeout(300_000) });
      } catch {
        throw new Error("Slack file download failed (network error, timeout or redirect). Check the bot can see the file.");
      }
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error(`Slack file download HTTP ${response.status}.`);
      }
      const declared = Number(response.headers.get("content-length"));
      if (declared > maxBytes) {
        await response.body?.cancel();
        throw new Error("File is too large.");
      }
      const chunks: Uint8Array[] = [];
      let total = 0;
      const reader = response.body?.getReader();
      while (reader) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel();
          throw new Error("File is too large.");
        }
        chunks.push(value);
      }
      return { bytes: Buffer.concat(chunks), contentType: response.headers.get("content-type") ?? "" };
    });
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async execute(method: string, args: Record<string, unknown>, write: boolean): Promise<unknown> {
    const url = new URL(`https://slack.com/api/${method}`);
    const query = QUERY_METHODS.has(method);
    if (query) {
      for (const [key, value] of Object.entries(args as Query)) {
        if (value !== undefined) url.searchParams.set(key, String(value));
      }
    }
    for (let attempt = 0; ; attempt++) {
      const delay = this.nextRequestAt - Date.now();
      if (delay > 0) await this.wait(delay);
      let response: Response;
      let text: string;
      try {
        response = await this.fetcher(url, {
          method: query ? "GET" : "POST",
          headers: {
            Authorization: `Bearer ${this.token}`, Accept: "application/json",
            ...(query ? {} : { "Content-Type": "application/json; charset=utf-8" }),
          },
          body: query ? undefined : JSON.stringify(args),
          redirect: "error",
          signal: AbortSignal.timeout(this.timeout),
        });
        text = await response.text();
      } catch (error) {
        const timedOut = error instanceof Error && ["TimeoutError", "AbortError"].includes(error.name);
        const note = write ? " Writes are not retried; check Slack before repeating." : "";
        throw new Error((timedOut ? "Slack request timed out." : "Slack network request failed.") + note);
      }
      if (response.status === 429) {
        // Slack's limits are per method and per token. Wait out reads a few times; never retry writes.
        const retryMs = Math.max(1, Number(response.headers.get("retry-after")) || 1) * 1000;
        this.nextRequestAt = Date.now() + retryMs;
        if (!write && attempt < 3 && retryMs <= this.maxRetry) continue;
        throw new Error(`Slack rate limit; retry after ${Math.ceil(retryMs / 1000)} seconds.`);
      }
      if (!response.ok) throw new Error(`Slack API HTTP ${response.status}.`);
      let data: { ok?: boolean; error?: string };
      try { data = JSON.parse(text); } catch { throw new Error("Slack returned an invalid JSON response."); }
      if (!data.ok) {
        const code = typeof data.error === "string" ? data.error : "unknown_error";
        const hint = code === "not_in_channel" || code === "channel_not_found" ? " Invite the bot to the channel (/invite)."
          : code === "missing_scope" ? " Add the scope to the Slack app and reinstall it."
          : code === "invalid_auth" || code === "token_revoked" ? " Check the bot token." : "";
        throw new Error(this.redact(`Slack API error: ${code}.${hint}`).slice(0, 500));
      }
      return data;
    }
  }
}
