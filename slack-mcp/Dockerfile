# slack-mcp: authenticated Streamable HTTP MCP server. The Slack bot token
# stays in this container; agents only receive the separate MCP access key.
FROM node:22-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

FROM node:22-slim
WORKDIR /app
COPY --from=build /app/package.json /app/package-lock.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
ENV SLACK_MCP_TRANSPORT=http \
    SLACK_MCP_HOST=0.0.0.0 \
    SLACK_MCP_PORT=8080 \
    SLACK_MCP_BEARER_TOKEN_FILE=/run/secrets/mcp_key \
    SLACK_TOKEN_FILE=/run/secrets/slack_token
EXPOSE 8080
USER node
CMD ["node", "dist/src/index.js"]
