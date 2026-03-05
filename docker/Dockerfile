FROM node:22-bookworm-slim

# Install only what the server process needs at the OS level.
# No database required for this POC — state is in-memory.
RUN apt-get update && apt-get install -y --no-install-recommends \
    curl \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Copy only the manifest files so npm install is a cached layer.
# The actual source is volume-mounted at runtime (hot reload via nodemon).
COPY app/package*.json ./

# Pre-install production + dev deps so the layer is cached.
RUN npm install

ENV NODE_ENV=development
ENV PORT=3000
ENV DOWNLOAD_DIR=/downloads

# /downloads is where received files land; mount a host volume here to
# persist downloaded files outside the container.
RUN mkdir -p /downloads

EXPOSE 3000

COPY docker/entrypoint.sh /entrypoint.sh
RUN chmod +x /entrypoint.sh

ENTRYPOINT ["/entrypoint.sh"]
