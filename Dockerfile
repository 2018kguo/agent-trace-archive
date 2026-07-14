FROM node:22-bookworm-slim

WORKDIR /app
COPY package.json ./
COPY bin ./bin
COPY src ./src

ENTRYPOINT ["node", "bin/agent-trace-archive.mjs", "serve", "--root", "/data", "--host", "0.0.0.0"]
