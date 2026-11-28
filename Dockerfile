FROM node:22-bookworm-slim
WORKDIR /app
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates curl \
  && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
RUN npm ci \
  && npx playwright-core install-deps chromium
COPY tsconfig.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev
ENV HOST=0.0.0.0 \
    PORT=8971 \
    CLOAKBROWSER_CACHE_DIR=/data/purdue-mcp/cloakbrowser \
    PURDUE_MCP_SESSION_DIR=/data/purdue-mcp \
    OTEL_SERVICE_NAME=purdue-mcp
EXPOSE 8971
HEALTHCHECK --interval=30s --timeout=5s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:8971/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "dist/http.js"]
