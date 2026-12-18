# SPDX-License-Identifier: MPL-2.0
# Use the repo's .node-version and Debian 12's glibc for native add-ons.
# Build the toolchain alone. The application is never copied into an image.
ARG NODE_VERSION
FROM node:${NODE_VERSION}-bookworm
RUN apt-get update && apt-get install -y --no-install-recommends \
    libasound2 libgbm1 libgtk-3-0 libnss3 libxss1 libxtst6 \
    && rm -rf /var/lib/apt/lists/*
USER node
WORKDIR /workspace
CMD ["sh", "-ec", "npm ci --no-audit --no-fund && npm run build"]
