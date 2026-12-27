// Entry point on the VM: `node dist/bot.mjs` under systemd (deploy/agi-bot.service).
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { Slack } from "../shared/slack";
import { loadConfig } from "./config";
import { Store } from "./store";
import { Approver } from "./approver";
import { Bot } from "./bot";
import { SocketMode } from "./socket-mode";
import { ensureWorkspace } from "./workspace";
import { scheduleDaily } from "./dream";
import { POLL_MS } from "./schedule";
import { Deployer } from "./deploy";

const config = loadConfig();
await mkdir(config.data, { recursive: true, mode: 0o700 });
await ensureWorkspace(config.work, config.seed);
const home = join(config.work, "..", "home"); // neutral workspace for sign-in and auth status containers
await mkdir(home, { recursive: true, mode: 0o700 });

const slack = new Slack(config.botToken);
const { user_id: botUser } = await slack.call<{ user_id: string }>("auth.test");
const store = new Store(join(config.data, "state.db"));
const approver = new Approver(config.approver);
await approver.listen();
const deployer = config.deployers.length ? new Deployer({ data: config.data, repo: config.deployRepo }) : undefined;
const bot = new Bot(slack, config, store, approver, botUser, home, deployer);
let connected = false;
const socket = new SocketMode(config.appToken, envelope => bot.handle(envelope), console, () => {
  if (connected) return;
  connected = true;
  void bot.started().catch(error => console.error(JSON.stringify({ event: "agi_started_failed", error: String(error).slice(0, 200) })));
});
bot.restart = () => { socket.stop(); setTimeout(() => process.exit(0), 500); };
console.info(JSON.stringify({ event: "agi_bot_started", botUser, channels: config.allowedChannels, workspace: config.work, dream: config.dream }));
if (config.dream) scheduleDaily(6, () => bot.dream());
setInterval(() => void bot.pollSchedules(), POLL_MS); // also runs once Slack is connected (bot.started)
for (const signal of ["SIGTERM", "SIGINT"] as const) process.on(signal, () => { socket.stop(); process.exit(0); });
await socket.run();
