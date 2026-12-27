#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { loadConfig } from "./config.js";
import { SlackClient, WRITE_METHODS } from "./client.js";
import { createNetworkServer, loadTransportConfig } from "./network.js";
import { createServer, newCache } from "./server.js";

// One line per read, without message content. stdout is reserved for MCP traffic.
const log = (event: Record<string, unknown>) => console.error(JSON.stringify({ time: new Date().toISOString(), event: "slack_read", ...event }));

async function main() {
  const network = await loadTransportConfig();
  const config = await loadConfig();
  const writes = [
    ...(config.enablePost ? WRITE_METHODS.post : []), ...(config.enableReact ? WRITE_METHODS.react : []),
    ...(config.enableUpload ? WRITE_METHODS.upload : []),
    ...(config.enableChannels ? WRITE_METHODS.channels : []),
  ];
  const client = new SlackClient(config.token, { writes });
  const cache = newCache();
  const channels = config.channels.length ? config.channels.join(",") : "none";
  const mode = `post=${config.enablePost}, react=${config.enableReact}, upload=${config.enableUpload}, channels=${config.enableChannels}`;

  if (!network) {
    await createServer(client, config, { log, cache }).connect(new StdioServerTransport());
    console.error(`[slack-mcp] ready; ${mode}; channels=${channels}`);
    return;
  }

  const server = createNetworkServer(network, () => createServer(client, config, { log, cache, remote: true }));
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(network.port, network.host, () => { server.off("error", reject); resolve(); });
  });
  const hostname = network.host.includes(":") ? `[${network.host}]` : network.host;
  console.error(`[slack-mcp] listening on http://${hostname}:${network.port}/mcp; ${mode}; channels=${channels}`);
  const shutdown = () => {
    const deadline = setTimeout(() => { server.closeAllConnections(); }, 10_000);
    deadline.unref();
    server.close(() => { clearTimeout(deadline); });
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}

main().catch((error) => {
  console.error("[slack-mcp]", error instanceof Error ? error.message : "Startup failed.");
  process.exitCode = 1;
});
