import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

export const CHANNEL_ID = /^[CG][A-Z0-9]{2,20}$/;

export type Config = { token: string; channels: string[]; enablePost: boolean; enableReact: boolean; enableUpload: boolean; enableChannels: boolean };

export async function loadConfig(env: NodeJS.ProcessEnv = process.env): Promise<Config> {
  let token = env.SLACK_BOT_TOKEN?.trim();
  if (!token) {
    const path = env.SLACK_TOKEN_FILE ?? join(homedir(), ".config", "slack-mcp", "token");
    let permissions;
    try {
      permissions = await stat(path);
    } catch {
      throw new Error("Set SLACK_BOT_TOKEN or SLACK_TOKEN_FILE to a file containing a Slack bot token.");
    }
    if (!permissions.isFile()) throw new Error("SLACK_TOKEN_FILE must point to a regular file.");
    if (process.platform !== "win32" && (permissions.mode & 0o077) !== 0) {
      throw new Error("Slack token file must be private. Run chmod 600 on SLACK_TOKEN_FILE.");
    }
    try {
      token = (await readFile(path, "utf8")).trim();
    } catch {
      throw new Error("Unable to read SLACK_TOKEN_FILE.");
    }
  }
  if (!token || /\s/.test(token)) throw new Error("Slack token must be a single non-empty token.");
  if (!token.startsWith("xoxb-")) throw new Error("Use a Slack bot token (xoxb-); user tokens can read everything their owner can.");

  // The allowlist is the security boundary: the server refuses every other channel before calling Slack.
  // "*" instead reads every public or private channel the bot has been invited to; Slack enforces the membership.
  const channels = (env.SLACK_READ_CHANNELS ?? "").split(",").map((c) => c.trim()).filter(Boolean);
  if (channels.length === 1 && channels[0] === "*") return { token, channels, ...flags(env) };
  for (const channel of channels) {
    if (!CHANNEL_ID.test(channel)) throw new Error(`SLACK_READ_CHANNELS must list channel IDs (C… or G…), not "${channel}".`);
  }
  // Writes are off unless enabled one by one, and only ever target allowlisted channels.
  return { token, channels: [...new Set(channels)], ...flags(env) };
}

const flags = (env: NodeJS.ProcessEnv) => ({
  enablePost: env.SLACK_ENABLE_POST === "true",
  enableReact: env.SLACK_ENABLE_REACT === "true",
  enableUpload: env.SLACK_ENABLE_UPLOAD === "true",
  // Create channels, set their purpose and topic, and invite existing members. Pair with an approval gate (fen confirm_tools).
  enableChannels: env.SLACK_ENABLE_CHANNELS === "true",
});
