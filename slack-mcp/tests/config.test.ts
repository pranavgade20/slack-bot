import assert from "node:assert/strict";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { loadConfig } from "../src/config.js";

test("reads a bot token from a private file and the allowlist from the environment", async () => {
  const dir = await mkdtemp(join(tmpdir(), "slack-test-"));
  const file = join(dir, "token");
  try {
    await writeFile(file, "xoxb-test\n", { mode: 0o600 });
    assert.deepEqual(await loadConfig({ SLACK_TOKEN_FILE: file, SLACK_READ_CHANNELS: " C0123, G0456,C0123" }),
      { token: "xoxb-test", channels: ["C0123", "G0456"], enablePost: false, enableReact: false, enableUpload: false, enableChannels: false });
    assert.equal((await loadConfig({ SLACK_TOKEN_FILE: file, SLACK_ENABLE_POST: "true" })).enablePost, true);
    assert.equal((await loadConfig({ SLACK_TOKEN_FILE: file, SLACK_ENABLE_CHANNELS: "true" })).enableChannels, true);
    assert.deepEqual((await loadConfig({ SLACK_TOKEN_FILE: file })).channels, []);
    assert.deepEqual((await loadConfig({ SLACK_TOKEN_FILE: file, SLACK_READ_CHANNELS: " * " })).channels, ["*"]);
    if (process.platform !== "win32") {
      await chmod(file, 0o644);
      await assert.rejects(loadConfig({ SLACK_TOKEN_FILE: file }), /chmod 600/);
    }
    assert.equal((await loadConfig({ SLACK_BOT_TOKEN: " xoxb-env ", SLACK_TOKEN_FILE: file })).token, "xoxb-env");
  } finally { await rm(dir, { recursive: true }); }
});

test("rejects user tokens, malformed tokens and channel names in the allowlist", async () => {
  await assert.rejects(loadConfig({ SLACK_TOKEN_FILE: "/nonexistent/slack-test-token" }), /Set SLACK_BOT_TOKEN/);
  await assert.rejects(loadConfig({ SLACK_BOT_TOKEN: "xoxb-a b" }), /single non-empty token/);
  await assert.rejects(loadConfig({ SLACK_BOT_TOKEN: "xoxp-user" }), /bot token/);
  await assert.rejects(loadConfig({ SLACK_BOT_TOKEN: "xoxb-ok", SLACK_READ_CHANNELS: "general" }), /channel IDs/);
  await assert.rejects(loadConfig({ SLACK_BOT_TOKEN: "xoxb-ok", SLACK_READ_CHANNELS: "*,C0123" }), /channel IDs/);
});
