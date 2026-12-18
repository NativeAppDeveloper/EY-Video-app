# NOT built/tested in this repo's CI (no Docker on the dev machine). Standard multi-stage Node image.
FROM node:22-slim AS build
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY tsconfig*.json ./
COPY src ./src
COPY prisma ./prisma
RUN npm run build

FROM node:22-slim
WORKDIR /app
ENV NODE_ENV=production
# ffmpeg only needed if MERGE_TRACKS_WITH_FFMPEG=true
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg openssl && rm -rf /var/lib/apt/lists/*
COPY package*.json ./
RUN npm ci --omit=dev
COPY --from=build /app/dist ./dist
COPY prisma ./prisma
USER node
CMD ["sh", "-c", "npx prisma migrate deploy && node dist/index.js"]
