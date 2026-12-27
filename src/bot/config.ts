// Settings for the Slack bot (one VM running fen). Secrets come from ~/.agi/slack.env via systemd's EnvironmentFile.
import { homedir } from "node:os";
import { join } from "node:path";
import { csv } from "../shared/slack";

export interface Config {
  appToken: string; botToken: string;
  allowedUsers: string[]; allowedChannels: string[];
  model: string;
  data: string;      // Bot state: SQLite database and the approver socket
  work: string;      // The shared workspace (a git repo) mounted at /workspace in every thread's container
  seed: string;      // workspace-seed/, copied into `work` the first time
  approver: string;  // Unix socket fen forwards permission prompts to (fen run --auto --approver)
  idleMs: number;    // A thread's container stops after this long without a turn
  maxTurns: number;
  fenAdd: string[];  // extra fen capabilities for every run, e.g. "github" once `gh auth login` is done on the VM
  deployers: string[]; // Slack user IDs allowed to /deploy and /rollback
  agentUsers: string[]; // Slack user IDs allowed to switch a thread to /codex or /agy (shared VM login, no approvals); default: deployers
  trustedEmails: string[]; // Slack accounts with these emails can add messages to anyone's thread without the owner's 👍
  deployRepo: string;  // where /deploy fetches this repository from (needs read access from the VM)
  dream?: { account: string; channel: string }; // daily dream at 06:00 UK time on this person's account
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const need = (name: string) => { const value = env[name]; if (!value) throw new Error(`${name} is not set`); return value; };
  const data = env.AGI_DATA_DIR ?? join(homedir(), ".agi");
  return {
    appToken: need("SLACK_APP_TOKEN"), botToken: need("SLACK_BOT_TOKEN"),
    allowedUsers: csv(env.AGI_ALLOWED_USERS ?? "*"), allowedChannels: csv(need("AGI_ALLOWED_CHANNELS")),
    model: env.CLAUDE_MODEL ?? "claude-opus-5-6",
    data, work: env.AGI_WORKSPACE ?? join(homedir(), "agi", "workspace"), seed: env.AGI_WORKSPACE_SEED ?? join(data, "workspace-seed"),
    approver: join(data, "approve.sock"),
    deployers: csv(env.AGI_DEPLOYERS ?? ""),
    agentUsers: csv(env.AGI_AGENT_USERS ?? env.AGI_DEPLOYERS ?? ""),
    trustedEmails: csv(env.AGI_TRUSTED_EMAILS ?? "").map(e => e.toLowerCase()),
    deployRepo: env.AGI_DEPLOY_REPO ?? "https://github.com/pranavgade20/slack-bot.git",
    fenAdd: csv(env.AGI_FEN_ADD ?? ""),
    dream: env.AGI_DREAM_ACCOUNT ? { account: env.AGI_DREAM_ACCOUNT, channel: env.AGI_DREAM_CHANNEL ?? csv(need("AGI_ALLOWED_CHANNELS"))[0] } : undefined,
    idleMs: Number(env.AGI_IDLE_MINUTES ?? 20) * 60_000, maxTurns: Number(env.AGI_MAX_TURNS ?? 50),
  };
}

export const allowedUser = (config: Config, user: string) => config.allowedUsers.includes("*") || config.allowedUsers.includes(user);
