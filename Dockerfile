# HustleBoard API: production image
# Small official Node image on Alpine Linux.
FROM node:22-alpine

WORKDIR /app

# Copy dependency manifests first so Docker can cache the install layer:
# as long as package.json doesn't change, rebuilds skip `npm ci`.
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

# Then copy the application source.
COPY src ./src

# Run as the built-in non-root user, not root.
USER node

# Documented port; Render overrides it with its own PORT env var at runtime.
EXPOSE 3000

# Lets Docker/Render know the container is actually serving, not just running.
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
  CMD wget -qO- http://127.0.0.1:${PORT:-3000}/api/health || exit 1

CMD ["node", "src/index.js"]
