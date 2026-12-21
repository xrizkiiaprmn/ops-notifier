# syntax=docker/dockerfile:1

# ---------- build stage: compile TypeScript ----------
FROM node:22-alpine AS build
WORKDIR /app

# Aktifkan Corepack agar versi Yarn mengikuti field packageManager (yarn@4.18.1).
RUN corepack enable
COPY package.json yarn.lock .yarnrc.yml ./
RUN yarn install --immutable

COPY tsconfig.json ./
COPY src ./src
RUN yarn build

# ---------- runtime stage: production dependencies + dist only ----------
FROM node:22-alpine AS runtime
ENV NODE_ENV=production
WORKDIR /app

RUN corepack enable
COPY package.json yarn.lock .yarnrc.yml ./
# Yarn 4 tidak punya `yarn install --production`; `workspaces focus --production`
# memasang dependency produksi saja (devDependencies tidak ikut ke image).
RUN yarn workspaces focus --all --production && yarn cache clean

COPY --from=build /app/dist ./dist

# Auth state (WhatsApp session keys). Mount a persistent volume here.
# Treat this folder like a private key; never bake it into the image.
RUN mkdir -p /app/auth_state && chown -R node:node /app
USER node

# Defaults for `docker run`; docker-compose.yml sets the same values explicitly.
ENV HOST=0.0.0.0
ENV PORT=3001
ENV AUTH_DIR=/app/auth_state

EXPOSE 3001
VOLUME ["/app/auth_state"]

CMD ["node", "dist/index.js"]
