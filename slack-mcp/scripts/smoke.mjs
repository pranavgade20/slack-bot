// Live read-only integration check. Prints counts and channel IDs, never message content.
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const client = new Client({ name: "slack-smoke", version: "1" });
const transport = new StdioClientTransport({
  command: process.execPath,
  args: [fileURLToPath(new URL("../dist/src/index.js", import.meta.url))],
  env: Object.fromEntries(Object.entries(process.env).filter(([, value]) => value !== undefined)),
  stderr: "pipe",
});
transport.stderr?.resume();
async function read(name, args = {}) {
  const result = await client.callTool({ name, arguments: args });
  if (result.isError) throw new Error(`${name}: ${result.content.filter((c) => c.type === "text").map((c) => c.text).join(" ")}`);
  return JSON.parse(result.content.find((c) => c.type === "text").text);
}
try {
  await client.connect(transport);
  const { tools } = await client.listTools();
  assert.ok(tools.every((t) => t.annotations?.readOnlyHint === true));
  console.log(`MCP handshake: OK (${tools.length} read-only tools)`);
  const { channels } = await read("list_channels");
  for (const c of channels) console.log(`list_channels: ${c.id} ${c.error ? "ERROR " + c.error : c.is_member ? "member" : "NOT a member"}`);
  const readable = channels.find((c) => c.is_member);
  if (readable) {
    const page = await read("read_channel", { channel: readable.id, limit: 3, include_replies: true });
    console.log(`read_channel ${readable.id}: OK (${page.count} messages)`);
    const parent = page.messages.find((m) => m.reply_count);
    if (parent) console.log(`read_thread ${readable.id}: OK (${(await read("read_thread", { channel: readable.id, ts: parent.ts })).count} messages)`);
  }
  const refused = await client.callTool({ name: "read_channel", arguments: { channel: "C00000000NOTALLOWED" } });
  assert.equal(refused.isError, true);
  console.log("allowlist refusal: OK");
} finally {
  await client.close();
}
