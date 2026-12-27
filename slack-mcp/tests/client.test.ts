import assert from "node:assert/strict";
import test from "node:test";
import { SlackClient } from "../src/client.js";

const token = "xoxb-test-only";
const json = (data: unknown, init?: ResponseInit) => new Response(JSON.stringify(data), init);

test("only calls read methods on slack.com, with the token in a header and no redirects", async () => {
  let calls = 0;
  const api = new SlackClient(token, { fetch: async (input, init) => {
    calls++;
    const url = new URL(String(input));
    assert.equal(url.origin, "https://slack.com");
    assert.equal(url.pathname, "/api/conversations.history");
    assert.equal(url.searchParams.get("channel"), "C0123");
    assert.equal(url.searchParams.get("cursor"), null);
    assert.equal(url.searchParams.get("token"), null);
    assert.equal(init?.method, "GET");
    assert.equal(new Headers(init?.headers).get("Authorization"), `Bearer ${token}`);
    assert.equal(init?.redirect, "error");
    return json({ ok: true, messages: [] });
  } });
  await api.call("conversations.history", { channel: "C0123", cursor: undefined });
  for (const method of ["chat.postMessage", "conversations.join", "reactions.add", "files.upload", "../api/chat.postMessage"]) {
    await assert.rejects(api.call(method), /not allowed/);
  }
  assert.equal(calls, 1);
});

test("turns Slack errors into hints without echoing tokens", async () => {
  const api = new SlackClient(token, { fetch: async () => json({ ok: false, error: "not_in_channel" }) });
  await assert.rejects(api.call("conversations.history"), /not_in_channel\. Invite the bot/);
  const leaky = new SlackClient(token, { fetch: async () => json({ ok: false, error: `bad ${token} xoxp-other-123` }) });
  await assert.rejects(leaky.call("auth.test"), (error: Error) => !error.message.includes(token) && !error.message.includes("xoxp-other"));
});

test("waits out short rate limits and gives up on long ones", async () => {
  const waits: number[] = [];
  let n = 0;
  const api = new SlackClient(token, { sleep: async (ms) => { waits.push(ms); }, fetch: async () =>
    ++n === 1 ? new Response("", { status: 429, headers: { "retry-after": "2" } }) : json({ ok: true }) });
  await api.call("auth.test");
  assert.equal(n, 2);
  assert.ok(waits[0] > 1000 && waits[0] <= 2000);
  const slow = new SlackClient(token, { sleep: async () => {}, fetch: async () => new Response("", { status: 429, headers: { "retry-after": "120" } }) });
  await assert.rejects(slow.call("auth.test"), /rate limit; retry after 120/);
});
