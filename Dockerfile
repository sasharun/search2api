# syntax=docker/dockerfile:1
FROM node:24-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f AS build
WORKDIR /app
RUN npm install --global pnpm@10
COPY package.json pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile --ignore-scripts
COPY tsconfig.json ./
COPY src src
COPY static static
COPY locales locales
COPY docs/assets/brand docs/assets/brand
COPY scripts/localize.mjs scripts/
# zh (default) or a language from locales/
ARG LOCALE=zh
RUN pnpm build && pnpm localize $LOCALE && pnpm prune --prod --ignore-scripts

FROM node:24-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f
ENV NODE_ENV=production SEARCH2API_HOME=/data
WORKDIR /app
COPY --from=build /app/build ./
COPY --from=build /app/node_modules node_modules
RUN mkdir /data && chown node:node /data
USER node
VOLUME /data
EXPOSE 6277
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s CMD wget -qO- http://127.0.0.1:6277/healthz || exit 1
ENTRYPOINT ["node", "dist/index.js", "--http", "--host", "0.0.0.0", "--port", "6277"]
