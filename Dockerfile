FROM node:24-alpine
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force
COPY src ./src
COPY ui ./ui
RUN mkdir /data && chown node:node /data
ENV NODE_ENV=production EDGE_HOST=0.0.0.0 EDGE_DATA=/data
VOLUME /data
USER node
CMD ["node", "src/main.ts"]
