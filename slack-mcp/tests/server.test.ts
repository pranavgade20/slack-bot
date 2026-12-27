import assert from "node:assert/strict";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { SlackClient } from "../src/client.js";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SlackClient as Api, WRITE_METHODS } from "../src/client.js";
import { createServer, toTs } from "../src/server.js";

type Handler = (args: URLSearchParams) => unknown;
type Download = (url: URL) => Response;
const base: Record<string, Handler> = {
  "auth.test": () => ({ url: "https://example.slack.com/" }),
  "conversations.info": (a) => ({ channel: { name: a.get("channel") === "C0001" ? "ops" : "project-admin", is_member: true, is_private: true } }),
  "users.info": (a) => ({ user: { real_name: a.get("user") === "U0001" ? "Ada" : "Bo" } }),
};

type Flags = { enablePost?: boolean; enableReact?: boolean; enableUpload?: boolean; enableChannels?: boolean; remote?: boolean };
async function connect(handlers: Record<string, Handler>, channels = ["C0001", "G0002"], flags: Flags = {}, download?: Download) {
  const calls: { method: string; args: URLSearchParams; body?: any; url: URL; auth?: string }[] = [];
  const writes = [...(flags.enablePost ? WRITE_METHODS.post : []), ...(flags.enableReact ? WRITE_METHODS.react : []), ...(flags.enableUpload ? WRITE_METHODS.upload : []), ...(flags.enableChannels ? WRITE_METHODS.channels : [])];
  const api = new SlackClient("xoxb-test", { writes, fetch: async (input, init) => {
    const url = new URL(String(input));
    const method = url.hostname === "files.slack.com" ? (init?.method === "POST" ? "upload" : "download") : url.pathname.replace("/api/", "");
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : init?.body;
    calls.push({ method, args: url.searchParams, body, url, auth: (init?.headers as Record<string, string> | undefined)?.Authorization });
    if (method === "upload") return new Response("OK");
    if (method === "download") return download ? download(url) : new Response("missing", { status: 404 });
    const handler = handlers[method];
    return Response.json(handler ? { ok: true, ...(handler(url.searchParams) as object) } : { ok: false, error: "unexpected" });
  } });
  const log: Record<string, unknown>[] = [];
  const server = createServer(api, { channels, ...flags }, { log: (e) => log.push(e), remote: flags.remote });
  const client = new Client({ name: "test", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(b);
  await client.connect(a);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const result = await client.callTool({ name, arguments: args }) as { isError?: boolean; content: { text: string }[] };
    return { isError: result.isError, text: result.content[0].text, data: result.isError ? undefined : JSON.parse(result.content[0].text) };
  };
  return { client, call, calls, log };
}

test("exposes only read-only tools with strict schemas", async () => {
  const { client } = await connect(base);
  try {
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((t) => t.name), ["list_channels", "find_users", "read_channel", "read_thread", "export_channels", "download_file"]);
    for (const tool of tools) {
      assert.equal(tool.annotations?.readOnlyHint, true);
      assert.equal(tool.inputSchema.additionalProperties, false);
    }
  } finally { await client.close(); }
});

test("refuses channels off the allowlist before reading them", async () => {
  const { client, call, calls } = await connect(base);
  try {
    const result = await call("read_channel", { channel: "C9999" });
    assert.equal(result.isError, true);
    assert.match(result.text, /not on the allowlist/);
    assert.equal((await call("read_thread", { channel: "#general", ts: "1746090000.000100" })).isError, true);
    assert.ok(!calls.some((c) => ["conversations.history", "conversations.replies"].includes(c.method)));
  } finally { await client.close(); }
});

test("lists allowlisted channels and resolves names", async () => {
  const { client, call } = await connect({ ...base, "conversations.history": () => ({ messages: [] }) });
  try {
    const { data } = await call("list_channels");
    assert.deepEqual(data.channels.map((c: { name: string }) => c.name), ["ops", "project-admin"]);
    assert.equal((await call("read_channel", { channel: "#project-admin" })).data.channel.id, "G0002");
  } finally { await client.close(); }
});

test("with *, reads every channel the bot is a member of and refuses the rest", async () => {
  const { client, call, calls } = await connect({
    ...base,
    "users.conversations": (a) => a.get("cursor")
      ? { channels: [{ id: "G0002", name: "project-admin" }] }
      : { channels: [{ id: "C0001", name: "ops" }], response_metadata: { next_cursor: "next" } },
    "conversations.history": () => ({ messages: [] }),
  }, ["*"]);
  try {
    const { data } = await call("list_channels");
    assert.deepEqual(data.channels.map((c: { id: string }) => c.id), ["C0001", "G0002"]);
    assert.equal(calls.find((c) => c.method === "users.conversations")!.args.get("types"), "public_channel,private_channel");
    assert.equal((await call("read_channel", { channel: "#project-admin" })).data.channel.id, "G0002");
    const before = calls.filter((c) => c.method === "conversations.history").length;
    const refused = await call("read_channel", { channel: "C9999" });
    assert.equal(refused.isError, true);
    assert.match(refused.text, /isn't one the bot is a member of/);
    assert.equal(calls.filter((c) => c.method === "conversations.history").length, before);
  } finally { await client.close(); }
});

test("reads history oldest first with names, links, permalinks and inline replies", async () => {
  const { client, call, calls, log } = await connect({
    ...base,
    "conversations.history": () => ({ messages: [
      { ts: "1746090100.000200", user: "U0002", text: "thanks <@U0001> see <https://example.org|site> &amp; more", thread_ts: "1746090100.000200", reply_count: 1 },
      { ts: "1746090000.000100", user: "U0001", text: "first", files: [{ id: "F0PLAN", name: "plan.pdf", mimetype: "application/pdf", size: 3 }] },
    ] }),
    "conversations.replies": () => ({ messages: [
      { ts: "1746090100.000200", user: "U0002", text: "parent", thread_ts: "1746090100.000200" },
      { ts: "1746090200.000300", user: "U0001", text: "reply", thread_ts: "1746090100.000200" },
    ] }),
  });
  try {
    const { data } = await call("read_channel", { channel: "C0001", oldest: "2025-05-01", include_replies: true });
    assert.deepEqual(data.messages.map((m: { text: string }) => m.text), ["first", "thanks @Ada see site (https://example.org) & more"]);
    assert.equal(data.messages[0].author, "Ada");
    assert.equal(data.messages[0].time, "2025-05-01T09:00:00.000Z");
    assert.deepEqual(data.messages[0].files, [{ id: "F0PLAN", name: "plan.pdf", mimetype: "application/pdf", size: 3 }]);
    assert.equal(data.messages[0].permalink, "https://example.slack.com/archives/C0001/p1746090000000100");
    assert.equal(data.messages[1].replies[0].text, "reply");
    assert.equal(data.messages[1].replies[0].permalink,
      "https://example.slack.com/archives/C0001/p1746090200000300?thread_ts=1746090100.000200&cid=C0001");
    const history = calls.find((c) => c.method === "conversations.history")!;
    assert.equal(history.args.get("oldest"), toTs("2025-05-01", "oldest"));
    assert.deepEqual(log.at(-1), { tool: "read_channel", channel: "C0001", oldest: toTs("2025-05-01", "oldest"), latest: undefined, messages: 2, replies: 1, more: false });
  } finally { await client.close(); }
});

test("pages up to the limit and returns a cursor for the rest", async () => {
  let page = 0;
  const { client, call, calls } = await connect({
    ...base,
    "conversations.history": (a) => {
      page++;
      return { messages: Array.from({ length: Number(a.get("limit")) }, (_, i) => ({ ts: `${1746090000 + page * 1000 + i}.000000`, user: "U0001", text: "m" })),
        has_more: true, response_metadata: { next_cursor: `c${page}` } };
    },
  });
  try {
    const { data } = await call("read_channel", { channel: "C0001", limit: 250 });
    assert.deepEqual(calls.filter((c) => c.method === "conversations.history").map((c) => c.args.get("limit")), ["200", "50"]);
    assert.equal(data.count, 250);
    assert.equal(data.next_cursor, "c2");
  } finally { await client.close(); }
});

test("parses dates and Slack timestamps", () => {
  assert.equal(toTs("2026-01-17", "oldest"), "1768608000.000000");
  assert.equal(toTs("1746090000.000100", "oldest"), "1746090000.000100");
  assert.equal(toTs(undefined, "oldest"), undefined);
  assert.throws(() => toTs("soon", "oldest"), /must be YYYY-MM-DD/);
});

test("write tools exist only when enabled and are annotated as writes", async () => {
  const { client } = await connect(base, undefined, { enablePost: true, enableReact: true, enableUpload: true });
  try {
    const { tools } = await client.listTools();
    const writes = ["post_message", "add_reaction", "add_reactions", "upload_file"];
    assert.deepEqual(tools.map((t) => t.name).filter((n) => writes.includes(n)), writes);
    for (const tool of tools) assert.equal(tool.annotations?.readOnlyHint, !writes.includes(tool.name));
  } finally { await client.close(); }
  await assert.rejects(new Api("xoxb-t", { fetch: async () => Response.json({ ok: true }) }).call("chat.postMessage"), /not allowed/);
  await assert.rejects(new Api("xoxb-t", { writes: ["chat.delete"], fetch: async () => Response.json({ ok: true }) }).call("chat.delete"), /not allowed/);
});

test("posts only to allowlisted channels, without broadcast mentions", async () => {
  const { client, call, calls } = await connect({ ...base, "chat.postMessage": () => ({ ts: "1746090300.000400" }) }, undefined, { enablePost: true });
  try {
    assert.equal((await call("post_message", { channel: "C9999", text: "hi" })).isError, true);
    const { data } = await call("post_message", { channel: "#ops", text: "<!here> <!channel> done", thread_ts: "1746090100.000200" });
    const post = calls.find((c) => c.method === "chat.postMessage")!;
    assert.equal(post.body.channel, "C0001");
    assert.equal(post.body.text, "@here @channel done");
    assert.equal(post.body.thread_ts, "1746090100.000200");
    assert.equal(calls.filter((c) => c.method === "chat.postMessage").length, 1);
    assert.equal(data.permalink, "https://example.slack.com/archives/C0001/p1746090300000400?thread_ts=1746090100.000200&cid=C0001");
  } finally { await client.close(); }
});

test("bulk reactions report each outcome and keep going", async () => {
  const { client, call } = await connect({ ...base, "reactions.add": (a) => a.get("timestamp") }, undefined, { enableReact: true });
  // reactions.add takes a JSON body; answer per message.
  try {
    const result = await call("add_reactions", { reactions: [
      { channel: "C0001", ts: "1746090000.000100", name: ":white_check_mark:" },
      { channel: "C9999", ts: "1746090000.000100", name: "eyes" },
    ] });
    assert.equal(result.data.added, 1);
    assert.equal(result.data.results[1].ok, false);
    assert.match(result.data.results[1].error, /allowlist/);
  } finally { await client.close(); }
});

test("uploads in three steps without sending the token to the upload URL", async () => {
  const { client, call, calls } = await connect({
    ...base,
    "files.getUploadURLExternal": () => ({ upload_url: "https://files.slack.com/upload/v1/abc", file_id: "F1" }),
    "files.completeUploadExternal": () => ({ files: [{ id: "F1" }] }),
  }, undefined, { enableUpload: true, remote: true });
  try {
    const { tools } = await client.listTools();
    const upload = tools.find((t) => t.name === "upload_file")!;
    assert.equal("path" in (upload.inputSchema.properties ?? {}), false);
    const { data } = await call("upload_file", { channel: "C0001", filename: "notes.md", content: "# hi", thread_ts: "1746090100.000200" });
    assert.deepEqual(calls.filter((c) => c.method !== "auth.test" && c.method !== "conversations.info").map((c) => c.method),
      ["files.getUploadURLExternal", "upload", "files.completeUploadExternal"]);
    assert.equal(calls[0].args.get("length") ?? calls.find((c) => c.method === "files.getUploadURLExternal")!.args.get("length"), "4");
    const complete = calls.find((c) => c.method === "files.completeUploadExternal")!;
    assert.deepEqual(complete.body, { files: [{ id: "F1", title: "notes.md" }], channel_id: "C0001", thread_ts: "1746090100.000200" });
    assert.equal(data.bytes, 4);
    assert.equal((await call("upload_file", { channel: "C0001", filename: "x", content: "a", content_base64: "YQ==" })).isError, true);
  } finally { await client.close(); }
  await assert.rejects(new Api("xoxb-t", { writes: WRITE_METHODS.upload }).uploadBytes("https://evil.example/x", new Uint8Array(1)), /unexpected upload URL/);
});

test("bulk export reads several channels with replies, returning JSON or writing files", async () => {
  const handlers = {
    ...base,
    "conversations.history": () => ({ messages: [{ ts: "1746090100.000200", user: "U0001", text: "parent", thread_ts: "1746090100.000200", reply_count: 1 }] }),
    "conversations.replies": () => ({ messages: [
      { ts: "1746090100.000200", user: "U0001", text: "parent", thread_ts: "1746090100.000200" },
      { ts: "1746090200.000300", user: "U0002", text: "reply", thread_ts: "1746090100.000200" },
    ] }),
  };
  const remote = await connect(handlers, undefined, { remote: true });
  try {
    const { tools } = await remote.client.listTools();
    assert.equal("dest_dir" in (tools.find((t) => t.name === "export_channels")!.inputSchema.properties ?? {}), false);
    const { data } = await remote.call("export_channels", { channels: ["C0001", "#project-admin"], oldest: "2025-05-01" });
    assert.deepEqual(data.channels.map((c: { id: string; replies: number }) => [c.id, c.replies]), [["C0001", 1], ["G0002", 1]]);
    assert.equal(data.channels[0].messages[0].replies[0].text, "reply");
    assert.equal((await remote.call("export_channels", { channels: ["C0001"], dest_dir: "/tmp/x" })).isError, true);
  } finally { await remote.client.close(); }

  const local = await connect(handlers);
  const dir = await mkdtemp(join(tmpdir(), "slack-export-"));
  try {
    const { data } = await local.call("export_channels", { channels: ["C0001"], dest_dir: dir });
    assert.equal(data.channels[0].messages, undefined);
    const file = JSON.parse(await readFile(join(dir, "C0001.json"), "utf8"));
    assert.equal(file.messages[0].replies[0].author, "Bo");
    assert.equal(JSON.parse(await readFile(join(dir, "index.json"), "utf8")).channels[0].file, join(dir, "C0001.json"));
  } finally { await local.client.close(); await rm(dir, { recursive: true }); }
});

test("find_users matches names across pages, skips bots and deactivated people, and never returns emails", async () => {
  const members = [
    [{ id: "U0001", name: "ada", profile: { real_name: "Ada Lovelace", display_name: "ada", title: "Curriculum", email: "ada@example.com" } },
     { id: "U0002", name: "adabot", is_bot: true, profile: { real_name: "Ada Bot" } }],
    [{ id: "U0003", name: "ada.old", deleted: true, profile: { real_name: "Ada Old" } },
     { id: "U0004", name: "bo", profile: { real_name: "Bo Byron" } }],
  ];
  const { client, call, calls } = await connect({ ...base, "users.list": (a) => a.get("cursor") === "next"
    ? { members: members[1] } : { members: members[0], response_metadata: { next_cursor: "next" } } });
  try {
    const result = await call("find_users", { query: "@Ada love" });
    assert.deepEqual(result.data, { count: 1, users: [{ id: "U0001", name: "Ada Lovelace", display_name: "ada", username: "ada", title: "Curriculum", mention: "<@U0001>" }] });
    assert.doesNotMatch(result.text, /example\.com/);
    assert.deepEqual((await call("find_users", { query: "byron" })).data.users.map((u: { id: string }) => u.id), ["U0004"]);
    assert.equal(calls.filter((c) => c.method === "users.list").length, 2); // cached after the first lookup
  } finally { await client.close(); }
});

test("downloads files shared in readable channels, as an embedded resource or a local file", async () => {
  const files: Record<string, object> = {
    F0ZIP: { id: "F0ZIP", name: "skill.zip", mimetype: "application/zip", size: 4, channels: ["C0001"], url_private_download: "https://files.slack.com/files-pri/T1-F0ZIP/download/skill.zip" },
    F0MD: { id: "F0MD", name: "notes.md", mimetype: "text/markdown", size: 4, shares: { private: { G0002: [] } }, url_private_download: "https://files.slack.com/files-pri/T1-F0MD/download/notes.md" },
    F0OUT: { id: "F0OUT", name: "secret.txt", mimetype: "text/plain", size: 1, channels: ["C9999"], url_private_download: "https://files.slack.com/x" },
    F0BIG: { id: "F0BIG", name: "big.bin", size: 101 * 1024 * 1024, channels: ["C0001"], url_private_download: "https://files.slack.com/y" },
    F0EVIL: { id: "F0EVIL", name: "../../evil.sh", mimetype: "text/plain", size: 2, channels: ["C0001"], url_private_download: "https://evil.example/z" },
  };
  const { client, call, calls, log } = await connect({ ...base, "files.info": (a) => ({ file: files[a.get("file")!] }) }, undefined, {},
    (url) => url.pathname.endsWith("skill.zip") ? new Response(new Uint8Array([80, 75, 3, 4]), { headers: { "content-type": "application/zip" } })
      : new Response("# hi", { headers: { "content-type": "text/markdown" } }));
  const dir = await mkdtemp(join(tmpdir(), "slack-dl-"));
  try {
    const zip = await client.callTool({ name: "download_file", arguments: { file_id: "F0ZIP" } }) as { content: any[] };
    assert.deepEqual(JSON.parse(zip.content[0].text), { id: "F0ZIP", name: "skill.zip", mimetype: "application/zip", bytes: 4 });
    assert.deepEqual(zip.content[1], { type: "resource", resource: { uri: "slack-file://F0ZIP/skill.zip", mimeType: "application/zip", blob: "UEsDBA==" } });
    assert.equal(calls.find((c) => c.method === "download")!.auth, "Bearer xoxb-test");
    const md = await client.callTool({ name: "download_file", arguments: { file_id: "F0MD" } }) as { content: any[] };
    assert.equal(Buffer.from(md.content[1].resource.blob, "base64").toString(), "# hi");
    const saved = await call("download_file", { file_id: "F0ZIP", dest_dir: dir });
    assert.deepEqual([...await readFile(saved.data.path)], [80, 75, 3, 4]);
    assert.match((await call("download_file", { file_id: "F0OUT" })).text, /isn't shared in a channel/);
    assert.match((await call("download_file", { file_id: "F0BIG" })).text, /too large/);
    assert.match((await call("download_file", { file_id: "F0EVIL" })).text, /unexpected file URL/);
    assert.equal(calls.filter((c) => c.method === "download").length, 3);
    assert.ok(!JSON.stringify(log).includes("# hi"));
  } finally { await client.close(); await rm(dir, { recursive: true, force: true }); }
});

test("remote download_file has no dest_dir, and a sign-in page is refused", async () => {
  const { client, call } = await connect({ ...base, "files.info": () => ({ file: { id: "F0PDF", name: "a.pdf", mimetype: "application/pdf", size: 3, channels: ["C0001"], url_private_download: "https://files.slack.com/a.pdf" } }) },
    undefined, { remote: true }, () => new Response("<html>", { headers: { "content-type": "text/html" } }));
  try {
    const tool = (await client.listTools()).tools.find((t) => t.name === "download_file")!;
    assert.equal("dest_dir" in (tool.inputSchema.properties ?? {}), false);
    assert.match((await call("download_file", { file_id: "F0PDF" })).text, /sign-in page/);
  } finally { await client.close(); }
  const api = new Api("xoxb-t", { fetch: async () => new Response(new Uint8Array(20)) });
  await assert.rejects(api.downloadBytes("https://files.slack.com/f", 10), /too large/);
});

test("channel tools exist only when enabled, create channels and invite members by ID or email", async () => {
  const off = await connect(base);
  try {
    assert.ok(!(await off.client.listTools()).tools.some((t) => ["create_channel", "invite_to_channel", "set_channel_details"].includes(t.name)));
    assert.equal((await off.call("create_channel", { name: "x", is_private: true })).isError, true);
  } finally { await off.client.close(); }

  const created: string[] = ["C0001", "G0002"];
  const { client, call, calls, log } = await connect({
    ...base,
    "conversations.create": () => { created.push("C0NEW"); return { channel: { id: "C0NEW", name: "project-demo-general" } }; },
    "conversations.setPurpose": () => ({}),
    "conversations.setTopic": () => ({}),
    "users.conversations": () => ({ channels: created.map((id) => ({ id })) }),
    "users.lookupByEmail": (a) => a.get("email") === "ada@example.com" ? { user: { id: "U0001" } } : { ok: false, error: "users_not_found" },
    "conversations.invite": () => ({}),
  }, ["*"], { enableChannels: true });
  try {
    const tools = (await client.listTools()).tools.filter((t) => ["create_channel", "invite_to_channel", "set_channel_details"].includes(t.name));
    assert.equal(tools.length, 3);
    for (const tool of tools) assert.equal(tool.annotations?.readOnlyHint, false);
    assert.equal((await call("create_channel", { name: "Bad Name", is_private: false })).isError, true);

    const made = await call("create_channel", { name: "project-demo-general", is_private: false, purpose: "Hi <!channel>" });
    assert.deepEqual(made.data, { id: "C0NEW", name: "project-demo-general", is_private: false, link: "https://example.slack.com/archives/C0NEW" });
    assert.deepEqual(calls.find((c) => c.method === "conversations.create")?.body, { name: "project-demo-general", is_private: false });
    assert.equal(calls.find((c) => c.method === "conversations.setPurpose")?.body.purpose, "Hi @channel");
    assert.ok(!calls.some((c) => c.method === "conversations.setTopic"));

    const invited = await call("invite_to_channel", { channel: "#project-demo-general", people: ["ada@example.com", "new@example.com", "U0002", "nonsense"] });
    assert.equal(invited.data.added, 2);
    assert.equal(invited.data.not_in_workspace, 1);
    assert.deepEqual(invited.data.results.map((r: { ok: boolean }) => r.ok), [true, false, true, false]);
    assert.deepEqual(calls.filter((c) => c.method === "conversations.invite").map((c) => c.body), [{ channel: "C0NEW", users: "U0001" }, { channel: "C0NEW", users: "U0002" }]);
    assert.equal(calls.find((c) => c.method === "users.lookupByEmail")?.args.get("email"), "ada@example.com");
    assert.ok(!JSON.stringify(log).includes("@example.com"), "emails are never logged");

    assert.equal((await call("invite_to_channel", { channel: "C9999", people: ["U0001"] })).isError, true);
    assert.equal((await call("set_channel_details", { channel: "C0NEW" })).isError, true);
    assert.equal((await call("set_channel_details", { channel: "C0NEW", topic: "Release planning" })).data.ok, true);
  } finally { await client.close(); }
});
