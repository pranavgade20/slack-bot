export interface SlackEvent {
  type: string;
  channel?: string;
  channel_type?: string;
  user?: string;
  text?: string;
  ts?: string;
  thread_ts?: string;
  subtype?: string;
  bot_id?: string;
  hidden?: boolean;
  tab?: string;
  event_ts?: string;
  edited?: { ts: string };
  deleted_ts?: string;
  message?: SlackEvent & { edited?: { ts: string } };
}

export interface SlackEnvelope {
  type: string;
  challenge?: string;
  team_id?: string;
  api_app_id?: string;
  event_id?: string;
  event?: SlackEvent;
}

export interface SlackIdentity {
  SLACK_SIGNING_SECRET: string;
  SLACK_BOT_TOKEN: string;
  SLACK_TEAM_ID: string;
  SLACK_APP_ID: string;
  SLACK_BOT_USER_ID: string;
}

export function csv(value: string | undefined): string[] {
  return (value ?? "").split(",").map((v) => v.trim()).filter(Boolean);
}

export async function verifySlack(request: Request, body: string, secret: string, now = Date.now()): Promise<boolean> {
  const timestamp = request.headers.get("x-slack-request-timestamp") ?? "";
  const signature = request.headers.get("x-slack-signature") ?? "";
  if (!secret || !/^\d+$/.test(timestamp) || Math.abs(now / 1000 - Number(timestamp)) > 300 || !/^v0=[a-f0-9]{64}$/.test(signature)) return false;
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  const bytes = Uint8Array.from(signature.slice(3).match(/../g)!, (hex) => parseInt(hex, 16));
  return crypto.subtle.verify("HMAC", key, bytes, new TextEncoder().encode(`v0:${timestamp}:${body}`));
}

// Do not log raw Slack bodies, API responses, tokens, or provider error bodies.
export async function slackEnvelope(request: Request, env: SlackIdentity): Promise<SlackEnvelope | Response> {
  if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });
  const body = await request.text();
  if (body.length > 256_000) return new Response("Too large", { status: 413 });
  if (!await verifySlack(request, body, env.SLACK_SIGNING_SECRET)) return new Response("Unauthorized", { status: 401 });
  let envelope: SlackEnvelope;
  try { envelope = JSON.parse(body); } catch { return new Response("Invalid JSON", { status: 400 }); }
  if (!envelope || typeof envelope !== "object") return new Response("Invalid event", { status: 400 });
  if (envelope.type === "url_verification") return Response.json({ challenge: envelope.challenge });
  if (envelope.team_id !== env.SLACK_TEAM_ID || envelope.api_app_id !== env.SLACK_APP_ID) return new Response("Forbidden", { status: 403 });
  return envelope;
}

export class SlackError extends Error {
  constructor(public readonly code: string, public readonly retryAfter = 0) { super(`Slack: ${code}`); }
}

export class Slack {
  constructor(private token: string, private fetcher: typeof fetch = globalThis.fetch.bind(globalThis)) {}

  async call<T>(method: string, args: Record<string, unknown> = {}): Promise<T> {
    // Reads, plus methods that only accept form/query arguments, are sent as GET with query parameters.
    const read = ["conversations.info", "conversations.list", "conversations.history", "conversations.replies", "conversations.members", "users.info", "bots.info", "files.getUploadURLExternal"].includes(method);
    const url = new URL(`https://slack.com/api/${method}`);
    if (read) for (const [key, value] of Object.entries(args)) if (value !== undefined) url.searchParams.set(key, String(value));
    const response = await this.fetcher(url.toString(), {
      method: read ? "GET" : "POST", headers: { Authorization: `Bearer ${this.token}`, ...(!read ? { "Content-Type": "application/json; charset=utf-8" } : {}) },
      body: read ? undefined : JSON.stringify(args), signal: AbortSignal.timeout(15_000), redirect: "manual",
    });
    if (response.status === 429) throw new SlackError("ratelimited", Number(response.headers.get("retry-after")) || 60);
    if (!response.ok) throw new SlackError(`http_${response.status}`);
    const result = await response.json() as T & { ok: boolean; error?: string };
    if (!result.ok) throw new SlackError(result.error ?? "unknown");
    return result;
  }

  async members(channel: string): Promise<string[]> {
    const members: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await this.call<{ members: string[]; response_metadata?: { next_cursor: string } }>("conversations.members", { channel, limit: 200, cursor });
      members.push(...page.members);
      cursor = page.response_metadata?.next_cursor || undefined;
    } while (cursor);
    return members;
  }

  post(channel: string, text: string, thread_ts?: string) {
    return this.call<{ ts: string }>("chat.postMessage", { channel, text, thread_ts, unfurl_links: false, unfurl_media: false, link_names: false });
  }

  // Rendered Markdown (headings, bold, tables) with the same text as the notification fallback.
  // Slack rejects an invalid block before posting, so falling back to plain text cannot duplicate.
  async postMarkdown(channel: string, text: string, thread_ts?: string) {
    try {
      return await this.call<{ ts: string }>("chat.postMessage", { channel, text, thread_ts, blocks: [{ type: "markdown", text }], unfurl_links: false, unfurl_media: false });
    } catch (error) {
      if (error instanceof SlackError && ["invalid_blocks", "invalid_blocks_format", "msg_blocks_too_long"].includes(error.code)) return this.post(channel, text, thread_ts);
      throw error;
    }
  }

  // Share files in a channel or thread as one message, using Slack's external upload flow.
  async uploadFiles(channel: string, thread_ts: string | undefined, files: { filename: string; title: string; bytes: Uint8Array }[]): Promise<string[]> {
    const uploaded: { id: string; title: string }[] = [];
    for (const file of files) {
      const target = await this.call<{ upload_url: string; file_id: string }>("files.getUploadURLExternal", { filename: file.filename, length: file.bytes.byteLength });
      const url = new URL(target.upload_url);
      if (url.protocol !== "https:" || url.hostname !== "files.slack.com") throw new SlackError("unexpected_upload_url");
      const response = await this.fetcher(url.toString(), { method: "POST", body: file.bytes, signal: AbortSignal.timeout(60_000), redirect: "manual" });
      await response.body?.cancel();
      if (!response.ok) throw new SlackError(`upload_http_${response.status}`);
      uploaded.push({ id: target.file_id, title: file.title });
    }
    if (uploaded.length) await this.call("files.completeUploadExternal", { files: uploaded, channel_id: channel, thread_ts });
    return uploaded.map(file => file.id);
  }
}

export const MAX_MENTIONS = 10;

// Claude may tag people by user ID (`<@U012AB3CD>`), up to MAX_MENTIONS distinct people per answer. Everything else that
// would notify (@here, @channel, @everyone, user groups) and any mention past the cap renders as plain text, so text
// echoed from emails or web pages can't broadcast or mass-ping.
export function safeAnswer(text: string): string {
  const tagged = new Set<string>();
  return text.replace(/<([@!])([^>]+)>/g, (whole, kind, rest) => {
    const user = kind === "@" ? /^([UW][A-Z0-9]{2,})(?:\|[^>]*)?$/.exec(rest)?.[1] : undefined;
    if (user && (tagged.has(user) || tagged.size < MAX_MENTIONS)) { tagged.add(user); return `<@${user}>`; }
    return `&lt;${kind}${rest}&gt;`;
  }).slice(0, 35_000);
}
