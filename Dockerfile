# Hosted Send16 MCP connector — runs the same package published to npm as a
# long-lived HTTP service. Clients connect over Streamable HTTP with their own
# Send16 API key (Authorization: Bearer sk_live_...), so one container serves
# many tenants (see AsyncLocalStorage key threading in src/index.ts).
FROM node:20-slim
WORKDIR /app

# Pinned so a rebuild is reproducible and rollback actually works (PRJ-844).
# This was `@latest`, which meant the running code was whatever npm happened to
# serve at build time — and on 2026-08-01 that turned out to be 0.5.9, three
# releases behind what everyone assumed was deployed, because 0.5.10 had never
# been published. Override per build:
#   docker build --build-arg MCP_VERSION=0.5.13 -t send16-mcp:0.5.13 .
ARG MCP_VERSION=0.5.15
RUN npm install --omit=dev send16-mcp@${MCP_VERSION}

ENV NODE_ENV=production
# Presence of SEND16_MCP_PORT flips the server from stdio to HTTP mode.
ENV SEND16_MCP_PORT=4242
ENV SEND16_API_URL=https://api.send16.com
# Bounded heap so a leak fails fast + predictably instead of ballooning to
# whatever the host allows (pre-0.5.11 the session leak OOM'd at ~4GB daily).
# Pair with a container memory limit slightly above this (e.g. --memory=768m).
ENV NODE_OPTIONS=--max-old-space-size=512

EXPOSE 4242
CMD ["npx", "send16-mcp"]
