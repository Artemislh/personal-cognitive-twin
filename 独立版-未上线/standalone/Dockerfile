FROM node:24-bookworm-slim
WORKDIR /opt/twin
COPY start.mjs hybrid-local.mjs ollama-probe.mjs worker.mjs restore.mjs schema.sql ./
ENV NODE_ENV=production
USER node
CMD ["node", "/opt/twin/start.mjs", "/data", "--docker"]
