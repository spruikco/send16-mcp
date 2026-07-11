# Hosted Send16 MCP connector — runs the same package published to npm as a
# long-lived HTTP service. Clients connect over Streamable HTTP with their own
# Send16 API key (Authorization: Bearer sk_live_...), so one container serves
# many tenants (see AsyncLocalStorage key threading in src/index.ts).
FROM node:20-slim
WORKDIR /app

# Install the published package (or COPY a local build for pre-release testing).
RUN npm install --omit=dev send16-mcp@latest

ENV NODE_ENV=production
# Presence of SEND16_MCP_PORT flips the server from stdio to HTTP mode.
ENV SEND16_MCP_PORT=4242
ENV SEND16_API_URL=https://api.send16.com

EXPOSE 4242
CMD ["npx", "send16-mcp"]
