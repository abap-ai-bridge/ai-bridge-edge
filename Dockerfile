FROM node:24-alpine AS ui
WORKDIR /ui
COPY ui/package.json ui/package-lock.json ./
RUN npm ci --ignore-scripts
COPY ui .
RUN npm run build

FROM node:24-alpine
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force
COPY src ./src
COPY --from=ui /ui/dist ./ui/dist
RUN mkdir /data && chown node:node /data
ENV NODE_ENV=production EDGE_HOST=0.0.0.0 EDGE_DATA=/data
VOLUME /data
USER node
CMD ["node", "src/main.ts"]
