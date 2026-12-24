FROM node:24-alpine

WORKDIR /app

COPY package.json tsconfig.json ./
COPY src ./src
COPY public ./public

RUN mkdir -p /app/data

ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=4000

EXPOSE 4000

CMD ["node", "--no-warnings", "src/server.ts"]
