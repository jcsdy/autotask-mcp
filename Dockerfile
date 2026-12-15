# syntax=docker/dockerfile:1

# ---- build ----
FROM node:24-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts
COPY tsconfig.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

# ---- runtime ----
FROM node:24-alpine
RUN apk -U upgrade --no-cache
# Set by CI from the release tag (e.g. v1.1.0 -> 1.1.0); falls back to package.json
ARG APP_VERSION=""
ENV APP_VERSION=${APP_VERSION} \
    NODE_ENV=production \
    TRANSPORT=http \
    HOST=0.0.0.0 \
    PORT=8080 \
    LOG_FORMAT=json
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=build /app/package.json ./
USER node
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8080)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "dist/index.js"]

LABEL org.opencontainers.image.title="autotask-mcp" \
      org.opencontainers.image.description="MCP server for Kaseya Autotask PSA" \
      org.opencontainers.image.source="https://github.com/jcsdy/autotask-mcp" \
      org.opencontainers.image.licenses="Apache-2.0"
