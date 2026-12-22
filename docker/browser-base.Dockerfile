FROM node:22-bookworm-slim
RUN apt-get update \
    && apt-get install -y --no-install-recommends chromium \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /opt/agency
COPY docker/browser-package.json package.json
RUN npm install --omit=dev --ignore-scripts --no-audit --no-fund
