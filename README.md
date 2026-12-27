# Slack Bot for Fen

Mention **AGI Bot** in an allowed Slack channel to start a Claude Code session.
Follow up in the thread, review tool requests with **Allow** or **Deny**, and
resume the conversation after the container stops. Each user signs in with
their own Claude account.

The bot connects to Slack over Socket Mode and runs agents through
[Fen](https://github.com/pranavgade20/fen). The optional
[Slack MCP server](slack-mcp) gives agents access to Slack channels through
a bot token. The thread bot can run independently of that server.

**All channels served by one instance share a workspace and its Git history.**
Use separate instances with separate state and work directories for groups
that should not see each other's files. Choose a private channel and an
explicit user allowlist for your first test.

## Build and test

Use Node.js 24, npm and Git. The tests run locally with simulated Slack calls.

```sh
git clone https://github.com/pranavgade20/slack-bot.git
cd slack-bot
npm ci
npm run check
npm run build
```

## Connect a workspace

1. Install [Fen](https://github.com/pranavgade20/fen#install-and-update)
   with Claude Code on a Linux host. Run the bot as the Fen operator.
2. Create a Slack app from [the manifest](slack/agi.manifest.json), review
   the requested permissions and install it in your workspace. Enable Socket
   Mode and create an app-level token with `connections:write`. Invite the
   bot to the private channel you plan to use.
3. As the operator, prepare local state outside the checkout. The bot copies
   [workspace-seed](workspace-seed) into its shared workspace on first start.

```sh
install -d -m 700 "$HOME/.agi"
install -m 700 dist/bot.mjs "$HOME/.agi/bot.mjs"
cp -R workspace-seed "$HOME/.agi/"
touch "$HOME/.agi/slack.env" "$HOME/.agi/bot.env"
chmod 600 "$HOME/.agi/slack.env" "$HOME/.agi/bot.env"
```

Edit `~/.agi/slack.env` with a local editor. Replace the placeholders with
the app-level and bot tokens. Keep both out of Git, chat and shell history.

```dotenv
SLACK_APP_TOKEN=<app-level token>
SLACK_BOT_TOKEN=<bot token>
```

Edit `~/.agi/bot.env` with the allowed channel and user IDs. Separate multiple
IDs with commas. Omitting `AGI_ALLOWED_USERS` allows everyone in the selected
channels to start conversations.

```dotenv
AGI_ALLOWED_CHANNELS=<private channel ID>
AGI_ALLOWED_USERS=<Slack user ID>
```

Start the bot in the foreground.

```sh
node --env-file="$HOME/.agi/slack.env" --env-file="$HOME/.agi/bot.env" "$HOME/.agi/bot.mjs"
```

Open the app's **Home** tab in Slack, choose **Sign in to Claude Code** and
complete the sign-in flow there. Mention the bot in an allowed channel to
start a thread. For a persistent service, adapt the operator, home directory
and Node path in [the systemd example](deploy/agi-bot.service).

## Operation

- The bot stores its database and approver socket in `~/.agi`. The shared
  project defaults to `~/agi/workspace`. Override these with `AGI_DATA_DIR`,
  `AGI_WORKSPACE` and `AGI_WORKSPACE_SEED`.
- Each thread runs in its own container. Idle containers stop after 20 minutes
  by default. Set `AGI_IDLE_MINUTES` to change the timeout.
- Scheduled tasks run under the account that created them. The bot checks for
  tasks every five minutes and when reconnecting to Slack.
- Extra Fen capabilities granted in `AGI_FEN_ADD` apply to every run.
  Leave the list empty until you have reviewed who can use the bot.
- Self-deployment is off by default. Only grant `AGI_DEPLOYERS` to trusted
  administrators. Review `AGI_DEPLOY_REPO` before enabling it. The bot can
  build and switch to code on that repository's main branch. Deployers can
  also switch to agents using shared host accounts unless you explicitly
  configure `AGI_AGENT_USERS`.

See [the configuration](src/bot/config.ts) for all settings and
[the MIT license](LICENSE) for reuse terms.
