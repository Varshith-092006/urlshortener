# One image for all four services. Each container runs a different entry file
# (chosen by `command:` in docker-compose.yml). Same code, different job.
FROM node:22-alpine

WORKDIR /app

# Install dependencies first: Docker caches this layer, so rebuilding after a code change is fast.
COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund

COPY src ./src

# Don't run as root inside the container
USER node

ENV NODE_ENV=production PORT=8000
EXPOSE 8000

CMD ["node", "src/services/redirect-service/index.js"]
