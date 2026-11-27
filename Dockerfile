FROM node:18-alpine

WORKDIR /app

# Copy package manifests first for fast Docker layer caching
COPY package*.json ./
RUN npm install --omit=dev --no-audit --no-fund && npm cache clean --force

# Copy application source
COPY . .

# Ensure writable cache directories for non-root container execution
RUN mkdir -p /app/.streams_cache && chown -R node:node /app

USER node
ENV NODE_ENV=production
ENV PORT=7000
EXPOSE 7000

CMD ["npm", "start"]
