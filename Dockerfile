FROM node:22-alpine

WORKDIR /app

COPY package*.json ./
RUN npm ci --omit=dev

# 루트의 모든 .js 를 복사한다(개별 나열은 모듈을 추가할 때 빠뜨리기 쉽다)
COPY *.js ad-slot.html ./
COPY public/ ./public/
COPY data/ ./data/

ENV PORT=3000

EXPOSE 3000

CMD ["node", "server.js"]
