FROM node:22-alpine AS build
WORKDIR /src
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY tsconfig.json ./
COPY src ./src
RUN npm run build

FROM node:22-alpine
WORKDIR /app
COPY --from=build /src/dist ./dist
COPY ui ./ui
COPY templates ./templates
COPY skills ./skills
ENV EPHEM_DB=/data/ephem.db EPHEM_PORT=8518 NODE_ENV=production
RUN mkdir -p /data && chown node:node /data
VOLUME /data
USER node
EXPOSE 8518
HEALTHCHECK --interval=30s --timeout=3s CMD wget -qO- http://127.0.0.1:8518/healthz || exit 1
CMD ["node", "/app/dist/ephem.mjs", "serve"]
