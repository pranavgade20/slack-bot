import { describe, it, expect, vi } from "vitest";
import { Slack, verifySlack, slackEnvelope, safeAnswer, MAX_MENTIONS } from "../src/shared/slack";
import { signedRequest, identity } from "./helpers";

describe("Slack boundary", () => {
  it("encodes read-method arguments in the query while keeping credentials in headers", async () => {
    const transport = vi.fn(async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = new URL(String(input));
      expect(init?.method).toBe("GET"); expect(init?.body).toBeUndefined();
      expect(url.searchParams.get("channel")).toBe("C1");
      expect(url.searchParams.get("cursor")).toBe("next+=page");
      expect(url.searchParams.has("token")).toBe(false);
      expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer token");
      return Response.json({ ok: true, messages: [] });
    });
    await new Slack("token", transport).call("conversations.history", { channel: "C1", cursor: "next+=page", oldest: undefined });
  });
  it("rejects redirects without forwarding a bot token to another origin", async () => {
    const transport = vi.fn(async (_input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      expect(init?.redirect).toBe("manual");
      return new Response(null, { status: 302, headers: { Location: "https://other.example/" } });
    });
    await expect(new Slack("token", transport).call("auth.test")).rejects.toThrow("http_302");
    expect(transport).toHaveBeenCalledTimes(1);
  });
  it("calls the runtime fetch with its global receiver", async () => {
    vi.stubGlobal("fetch", function(this: unknown) {
      if (this !== globalThis) throw new TypeError("Illegal invocation");
      return Promise.resolve(Response.json({ ok: true }));
    });
    try { await expect(new Slack("token").call("auth.test")).resolves.toEqual({ ok: true }); }
    finally { vi.unstubAllGlobals(); }
  });
  it("accepts the signed raw payload and rejects tampering", async () => {
    const body = JSON.stringify({ text: "☕ <@UBOT>" });
    const req = await signedRequest(body);
    expect(await verifySlack(req, body, "signing-secret")).toBe(true);
    expect(await verifySlack(req, body + " ", "signing-secret")).toBe(false);
    expect(await verifySlack(req, body, "wrong")).toBe(false);
  });
  it("rejects replayed and future-dated requests", async () => {
    for (const seconds of [-301, 301]) {
      const req = await signedRequest("{}", "signing-secret", String(Math.floor(Date.now() / 1000) + seconds));
      expect(await verifySlack(req, "{}", "signing-secret")).toBe(false);
    }
  });
  it("checks challenge signatures and workspace/app identity", async () => {
    const challenge = await slackEnvelope(await signedRequest(JSON.stringify({ type: "url_verification", challenge: "abc" })), identity);
    expect(await (challenge as Response).json()).toEqual({ challenge: "abc" });
    const wrong = await slackEnvelope(await signedRequest(JSON.stringify({ type: "event_callback", team_id: "T2", api_app_id: "A1" })), identity);
    expect((wrong as Response).status).toBe(403);
    const malformed = await slackEnvelope(await signedRequest("null"), identity);
    expect((malformed as Response).status).toBe(400);
  });
  it("keeps user mentions but neutralizes broadcasts and group mentions, preserving source links", () => {
    expect(safeAnswer("<@U0123TEST> <@W012AB3CD|ada> <!here> <!channel> <!subteam^S123> <@foo> <https://docs.google.com/x|source>"))
      .toBe("<@U0123TEST> <@W012AB3CD> &lt;!here&gt; &lt;!channel&gt; &lt;!subteam^S123&gt; &lt;@foo&gt; <https://docs.google.com/x|source>");
  });
  it("caps the number of distinct people tagged in one answer", () => {
    const ids = Array.from({ length: MAX_MENTIONS + 2 }, (_, i) => `U${String(i).padStart(4, "0")}`);
    const out = safeAnswer([...ids, ids[0]].map(id => `<@${id}>`).join(" "));
    expect(out.match(/<@U/g)).toHaveLength(MAX_MENTIONS + 1); // the repeat of the first person is still a mention
    expect(out).toContain(`&lt;@${ids[MAX_MENTIONS]}&gt;`);
  });
});
