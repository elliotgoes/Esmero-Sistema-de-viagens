FROM node:24-alpine

WORKDIR /app

COPY package*.json ./
RUN npm ci

COPY tsconfig.json tsconfig.web.json ./
COPY src ./src
COPY web ./web
COPY public ./public

RUN npm run build:web && mkdir -p /app/data/backups

ENV NODE_ENV=production
ENV PORT=3333
ENV HOST=0.0.0.0
ENV DB_PATH=/app/data/agency.db

EXPOSE 3333

CMD ["node", "src/server.ts"]
