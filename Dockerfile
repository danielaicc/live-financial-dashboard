# Personal Finance Dashboard. Build and run with:  docker compose up -d --build
FROM node:22-bookworm-slim AS build
WORKDIR /app
# Build tools, only in this stage: used if the database library has no
# ready-made build for your kind of computer and must be compiled.
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

FROM node:22-bookworm-slim
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY package.json ./
COPY src ./src
COPY public ./public
COPY docker-entrypoint.sh ./

# The database lives in /app/data (a volume, or a cloud host's disk). The
# container starts as root only so docker-entrypoint.sh can hand that folder
# to the unprivileged "node" user; the app itself then runs as "node".
RUN mkdir -p /app/data && chown -R node:node /app/data
VOLUME /app/data

# Inside a container the app must listen on every interface; the password is
# then required on every page. docker-compose.yml decides what is published.
ENV HOST=0.0.0.0
ENV PFD_DOCKER=1
EXPOSE 3000 3200 3100

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

ENTRYPOINT ["/app/docker-entrypoint.sh"]
CMD ["node", "src/server.js"]
