# Slack MCP

A TypeScript MCP server for allowlisted Slack channels, built on the same pattern as [`missive-mcp`](https://github.com/pranavgade20/missive-mcp) and [`gsuite-mcp`](https://github.com/pranavgade20/gsuite-mcp). It lets AGI Bot's agents read channel history and threads with AGI Bot's bot token. Posting, reacting and uploading are opt-in. The token stays in this server's process or container. This package can be built independently of the Slack bot.

## Tools

| Tool | Purpose |
| --- | --- |
| `list_channels` | The allowlisted channels, with name, purpose, privacy and whether the bot is a member |
| `read_channel` | Top-level messages in a date range (`oldest` / `latest`: `YYYY-MM-DD`, ISO date-time or Slack ts), oldest first, with author, UTC time and permalink. `include_replies` inlines threads. Up to 1000 per call (`limit`, default 200), and `next_cursor` continues with older messages |
| `read_thread` | A thread's parent message and all its replies |
| `find_users` | Look people up by name (full, display or user name) to get their user ID and a ready-made `<@U…>` mention. Skips bots and deactivated accounts; never returns emails. The list is cached for 10 minutes |
| `export_channels` | **Bulk read.** The complete history of up to 20 channels in a range, every thread reply included, in one call (default 5000 and at most 20,000 top-level messages per channel; `truncated` is set when the cap is hit). Over local stdio, `dest_dir` writes `<channel-id>.json` files plus `index.json`. Remotely it returns JSON; in fen, use `save_to`, which happens automatically over 20k characters |
| `download_file` | Download a file attached to a message (up to 100 MB) by its file ID (`F…`), which the read tools list under `files`. The file must be shared in a channel the server may read. Returns the file's details plus the file as an embedded resource (base64 blob); fen saves that to disk as the real file (`save_to` picks where). Over local stdio, `dest_dir` writes the file instead. Results over 32 MiB need fen's raised bridge response limit (fen `mcp-large-results`) |
| `post_message` | Post a message or thread reply. Needs `SLACK_ENABLE_POST=true` |
| `add_reaction`, `add_reactions` | Add one reaction, or up to 100 in one call (**bulk**), each one's outcome reported. Needs `SLACK_ENABLE_REACT=true` |
| `create_channel` | Create a public or private channel (the bot becomes a member), optionally with a purpose and topic. Needs `SLACK_ENABLE_CHANNELS=true` |
| `set_channel_details` | Set the purpose and/or topic of a channel the bot is in. Needs `SLACK_ENABLE_CHANNELS=true` |
| `invite_to_channel` | **Bulk.** Add up to 100 existing workspace members to a channel the bot is in, by user ID or email (looked up with `users.lookupByEmail`), each one's outcome reported. People who aren't in the workspace yet come back as `not_in_workspace`: bot tokens can't invite people to the workspace, so an admin does that in Slack. Needs `SLACK_ENABLE_CHANNELS=true` |
| `upload_file` | Upload one file of up to 2 MB, from `content` (text) or `content_base64`. `path` is only offered over local stdio. Optional thread and comment. Needs `SLACK_ENABLE_UPLOAD=true` |

Channels can be given by ID or by name (`#ops`). Mentions are shown as names, and links as `label (url)`. Files in history are listed with their ID, name, type and size. `download_file` fetches one when asked.

## Safety

- **Writes are explicitly gated.** As in gsuite-mcp, a write tool is only registered when its flag is on. The client also refuses any Slack method that isn't on its list: eight reads (including `users.list` and `files.info`), plus only the write methods for the enabled flags. All flags default to off, which leaves the server read-only. There's no delete, edit, join, archive, rename, kick or workspace-invite method at all; channel management is limited to creating channels, setting purpose and topic, and adding existing members (`SLACK_ENABLE_CHANNELS`). Emails passed to `invite_to_channel` are never logged.
- **Allowlist.** `SLACK_READ_CHANNELS` is a comma-separated list of channel IDs, set at startup. Reads and writes to any other channel are refused before Slack is called. An empty list means nothing can be read or written. The bot also has to be a member of each channel (`/invite @AGI Bot`). Keep channels holding sensitive information off the list unless that's been decided on purpose.
- **Every channel the bot is in.** `SLACK_READ_CHANNELS=*` replaces the allowlist with the public and private channels the bot is a member of (never DMs), looked up with `users.conversations` on each call. Inviting the bot to a channel makes it readable, and removing it makes it unreadable again. Slack itself refuses history from channels the bot isn't in.
- **No broadcasts.** `@here`, `@channel` and `@everyone` in posts and upload comments are turned into plain text. Links aren't unfurled, and `link_names` is off.
- **Writes are never retried.** A timeout or rate limit on a write surfaces as an error, so check Slack before repeating it. Reads wait out `429`s of up to 30 seconds, up to three times.
- **Remote mode** (HTTP, as in fen) hides `dest_dir` and `path`, so remote clients can't make the token-owning server read or write its own files.
- **Bot tokens only.** The server only accepts `xoxb-` tokens. User tokens are refused because they can read everything their owner can.
- **Requests.** It only connects to `https://slack.com` and `https://files.slack.com` (upload bytes go there without the token; downloads send it, only to that host, with redirects refused and a 100 MB cap), refuses redirects and sends one request at a time. Errors are redacted so no tokens leak.
- **Logging.** stderr gets one JSON line per call: tool, channel, range and counts. Message content is never logged. stdout is reserved for MCP traffic.

## Slack app

AGI Bot needs these bot token scopes: `channels:history` and `channels:read` (public channels), `groups:history` and `groups:read` (private channels), `users:read` and `files:read` (for `download_file`). Writes also need `chat:write`, `reactions:write` and `files:write`, which the bot already has, and the channel tools need `channels:manage`, `groups:write` and `users:read.email`. They're in [`../slack/agi.manifest.json`](../slack/agi.manifest.json). Reinstall the app after adding scopes.

## Run

Requires Node.js 20 or newer.

```sh
npm ci
npm run build
SLACK_TOKEN_FILE=/absolute/private/token SLACK_READ_CHANNELS=C0123,G0456 node dist/src/index.js
```

Store the bot token in a file outside the repository with permissions `600`, and point `SLACK_TOKEN_FILE` at it. You can pass `SLACK_BOT_TOKEN` in the environment instead. Without either, the server reads `~/.config/slack-mcp/token`.

Set `SLACK_MCP_TRANSPORT=http` to serve stateless Streamable HTTP at `/mcp`, behind a separate bearer key. The key comes from `SLACK_MCP_BEARER_TOKEN_FILE` or `SLACK_MCP_BEARER_TOKEN` and must be at least 32 characters. Requests with an `Origin` header are refused. The [`Dockerfile`](Dockerfile) runs that mode.

## Connect to Fen

Select the Slack bot with `fen update --select`. Keep the checkout outside
any writable agent workspace. Fen builds its `slack` service from this folder
and lets it read channels the bot belongs to. Its gateway requests approval
for write tools.

Run these commands from the `slack-mcp` directory on the Fen host. The
example uses the bot token in the parent project's setup instructions.

```sh
sudo fen config slack_mcp_source "$PWD"
sudo fen build
grep '^SLACK_BOT_TOKEN=' "$HOME/.agi/slack.env" | cut -d= -f2- | sudo fen secret slack-token
sudo fen up
```

After updating the checkout, run `sudo fen build && sudo fen up`.

## Verify

```sh
npm run typecheck
npm test
npm run build
SLACK_TOKEN_FILE=/absolute/private/token SLACK_READ_CHANNELS=C0123 npm run smoke
```

Unit and protocol tests use fake tokens and mocked HTTP. The smoke test starts the compiled stdio server and makes a few live reads. It prints channel IDs and counts, never message content.
