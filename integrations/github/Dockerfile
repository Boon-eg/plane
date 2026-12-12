FROM node:22-slim

ENV NODE_ENV=production
WORKDIR /app

# Without this, corepack waits for a yes/no answer before downloading pnpm.
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --prod --frozen-lockfile

COPY src ./src

# The SQLite database lives in /data: mount a volume there so it survives
# container replacement. There is no VOLUME instruction because Railway's image
# builder rejects it; the volume is declared where the service is run.
RUN mkdir -p /data && chown node:node /data
ENV DATABASE_PATH=/data/integration.db
ENV HOST=0.0.0.0

USER node
EXPOSE 3100
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3100)+(process.env.BASE_PATH??'/integrations/github')+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

# Node 22.18+ runs TypeScript directly, so there is no build step.
CMD ["node", "--disable-warning=ExperimentalWarning", "src/server.ts"]
